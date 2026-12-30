import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { MANAGED_MARKER, type UpdateRequest, type UpdateView } from './daemon.ts';
import { bounded, compare, durable, pinnedKey, readManifest, stable, syncDirectory, unpack, verifyTree, type Manifest, type Release } from './release.ts';
import { errorText, HttpError, log } from '../util.ts';

const same = (a: Release | null, b: Release | null): boolean => !!a && !!b && a.version === b.version && a.sha256 === b.sha256;
const ref = (m: Release): Release => ({ version: m.version, sha256: m.sha256 });
const valid = (m: any): m is Release => stable(m?.version) && typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/.test(m.sha256);
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const read = (f: string): any => JSON.parse(bounded(f, 16_384).toString('utf8'));
const portOK = (p: number): boolean => Number.isInteger(p) && p > 1023 && p < 65536;
function supported(): void {
  if (!['linux', 'darwin'].includes(process.platform) || !process.getuid?.()) throw new Error('관리형 업데이트는 macOS·Linux의 일반 사용자만 지원합니다');
}
function privateDir(dir: string): void {
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) throw new Error('관리형 디렉터리는 현재 사용자 소유이고 권한이 0700이어야 합니다');
}
function listen(port: number): Promise<Server> {
  const s = createServer((c) => c.destroy());
  return new Promise((ok, no) => s.once('error', no).listen({ port, host: '127.0.0.1', exclusive: true }, () => ok(s)));
}
interface State {
  active: Release | null; highest: Release | null; attempt: Release | null; failed: Release | null;
  policy: UpdateView['policy']; result: { phase: 'updated' | 'rolled-back' | 'error'; detail: string } | null;
}
export async function provision(path: string, publicKey: string): Promise<string> {
  supported();
  const pem = bounded(resolve(publicKey), 4096);
  pinnedKey(pem);
  const guard = await listen(0);
  try {
    const root = resolve(path);
    mkdirSync(root, { mode: 0o700 }); // never repurpose an existing installation or data directory
    for (const dir of ['data', 'releases', 'inbox']) mkdirSync(join(root, dir), { mode: 0o700 });
    writeFileSync(join(root, 'data', MANAGED_MARKER), '', { mode: 0o600, flag: 'wx', flush: true });
    writeFileSync(join(root, 'release.pub'), pem, { mode: 0o600, flag: 'wx', flush: true });
    durable(join(root, 'state.json'), { active: null, highest: null, attempt: null, failed: null, policy: 'manual', result: null } satisfies State);
    durable(join(root, 'install.json'), { format: 1, guard: (guard.address() as AddressInfo).port }); // written last
    return realpathSync(root);
  } finally { guard.close(); }
}

interface Running { child: ChildProcess; exit: Promise<boolean>; ended: boolean; ready: string | null; reply: Map<number, (blocker: string | null) => void> }
function flushTree(dir: string): void {
  for (const ent of readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) flushTree(join(dir, ent.name));
  syncDirectory(dir);
}

/** The foreground supervisor lives outside all version directories. Only it writes the active pointer. */
class Supervisor {
  private readonly data: string;
  private readonly inbox: string;
  private readonly key: ReturnType<typeof pinnedKey>;
  private readonly state: State;
  private view: UpdateView;
  private current: Running | null = null;
  private stop = false;
  private working = false;
  private nextCheck = 0;
  private nextAttempt = 0;
  private requestId = 0;
  private pending: Release | null = null;
  private approval: { action: string; code: string; until: number; tries: number } | null = null;

  private readonly root: string;
  private readonly port: number;
  constructor(root: string, port: number) {
    this.root = root;
    this.port = port;
    this.data = join(root, 'data');
    this.inbox = join(root, 'inbox');
    this.key = pinnedKey(bounded(join(root, 'release.pub'), 4096));
    const s: State = read(join(root, 'state.json'));
    if (![s.active, s.highest, s.attempt, s.failed].every((v) => v === null || valid(v)) || !['manual', 'idle'].includes(s.policy)) throw new Error('관리형 상태 파일이 손상되었습니다');
    this.state = s;
    if (s.attempt) this.failure(s.attempt, '완료되지 않은 업데이트를 취소했습니다. 직전 활성 버전으로 시작합니다.');
    for (const ent of readdirSync(join(root, 'releases'), { withFileTypes: true })) {
      if (ent.isDirectory() && /^\.stage-[0-9a-f]{32}$/.test(ent.name)) rmSync(join(root, 'releases', ent.name), { recursive: true });
    }
    this.view = { managed: true, current: s.active?.version ?? '', latest: null, policy: s.policy, phase: s.result?.phase ?? 'unchecked',
      detail: s.result?.detail ?? null, checkedAt: null, scheduled: null, lastResult: s.result };
  }

  private save(): void { durable(join(this.root, 'state.json'), this.state); }
  private publish(patch: Partial<UpdateView> = {}): void {
    this.view = { ...this.view, ...patch, policy: this.state.policy, current: this.state.active?.version ?? this.view.current, scheduled: this.pending, lastResult: this.state.result };
    this.send(this.current, { t: 'view', view: this.view });
  }
  private send(r: Running | null, value: object): void { if (r?.child.connected) r.child.send(value, () => {}); }
  private dir(v: Release): string { return join(this.root, 'releases', `${v.version}-${v.sha256}`); }
  private stored(v: Release): boolean {
    const dir = this.dir(v);
    if (!existsSync(dir)) return false;
    privateDir(dir);
    const saved = JSON.parse(bounded(join(dir, '.verified.json'), 3 * 1024 * 1024).toString('utf8'));
    if (!same(saved, v)) throw new Error('준비된 릴리스 표시가 맞지 않습니다');
    verifyTree(dir, saved.paths, v);
    return true;
  }
  private stage(m: Manifest): void {
    if (this.stored(m)) return;
    const temp = join(this.root, 'releases', `.stage-${randomBytes(16).toString('hex')}`);
    mkdirSync(temp, { mode: 0o700 });
    try {
      const paths = unpack(this.inbox, temp, m);
      durable(join(temp, '.verified.json'), { ...ref(m), paths });
      flushTree(temp);
      renameSync(temp, this.dir(m));
      syncDirectory(join(this.root, 'releases'));
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }

  private check(show = true): Manifest | null {
    const checkedAt = Date.now();
    try {
      let m: Manifest;
      try { m = readManifest(this.inbox, this.key); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(join(this.inbox, 'manifest.json'))) {
          if (show) this.publish({ checkedAt, latest: null, phase: 'no-release', detail: '검증할 공식 안정 릴리스가 보관함에 없습니다.' });
          return null;
        }
        throw e;
      }
      const top = this.state.highest;
      if (top && (compare(m.version, top.version) < 0 || (m.version === top.version && !same(top, m)))) throw new Error('이미 본 릴리스보다 낮거나 동일 버전에 다른 내용입니다');
      if (!same(m, top)) { this.state.highest = ref(m); this.save(); }
      const newer = !this.state.active || compare(m.version, this.state.active.version) > 0;
      if (show) this.publish({ checkedAt, latest: ref(m), phase: newer ? 'available' : 'current', detail: newer ? null : '현재 버전보다 새 안정 릴리스가 없습니다.' });
      return newer ? m : null;
    } catch (e) {
      const message = e instanceof SyntaxError ? '릴리스 메타데이터가 올바르지 않습니다' : errorText(e);
      this.publish({ checkedAt, latest: null, phase: 'error', detail: message });
      return null;
    }
  }

  issue(line: string, write: (line: string) => void): void {
    const action = /^update-code (apply|policy|cancel)$/.exec(line.trim())?.[1];
    if (!action || !this.current) return;
    this.approval = { action, code: randomBytes(16).toString('base64url'), until: Date.now() + 120_000, tries: 0 };
    write(`AOZ ${action} 승인 코드 (2분, 한 번): ${this.approval.code}\n`);
  }
  private approve(request: Exclude<UpdateRequest, { action: 'check' }>): void {
    const a = this.approval;
    if (!a || a.until < Date.now()) { this.approval = null; throw new HttpError(403, '관리 프로그램의 로컬 터미널에서 일회용 승인 코드를 만드세요'); }
    const got = Buffer.from(request.code ?? ''), expected = Buffer.from(a.code);
    if (a.action !== request.action || got.length !== expected.length || !timingSafeEqual(got, expected)) {
      if (++a.tries >= 5) this.approval = null;
      throw new HttpError(403, '업데이트 승인 코드가 맞지 않습니다');
    }
    this.approval = null;
  }
  private request(q: UpdateRequest): void {
    if (!['check', 'apply', 'policy', 'cancel'].includes(q.action)) throw new HttpError(409, '서명 보관함 설치에서는 Git 공급원을 사용할 수 없습니다');
    if (this.working || this.stop) throw new HttpError(409, '업데이트 처리가 진행 중입니다');
    if (q.action === 'check') {
      this.check();
      if (this.pending && same(this.pending, this.view.latest)) this.publish({ phase: 'waiting', detail: '유휴 상태를 기다립니다.' });
      return;
    }
    this.approve(q);
    switch (q.action) {
      case 'policy':
        if (q.policy !== 'idle' && q.policy !== 'manual') throw new HttpError(400, '업데이트 정책이 올바르지 않습니다');
        this.state.policy = q.policy; this.save(); this.nextCheck = 0; this.publish(); return;
      case 'cancel':
        this.pending = null;
        this.check(); this.publish(); return;
      case 'apply': {
        const m = this.check();
        if (!m || !same(m, q)) throw new HttpError(409, '확인한 새 안정 릴리스가 없습니다. 다시 확인하세요');
        this.pending = ref(m); this.nextAttempt = Date.now() + 750;
        this.publish({ phase: 'waiting', detail: '유휴 상태를 기다립니다.' }); return;
      }
    }
  }

  private start(v: Release): Running {
    if (this.stop || !this.stored(v)) throw new Error('시작할 검증된 릴리스가 없습니다');
    const env: NodeJS.ProcessEnv = { ...process.env, AOZ_HOME: this.data, AOZ_UPDATE_CHILD: '1' };
    delete env.AOZ_UPDATE_GIT_SHA;
    delete env.AOZ_UPDATE_LEASE_PORT;
    const child = fork(join(this.dir(v), 'bin', 'aoz.mjs'), ['serve', '--port', String(this.port)], {
      cwd: this.dir(v), env, execArgv: [], detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const r: Running = { child, ended: false, ready: null, reply: new Map(), exit: Promise.resolve(false) };
    r.exit = new Promise((ok) => {
      const end = (clean: boolean): void => { r.ended = true; ok(clean); };
      child.once('exit', (code) => end(code === 0));
      child.once('error', (e) => { log('관리형 데몬 시작 오류:', e.message); if (!child.pid) end(false); });
    });
    child.on('message', (m: any) => {
      if (m?.t === 'ready') r.ready = m.version;
      if (m?.t === 'idle' || m?.t === 'drain') r.reply.get(m.n)?.(m.blocker ?? null);
      if (m?.t === 'request' && this.current === r && this.state.active && !r.ended) {
        try { this.request(m.request); this.send(r, { t: 'response', n: m.n }); }
        catch (e) { this.send(r, { t: 'response', n: m.n, status: e instanceof HttpError ? e.status : 500, error: errorText(e) }); }
      }
    });
    this.current = r;
    return r;
  }
  private async healthy(r: Running, v: Release): Promise<void> {
    const end = Date.now() + 25_000;
    while (!this.stop && !r.ended && Date.now() < end) {
      if (r.ready !== null && r.ready !== v.version) throw new Error('새 데몬이 예상 버전과 일치하지 않습니다');
      if (r.ready === v.version) {
        const res: any = await fetch(`http://127.0.0.1:${this.port}/api/update/health`, { signal: AbortSignal.timeout(500), redirect: 'error' })
          .then(async (x) => x.ok ? await x.json() : null).catch(() => null);
        if (res?.pid === r.child.pid && res?.version === v.version && res?.ready === true && !r.ended) return;
      }
      await wait(150);
    }
    throw new Error('정상 상태 확인 전에 데몬이 종료되었거나 시간 제한이 지났습니다');
  }
  private activate(r: Running): void { this.publish(); this.send(r, { t: 'activate' }); }
  private async terminate(r: Running): Promise<void> {
    if (r.ended) return;
    this.send(r, { t: 'stop' });
    if (await Promise.race([r.exit.then(() => true), wait(3500).then(() => false)])) return;
    if (!r.ended) r.child.kill('SIGKILL');
    await r.exit;
  }
  private async ask(r: Running, type: 'idle' | 'drain'): Promise<string | null> {
    const n = ++this.requestId;
    try {
      const reply = new Promise<string | null>((ok) => r.reply.set(n, ok));
      this.send(r, { t: type, n });
      return await Promise.race([reply, r.exit.then(() => '데몬 연결이 끊겼습니다.'), wait(3000).then(() => '데몬이 응답하지 않습니다.')]);
    } finally { r.reply.delete(n); }
  }

  private failure(v: Release, reason: string): void {
    this.state.attempt = null; this.state.failed = ref(v);
    this.state.result = { phase: this.state.active ? 'rolled-back' : 'error', detail: reason };
    this.save();
  }
  private async replace(old: Running | null, m: Manifest): Promise<void> {
    this.working = true;
    let candidate: Running | null = null;
    let trial = false;
    try {
      if (old) {
        const blocker = await this.ask(old, 'idle');
        if (blocker) { this.publish({ phase: 'waiting', detail: blocker }); return; }
      }
      this.publish({ phase: 'preparing', latest: ref(m), detail: '서명된 업데이트 파일을 별도 폴더에 준비합니다.' });
      this.stage(m);
      if (this.stop || !same(this.check(false), m)) throw new Error('확인한 릴리스가 준비 도중 바뀌었거나 만료되었습니다');
      this.state.attempt = ref(m); this.save();
      if (old) {
        const blocker = await this.ask(old, 'drain');
        if (blocker) { this.state.attempt = null; this.save(); this.publish({ phase: 'waiting', detail: blocker }); return; }
        trial = true;
        this.publish({ phase: 'restarting', detail: '기존 데몬 종료와 새 버전 상태를 확인합니다.' });
        const exited = await Promise.race([old.exit, wait(5000).then(() => false)]);
        if (!exited) throw new Error('이전 데몬이 정상 종료되지 않았습니다');
      }
      trial = true;
      candidate = this.start(m);
      await this.healthy(candidate, m);
      if (m.expiresAt <= Date.now()) throw new Error('새 릴리스의 서명이 만료되었습니다');
    } catch (e) {
      if (candidate) await this.terminate(candidate);
      this.pending = null;
      const detail = errorText(e);
      if (trial) this.failure(m, `새 버전을 활성화하지 못했습니다: ${detail}`);
      else {
        this.state.attempt = null; this.state.failed = ref(m); this.state.result = { phase: 'error', detail }; this.save();
      }
      this.publish(this.state.result!);
      if (!old) throw e;
      return;
    } finally { this.working = false; }
    // Only publish and enable live traffic AFTER the new pointer is durable. A crash before
    // this point still selects the old pointer, and the trial has not admitted writes/work.
    this.state.active = ref(m); this.state.attempt = null; this.state.failed = null;
    this.state.result = { phase: 'updated', detail: `AOZ ${m.version} 버전과 상태 확인을 마쳤습니다.` };
    this.save();
    this.pending = null;
    this.publish(this.state.result);
    this.activate(candidate!);
  }

  async run(bootstrap: boolean): Promise<void> {
    if (!this.state.active && !bootstrap) throw new Error('먼저 서명된 첫 릴리스를 넣고 update supervise … --bootstrap을 명시하세요');
    if (this.state.active && bootstrap) throw new Error('이미 초기화되어 있습니다. --bootstrap을 빼세요');
    try {
      if (this.state.active) {
        const active = this.start(this.state.active);
        await this.healthy(active, this.state.active);
        this.activate(active);
      } else {
        const m = this.check();
        if (!m) throw new Error(this.view.detail ?? '검증된 첫 릴리스가 없습니다');
        await this.replace(null, m);
      }
      this.nextCheck = Date.now() + 60_000;
      this.nextAttempt = Date.now() + 1000;
      while (!this.stop) {
        await wait(500);
        if (this.stop) break;
        if (this.current?.ended) {
          await wait(2000);
          if (this.stop) break;
          const v = this.state.active!;
          const restarted = this.start(v);
          await this.healthy(restarted, v);
          this.activate(restarted);
        }
        const automatic = this.state.policy === 'idle';
        if (!this.pending && (!automatic || Date.now() < this.nextCheck)) continue;
        if (Date.now() < this.nextAttempt) continue;
        this.nextAttempt = Date.now() + 5000;
        if (!this.pending) this.nextCheck = Date.now() + 60_000;
        const m = this.check(!this.pending && !this.state.result);
        if (!m || (this.pending && !same(m, this.pending))) {
          if (this.pending) { this.pending = null; this.publish({ phase: 'error', detail: '예약한 서명 릴리스가 바뀌었거나 더는 사용할 수 없습니다. 다시 확인하세요.' }); }
          continue;
        }
        if (!this.pending && this.state.failed && compare(m.version, this.state.failed.version) <= 0) continue;
        this.publish({ latest: ref(m), checkedAt: Date.now() });
        await this.replace(this.current, m);
      }
    } finally { if (this.current) await this.terminate(this.current); }
  }
  shutdown(): void { this.stop = true; }
}

export async function supervise(path: string, port: number, bootstrap: boolean, input?: NodeJS.ReadableStream, output = (s: string): void => { process.stderr.write(s); }): Promise<void> {
  supported();
  const root = realpathSync(resolve(path));
  for (const sub of ['', 'inbox', 'data', 'releases']) privateDir(join(root, sub));
  const cfg = read(join(root, 'install.json'));
  if (cfg.format !== 1 || !portOK(cfg.guard) || !portOK(port) || cfg.guard === port) throw new Error('설치 형식 또는 포트가 올바르지 않습니다');
  const guard = await listen(cfg.guard).catch(() => { throw new Error('이 관리형 설치가 이미 실행 중이거나 잠금 포트를 사용할 수 없습니다'); });
  let terminal: ReturnType<typeof createInterface> | undefined;
  try {
    const s = new Supervisor(root, port), stop = (): void => s.shutdown();
    process.on('SIGTERM', stop); process.on('SIGINT', stop); process.on('SIGHUP', stop);
    if (input) { terminal = createInterface({ input }); terminal.on('line', (line) => s.issue(line, output)); }
    try { await s.run(bootstrap); }
    finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); process.off('SIGHUP', stop); }
  } finally { terminal?.close(); guard.close(); }
}
