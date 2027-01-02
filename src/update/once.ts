import { spawn, type ChildProcess } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import type { Server } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { errorText, HttpError, log } from '../util.ts';
import { assertStoppedData, restoreData, snapshotData } from './backup.ts';
import { gitSha } from './daemon.ts';
import { stageGitRelease, verifiedGitRelease, type GitRelease } from './git-release.ts';
import { GitRepository, resolveGitSource, type GitCandidate, type GitSource } from './git.ts';
import { lockPort, owned, patient, portOK, privateDir, removeTree, unlockPort, wait, WINDOWS, windowsPrivate } from './platform.ts';
import { bounded, compare, durable, stable } from './release.ts';
import { apart, closeData, LINUX, managerEnv, revive, serviceCgroup, unitOf, updateProblem } from './systemd.ts';

export const ONCE_MARKER = '.aoz-once-v1';

interface Config { format: 1; data: string; entry: string; port: number; guard: number; lease: number; source: GitSource; serviceFile?: string }
interface Attempt { id: string; phase: 'preparing' | 'draining' | 'trial' | 'rollback'; target: GitRelease | null; sha: string | null; oldPid: number | null }
interface Result { id: string; sha: string | null; phase: 'updated' | 'rolled-back' | 'error'; detail: string }
interface State { active: GitRelease | null; anchor: GitCandidate | null; attempt: Attempt | null; result: Result | null }
export interface OnceView { currentSha: string | null; id: string | null; targetSha: string | null; phase: 'ready' | Attempt['phase'] | Result['phase']; detail: string | null }
export interface OnceBoot { root: string; config: Config; release: GitRelease; trial: string | null; attach: () => void }
export const BOOT = Symbol.for('aoz.once.loader');
export const onceBoot = (): OnceBoot | undefined => (globalThis as Record<symbol, OnceBoot>)[BOOT];
const nonce = (): string => randomUUID().replaceAll('-', '');
const idOK = (v: unknown): boolean => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
const pidOK = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 1 && v < 0x8000_0000;
const read = <T>(file: string): T => JSON.parse(patient(() => bounded(file, 32 * 1024)).toString('utf8'));
const journal = (root: string): string => join(root, 'state.json');
const work = (root: string, id: string): string => join(root, 'work', id);
const backup = (root: string, id: string): string => join(root, 'backups', id);
const sameTip = (a: GitCandidate, b: GitCandidate): boolean => a.sha === b.sha && a.branch === b.branch && a.version === b.version;
const tipOK = (tip: GitCandidate | null): boolean => tip === null || (gitSha(tip?.sha) && stable(tip.version) && typeof tip.branch === 'string');
const releaseOK = (v: GitRelease | null): boolean => v === null || (!!v?.tip && tipOK(v.tip) && v.artifact?.version === v.tip.version && /^[a-f0-9]{64}$/.test(v.artifact.sha256));
const within = (a: string, b: string): boolean => { const r = relative(a, b); return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r)); };
const supported = (): void => {
  if (!WINDOWS && (!['darwin', 'linux'].includes(process.platform) || !process.getuid?.())) throw new Error('업데이트는 macOS·Linux의 일반 사용자와 Windows에서만 지원합니다');
};

export function installation(path: string): { root: string; config: Config } {
  supported();
  const root = realpathSync(resolve(path));
  privateDir(root);
  for (const name of ['backups', 'releases', 'work']) privateDir(join(root, name));
  const config = read<Config>(join(root, 'install.json'));
  if (config?.format !== 1 || new Set([config.port, config.guard, config.lease]).size !== 3 || ![config.port, config.guard, config.lease].every(portOK) ||
    typeof config.data !== 'string' || resolve(config.data) !== config.data || within(root, config.data) || within(config.data, root) ||
    typeof config.entry !== 'string' || resolve(config.entry) !== config.entry || typeof config.source?.source !== 'string' ||
    typeof config.source.remote !== 'string' || typeof config.source.branch !== 'string') throw new Error('일회성 업데이트 설치 설정이 올바르지 않습니다');
  return { root, config };
}
export function onceState(root: string): State {
  const s = read<State>(journal(root)), a = s?.attempt;
  if (!s || !releaseOK(s.active) || !tipOK(s.anchor) || (s.active && !s.anchor) || (a !== null && (!a || !idOK(a.id) || !['preparing', 'draining', 'trial', 'rollback'].includes(a.phase) || !releaseOK(a.target) ||
    (a.sha !== null && !gitSha(a.sha)) || (a.oldPid !== null && !pidOK(a.oldPid)) || (a.target && a.sha !== a.target.tip.sha) ||
    ((a.phase === 'trial' || a.phase === 'rollback') && !a.target)))) throw new Error('일회성 업데이트 상태를 검증하지 못했습니다');
  return s;
}
export function onceView(s: State): OnceView {
  return { currentSha: s.active?.tip.sha ?? null, id: s.attempt?.id ?? s.result?.id ?? null, targetSha: s.attempt ? s.attempt.sha : s.result?.sha ?? null,
    phase: s.attempt?.phase ?? s.result?.phase ?? 'ready', detail: s.attempt ? (s.attempt.phase === 'preparing' ? '신규 배정을 보류하고 대상 커밋을 검증합니다.' :
      s.attempt.phase === 'draining' ? '실행 중인 일과 요청의 정상 종료를 기다립니다.' : s.attempt.phase === 'trial' ? '백업 후 새 데몬의 건강을 확인합니다.' : s.result?.detail ?? '데이터와 이전 실행본을 복구합니다.') : s.result?.detail ?? null };
}
export function onceInfo(path: string): OnceView { return onceView(onceState(installation(path).root)); }
const save = (root: string, state: State): void => durable(journal(root), state);
function dataOK(config: Config, root?: string): void {
  const parent = lstatSync(dirname(config.data)), data = lstatSync(config.data);
  if (realpathSync(config.data) !== config.data || !parent.isDirectory() || !data.isDirectory() || [parent, data].some((s) => !owned(s, 0o022)))
    throw new Error('데이터 폴더와 그 위 폴더는 현재 사용자 소유이고 다른 계정이 쓸 수 없어야 합니다');
  windowsPrivate([dirname(config.data), config.data, ...(root ? [root] : [])]);
}
const guard = (c: Config): Promise<Server> => lockPort(c.guard).catch(() => { throw new HttpError(409, '이미 일회성 업데이트가 실행 중이거나 잠금 포트가 사용 중입니다'); });
/** A port kept for years. Windows reserves changing blocks of its dynamic range (49152+), so stay below it there. */
async function claimPort(): Promise<Server> {
  for (let n = 0; WINDOWS && n < 50; n++) {
    const lock = await lockPort(randomInt(20_000, 45_000)).catch(() => null);
    if (lock) return lock;
  }
  return lockPort(0);
}
async function lease(c: Config): Promise<Server> {
  for (let n = 0; n < 100; n++) {
    const lock = await lockPort(c.lease).catch(() => null);
    if (lock) return lock;
    await wait(100);
  }
  throw new Error('데이터 잠금이 해제되지 않았습니다. 덮어쓰지 않습니다');
}
interface Health { pid: number; version: string; sha: string; trial: string | null; ready: boolean; held: boolean }
const health = (c: Config): Promise<Health | null> => fetch(`http://127.0.0.1:${c.port}/api/update/health`, { signal: AbortSignal.timeout(500), redirect: 'error' })
  .then((r) => r.ok ? r.json() as Promise<Health> : null).catch(() => null);
function era(root: string, a: Attempt, kind: 'started' | 'drained'): number | null {
  const file = join(work(root, a.id), `${kind}.json`);
  return existsSync(file) ? read<number>(file) : null;
}
export function markOnceDrained(boot: OnceBoot, id: string): void { durable(join(work(boot.root, id), 'drained.json'), process.pid); }

/** Whether no updater or recovery is alive. Either holds the guard for its whole life, and the system frees it when the process dies. */
const updaterGone = (config: Config): Promise<boolean> => guard(config).then(unlockPort).then(() => true, () => false);
/** Calls back once if the updater of this attempt died. It records its result before it lets go of the guard, so a journal that
 * still has the attempt after the guard came free has lost its owner. Looks twice, seconds apart; only on Linux. */
export function watchUpdater(root: string, config: Config, id: string, gone: () => void): () => void {
  let seen = 0, stopped = !LINUX;
  const look = async (): Promise<void> => {
    if (stopped) return;
    let lost = false;
    try { lost = await updaterGone(config) && onceState(root).attempt?.id === id; } catch { /* look again */ }
    if (stopped) return;
    seen = lost ? seen + 1 : 0;
    if (seen >= 2) { stopped = true; gone(); } else timer = setTimeout(look, 2000).unref();
  };
  let timer = setTimeout(look, 2000).unref();
  return () => { stopped = true; clearTimeout(timer); };
}

/** systemd ends an update along with the login session or the machine, and a headless Linux box has nobody to run once-recover.
 * False if the data could not be restored. */
async function resumeAfterCut(root: string, config: Config): Promise<boolean> {
  const { active, attempt } = onceState(root);
  if (!active || !attempt || !await updaterGone(config)) return true;
  try { await recoverOnce(root); log('중단된 업데이트를 되돌렸습니다'); return true; }
  // Someone else is recovering it right now. Look again on the next turn.
  catch (e) { if (e instanceof HttpError) return true; log('중단된 업데이트를 되돌리지 못했습니다. once-recover를 직접 실행하세요:', errorText(e)); return false; }
}

/** Stable service entry, not a polling updater. The service manager only restarts this entry.
 * Lock before importing code; never start active code over an uncommitted trial or restoration. */
export async function onceServe(path: string): Promise<void> {
  const { root, config } = installation(path);
  let failed = false;
  for (;;) {
    if (LINUX && !failed) failed = !await resumeAfterCut(root, config);
    const lock = await lockPort(config.lease).catch(() => null);
    if (!lock) { await wait(150); continue; }
    let booted = false;
    try {
      const { active, attempt } = onceState(root);
      if (!active && !attempt) throw new Error('일회성 시작 준비가 완료되지 않았습니다');
      const trial = attempt?.phase === 'trial' && !era(root, attempt, 'started') ? attempt : null;
      const release = attempt ? trial?.target : active;
      if (release) {
        dataOK(config, root);
        if (active && read<string>(join(config.data, ONCE_MARKER)) !== root) throw new Error('이 시작 경로와 데이터의 일회성 업데이트 등록이 일치하지 않습니다');
        const entry = join(verifiedGitRelease(root, release), 'bin', 'aoz.mjs');
        if (trial) durable(join(work(root, trial.id), 'started.json'), process.pid);
        // Cover asynchronous module startup before the candidate installs its own shutdown handler.
        const timer = trial && setInterval(() => {
          try { const s = onceState(root); if (s.attempt?.id === trial.id && s.attempt.phase === 'trial') return; } catch { /* stay closed */ }
          process.exit(1);
        }, 150);
        const unwatch = trial && watchUpdater(root, config, trial.id, () => process.exit(1)); // the next start rolls it back
        (globalThis as Record<symbol, OnceBoot>)[BOOT] = { root, config, release, trial: trial?.id ?? null, attach: () => { if (timer) clearInterval(timer); if (unwatch) unwatch(); } };
        process.env.AOZ_HOME = config.data;
        process.argv.splice(1, Infinity, entry, 'serve', '--port', String(config.port));
        lock.unref(); // lock belongs to this process until DB close and exit
        booted = true;
        await import(pathToFileURL(entry).href);
        return;
      }
    } finally { if (!booted) await unlockPort(lock); }
    await wait(200);
  }
}

function spawnEntry(config: Config, action: string, root: string, args: string[], detached: boolean): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...managerEnv(), AOZ_HOME: config.data };
  delete env.NODE_OPTIONS;
  delete env.AOZ_RUN;
  // From `root`: a working directory inside the data would keep Windows from replacing it.
  const run = [config.entry, 'update', action, root, ...args], [file, argv] = detached ? apart(process.execPath, run) : [process.execPath, run];
  return spawn(file, argv, { cwd: root, env, detached, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
}

/** Only the authorized local daemon starts this process. It has its own process group (on Linux its own
 * systemd scope) and no keepalive dependency on the daemon or the requesting conversation. */
export async function scheduleOnce(boot: OnceBoot, sha?: unknown): Promise<OnceView> {
  if (sha !== undefined && !gitSha(sha)) throw new HttpError(400, '대상은 Git 전체 SHA여야 합니다');
  const why = updateProblem();
  if (why) throw new HttpError(409, why);
  const child = spawnEntry(boot.config, 'once-worker', boot.root, sha ? [String(sha)] : [], true);
  return new Promise((ok, no) => {
    const fail = (): void => { child.kill(); finish(); no(new HttpError(503, '독립 업데이트 프로세스에 인계하지 못했습니다. 상태를 확인하세요')); };
    const timer = setTimeout(fail, LINUX ? 15_000 : 5000); // small Linux boards start slowly
    const finish = (): void => { clearTimeout(timer); child.off('exit', fail); if (child.connected) child.disconnect(); child.unref(); };
    child.once('error', fail);
    child.once('exit', fail);
    child.once('message', (m: any) => { finish(); if (m?.view) ok(m.view); else no(new HttpError(409, m?.error ?? '일회성 업데이트 예약 실패')); });
  });
}

function diagnostic(e: unknown): string { return errorText(e).slice(0, 400); }
function cancelled(signal?: AbortSignal): void { if (signal?.aborted) throw new Error('일회성 업데이트가 중단되었습니다'); }

// The journal is the commit point. Only an unpublished trial may restore a database.
async function undo(root: string, config: Config, why: string): Promise<void> {
  const s = onceState(root), a = s.attempt;
  if (!a) return;
  const restore = a.phase === 'trial' || a.phase === 'rollback';
  const result: Result = { id: a.id, sha: a.sha, phase: restore ? 'rolled-back' : 'error', detail: why };
  if (restore) {
    save(root, { ...s, attempt: { ...a, phase: 'rollback' }, result: { ...result, phase: 'error' } });
    let lock: Server | undefined;
    try {
      lock = await lease(config);
      if (s.active) verifiedGitRelease(root, s.active);
      const lost = restoreData(backup(root, a.id), config.data);
      save(root, { ...s, attempt: null, result: lost ? { ...result, detail: `${why} 백업한 뒤 없어진 시안 ${lost}개는 되돌리지 못했습니다.` } : result });
    } catch (e) {
      save(root, { ...s, attempt: { ...a, phase: 'rollback' }, result: { ...result, phase: 'error', detail: `${why} 복구 차단: ${diagnostic(e)}` } });
      throw e;
    } finally { if (lock) await unlockPort(lock); }
  } else save(root, { ...s, attempt: null, result });
}

export async function recoverOnce(path: string, unstarted?: string): Promise<OnceView> {
  const { root, config } = installation(path);
  // On Linux the daemon also tries the guard for a moment to see whether the updater is alive.
  let lock: Server | undefined;
  for (let n = 0; !lock; n++) lock = await guard(config).catch(async (e) => { if (!LINUX || n >= 5) throw e; await wait(100); return undefined; });
  try {
    const now = onceState(root).attempt, id = now?.id;
    // The daemon itself may only drop an attempt that has not touched the data, which it still has open.
    if (unstarted && (id !== unstarted || (now!.phase !== 'preparing' && now!.phase !== 'draining'))) return onceInfo(root);
    await undo(root, config, '중단된 일회성 업데이트를 정리했습니다.');
    if (id) removeTree(work(root, id));
    return onceInfo(root);
  } finally { await unlockPort(lock); }
}

const START_MS = WINDOWS || LINUX ? 60_000 : 25_000; // Windows looks for the installed CLIs longer; small Linux boards start slowly
/** Take the registered service down, but never under a running update. */
export async function stopOnce(root: string, config: Config, unregister: () => void): Promise<void> {
  const lock = await guard(config);
  try {
    unregister();
    const h = await health(config);
    if (h && pidOK(h.pid) && h.pid === read<{ pid: number }>(join(config.data, 'daemon.json')).pid) process.kill(h.pid);
  } finally { await unlockPort(lock); }
}

/** The service that runs the daemon being replaced, so that it can be started again after systemd gave up on it. */
let unit: string | null = null, revived = 0, looked = 0;
function keepServed(): void {
  if (!unit || revived >= 3 || Date.now() - looked < 1000) return;
  looked = Date.now();
  if (revive(unit)) revived++;
}

async function trialHealth(root: string, config: Config, a: Attempt, signal?: AbortSignal): Promise<void> {
  const end = Date.now() + START_MS;
  const target = a.target!.tip;
  do {
    cancelled(signal);
    const pid = era(root, a, 'started'), h = pid ? await health(config) : null;
    if (pidOK(pid) && h?.pid === pid && h.sha === target.sha && h.version === target.version && h.trial === a.id && h.ready && h.held) return;
    if (!pid) keepServed();
    if (pidOK(pid)) {
      const free = await lockPort(config.lease).catch(() => null);
      if (free) { await unlockPort(free); throw new Error('건강 확인 전에 시험 데몬이 종료되었습니다'); }
    }
    await wait(150);
  } while (Date.now() < end);
  throw new Error('시험 데몬 건강 확인 시간 초과 (서비스 재기동 및 로그 확인)');
}

async function prepare(root: string, config: Config, s: State, a: Attempt, signal: AbortSignal): Promise<{ target: GitRelease; git: GitRepository }> {
  const git = new GitRepository(join(work(root, a.id), 'git'), signal), tip = await git.check(config.source);
  if (a.sha && tip.sha !== a.sha) throw new Error('명시한 전체 SHA가 신뢰한 브랜치의 현재 끝과 다릅니다');
  a.sha = tip.sha;
  save(root, { ...s, attempt: a });
  const old = s.active?.tip;
  if (old && sameTip(old, tip)) throw new Error('이미 이 커밋을 실행 중입니다');
  for (const base of [old, s.anchor]) if (base && !sameTip(base, tip) && (base.branch !== tip.branch || compare(tip.version, base.version) < 0 || !await git.isAncestor(base.sha, tip.sha)))
    throw new Error('브랜치 변경·버전 하락·역행 또는 강제 푸시는 이 예약에서 적용할 수 없습니다');
  // Keep the last trusted check even on stage/trial failure.
  s.anchor = tip;
  save(root, { ...s, attempt: a });
  if (s.active) verifiedGitRelease(root, s.active); // rollback executable remains untouched
  const target = await stageGitRelease(root, git, tip);
  if (!existsSync(join(verifiedGitRelease(root, target), 'src/update/once-daemon.ts'))) throw new Error('대상 커밋에 일회성 시작 프로토콜이 없습니다');
  return { target, git };
}

async function replace(root: string, config: Config, s: State, a: Attempt, signal: AbortSignal, bootstrap: boolean): Promise<void> {
  const { target, git } = await prepare(root, config, s, a, signal);
  const recheck = async (): Promise<void> => {
    if (!sameTip(await git.check(config.source), target.tip)) throw new Error('예약한 Git 브랜치 또는 SHA가 준비 중 바뀌었습니다');
    cancelled(signal);
  };
  await recheck();
  if (!bootstrap) {
    save(root, { ...s, attempt: { ...a, phase: 'draining', target } });
    const end = Date.now() + 30 * 60_000;
    while (era(root, a, 'drained') !== a.oldPid) {
      cancelled(signal);
      if (Date.now() >= end) throw new Error('진행 중인 작업 또는 요청이 30분 안에 정상 종료하지 않았습니다');
      try { process.kill(a.oldPid!, 0); }
      catch { if (era(root, a, 'drained') !== a.oldPid) throw new Error('기존 데몬의 정상 종료를 확인하지 못했습니다'); }
      await wait(150);
    }
  }
  const lock = await lease(config), trial: Attempt = { ...a, phase: 'trial', target };
  try {
    dataOK(config);
    closeData(config.data);
    snapshotData(backup(root, a.id), config.data, config.serviceFile);
    await recheck();
    save(root, { ...s, attempt: trial }); // before any candidate can open SQLite for writing
  } finally { await unlockPort(lock); }
  const child = bootstrap ? spawnEntry(config, 'once-serve', root, [], false) : null;
  const childExit = child && new Promise<boolean>((ok) => { child.once('error', () => ok(false)); child.once('exit', (code) => ok(code === 0)); });
  let healthy = false;
  try { await trialHealth(root, config, trial, signal); healthy = true; }
  finally {
    if (child) {
      // Windows has no signal to ask with. The trial also closes when its channel does (main.ts).
      if (!WINDOWS) child.kill('SIGTERM'); else if (child.connected) child.disconnect();
      if (!await Promise.race([childExit!, wait(5000).then(() => false)])) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await childExit;
        if (healthy) throw new Error('초기 시험 데몬이 정상 종료하지 않았습니다');
      }
    }
  }
  cancelled(signal);
  const promoted: State = { active: target, anchor: target.tip, attempt: null, result: { id: a.id, sha: a.sha, phase: 'updated', detail: `AOZ ${target.tip.version}의 커밋과 시작 상태를 검증했습니다.` } };
  if (bootstrap) {
    const lock = await lease(config);
    try { durable(join(config.data, ONCE_MARKER), root); save(root, promoted); }
    finally { await unlockPort(lock); }
  } else save(root, promoted);
}

function signals(): { signal: AbortSignal; done: () => void } {
  const c = new AbortController(), stop = (): void => c.abort();
  const list = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  for (const s of list) process.on(s, stop);
  return { signal: c.signal, done: () => { for (const s of list) process.off(s, stop); } };
}
async function checkAdmitted(root: string, config: Config, signal: AbortSignal): Promise<void> {
  const s = onceState(root), result = s.result, active = s.active;
  if (!result || !active || result.phase === 'error') return;
  const end = Date.now() + START_MS;
  while (!signal.aborted && Date.now() < end) {
    const h = await health(config);
    if (h?.ready && !h.held && h.sha === active.tip.sha && h.version === active.tip.version) {
      try { if (h.pid === read<{ pid: number }>(join(config.data, 'daemon.json')).pid) return; } catch { /* restarting */ }
    }
    keepServed();
    await wait(200);
  }
  // Never restore a snapshot after a durable promotion: the new daemon may already have served work.
  save(root, { ...s, result: { ...result, detail: `${result.detail} 활성 데몬의 서비스 재개는 확인하지 못했습니다. 서비스 로그를 확인하세요.` } });
}

async function perform(root: string, config: Config, s: State, a: Attempt, bootstrap: boolean): Promise<void> {
  const stopping = signals();
  try {
    try { await replace(root, config, s, a, stopping.signal, bootstrap); }
    catch (e) {
      await undo(root, config, `일회성 업데이트 실패: ${diagnostic(e)}`);
      if (!bootstrap) await checkAdmitted(root, config, stopping.signal);
      throw e;
    }
    if (!bootstrap) await checkAdmitted(root, config, stopping.signal);
  } finally { stopping.done(); if (!onceState(root).attempt) removeTree(work(root, a.id)); }
}

export async function onceWorker(path: string, sha?: string): Promise<void> {
  if (!process.connected || (sha !== undefined && !gitSha(sha))) throw new Error('일회성 업데이트는 데몬에서 예약하세요');
  const report = (v: object): void => { if (process.connected) process.send?.(v, () => {}); };
  let lock: Server | undefined, accepted = false;
  try {
    const { root, config } = installation(path);
    if (serviceCgroup()) throw new Error('업데이트 프로세스가 데몬의 systemd 서비스를 벗어나지 못했습니다');
    lock = await guard(config);
    const s = onceState(root);
    if (!s.active || s.attempt) throw new Error('먼저 설치 상태를 확인하고 필요한 경우 once-recover를 실행하세요');
    if (sha === s.active.tip.sha) throw new Error('이미 이 커밋을 실행 중입니다');
    dataOK(config, root);
    const running = await health(config);
    if (!running?.ready || running.held || running.sha !== s.active.tip.sha || !pidOK(running.pid) || read<{ pid: number }>(join(config.data, 'daemon.json')).pid !== running.pid)
      throw new Error('가동 중인 일회성 업데이트 지원 데몬을 확인하지 못했습니다');
    if (!process.connected) throw new Error('예약 요청 데몬과 연결이 끊겼습니다');
    const a: Attempt = { id: nonce(), phase: 'preparing', target: null, sha: sha ?? null, oldPid: running.pid };
    unit = unitOf(running.pid);
    mkdirSync(work(root, a.id), { mode: 0o700 });
    save(root, { ...s, attempt: a });
    accepted = true;
    report({ view: onceView({ ...s, attempt: a }) });
    await perform(root, config, s, a, false);
  } catch (e) { if (!accepted) report({ error: diagnostic(e) }); else throw e; }
  finally { if (lock) await unlockPort(lock); }
}

/** First deployment only: administrator has stopped and disabled automatic restarts of legacy serve. */
export async function initOnce(path: string, source: string, branch: string, sha: string, dataPath: string, port: number, entry: string, serviceFile?: string): Promise<OnceView> {
  supported();
  if (!gitSha(sha) || !branch || !portOK(port)) throw new Error('고정 브랜치, 확인한 Git 전체 SHA와 서비스 포트가 필요합니다');
  const pin = await resolveGitSource(source, branch), data = realpathSync(dataPath), abs = resolve(path), fixedEntry = realpathSync(entry);
  const root = join(realpathSync(dirname(abs)), basename(abs));
  if (within(root, data) || within(data, root) || within(root, fixedEntry) || within(data, fixedEntry))
    throw new Error('고정 시작 프로그램, 기존 데이터와 업데이트 저장소는 분리해야 합니다');
  const livePort = await lockPort(port).catch(() => { throw new Error('먼저 기존 서비스를 완전히 종료하세요'); });
  let guardLock: Server | undefined, leaseLock: Server | undefined;
  try {
    guardLock = await claimPort(); leaseLock = await claimPort();
    const config: Config = { format: 1, data, entry: fixedEntry, port, guard: Number((guardLock.address() as { port: number }).port), lease: Number((leaseLock.address() as { port: number }).port), source: pin,
      ...(serviceFile ? { serviceFile: realpathSync(serviceFile) } : {}) };
    dataOK(config); assertStoppedData(config.data);
    if (existsSync(join(config.data, ONCE_MARKER))) throw new Error('이 데이터는 이미 일회성 업데이트 시작 경로에 등록되어 있습니다');
    mkdirSync(root, { mode: 0o700 });
    windowsPrivate([], [root]);
    for (const part of ['backups', 'releases', 'work']) mkdirSync(join(root, part), { mode: 0o700 });
    const s: State = { active: null, anchor: null, attempt: null, result: null };
    const a: Attempt = { id: nonce(), phase: 'preparing', target: null, sha, oldPid: null };
    mkdirSync(work(root, a.id), { mode: 0o700 });
    save(root, { ...s, attempt: a });
    durable(join(root, 'install.json'), config);
    await unlockPort(leaseLock); leaseLock = undefined;
    await unlockPort(livePort);
    await perform(root, config, s, a, true);
    return onceInfo(root);
  } finally {
    if (livePort.listening) await unlockPort(livePort);
    if (leaseLock) await unlockPort(leaseLock);
    if (guardLock) await unlockPort(guardLock);
  }
}

export function onceDataOK(data: string): void { supported(); dataOK({ data } as Config); }
export function onceSource(root: string): { source: string; remote: string; branch: string } {
  const { source, remote, branch } = installation(root).config.source;
  return { source, remote, branch };
}
/** 로컬 관리자가 새 기준을 승인했다. 지금 실행 중인 커밋을 담고 있는 브랜치로만 바꾼다. */
export async function changeOnceSource(path: string, source: string, branch: string, sha: string): Promise<void> {
  const { root, config } = installation(path), lock = await guard(config), dir = work(root, nonce());
  try {
    const s = onceState(root), pin = await resolveGitSource(source, branch);
    if (!s.active || s.attempt) throw new HttpError(409, '업데이트가 끝난 뒤에 바꾸세요');
    const git = new GitRepository(dir), tip = await git.check(pin), old = s.active.tip;
    if (tip.sha !== sha) throw new HttpError(409, '확인한 뒤에 브랜치가 바뀌었습니다. 다시 확인하세요');
    if (compare(tip.version, old.version) < 0 || (tip.sha !== old.sha && !await git.isAncestor(old.sha, tip.sha)))
      throw new HttpError(409, '이 브랜치에는 지금 실행 중인 커밋이 들어 있지 않습니다');
    durable(join(root, 'install.json'), { ...config, source: pin });
    save(root, { ...s, active: { ...s.active, tip: { ...old, branch: tip.branch } }, anchor: tip });
  } finally { removeTree(dir); await unlockPort(lock); }
}
