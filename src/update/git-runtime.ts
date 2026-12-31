import { fork, type ChildProcess } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GitTip } from './daemon.ts';
import { owned } from './platform.ts';

export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const portOK = (p: number): boolean => Number.isInteger(p) && p > 1023 && p < 65536;
export function gitSupported(): void {
  if (!['darwin', 'linux'].includes(process.platform) || !process.getuid?.()) throw new Error('Git 관리형 업데이트는 macOS·Linux 일반 사용자만 지원합니다');
}
export function privateDir(dir: string): void {
  const s = lstatSync(dir);
  if (!s.isDirectory() || !owned(s, 0o077)) throw new Error('Git 관리형 디렉터리는 현재 사용자 소유의 비공개 경로여야 합니다');
}
export function lockPort(port: number): Promise<Server> {
  const server = createServer((s) => s.destroy());
  return new Promise((ok, no) => server.once('error', no).listen({ host: '127.0.0.1', port, exclusive: true }, () => ok(server)));
}
export const unlockPort = (server: Server): Promise<void> => new Promise((ok, no) => server.close((e) => e ? no(e) : ok()));

const LEASE_GUARD = Symbol.for('aoz.git-updater.loader-guard');
const guards = globalThis as typeof globalThis & { [LEASE_GUARD]?: () => void };
const LOADER = fileURLToPath(new URL('./git-daemon-entry.ts', import.meta.url));

/** The fixed supervisor's loader locks before importing any candidate code. */
export async function holdDaemonLease(port: number): Promise<void> {
  if (!portOK(port) || !process.connected) throw new Error('Git 관리형 데몬의 감독 연결이 없습니다');
  // Cover the interval before DaemonUpdates installs its graceful disconnect handler.
  let lease: Server | undefined;
  const disconnected = (): never => process.exit(1);
  process.once('disconnect', disconnected);
  try {
    lease = await lockPort(port);
    if (!process.connected) throw new Error('감독 연결이 끊겼습니다');
    lease.unref(); // the OS releases it only when this process exits
    guards[LEASE_GUARD] = () => { process.off('disconnect', disconnected); };
  } catch (e) {
    process.off('disconnect', disconnected);
    if (lease) await unlockPort(lease);
    throw e;
  }
}

/** Let the candidate take over graceful IPC disconnect handling, not the lease itself. */
export function gitDaemonHandoff(): () => void {
  if (!guards[LEASE_GUARD]) throw new Error('Git 데몬에 검증된 감독 로더가 없습니다');
  return () => { guards[LEASE_GUARD]?.(); delete guards[LEASE_GUARD]; };
}

export class GitDaemonProcess {
  private readonly child: ChildProcess;
  private readonly port: number;
  private ready: GitTip | null = null;
  private sequence = 0;
  private replies = new Map<number, (blocker: string | null) => void>();
  ended = false;
  exit: Promise<boolean>;
  onRequest: (n: number, body: unknown) => void = () => {};

  constructor(dir: string, home: string, port: number, lease: number, tip: GitTip) {
    this.port = port;
    const env: NodeJS.ProcessEnv = { ...process.env, AOZ_HOME: home, AOZ_UPDATE_CHILD: '1', AOZ_UPDATE_GIT_SHA: tip.sha, AOZ_UPDATE_LEASE_PORT: String(lease) };
    delete env.NODE_OPTIONS;
    const child = this.child = fork(LOADER, [join(dir, 'bin', 'aoz.mjs'), 'serve', '--port', String(port)],
      { cwd: dir, env, execArgv: [], detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    this.exit = new Promise((ok) => {
      const end = (clean: boolean): void => { this.ended = true; ok(clean); };
      child.once('exit', (code) => end(code === 0));
      child.once('error', () => { if (!child.pid) end(false); });
    });
    child.on('message', (m: any) => {
      if (m?.t === 'ready') this.ready = { version: m.version, sha: m.sha };
      if (m?.t === 'idle' || m?.t === 'drain') this.replies.get(m.n)?.(m.blocker ?? null);
      if (m?.t === 'request' && Number.isSafeInteger(m.n) && !this.ended) this.onRequest(m.n, m.request);
    });
  }
  send(value: object): void { if (this.child.connected) this.child.send(value, () => {}); }
  async ask(type: 'idle' | 'drain'): Promise<string | null> {
    const n = ++this.sequence;
    try {
      const reply = new Promise<string | null>((ok) => this.replies.set(n, ok));
      this.send({ t: type, n });
      return await Promise.race([reply, this.exit.then(() => '데몬 연결이 끊겼습니다.'), wait(3000).then(() => '데몬이 응답하지 않습니다.')]);
    } finally { this.replies.delete(n); }
  }
  async health(tip: GitTip, stopping: () => boolean): Promise<void> {
    const end = Date.now() + 25_000;
    while (!stopping() && !this.ended && Date.now() < end) {
      if (this.ready) {
        if (this.ready.version !== tip.version || this.ready.sha !== tip.sha) throw new Error('기동한 데몬의 버전 또는 커밋이 예상과 다릅니다');
        const res: any = await fetch(`http://127.0.0.1:${this.port}/api/update/health`, { signal: AbortSignal.timeout(500), redirect: 'error' })
          .then((r) => r.ok ? r.json() : null).catch(() => null);
        if (res?.pid === this.child.pid && res?.version === tip.version && res?.sha === tip.sha && res?.ready === true && !this.ended) return;
      }
      await wait(150);
    }
    const code = this.child.exitCode ?? this.child.signalCode;
    throw new Error(`건강 확인 전에 데몬이 종료되었거나 시간 제한이 지났습니다${code === null ? '' : ` (${code})`}`);
  }
  async terminate(): Promise<void> {
    if (this.ended) return;
    this.send({ t: 'stop' });
    if (await Promise.race([this.exit.then(() => true), wait(3500).then(() => false)])) return;
    if (!this.ended) this.child.kill('SIGKILL');
    await this.exit;
  }
}
