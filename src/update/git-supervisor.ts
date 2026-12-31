import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { errorText, HttpError } from '../util.ts';
import { importStoppedData, restoreData, snapshotData } from './backup.ts';
import { gitInterval, gitMode, gitSha, isGitRequest, MANAGED_MARKER, type GitMode, type GitRequest, type GitSettings, type GitUpdateView, type UpdateView } from './daemon.ts';
import { GitDaemonProcess, gitSupported, lockPort, portOK, privateDir, unlockPort, wait } from './git-runtime.ts';
import { GitRepository, resolveGitSource, type GitCandidate, type GitSource } from './git.ts';
import { bounded, compare, durable, sha, stable, syncDirectory, verifyTree, type Release } from './release.ts';

interface Config { format: 2; guard: number; lease: number }
interface Installed { tip: GitCandidate; artifact: Release; trust: string }
interface Check { at: number; latest: GitCandidate | null; approval: string | null; error: string | null }
interface Attempt { backup: string; sha: string }
interface State {
  source: GitSource; trust: string; mode: GitMode; interval: number; revision: string;
  active: Installed | null; anchor: GitCandidate | null; check: Check | null; preview: GitCandidate | null;
  attempt: Attempt | null; failed: string[]; cancelled: string | null; result: NonNullable<UpdateView['lastResult']> | null;
}
interface Scheduled { tip: GitCandidate; approved: boolean; prepared?: Installed }
const displayTip = (t: GitCandidate | null | undefined): { sha: string; version: string } | null => t ? { sha: t.sha, version: t.version } : null;
type Binding = ({ action: 'git-config' } & GitSettings) | { action: 'git-apply'; sha: string } | { action: 'git-cancel' };
interface Approval { binding: Binding; digest: string; session: string; revision: string; expires: number; pin?: GitSource; branch?: string }
const nonce = (): string => randomBytes(16).toString('hex');
const id = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
const digest = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const read = <T>(path: string): T => JSON.parse(bounded(path, 64 * 1024).toString('utf8'));
const stateFile = (root: string): string => join(root, 'git-state.json');
const approvalFile = (root: string): string => join(root, 'git-approval.json');
const sessionFile = (root: string): string => join(root, 'git-session.json');
const sameTip = (a: GitCandidate | null | undefined, b: GitCandidate): boolean => !!a && a.sha === b.sha && a.branch === b.branch && a.version === b.version;
const sameSource = (a: GitSource, b: GitSource): boolean => a.source === b.source && a.remote === b.remote && a.branch === b.branch && a.localIdentity === b.localIdentity;
const tokenDigest = (token: string): string => sha(Buffer.from(token));
const tipOK = (t: GitCandidate | null): boolean => t === null || (!!t && gitSha(t.sha) && stable(t.version) && typeof t.branch === 'string' && t.branch.length <= 256);
const pinOK = (p: GitSource): boolean => !!p && typeof p.source === 'string' && typeof p.remote === 'string' && (p.branch === null || typeof p.branch === 'string');
// Check/stage errors are displayed by this device only; transport subprocesses never return stderr or secrets.
const diagnostic = (e: unknown): string => e instanceof SyntaxError ? 'Git 또는 업데이트 메타데이터 형식이 맞지 않습니다' : errorText(e).slice(0, 500);
function configAt(path: string): { root: string; config: Config } {
  gitSupported();
  const root = realpathSync(resolve(path));
  privateDir(root);
  const config = read<Config>(join(root, 'install.json'));
  if (config.format !== 2 || !portOK(config.guard) || !portOK(config.lease) || config.guard === config.lease) throw new Error('Git 관리형 설치 경로가 아닙니다');
  for (const sub of ['backups', 'releases', 'git-cache']) privateDir(join(root, sub));
  return { root, config };
}
function stateAt(root: string): State {
  const s = read<State>(stateFile(root));
  if (!s || !pinOK(s.source) || !id(s.trust) || !id(s.revision) || !gitMode(s.mode) || !gitInterval(s.interval) || !tipOK(s.anchor) || !tipOK(s.preview) ||
      (s.active !== null && (!s.active?.tip || !tipOK(s.active.tip) || !id(s.active.trust) || s.active.artifact?.version !== s.active.tip.version || !digest(s.active.artifact.sha256))) ||
      (s.attempt !== null && (!id(s.attempt?.backup) || !gitSha(s.attempt.sha))) || !Array.isArray(s.failed) || s.failed.length > 64 || !s.failed.every(gitSha) ||
      (s.cancelled !== null && !gitSha(s.cancelled)) || (s.check !== null && (!Number.isSafeInteger(s.check?.at) || !tipOK(s.check.latest)))) throw new Error('Git 관리형 상태 파일을 확인하지 못했습니다');
  return s;
}
async function guard(config: Config) {
  return lockPort(config.guard).catch(() => { throw new Error('이 Git 관리형 설치는 이미 실행 중이거나 잠금 포트가 사용 중입니다'); });
}
function cleanGitCache(root: string): void {
  const dir = join(root, 'git-cache');
  for (const ent of readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory() && /^run-[0-9a-f]{32}$/.test(ent.name))
    rmSync(join(dir, ent.name), { recursive: true });
}

/** No copy, network action or service change in the old installation. Publish format only on complete provisioning. */
export async function provisionGit(path: string, source: string, branch: string | null, fromHome?: string, serviceFile?: string): Promise<string> {
  gitSupported();
  if (serviceFile && !fromHome) throw new Error('--service-file은 --from-home과 함께 지정하세요');
  const pin = await resolveGitSource(source, branch);
  const requested = resolve(path);
  const target = join(realpathSync(dirname(requested)), basename(requested));
  if (fromHome) {
    const old = realpathSync(resolve(fromHome)), sub = relative(old, target);
    if (!sub || (!isAbsolute(sub) && sub !== '..' && !sub.startsWith(`..${sep}`))) throw new Error('기존 데이터 밖에 새 관리형 경로를 지정하세요');
  }
  const a = await lockPort(0);
  try {
    const b = await lockPort(0);
    try {
      mkdirSync(target, { mode: 0o700 });
      const root = realpathSync(target);
      for (const sub of ['backups', 'releases', 'git-cache']) mkdirSync(join(root, sub), { mode: 0o700 });
      if (fromHome) importStoppedData(join(root, 'backups', 'unmanaged-import'), fromHome, join(root, 'data'), serviceFile);
      else {
        mkdirSync(join(root, 'data'), { mode: 0o700 });
        writeFileSync(join(root, 'data', MANAGED_MARKER), '', { mode: 0o600, flag: 'wx', flush: true });
        syncDirectory(join(root, 'data'));
      }
      durable(stateFile(root), { source: pin, trust: nonce(), revision: nonce(), mode: 'manual', interval: 30, active: null, anchor: null, check: null, preview: null,
        attempt: null, failed: [], cancelled: null, result: null } satisfies State);
      durable(join(root, 'install.json'), { format: 2, guard: (a.address() as AddressInfo).port, lease: (b.address() as AddressInfo).port } satisfies Config);
      return root;
    } finally { await unlockPort(b); }
  } finally { await unlockPort(a); }
}
export async function previewGit(path: string): Promise<GitCandidate & { remote: string }> {
  const { root, config } = configAt(path), lock = await guard(config);
  const cache = join(root, 'git-cache', `run-${nonce()}`);
  try {
    cleanGitCache(root);
    const s = stateAt(root), tip = await new GitRepository(cache).check(s.source);
    if (!s.active) durable(stateFile(root), { ...s, preview: tip } satisfies State);
    return { ...tip, remote: s.source.remote };
  } finally { try { rmSync(cache, { recursive: true, force: true }); } finally { await unlockPort(lock); } }
}
export function gitInfo(path: string): State { return stateAt(configAt(path).root); }
export function gitInstall(path: string): boolean {
  return read<{ format: number }>(join(realpathSync(resolve(path)), 'install.json')).format === 2;
}

function binding(q: GitRequest): Binding {
  switch (q.action) {
    case 'git-config': return { action: q.action, source: q.source, branch: q.branch, mode: q.mode, intervalMinutes: q.intervalMinutes };
    case 'git-apply': return { action: q.action, sha: q.sha };
    case 'git-cancel': return { action: q.action };
    default: throw new Error('확인은 승인 코드가 필요하지 않습니다');
  }
}
export async function issueGitCode(path: string, request: Binding): Promise<{ code: string; remote?: string; branch?: string }> {
  const { root } = configAt(path);
  if (!isGitRequest({ ...request, code: '_'.repeat(22) })) throw new Error('Git 승인 요청 형식이 올바르지 않습니다');
  const s = stateAt(root);
  let session: unknown;
  try { session = read<string>(sessionFile(root)); } catch { /* not running */ }
  if (!id(session) || !s.active) throw new Error('Git 관리형 데몬을 먼저 시작하세요');
  const code = randomBytes(16).toString('base64url');
  const a: Approval = { binding: binding({ ...request, code }), digest: tokenDigest(code), session, revision: s.revision, expires: Date.now() + 120_000 };
  if (request.action === 'git-config') a.pin = await resolveGitSource(request.source, request.branch || null);
  if (request.action === 'git-apply') {
    if (!s.check?.latest || s.check.latest.sha !== request.sha) throw new Error('이 SHA를 기기에서 먼저 확인하세요');
    a.branch = s.check.latest.branch;
  }
  durable(approvalFile(root), a);
  return { code, remote: a.pin?.remote ?? (request.action === 'git-apply' ? s.source.remote : undefined), branch: a.pin?.branch ?? a.branch };
}

class GitSupervisor {
  private state: State;
  private readonly git: GitRepository;
  private readonly cache: string;
  private readonly abort = new AbortController();
  private readonly root: string;
  private readonly lease: number;
  private readonly port: number;
  private readonly serviceFile: string | undefined;
  private readonly session = nonce();
  private child: GitDaemonProcess | null = null;
  private pending: Scheduled | null = null;
  private busy = false;
  private stopping = false;
  private background: Promise<void> | null = null;
  private nextCheck = 0;
  private nextApply = 0;
  private nextManual = 0;
  private approvalTries = { digest: '', count: 0 };
  private overlay: Pick<GitUpdateView, 'phase' | 'detail'> | null = null;

  constructor(root: string, lease: number, port: number, serviceFile?: string) {
    this.root = root; this.lease = lease; this.port = port;
    this.serviceFile = serviceFile;
    this.cache = join(root, 'git-cache', `run-${this.session}`);
    this.git = new GitRepository(this.cache, this.abort.signal);
    this.state = stateAt(root);
  }
  stop(): void { this.stopping = true; this.abort.abort(); }
  private save(patch: Partial<State>): void {
    const next = { ...this.state, ...patch };
    durable(stateFile(this.root), next);
    this.state = next;
  }
  private view(): UpdateView {
    const s = this.state, c = s.check;
    const status = this.overlay ?? (c?.error ? { phase: 'error', detail: c.error } : c?.approval ? { phase: 'approval', detail: c.approval } :
      c?.latest && c.latest.sha !== s.active?.tip.sha ? { phase: 'available', detail: null } : c?.latest ? { phase: 'current', detail: '추적 브랜치와 설치 커밋이 같습니다.' } : { phase: 'unchecked', detail: null });
    const git: GitUpdateView = { source: s.source.source, remote: s.source.remote, branch: s.source.branch, tracking: c?.latest?.branch ?? s.anchor?.branch ?? null,
      mode: s.mode, intervalMinutes: s.interval, currentSha: s.active?.tip.sha ?? null, latest: displayTip(c?.latest), checkedAt: c?.at ?? null,
      scheduled: displayTip(this.pending?.tip), approvalRequired: !!c?.approval, lastResult: s.result, ...status };
    return { managed: true, current: s.active?.tip.version ?? '', latest: null, policy: 'manual', phase: 'unchecked', checkedAt: null, detail: null, scheduled: null, git };
  }
  private show(phase?: GitUpdateView['phase'], detail?: string): void {
    this.overlay = phase ? { phase, detail: detail ?? null } : null;
    this.child?.send({ t: 'view', view: this.view() });
  }
  private approve(q: GitRequest): Approval {
    if (q.action === 'git-check') throw new Error('확인에는 승인 코드가 필요하지 않습니다');
    const file = approvalFile(this.root);
    let a: Approval | undefined;
    try { a = read<Approval>(file); } catch { /* missing or invalid */ }
    if (!a || a.expires < Date.now() || a.session !== this.session || a.revision !== this.state.revision || !digest(a.digest)) {
      if (a && a.expires < Date.now()) { rmSync(file, { force: true }); syncDirectory(this.root); }
      throw new HttpError(403, '이 기기의 관리자 터미널에서 새 Git 승인 코드를 만드세요');
    }
    if (!timingSafeEqual(Buffer.from(a.digest, 'hex'), Buffer.from(tokenDigest(q.code), 'hex'))) {
      if (this.approvalTries.digest !== a.digest) this.approvalTries = { digest: a.digest, count: 0 };
      if (++this.approvalTries.count >= 5) { this.approvalTries = { digest: '', count: 0 }; rmSync(file, { force: true }); syncDirectory(this.root); }
      throw new HttpError(403, '이 기기의 관리자 터미널에서 새 Git 승인 코드를 만드세요');
    }
    this.approvalTries = { digest: '', count: 0 };
    rmSync(file);
    syncDirectory(this.root);
    if (JSON.stringify(a.binding) !== JSON.stringify(binding(q))) throw new HttpError(403, '관리자가 승인한 Git 대상 또는 설정과 요청이 다릅니다');
    return a;
  }
  private async request(q: unknown): Promise<void> {
    if (!isGitRequest(q)) throw new HttpError(409, 'Git 관리형 설치에서는 이 업데이트 요청을 사용할 수 없습니다');
    if (this.busy || this.stopping) throw new HttpError(409, 'Git 업데이트 처리가 진행 중입니다');
    if (q.action === 'git-check') {
      if (Date.now() < this.nextManual) throw new HttpError(429, '잠시 후에 다시 확인하세요');
      this.nextManual = Date.now() + 3000;
      this.background = this.poll(false).catch((e) => { if (!this.stopping) { this.stop(); console.error(diagnostic(e)); } });
      return;
    }
    const approved = this.approve(q);
    switch (q.action) {
      case 'git-config': {
        if (!approved.pin) throw new HttpError(403, '신뢰할 Git 원격이 승인 코드에 없습니다');
        const changed = !sameSource(this.state.source, approved.pin);
        this.save({ source: approved.pin, revision: nonce(), mode: q.mode, interval: q.intervalMinutes,
          ...(changed ? { trust: nonce(), anchor: null, check: null, cancelled: null } : {}) });
        this.pending = null;
        this.nextCheck = 0;
        this.show();
        return;
      }
      case 'git-cancel': {
        if (this.pending) this.save({ cancelled: this.pending.tip.sha });
        this.pending = null; this.show(); return;
      }
      case 'git-apply': {
        const tip = this.state.check?.latest;
        if (!tip || tip.sha !== q.sha || tip.branch !== approved.branch || (sameTip(this.state.active?.tip, tip) && !this.state.check?.approval))
          throw new HttpError(409, '로컬에서 확인한 대상 브랜치 또는 SHA가 바뀌었습니다. 다시 확인하세요');
        this.pending = { tip, approved: true }; this.nextApply = Date.now() + 750;
        this.show('waiting', '유휴 상태를 기다립니다.');
      }
    }
  }
  private async check(): Promise<Check> {
    const at = Date.now(), s = this.state;
    let c: Check, anchor = s.anchor;
    try {
      const latest = await this.git.check(s.source);
      let approval: string | null = null;
      if (!s.active || s.active.trust !== s.trust || !anchor) approval = '설치 커밋 또는 변경된 공급원을 로컬 관리자가 승인해야 합니다.';
      else if (latest.branch !== anchor.branch || latest.branch !== s.active.tip.branch) approval = '원격 기본 브랜치가 변경되었습니다. 로컬 관리자의 대상 커밋 승인이 필요합니다.';
      else if (compare(latest.version, s.active.tip.version) < 0 || compare(latest.version, anchor.version) < 0)
        approval = '표시 버전이 낮아졌습니다. 로컬 관리자의 대상 커밋 승인이 필요합니다.';
      else if ((!sameTip(anchor, latest) && !await this.git.isAncestor(anchor.sha, latest.sha)) ||
               (!sameTip(s.active.tip, latest) && !await this.git.isAncestor(s.active.tip.sha, latest.sha)))
        approval = '원격 브랜치가 역행했거나 강제 푸시되었습니다. 로컬 관리자의 대상 커밋 승인이 필요합니다.';
      if (!approval) anchor = latest;
      c = { at, latest, approval, error: null };
    } catch (e) { c = { at, latest: null, approval: null, error: diagnostic(e) }; }
    if (this.stopping) throw new Error('관리 프로그램이 종료 중입니다');
    this.save({ check: c, anchor });
    this.nextCheck = Date.now() + s.interval * 60_000;
    return c;
  }
  private canAuto(c: Check): boolean {
    return !!c.latest && !c.approval && this.state.mode === 'idle' && c.latest.sha !== this.state.active?.tip.sha &&
      c.latest.sha !== this.state.cancelled && !this.state.failed.includes(c.latest.sha);
  }
  private async poll(automatic: boolean): Promise<void> {
    this.busy = true;
    this.show('checking', '신뢰한 원격의 브랜치와 정확한 커밋을 확인합니다.');
    try {
      const c = await this.check();
      if (this.pending && (!sameTip(c.latest, this.pending.tip) || (!this.pending.approved && !this.canAuto(c)))) this.pending = null;
      if (!this.pending && automatic && c.latest && this.canAuto(c)) this.pending = { tip: c.latest, approved: false };
      if (this.pending) this.show('waiting', '유휴 상태를 기다립니다.');
      else if (c.latest && this.state.failed.includes(c.latest.sha) && !c.approval)
        this.show('error', '이 커밋의 자동 재시도는 중지되었습니다. 원인을 확인하고 필요하면 수동으로 승인하세요.');
      else this.show();
    } finally { this.busy = false; }
  }
  private releaseDir(v: Installed): string { return join(this.root, 'releases', `${v.tip.sha}-${v.artifact.sha256}`); }
  private verify(v: Installed): void {
    const dir = this.releaseDir(v);
    privateDir(dir);
    const m = JSON.parse(bounded(join(dir, '.verified.json'), 3 * 1024 * 1024).toString('utf8'));
    if (m.version !== v.tip.version || m.sha256 !== v.artifact.sha256) throw new Error('준비한 Git 릴리스의 무결성 표시가 맞지 않습니다');
    verifyTree(dir, m.paths, v.artifact);
  }
  private async stage(tip: GitCandidate): Promise<Installed> {
    const releases = join(this.root, 'releases'), temp = join(releases, `.git-stage-${nonce()}`);
    try {
      const artifact = await this.git.stage(temp, tip), v = { tip, artifact, trust: this.state.trust };
      if (!existsSync(this.releaseDir(v))) {
        const flush = (dir: string): void => { for (const ent of readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) flush(join(dir, ent.name)); syncDirectory(dir); };
        flush(temp);
        renameSync(temp, this.releaseDir(v));
        syncDirectory(releases);
      }
      this.verify(v);
      return v;
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  private start(v: Installed): GitDaemonProcess {
    this.verify(v);
    const child = this.child = new GitDaemonProcess(this.releaseDir(v), join(this.root, 'data'), this.port, this.lease, v.tip);
    child.onRequest = (n, body) => {
      if (this.child !== child || !this.state.active || this.state.attempt) return;
      void this.request(body).then(() => child.send({ t: 'response', n }), (e) =>
        child.send({ t: 'response', n, status: e instanceof HttpError ? e.status : 500, error: diagnostic(e) }));
    };
    return child;
  }
  private activate(child: GitDaemonProcess): void {
    child.send({ t: 'view', view: this.view() });
    child.send({ t: 'activate' });
  }
  private async exclusiveData<T>(work: () => T): Promise<T> {
    // On a crashed supervisor the old child's disconnect handler may still be closing the DB.
    for (let n = 0; n < 50; n++) {
      const lock = await lockPort(this.lease).catch(() => null);
      if (lock) { try { return work(); } finally { await unlockPort(lock); } }
      await wait(100);
    }
    throw new Error('이전 관리형 데몬이 데이터 잠금을 해제하지 않았습니다. 덮어쓰지 않습니다');
  }
  private backupPath(a: Attempt): string { return join(this.root, 'backups', a.backup); }
  private async restore(a: Attempt): Promise<void> {
    if (this.state.active) this.verify(this.state.active);
    // The exclusive lease port guarantees no managed daemon is alive; do not trust a failed trial's daemon.json.
    await this.exclusiveData(() => restoreData(this.backupPath(a), join(this.root, 'data'), { skipLockCheck: true }));
  }
  private failure(tip: string, reason: string, rolledBack: boolean): void {
    this.pending = null;
    const result = { phase: rolledBack ? 'rolled-back' : 'error', detail: reason } as const;
    this.save({ attempt: null, failed: [...this.state.failed.filter((s) => s !== tip), tip].slice(-64), result });
    this.show(result.phase, result.detail);
  }
  private requireSame(c: Check, p: Scheduled): void {
    if (!sameTip(c.latest, p.tip) || (!p.approved && !this.canAuto(c))) throw new Error(c.error ?? c.approval ?? '예약한 Git 브랜치 또는 SHA가 바뀌었습니다. 다시 확인하세요');
    if (this.stopping) throw new Error('관리 프로그램이 종료 중입니다');
  }
  private async replace(p: Scheduled, old: GitDaemonProcess | null): Promise<void> {
    this.busy = true;
    let trial: GitDaemonProcess | null = null, attempt: Attempt | null = null, oldStopped = !old;
    try {
      try {
        if (old) {
          const blocker = await old.ask('idle');
          if (blocker) { this.show('waiting', blocker); return; }
          if (this.state.active) this.verify(this.state.active);
        }
        this.show('preparing', '확인한 SHA의 실행 파일을 별도 경로에서 설치하고 검증합니다.');
        if (!p.prepared) {
          if (old) this.requireSame(await this.check(), p);
          p.prepared = await this.stage(p.tip);
        }
        this.requireSame(await this.check(), p);
        if (old) {
          const blocker = await old.ask('drain');
          if (blocker) { this.show('waiting', blocker); return; }
          this.show('restarting', '기존 데몬을 닫고 데이터를 검증·백업한 뒤 새 데몬을 시험합니다.');
          if (!await Promise.race([old.exit, wait(5000).then(() => false)])) {
            await old.terminate();
            throw new Error('이전 데몬이 정상 종료되지 않았습니다');
          }
          oldStopped = true;
        }
        if (this.stopping) throw new Error('관리 프로그램이 종료 중입니다');
        attempt = { sha: p.tip.sha, backup: nonce() };
        await this.exclusiveData(() => snapshotData(this.backupPath(attempt!), join(this.root, 'data'), this.serviceFile, true));
        this.save({ attempt }); // must survive a crash before the child can open SQLite for writes
        trial = this.start(p.prepared);
        await trial.health(p.tip, () => this.stopping);
        if (this.stopping) throw new Error('관리 프로그램이 종료 중입니다');
      } catch (e) {
        if (trial) await trial.terminate();
        if (this.stopping && !this.state.attempt) {
          this.pending = null;
          if (!old) throw e;
          return;
        }
        if (this.state.attempt) await this.restore(this.state.attempt); // fail closed if restoration cannot be verified
        this.failure(p.tip.sha, `Git 업데이트 적용 실패: ${diagnostic(e)}`, !!old && oldStopped && !!this.state.attempt);
        if (!old) throw e;
        return;
      }
      // If this durable write fails, do not admit work or guess which version should own the DB.
      // Restart recovers using the committed state; until then, the outer finally stops the child.
      const result = { phase: 'updated', detail: `AOZ ${p.tip.version}의 커밋 ${p.tip.sha} 및 상태 확인을 마쳤습니다.` } as const;
      this.save({ active: p.prepared, anchor: p.tip, attempt: null, preview: null, cancelled: null, failed: this.state.failed.filter((s) => s !== p.tip.sha),
        check: { at: this.state.check!.at, latest: p.tip, approval: null, error: null }, result });
      this.pending = null;
      this.show(result.phase, result.detail);
      this.activate(trial!);
    } finally { this.busy = false; }
  }
  private async runActive(): Promise<void> {
    const active = this.state.active!, child = this.start(active);
    await child.health(active.tip, () => this.stopping);
    this.activate(child);
  }
  async run(commit: string | undefined): Promise<void> {
    if (this.state.active ? !!commit : !gitSha(commit)) throw new Error(this.state.active ? '이미 활성 버전이 있습니다. --bootstrap과 --commit을 빼세요' : 'git-preview로 SHA를 확인하고 --bootstrap --commit <전체 SHA>로 초기화하세요');
    try {
      if (this.state.attempt) {
        const a = this.state.attempt;
        await this.restore(a);
        this.failure(a.sha, '이전 Git 적용이 중단되었습니다. 검증한 백업을 복원했습니다.', !!this.state.active);
      } else await this.exclusiveData(() => { privateDir(join(this.root, 'data')); });
      cleanGitCache(this.root);
      for (const ent of readdirSync(join(this.root, 'releases'), { withFileTypes: true })) if (ent.isDirectory() && /^\.git-stage-[a-f0-9]{32}$/.test(ent.name))
        rmSync(join(this.root, 'releases', ent.name), { recursive: true });
      durable(sessionFile(this.root), this.session);
      if (this.state.active) await this.runActive();
      else {
        const preview = this.state.preview;
        if (!preview || preview.sha !== commit) throw new Error('git-preview로 초기에 적용할 브랜치와 SHA를 먼저 확인하세요');
        const c = await this.check();
        if (!c.latest || !sameTip(preview, c.latest)) throw new Error(c.error ?? '관리자가 확인한 초기 브랜치 또는 SHA와 현재 원격이 다릅니다');
        await this.replace({ tip: c.latest, approved: true }, null);
      }
      this.nextCheck = this.state.check ? Math.min(Date.now() + this.state.interval * 60_000, this.state.check.at + this.state.interval * 60_000) : 0;
      while (!this.stopping) {
        await wait(500);
        if (this.stopping || this.busy) continue;
        if (this.child?.ended) {
          await wait(2000);
          if (!this.stopping) await this.runActive();
          continue;
        }
        if (this.state.mode !== 'manual' && Date.now() >= this.nextCheck) {
          await this.poll(true);
          continue;
        }
        if (this.pending) {
          if (Date.now() < this.nextApply) continue;
          this.nextApply = Date.now() + 5000;
          await this.replace(this.pending, this.child);
        }
      }
    } finally {
      this.stop();
      await this.background;
      if (this.child) await this.child.terminate();
      rmSync(sessionFile(this.root), { force: true });
      rmSync(approvalFile(this.root), { force: true });
      rmSync(this.cache, { recursive: true, force: true });
    }
  }
}

export async function superviseGit(path: string, port: number, commit?: string, serviceFile?: string): Promise<void> {
  const { root, config } = configAt(path);
  if (!portOK(port) || config.guard === port || config.lease === port) throw new Error('데몬 포트가 올바르지 않거나 관리형 잠금과 충돌합니다');
  const lock = await guard(config);
  try {
    const supervisor = new GitSupervisor(root, config.lease, port, serviceFile), stop = (): void => supervisor.stop();
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
    for (const signal of signals) process.on(signal, stop);
    try { await supervisor.run(commit); }
    finally { for (const signal of signals) process.off(signal, stop); }
  } finally { await unlockPort(lock); }
}
