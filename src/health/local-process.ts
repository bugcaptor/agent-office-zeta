import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { childEnv, searchPath } from '../cli/process.ts';
import type { CliId } from '../cli/types.ts';

const WIN = process.platform === 'win32';
// Windows drive-relative paths and UNC/device paths aren't local executable pins.
const absoluteLocal = (p: string) => isAbsolute(p) && (!WIN || /^[a-z]:[\\/]/i.test(p));
const pathKey = (p: string) => WIN ? resolve(p).toLowerCase() : resolve(p);
const equal = (a: string, b: string) => pathKey(a) === pathKey(b);
function within(root: string, path: string): boolean {
  const sub = relative(pathKey(root), pathKey(path));
  return sub !== '..' && !sub.startsWith(`..${sep}`) && !isAbsolute(sub);
}
const canonical = (p: string): string | undefined => { try { return realpathSync(p); } catch { return undefined; } };
const nativeVersionDir = () => join(homedir(), '.local', 'share', 'claude', 'versions');
const userBin = () => join(homedir(), '.local', 'bin');
function defaultBins(): string[] {
  const home = homedir();
  return [userBin(), join(home, '.bun', 'bin'), ...(WIN
    ? [process.env.APPDATA && join(process.env.APPDATA, 'npm'), process.env.SystemRoot && join(process.env.SystemRoot, 'System32')]
    : ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin', join(home, '.npm-global/bin'), join(home, '.volta/bin')])]
    .filter((p): p is string => !!p && absoluteLocal(p));
}

export type Location =
  | { state: 'found'; file: string; install?: 'claude-native' }
  | { state: 'missing' | 'untrusted' | 'not-executable' | 'unsupported-wrapper' | 'unknown' };
export interface LocalDiscoveryOptions {
  /** Trusted daemon configuration only. A pin is authoritative; never fall back from a bad pin. */
  readonly pins?: Readonly<Partial<Record<CliId, string>>>;
}
export type LocateCli = (backend: CliId) => Location | Promise<Location>;

export function createLocalLocator({ pins }: LocalDiscoveryOptions = {}): LocateCli {
  const pinned = { ...pins };
  return (backend) => {
    const pin = pinned[backend];
    const bins = defaultBins();
    // Consult the device's actual search order, but refuse the first unsafe match rather than
    // silently checking a different installation. Don't test paths relative to the daemon cwd.
    const suffixes = WIN ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').map((s) => s.toLowerCase()) : [''];
    const candidates = pin !== undefined ? [pin] : searchPath().split(delimiter).filter(absoluteLocal)
      .flatMap((dir) => suffixes.filter((s) => /^\.[a-z0-9]{1,8}$/.test(s) || !WIN).map((s) => join(dir, backend + s)));
    for (const candidate of candidates) {
      if (!absoluteLocal(candidate)) return { state: 'untrusted' };
      let st;
      try { st = statSync(candidate); } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
        return { state: 'unknown' };
      }
      if (!st.isFile()) continue;
      const file = canonical(candidate);
      if (!file || !absoluteLocal(file)) return { state: 'untrusted' };
      if (pin === undefined) {
        const dir = dirname(candidate);
        // Trust exact standard entry directories (not arbitrary PATH or subdirectories). Also
        // ensure neither a redirected directory nor a file symlink points outside known roots.
        if (!bins.some((b) => equal(dir, b))) return { state: 'untrusted' };
        const realDir = canonical(dir);
        if (!realDir || !(equal(realDir, dir) || (!WIN && equal(dir, '/bin') && equal(realDir, '/usr/bin'))))
          return { state: 'untrusted' };
        const targets = WIN ? bins : [...bins, '/usr/local/lib/node_modules', '/usr/lib/node_modules',
          '/opt/homebrew/Cellar', '/opt/homebrew/lib/node_modules', join(homedir(), '.npm-global/lib/node_modules'), nativeVersionDir()];
        if (!targets.some((root) => within(root, file))) return { state: 'untrusted' };
      }
      if (WIN && [candidate, file].some((p) => extname(p).toLowerCase() !== '.exe')) return { state: 'unsupported-wrapper' };
      try { if (!WIN) accessSync(file, constants.X_OK); } catch { return { state: 'not-executable' }; }
      // Official POSIX native layout only. A name, --version, a PATH search or a Windows .exe
      // alone cannot tell whether the CLI belongs to a package manager. No guessed update route.
      const install = !WIN && backend === 'claude' && equal(candidate, join(userBin(), 'claude')) &&
        equal(dirname(file), nativeVersionDir()) && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(relative(dirname(file), file))
        ? 'claude-native' as const : undefined;
      return { state: 'found', file, ...(install && { install }) };
    }
    return { state: 'missing' };
  };
}

export type ProbeRun =
  | { state: 'exited'; code: number | null; stdout: string; stderr: string }
  | { state: 'timeout' | 'output-limit' | 'launch-failed' | 'temporary-failure' };
export interface ProbeCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly purpose: 'version' | 'auth' | 'update';
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}
/** Internal boundary. Implementations must not persist or forward raw stdout, stderr or errors. */
export type ProbeExecutor = (command: ProbeCommand) => Promise<ProbeRun>;

function quietEnv(update: boolean): NodeJS.ProcessEnv {
  // Preserve the device profile for the CLI's own status command, but strip runtime injection
  // and untrusted helper lookup. No credential variables are read or included in reports.
  const env = childEnv();
  for (const key of Object.keys(env)) {
    if (/^(?:PATH|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|LD_.*|DYLD_.*)$/i.test(key)) delete env[key];
  }
  env.PATH = defaultBins().filter((p) => {
    const real = canonical(p);
    return real && (equal(real, p) || (!WIN && equal(p, '/bin') && equal(real, '/usr/bin')));
  }).join(delimiter);
  if (!update) {
    env.DISABLE_AUTOUPDATER = '1';
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  }
  return { ...env, CI: '1', NO_COLOR: '1', TERM: 'dumb' };
}

async function stop(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (!WIN) {
    // The process group can still exist even after its leader exited (inherited pipes).
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    return;
  }
  const root = process.env.SystemRoot;
  // Don't locate a cleanup binary through PATH, a project directory or ComSpec.
  if (root && absoluteLocal(root)) {
    const killer = join(root, 'System32', 'taskkill.exe');
    const actual = canonical(killer);
    if (actual && equal(actual, killer)) {
      const killed = await new Promise<boolean>((done) => {
        try {
          const command = spawn(killer, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          const wait = setTimeout(() => {
            try { command.kill(); } catch { /* already gone */ }
            command.unref();
            done(false);
          }, 2_000);
          command.once('error', () => { clearTimeout(wait); done(false); });
          command.once('exit', (code) => { clearTimeout(wait); done(code === 0); });
        } catch { done(false); }
      });
      if (killed) return;
    }
  }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

function capture(command: ProbeCommand, cwd: string): Promise<ProbeRun> {
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = spawn(command.file, command.args, { cwd, env: quietEnv(command.purpose === 'update'),
        stdio: ['ignore', 'pipe', 'pipe'], shell: false, detached: !WIN, windowsHide: true });
    } catch { done({ state: 'launch-failed' }); return; }
    let ending = false, bytes = 0;
    const out: Buffer[] = [], err: Buffer[] = [];
    const finish = async (result: ProbeRun, terminate = false) => {
      if (ending) return;
      ending = true;
      clearTimeout(timer);
      if (terminate) {
        out.length = err.length = 0;
        await stop(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
      done(result);
    };
    const timer = setTimeout(() => void finish({ state: 'timeout' }, true), command.timeoutMs);
    const collect = (dest: Buffer[]) => (chunk: Buffer) => {
      if (ending) return;
      bytes += chunk.length;
      if (bytes > command.maxOutputBytes) void finish({ state: 'output-limit' }, true);
      else dest.push(chunk);
    };
    child.stdout!.on('data', collect(out)).on('error', () => void finish({ state: 'temporary-failure' }, true));
    child.stderr!.on('data', collect(err)).on('error', () => void finish({ state: 'temporary-failure' }, true));
    child.once('error', (error: NodeJS.ErrnoException) => void finish({
      state: ['EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ETXTBSY'].includes(error.code ?? '') ? 'temporary-failure' : 'launch-failed',
    }, true));
    child.once('close', (code) => {
      if (!ending) void finish({ state: 'exited', code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
    });
  });
}

export const executeLocalProbe: ProbeExecutor = async (command) => {
  if (!absoluteLocal(command.file) || (WIN && extname(command.file).toLowerCase() !== '.exe')) return { state: 'launch-failed' };
  let cwd: string | undefined;
  try {
    if (!equal(realpathSync(command.file), command.file)) return { state: 'launch-failed' };
    cwd = mkdtempSync(join(realpathSync(tmpdir()), 'aoz-cli-health-'));
    return await capture(command, cwd);
  } catch {
    return { state: 'launch-failed' };
  } finally {
    if (cwd) try { rmSync(cwd, { recursive: true, force: true }); } catch { /* no user data */ }
  }
};
