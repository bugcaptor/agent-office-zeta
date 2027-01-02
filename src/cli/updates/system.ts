import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { childEnv, kill, launch, which } from '../process.ts';

export interface RunOptions { timeout: number; env?: Record<string, string>; path?: string }
export interface RunResult { code: number | null; out: string; err?: string; timedOut: boolean }

/** 이 기기에서 읽고 실행하는 길. 시험에서는 다른 운영체제와 설치를 흉내 낸 것으로 바꾼다. */
export interface System {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  env: NodeJS.ProcessEnv;
  which(name: string): string | null;
  real(path: string): string | null;
  exists(path: string): boolean;
  text(path: string): string | null;
  /** 관리자 권한 없이 내가 바꿀 수 있는 내 파일인지 */
  owned(path: string): boolean;
  run(file: string, args: string[], opts: RunOptions): Promise<RunResult>;
  get(url: string): Promise<string>;
}

const MAX = 2 * 1024 * 1024, NETWORK = 10_000;
const KEEP_CODEX = new Set(['CODEX_HOME', 'CODEX_INSTALL_DIR', 'CODEX_CA_CERTIFICATE', 'CODEX_INSTALLER_USE_RELEASES_OPENAI_COM']);

/** 데몬을 띄운 곳의 환경이 설치 대상이나 권한을 바꾸지 못하게 한다. */
export function updateEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = childEnv(extra);
  for (const key of Object.keys(env)) {
    if (key in extra) continue;
    if ((key.startsWith('CODEX_') && !KEEP_CODEX.has(key)) || ['SUDO_ASKPASS', 'PI_SELF_UPDATE_COMMAND', 'PI_MANAGED_INSTALL_ROOT'].includes(key)) delete env[key];
  }
  return env;
}

const quiet = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };

export function thisSystem(): System {
  return {
    platform: process.platform, arch: process.arch, home: homedir(), env: process.env, which,
    real: (path) => quiet(() => realpathSync.native(path)),
    exists: existsSync,
    text: (path) => quiet(() => { const s = readFileSync(path, 'utf8'); return s.length > MAX ? null : s.replace(/^\uFEFF/, ''); }),
    owned: (path) => quiet(() => { accessSync(path, constants.W_OK); return !process.getuid || statSync(path).uid === process.getuid(); }) ?? false,
    run: (file, args, { timeout, env, path }) => new Promise((resolve, reject) => {
      const full = updateEnv(env);
      if (path) full.PATH = path + (process.platform === 'win32' ? ';' : ':') + full.PATH;
      const child = launch(file, args, homedir(), full);
      let out = '', err = '', timedOut = false, hard: NodeJS.Timeout | undefined, give: NodeJS.Timeout | undefined;
      const done = (code: number | null): void => { clearTimeout(soft); clearTimeout(hard); clearTimeout(give); resolve({ code, out, err, timedOut }); };
      const soft = setTimeout(() => {
        timedOut = true;
        kill(child);
        hard = setTimeout(() => kill(child, true), 5_000);
        give = setTimeout(() => done(null), 8_000); // 떨어져 나간 자식이 출력을 쥐고 있어도 끝낸다
      }, timeout);
      child.stdout!.setEncoding('utf8').on('data', (d: string) => { if (out.length < MAX) out += d; });
      child.stderr!.setEncoding('utf8').on('data', (d: string) => { if (err.length < MAX) err += d; });
      child.on('error', (e) => { clearTimeout(soft); reject(e); });
      child.on('close', done);
      child.stdin!.on('error', () => {});
      child.stdin!.end();
    }),
    get: async (url) => {
      const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(NETWORK) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > MAX) throw new Error('응답이 너무 큽니다');
      return text;
    },
  };
}
