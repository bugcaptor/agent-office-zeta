import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import type { Readable } from 'node:stream';

const WINDOWS = process.platform === 'win32';

/** launchd나 systemd로 뜨면 PATH가 짧으므로 흔한 설치 위치를 덧붙인다. */
export function searchPath(): string {
  const home = homedir();
  const extra = WINDOWS
    ? [join(process.env.APPDATA ?? '', 'npm'), join(home, '.local', 'bin'), join(home, '.bun', 'bin'), 'C:\\Program Files\\Tailscale']
    : [join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global/bin'), join(home, '.bun/bin'), join(home, '.volta/bin'),
       '/Applications/Tailscale.app/Contents/MacOS'];
  const have = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  return [...have, ...extra.filter((p) => !have.includes(p))].join(delimiter);
}

export function which(name: string): string | null {
  const exts = WINDOWS ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of searchPath().split(delimiter)) {
    for (const ext of exts) {
      const file = join(dir, name + ext.toLowerCase());
      try {
        if (!statSync(file).isFile()) continue;
        if (!WINDOWS) accessSync(file, constants.X_OK);
        return file;
      } catch { /* 다음 후보 */ }
    }
  }
  return null;
}

/** 다른 에이전트 세션 안에서 데몬을 띄웠을 때 그 세션의 표시가 자식에게 새지 않게 한다. */
export function childEnv(extra: Record<string, string> = {}, worktree = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: searchPath(), ...extra };
  for (const key of Object.keys(env)) {
    if (key === 'CLAUDECODE' || key === 'AI_AGENT' || (key.startsWith('CLAUDE_CODE_') && !(key in extra) && !KEEP.has(key))) delete env[key];
    // A daemon started from `git` must not accidentally point a worker's Git at the original tree.
    if (worktree && GIT_REDIRECT.test(key)) delete env[key];
  }
  return env;
}
const GIT_REDIRECT = /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|QUARANTINE_PATH|PREFIX|NAMESPACE|SHALLOW_FILE|GRAFT_FILE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i;
export const inheritedGitRedirect = (): boolean => Object.keys(process.env).some((key) => GIT_REDIRECT.test(key) || /^GIT_(?:CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/i.test(key));
const KEEP = new Set(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_GIT_BASH_PATH']);

const META = /([()\][%!^"`<>&|;, *?])/g;
/** cmd.exe를 거쳐야 하는 .cmd/.bat의 인자 하나. cross-spawn과 같은 규칙이다. */
export function cmdArg(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(META, '^$1').replace(META, '^$1');
}

export const usesCmdLauncher = (file: string): boolean => WINDOWS && ['.cmd', '.bat'].includes(extname(file).toLowerCase());

export function launch(file: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv): ChildProcess {
  const stdio: ['pipe', 'pipe', 'pipe'] = ['pipe', 'pipe', 'pipe'];
  if (usesCmdLauncher(file)) {
    const line = [file.replace(META, '^$1'), ...args.map(cmdArg)].join(' ');
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd, env, stdio, windowsVerbatimArguments: true, windowsHide: true });
  }
  // POSIX에서는 프로세스 그룹을 만들어 CLI가 띄운 도구까지 함께 멈춘다.
  return spawn(file, args, { cwd, env, stdio, detached: !WINDOWS, windowsHide: true });
}

export function kill(child: ChildProcess, force = false): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (WINDOWS) { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill()); return; }
  try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { child.kill(force ? 'SIGKILL' : 'SIGTERM'); }
}

/** 짧은 조회 명령. 시간 안에 끝나지 않으면 멈추고 실패로 본다. */
export function capture(name: string, args: string[], opts: { timeout?: number; stdin?: string; cwd?: string } = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const file = which(name);
    if (!file) return reject(new Error(`${name}을(를) 찾을 수 없습니다`));
    const child = launch(file, args, opts.cwd, childEnv());
    let out = '', err = '';
    const timer = setTimeout(() => { kill(child, true); reject(new Error(`${name} 응답 시간 초과`)); }, opts.timeout ?? 20_000);
    child.stdout!.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr!.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.stdin!.on('error', () => {});
    child.stdin!.end(opts.stdin ?? '');
  });
}

/**
 * 출력을 줄마다 넘긴다. JSON 문자열에는 U+2028 같은 줄 구분 문자가 그대로 들어갈 수 있는데
 * node의 readline은 거기서도 줄을 나눠 JSON을 깨뜨리므로 \n으로만 나눈다.
 */
export function eachLine(stream: Readable, on: (line: string) => void): Promise<void> {
  let rest: string[] = [];
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    const parts = chunk.split('\n');
    if (parts.length > 1) { on(rest.join('') + parts[0]); rest = []; for (const line of parts.slice(1, -1)) on(line); }
    rest.push(parts.at(-1)!);
  });
  return new Promise((done) => stream.once('close', () => { const last = rest.join(''); rest = []; if (last) on(last); done(); }));
}
