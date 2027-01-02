import { fork, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync } from 'node:fs';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture } from '../cli/process.ts';
import { install, service } from '../server/service.ts';
import { dataDir, errorText, HttpError, id, log, VERSION } from '../util.ts';
import { assertStoppedData } from './backup.ts';
import { gitSha } from './daemon.ts';
import { stageGitRelease, verifiedGitRelease } from './git-release.ts';
import { GitRepository, resolveGitSource, type GitCandidate, type GitSource } from './git.ts';
import { changeOnceSource, initOnce, ONCE_MARKER, onceDataOK, onceSource, onceState, onceView, recoverOnce, type OnceBoot } from './once.ts';
import { lockPort, patient, privateDir, removeTree, unlockPort, wait, WINDOWS, windowsPrivate } from './platform.ts';
import { bounded, compare, durable } from './release.ts';
import { apart, closeWrites, LINUX, managerEnv, serviceCgroup } from './systemd.ts';

/** 웹 설정에서 업데이트의 기준 저장소를 등록하고 바꾼다.
 * 등록은 지금 도는 데몬이 고정 사본을 준비하고 하던 일을 마친 뒤, 떨어진 프로세스가 데몬을 멈추고 initOnce로
 * 옮겨 로그인 서비스의 시작 명령을 바꾼다. 실패하면 이전 서비스를 그대로 다시 켠다. */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PLAN = 'enroll.json';
/** 데이터 폴더는 복원할 때 통째로 바뀌므로 그 옆에 둔다. */
const baseDir = (): string => { const data = realpathSync(dataDir()); return join(dirname(data), `${basename(data)}-update`); };

type Phase = 'preparing' | 'draining' | 'switching' | 'done' | 'failed';
interface Plan {
  phase: Phase; detail: string | null; at: number;
  source: string; remote: string; branch: string; sha: string;
  /** 이번 등록의 폴더. 고정 사본(launcher)과 실행본(once)이 들어간다. */
  dir: string; launcher: string | null; data: string; port: number; entry: string;
  /** 바꾸는 프로세스가 살아 있는 동안 잡고 있는 포트 */
  lock: number | null;
}
const CUT = '등록하는 중에 데몬이 꺼져 이전 상태로 되돌렸습니다.';
const RUNNING: Phase[] = ['preparing', 'draining', 'switching'];
const readPlan = (base: string): Plan | null => {
  try { return JSON.parse(patient(() => bounded(join(base, PLAN), 32 * 1024)).toString('utf8')); } catch { return null; }
};
const save = (base: string, plan: Plan): void => durable(join(base, PLAN), { ...plan, at: Date.now() });
const onceRoot = (p: Plan): string => join(p.dir, 'once');
const registered = (p: Plan): boolean => existsSync(join(p.data, ONCE_MARKER));

export interface SourceView {
  /** unsupported: 이 데몬에서는 등록할 수 없다. ready: 등록하기 전. registered: 등록했다. */
  state: 'unsupported' | 'ready' | 'registered';
  reason: string | null;
  source: string | null; remote: string | null; branch: string | null;
  current: { sha: string | null; version: string; dirty: boolean };
  latest: Latest | null;
  job: { phase: string; running: boolean; failed: boolean; cancellable: boolean; detail: string | null } | null;
}
interface Latest { sha: string; version: string; remote: string; branch: string; at: number; status: 'current' | 'newer' | 'blocked'; detail: string | null }

export interface SourceHooks {
  /** 끝나기를 기다릴 일. 없으면 null */
  blocker(): string | null;
  suspend(): void;
  resume(): void;
  /** 새 요청을 받지 않는다. */
  hold(on: boolean): void;
  close(): void;
  changed(): void;
}

export class UpdateSource {
  private readonly port: number;
  private readonly entry: string;
  private readonly boot: OnceBoot | undefined;
  private readonly hooks: SourceHooks;
  private here: { sha: string | null; dirty: boolean; source: string | null; branch: string | null } = { sha: null, dirty: false, source: null, branch: null };
  private latest: Latest | null = null;
  private job: { cancelled: boolean } | null = null;
  /** 새 일을 미루는 동안의 표시. 이 기기에 일을 보내는 허브가 같은 값으로 답한다. */
  holding: number | undefined;
  private refusal: string | null | undefined;
  private readonly ready: Promise<void>;

  constructor(p: { entry: string; port: number; boot?: OnceBoot }, hooks: SourceHooks) {
    this.entry = p.entry; this.port = p.port; this.boot = p.boot; this.hooks = hooks;
    this.ready = p.boot ? Promise.resolve() : this.look();
  }
  /** 지금 도는 코드의 커밋. 폴더는 나중에 바뀔 수 있으므로 켤 때 한 번 본다. */
  private async look(): Promise<void> {
    const git = (...args: string[]): Promise<string | null> => capture('git', args, { cwd: ROOT, timeout: 5000 }).then((r) => (r.code === 0 ? r.out.trim() : null), () => null);
    const [top, sha, branch, changes] = await Promise.all([git('rev-parse', '--show-toplevel'), git('rev-parse', 'HEAD'), git('symbolic-ref', '--short', 'HEAD'), git('status', '--porcelain', '--untracked-files=no', '--', 'bin', 'src', 'web', 'package.json')]);
    try { if (!top || realpathSync(top) !== realpathSync(ROOT)) return; } catch { return; }
    // 그룹 쓰기를 여는 배포판(umask 002)에서 받은 폴더는 경로로는 받지 않는다. 주소는 등록하기 전에 사람이 확인하므로 주소만 읽는다.
    const pin = await resolveGitSource(realpathSync(ROOT), branch ?? 'main').catch(async (e) => {
      const url = LINUX ? await git('config', '--local', '--get', 'remote.origin.url') : null;
      if (!url) throw e;
      return resolveGitSource(url, branch ?? 'main');
    }).catch(() => null);
    this.here = { sha: gitSha(sha) ? sha : null, dirty: !!changes, source: pin?.remote ?? null, branch };
  }
  get busy(): boolean { return !!this.job; }

  private blocked(): string | null {
    if (this.refusal === undefined) {
      try { onceDataOK(realpathSync(dataDir())); this.refusal = service(this.entry, this.port).blocked(); }
      catch (e) { this.refusal = errorText(e); }
    }
    return this.refusal;
  }
  private pin(): { source: string | null; remote: string | null; branch: string | null } {
    if (this.boot) return onceSource(this.boot.root);
    return { source: this.here.source, remote: this.here.source, branch: this.here.branch ?? 'main' };
  }
  private get currentSha(): string | null { return this.boot ? this.boot.release.tip.sha : this.here.sha; }

  async read(): Promise<SourceView> {
    await this.ready;
    // 시작 명령을 바꾼 뒤 마무리를 적기 전에 등록 프로세스가 꺼졌으면 등록은 끝난 것이다.
    const plan = this.boot && readPlan(baseDir());
    if (plan?.phase === 'switching' && plan.lock && onceRoot(plan) === this.boot!.root) {
      const lock = await lockPort(plan.lock).catch(() => null);
      if (lock) { await unlockPort(lock); if (readPlan(baseDir())?.phase === 'switching') save(baseDir(), { ...plan, phase: 'done', lock: null, detail: null }); }
    }
    return this.view();
  }
  private view(): SourceView {
    const reason = this.boot ? null : this.blocked(), latest = this.latest;
    const status = latest?.sha === this.currentSha && latest ? 'current' : latest?.status;
    return { state: this.boot ? 'registered' : reason ? 'unsupported' : 'ready', reason, ...this.pin(),
      current: { sha: this.currentSha, version: VERSION, dirty: !this.boot && this.here.dirty },
      latest: latest && { ...latest, status: status! }, job: this.progress() };
  }
  private progress(): SourceView['job'] {
    if (this.boot) {
      const v = onceView(onceState(this.boot.root));
      const running = ['preparing', 'draining', 'trial', 'rollback'].includes(v.phase);
      if (running || v.phase === 'error' || v.phase === 'rolled-back') return { phase: v.phase, running, failed: !running, cancellable: false, detail: v.detail };
    }
    const plan = readPlan(baseDir());
    if (!plan || (this.boot && plan.phase === 'done' && !plan.detail) || (this.boot && plan.phase === 'failed')) return null;
    return { phase: plan.phase, running: RUNNING.includes(plan.phase), failed: plan.phase === 'failed', cancellable: !!this.job && plan.phase !== 'switching', detail: plan.detail };
  }

  /** 기준의 최신 커밋을 읽는다. 아무것도 설치하거나 실행하지 않는다. */
  async check(source?: unknown, branch?: unknown): Promise<Latest> {
    await this.ready;
    const now = this.pin(), from = text(source) ?? now.source, ref = text(branch) ?? now.branch;
    if (!from || !ref) throw new HttpError(400, '기준 저장소와 브랜치를 적으세요');
    const dir = mkdtempSync(join(tmpdir(), 'aoz-check-'));
    try {
      const pin = await resolveGitSource(from, ref).catch(bad), git = new GitRepository(dir), tip = await git.check(pin).catch(bad);
      const found = { sha: tip.sha, version: tip.version, remote: pin.remote, branch: tip.branch, at: Date.now(), ...(await this.compare(git, tip)) };
      // 아직 정하지 않은 기준을 살펴본 것은 지금 기준의 최신 커밋이 아니다.
      if (pin.remote === now.remote && tip.branch === now.branch) { this.latest = found; this.hooks.changed(); }
      return found;
    } finally { removeTree(dir); }
  }
  /** 이전 커밋으로 돌아가거나 다른 이력으로 갈아타면 데이터가 맞지 않을 수 있다. */
  private async compare(git: GitRepository, tip: GitCandidate): Promise<Pick<Latest, 'status' | 'detail'>> {
    const sha = this.currentSha;
    if (tip.sha === sha) return { status: 'current', detail: null };
    if (!sha) return { status: 'blocked', detail: '지금 실행 중인 커밋을 알 수 없어 비교하지 못했습니다. Git으로 받은 폴더에서 실행해야 합니다.' };
    if (compare(tip.version, VERSION) < 0 || !await git.isAncestor(sha, tip.sha)) return { status: 'blocked', detail: '이 브랜치에는 지금 실행 중인 커밋이 들어 있지 않습니다. 아직 푸시하지 않은 커밋이 있는지 확인하세요.' };
    return { status: 'newer', detail: null };
  }

  /** 기준을 등록하거나 바꾼다. sha는 화면에서 확인한 커밋이다. */
  async set(source: unknown, branch: unknown, sha: unknown): Promise<SourceView> {
    const from = text(source), ref = text(branch);
    if (!from || !ref || !gitSha(sha)) throw new HttpError(400, '저장소, 브랜치와 확인한 커밋이 필요합니다');
    await this.ready;
    if (this.job) throw new HttpError(409, '이미 등록하는 중입니다');
    if (this.boot) {
      await changeOnceSource(this.boot.root, from, ref, sha).catch(bad);
      this.latest = null;
      this.hooks.changed();
      return this.view();
    }
    const reason = this.blocked();
    if (reason) throw new HttpError(409, reason);
    const job = this.job = { cancelled: false };
    let base: string, plan: Plan;
    try {
      const pin = await resolveGitSource(from, ref).catch(bad);
      base = baseDir();
      if (!existsSync(base)) { mkdirSync(base, { mode: 0o700 }); windowsPrivate([], [base]); }
      privateDir(base);
      plan = { phase: 'preparing', detail: null, at: 0, source: from, remote: pin.remote, branch: ref, sha, dir: join(base, id('at')), launcher: null, data: realpathSync(dataDir()), port: this.port, entry: this.entry, lock: null };
      save(base, plan);
      void this.enroll(base, plan, pin, job);
    } catch (e) { this.job = null; throw e; }
    this.hooks.changed();
    return this.view();
  }
  cancel(): SourceView {
    if (!this.job || readPlan(baseDir())?.phase === 'switching') throw new HttpError(409, '취소할 등록이 없습니다');
    this.job.cancelled = true;
    return this.view();
  }

  private async enroll(base: string, plan: Plan, pin: GitSource, job: { cancelled: boolean }): Promise<void> {
    const step = (change: Partial<Plan>): void => { save(base, Object.assign(plan, change)); this.hooks.changed(); };
    const alive = (): void => { if (job.cancelled) throw new Error('등록을 취소했습니다.'); };
    let suspended = false, held = false;
    try {
      const home = join(plan.dir, 'launcher');
      for (const d of [plan.dir, home, join(home, 'releases')]) mkdirSync(d, { mode: 0o700 });
      const work = join(home, 'work'), git = new GitRepository(work), tip = await git.check(pin);
      if (tip.sha !== plan.sha) throw new Error('확인한 뒤에 브랜치가 바뀌었습니다. 다시 확인하세요.');
      const { status, detail } = await this.compare(git, tip);
      if (status === 'blocked') throw new Error(detail!);
      alive();
      const copy = verifiedGitRelease(home, await stageGitRelease(home, git, tip));
      if (!existsSync(join(copy, 'src/update/enroll.ts'))) throw new Error('이 커밋에는 등록 기능이 없습니다. 더 새로운 커밋을 푸시한 뒤 다시 확인하세요.');
      removeTree(work);
      suspended = true;
      this.holding = Date.now();
      this.hooks.suspend();
      step({ launcher: join(copy, 'bin', 'aoz.mjs'), phase: 'draining' });
      for (let end = Date.now() + 30 * 60_000, why = this.hooks.blocker(); why; why = this.hooks.blocker()) {
        if (Date.now() > end) throw new Error('하던 일이 30분 안에 끝나지 않아 등록을 그만두었습니다.');
        if (why !== plan.detail) step({ detail: why });
        await wait(200);
        alive();
      }
      // 마지막 확인과 같은 차례에 막아야 그 사이로 새 일이 들어오지 않는다.
      this.hooks.hold(held = true);
      await this.handOver(base, plan);
      return; // 이 데몬은 곧 끝난다
    } catch (e) {
      log('업데이트 기준 등록 실패:', errorText(e));
      removeTree(plan.dir);
      if (held) this.hooks.hold(false);
      this.holding = undefined;
      if (suspended) this.hooks.resume();
      this.job = null;
      step({ phase: 'failed', detail: errorText(e).slice(0, 400) });
    }
  }
  /** 데몬을 멈추고 옮길 프로세스를 띄운다. 멈추기 전에 죽으면 실패로 돌아간다. */
  private handOver(base: string, plan: Plan): Promise<void> {
    const child = spawnWorker(base, plan);
    return new Promise((ok, no) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); no(new Error('등록 프로세스가 응답하지 않습니다.')); }, 15_000);
      child.once('error', no);
      child.once('exit', () => { clearTimeout(timer); no(new Error('등록 프로세스가 데몬을 옮기지 못하고 끝났습니다.')); });
      child.on('message', (m: any) => {
        if (m?.t === 'switching') clearTimeout(timer);
        if (m?.t === 'close') { ok(); this.hooks.close(); }
      });
    });
  }
}
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const bad = (e: unknown): never => { throw e instanceof HttpError ? e : new HttpError(409, errorText(e)); };

function spawnWorker(base: string, plan: Plan): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...managerEnv(), AOZ_HOME: plan.data };
  delete env.NODE_OPTIONS;
  delete env.AOZ_RUN;
  const out = openSync(join(base, 'enroll.log'), 'a', 0o600), [execPath, execArgv] = apart(process.execPath, []);
  try { return fork(plan.launcher!, ['update', 'once-enroll', base], { cwd: base, env, execPath, execArgv, detached: true, windowsHide: true, stdio: ['ignore', out, out, 'ipc'] }); }
  finally { closeSync(out); }
}

/** 고정 사본에서 도는 등록 프로세스. 데몬을 멈춘 뒤에 끊겨도 다시 불러 마칠 수 있다. */
export async function enrollWorker(base: string): Promise<void> {
  const plan = readPlan(base);
  if (!plan?.launcher || !RUNNING.includes(plan.phase) || realpathSync(dataDir()) !== plan.data || baseDir() !== realpathSync(base)) throw new Error('마칠 등록이 없습니다');
  if (serviceCgroup()) throw new Error('등록 프로세스가 데몬의 systemd 서비스를 벗어나지 못했습니다');
  const root = onceRoot(plan), old = service(plan.entry, plan.port), lock = await lockPort(0);
  const tell = (t: string): Promise<void> => new Promise((ok) => { if (process.connected) process.send!({ t }, () => ok()); else ok(); });
  const step = (change: Partial<Plan>): void => save(base, Object.assign(plan, change));
  try {
    step({ phase: 'switching', detail: null, lock: Number((lock.address() as { port: number }).port) });
    await tell('switching');
    old.stop();
    await tell('close');
    if (!registered(plan)) {
      try {
        await stopped(plan);
        if (pending(root)) { await recoverOnce(root); throw new Error(CUT); }
        log('기존 데몬이 끝났습니다. 실행본을 준비합니다');
        closeWrites(old.file); // 백업할 이전 시작 파일
        await initOnce(root, plan.source, plan.branch, plan.sha, plan.data, plan.port, plan.launcher, old.file);
      } catch (e) {
        const why = errorText(e).slice(0, 400);
        log('등록 실패:', why);
        if (pending(root)) {
          // 데이터를 되돌리지 못했다. 이 상태로 이전 데몬을 켜면 데이터가 상하므로, 다음에 켜질 때 다시 되돌리게 둔다.
          step({ lock: null, detail: `${why} 데이터를 되돌리지 못해 데몬을 멈춰 두었습니다. aoz update once-recover ${root}` });
          throw e;
        }
        removeTree(plan.dir);
        step({ phase: 'failed', detail: why, lock: null });
        old.start();
        return;
      }
    }
    const next = service(plan.launcher, plan.port, process.platform, root);
    install(next);
    const up = await admitted(plan);
    step({ phase: 'done', lock: null, detail: up ? null : `등록은 했지만 데몬이 다시 켜진 것을 확인하지 못했습니다. ${next.logs}` });
    log(up ? '등록했습니다' : '데몬이 다시 켜진 것을 확인하지 못했습니다');
  } finally { await unlockPort(lock); }
}
const pending = (root: string): boolean => { try { return !!onceState(root).attempt; } catch { return false; } };

async function stopped(plan: Plan): Promise<void> {
  for (const end = Date.now() + 60_000; ; await wait(200)) {
    let port: Server | undefined;
    try { assertStoppedData(plan.data); port = await lockPort(plan.port); return; }
    catch (e) { if (Date.now() > end) throw e; }
    finally { if (port) await unlockPort(port); }
  }
}
async function admitted(plan: Plan): Promise<boolean> {
  for (const end = Date.now() + 60_000; Date.now() < end; await wait(300)) {
    const h: any = await fetch(`http://127.0.0.1:${plan.port}/api/update/health`, { signal: AbortSignal.timeout(1000), redirect: 'error' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (h?.ready && !h.held && h.sha === plan.sha) return true;
  }
  return false;
}

/** 등록하던 중에 컴퓨터가 꺼졌을 때, 이전 시작 명령으로 켜진 데몬이 데이터를 열기 전에 부른다. */
export async function settleEnroll(): Promise<void> {
  let base: string;
  try { base = baseDir(); } catch { return; } // 데이터 폴더가 아직 없다
  const plan = readPlan(base);
  if (!plan || !RUNNING.includes(plan.phase)) return;
  if (plan.phase === 'switching') {
    const lock = plan.lock && await lockPort(plan.lock).catch(() => null);
    if (plan.lock && !lock) throw new Error('업데이트 기준을 등록하는 중입니다');
    if (lock) await unlockPort(lock);
    if (registered(plan) || (WINDOWS && pending(onceRoot(plan)))) {
      // 데이터는 이미 옮겼고 시작 명령만 남았다. 이 프로세스는 바뀐 서비스가 대신한다.
      // Windows에서는 이 프로세스의 로그가 데이터 폴더에 열려 있어, 되돌리는 일도 끝난 뒤에 맡긴다.
      const child = spawnWorker(base, plan);
      child.disconnect(); child.unref();
      if (WINDOWS) process.exit(0); // launchd와 달리 이 프로세스를 끝내 줄 서비스 관리자가 없다
      await wait(90_000);
      throw new Error('등록을 마치지 못했습니다');
    }
    if (pending(onceRoot(plan))) await recoverOnce(onceRoot(plan));
  }
  removeTree(plan.dir);
  save(base, { ...plan, phase: 'failed', lock: null, detail: CUT });
}
