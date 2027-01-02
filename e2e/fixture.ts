import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';

export const root = resolve(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const system = process.env.SystemRoot ?? 'C:\\Windows';
const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export async function eventually<T>(check: () => T | Promise<T>, label: string, ms = 12_000): Promise<NonNullable<T>> {
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end;) {
    try { const value = await check(); if (value) return value; } catch (e) { last = e; }
    await sleep(40);
  }
  throw new Error(`시간 초과: ${label}${last ? ` (${last})` : ''}`);
}

export async function stopProcess(child: ChildProcess, exited: Promise<unknown>): Promise<void> {
  const kill = setTimeout(() => child.kill('SIGKILL'), 4_000);
  try { child.kill(); await exited; } finally { clearTimeout(kill); }
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
  const address = server.address();
  await new Promise<void>((ok, no) => server.close((err) => err ? no(err) : ok()));
  assert(address && typeof address !== 'string');
  return address.port;
}

export function fixture(t: TestContext, instrumentGit = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-e2e-')));
  const cleanups: (() => Promise<void>)[] = [];
  t.after(async () => {
    try { await Promise.all(cleanups.map((cleanup) => cleanup())); }
    finally { rmSync(home, { recursive: true, force: true, maxRetries: 10 }); }
  });
  const bin = join(home, 'bin'), gates = join(home, 'gates');
  mkdirSync(bin); mkdirSync(gates);
  const git = execFileSync(windows ? 'where.exe' : 'which', ['git'], { encoding: 'utf8', timeout: 3000 }).trim().split(/\r?\n/)[0];
  assert.ok(git, 'E2E 실행에는 Git이 필요합니다.');
  const env: NodeJS.ProcessEnv = {
    PATH: [bin, ...(windows ? [dirname(git), join(system, 'System32'), system] : ['/usr/bin', '/bin'])].join(delimiter),
    HOME: home, TMPDIR: home, LANG: 'C.UTF-8', AOZ_FIXTURE_GATES: gates, AOZ_FIXTURE_GIT: git,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'no-git-config'), GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'AOZ Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'AOZ Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    OPENROUTER_BASE_URL: 'http://127.0.0.1:1',
    ...(windows ? { SystemRoot: system, ComSpec: process.env.ComSpec ?? join(system, 'System32', 'cmd.exe'), PATHEXT: '.EXE;.CMD',
      USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), TEMP: home, TMP: home } : {}),
  };
  const shim = (name: string, script?: string) => {
    if (windows) writeFileSync(join(bin, `${name}.cmd`), script ? `@"${process.execPath}" "${script}" %*\r\n` : '@exit /b 1\r\n');
    else writeFileSync(join(bin, name), `#!/bin/sh\n${script ? `exec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"` : 'exit 1'}\n`, { mode: 0o700 });
  };
  shim('claude', join(import.meta.dirname, 'fixture-claude.cjs'));
  // The daemon also searches conventional install directories, so shadow real CLIs explicitly.
  for (const name of ['codex', 'pi', 'agy', 'tailscale', 'gh']) shim(name);
  const gitWatch = instrumentGit && !windows;
  if (!windows) {
    const observe = gitWatch ? `last=\nfor arg do\n  if [ "$last:$arg" = worktree:add ]; then exec ${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dirname, 'fixture-git.cjs'))} "$@"; fi\n  last=$arg\ndone\n` : '';
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=\n${observe}exec "$AOZ_FIXTURE_GIT" "$@"\n`, { mode: 0o700 });
  }

  async function daemon(name: string, provider?: { url: string; key: string }) {
    if (provider) assert.equal(new URL(provider.url).hostname, '127.0.0.1', '모델 대역은 루프백에서만 실행한다');
    const data = join(home, name), port = await freePort(), origin = `http://127.0.0.1:${port}`;
    let proc: ChildProcess | undefined, exited: Promise<unknown> = Promise.resolve(), log = '';
    const stop = async () => { if (proc) await stopProcess(proc, exited); };
    cleanups.push(stop);
    const request = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${origin}/api${path}`, {
      method, headers: { 'x-aoz': '1', 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const api = async <T = any>(method: string, path: string, body?: unknown, expected = 200, headers?: Record<string, string>): Promise<T> => {
      const response = await request(method, path, body, headers), text = await response.text();
      assert.equal(response.status, expected, `${method} ${path}: ${text}`);
      return JSON.parse(text) as T;
    };
    const start = async () => {
      log = '';
      const child = proc = spawn(process.execPath, [join(root, 'bin/aoz.mjs'), 'serve', '--port', String(port)], { windowsHide: true,
        env: { ...env, AOZ_HOME: data, ...(provider && { OPENROUTER_BASE_URL: provider.url, OPENROUTER_API_KEY: provider.key }) }, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => { log = (log + chunk).slice(-6000); });
      exited = new Promise((ok) => { child.once('close', ok); child.once('error', (error) => { log += String(error); ok(null); }); });
      try {
        return await eventually(async () => {
          const state = await api('GET', '/state');
          return state.pid === child.pid && state;
        }, `${name} 데몬 기동`);
      } catch (e) { throw new Error(`${e}\n${log}`); }
    };
    await start();
    const signal = (name: NodeJS.Signals) => { proc!.kill(name); return name === 'SIGKILL' ? exited : undefined; };
    return { origin, data, api, request, start, stop, signal, log: () => log };
  }

  return { home, bin, env, gates, daemon, gitWatch, shim,
    git: (cwd: string, ...args: string[]) => execFileSync(git, args, { cwd, env, encoding: 'utf8', timeout: 5000 }).trim(),
    release: (gate: string) => writeFileSync(join(gates, `${gate}.release`), ''),
  };
}

export type Daemon = Awaited<ReturnType<ReturnType<typeof fixture>['daemon']>>;

/** 정해 준 정보와 답을 보내는 기기를 페어링한다. 돌려준 연결로 이벤트를 보내거나 끊을 수 있다. */
export async function pretend(t: TestContext, hub: Daemon, id: string, more: object, answer: (m: any) => object | null): Promise<WebSocket> {
  const info = { id, name: id, platform: 'linux', version: '0', backends: [], folders: [], ...more }, { code } = await hub.api('POST', '/pair-code');
  const { token } = await (await fetch(`${hub.origin}/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aoz': '1' }, body: JSON.stringify({ code, info }) })).json() as { token: string };
  const ws = new WebSocket(`${hub.origin.replace('http', 'ws')}/device`, { headers: { authorization: `Bearer ${token}`, 'x-aoz-device': id } });
  t.after(() => ws.terminate());
  await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
  ws.on('message', (data) => { const m = JSON.parse(String(data)), a = m.t === 'call' ? answer(m) : null; if (a) ws.send(JSON.stringify({ t: 'result', n: m.n, ...a })); });
  ws.send(JSON.stringify({ t: 'info', info }));
  return ws;
}

export async function project(hub: Daemon, target: string, path: string, name: string, access = 'work') {
  const { id: folder } = await hub.api('POST', `/devices/${target}/call`, { method: 'folders.add', params: { path, access } });
  const { id } = await hub.api('POST', '/projects', { name, backend: 'claude', folders: [{ device_id: target, folder_id: folder, label: 'repo' }] });
  return { id: id as string, folder: folder as string };
}
