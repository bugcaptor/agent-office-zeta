import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeTree, WINDOWS, windowsPrivate } from '../src/update/platform.ts';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const delay = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const options = { skip: !WINDOWS && process.platform !== 'darwin', timeout: WINDOWS ? 280_000 : 170_000 };

// 실제 데몬과 등록 프로세스를 임시 홈과 로컬 Git으로 돌린다. macOS는 가짜 launchctl을, Windows는 진짜 wscript와
// 지킴이를 임시 시작프로그램 폴더로 쓴다. 진짜 로그인 서비스는 건드리지 않는다.
async function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-enroll-'))), bin = join(tmp, 'bin'), jobs = join(tmp, 'jobs'), home = join(tmp, 'data');
  const author = join(tmp, 'author'), remote = join(tmp, 'remote.git'), checkout = join(tmp, 'checkout'), hold = join(tmp, 'finish');
  windowsPrivate([], [tmp]); // Windows의 임시 폴더는 다른 계정도 쓸 수 있어 등록이 거부된다
  for (const d of [bin, jobs]) mkdirSync(d, { mode: 0o700 });
  const which = (name: string): string => execFileSync(WINDOWS ? 'where.exe' : 'which', [name], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  const system = process.env.SystemRoot ?? 'C:\\Windows', none = WINDOWS ? '/dev/null' : devNull;
  const env: NodeJS.ProcessEnv = { HOME: tmp, AOZ_HOME: home, TMPDIR: tmp, GIT_CONFIG_SYSTEM: none, GIT_CONFIG_GLOBAL: none, GIT_CONFIG_NOSYSTEM: '1',
    PATH: WINDOWS ? [bin, dirname(which('git')), join(system, 'System32')].join(delimiter) : `${bin}:/usr/bin:/bin`,
    ...(WINDOWS ? { SystemRoot: system, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, USERPROFILE: tmp, APPDATA: join(tmp, 'roaming'), LOCALAPPDATA: join(tmp, 'local'), TEMP: tmp, TMP: tmp } : {}) };
  const shim = (name: string, code: string): void => {
    if (WINDOWS) {
      const file = join(bin, 'node_modules', name, 'bin', `${name}-cli.js`); // npm이 자기 것을 두는 자리
      mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, code);
      writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${file}" %*\r\n`);
      return;
    }
    writeFileSync(join(bin, `${name}.cjs`), code);
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(bin, `${name}.cjs`))} "$@"\n`, { mode: 0o700 });
  };
  if (!WINDOWS) { symlinkSync(process.execPath, join(bin, 'node')); symlinkSync(which('git'), join(bin, 'git')); }
  if (!WINDOWS) shim('launchctl', `const fs = require('node:fs'), { spawn, execFileSync } = require('node:child_process'), J = ${JSON.stringify(jobs)};
    const [verb, , file] = process.argv.slice(2), read = (n) => { try { return fs.readFileSync(J + '/' + n, 'utf8'); } catch { return ''; } };
    const alive = (p) => { try { process.kill(Number(p), 0); return !!Number(p); } catch { return false; } };
    if (verb === 'print') { if (alive(read('pid'))) console.log('gui/job = {\\n\\tpid = ' + read('pid') + '\\n}'); else process.exit(113); }
    else if (verb === 'bootout') { if (!read('loaded')) process.exit(3); fs.rmSync(J + '/loaded'); if (alive(read('pid'))) process.kill(Number(read('pid')), 'SIGTERM'); }
    else if (verb === 'bootstrap') {
      if (read('loaded') || alive(read('pid'))) process.exit(5);
      const token = String(Math.random()); fs.writeFileSync(J + '/loaded', token);
      spawn(process.execPath, [__filename, 'keep', token, file], { detached: true, stdio: 'ignore' }).unref();
    } else if (verb === 'keep') {
      const token = process.argv[3], p = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]));
      const run = () => {
        if (read('loaded') !== token) return;
        const out = fs.openSync(p.StandardOutPath, 'a'), c = spawn(p.ProgramArguments[0], p.ProgramArguments.slice(1), { detached: true, stdio: ['ignore', out, out], env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...p.EnvironmentVariables } });
        fs.writeFileSync(J + '/pid', String(c.pid));
        c.on('exit', () => setTimeout(run, 200));
      };
      run();
    }`);
  shim('npm', `const { cpSync, existsSync, mkdirSync, readFileSync } = require('node:fs'), { join, dirname } = require('node:path');
    for (const [name, p] of Object.entries(JSON.parse(readFileSync('package-lock.json', 'utf8')).packages)) if (name && !p.dev) {
      const from = join(${JSON.stringify(REPO)}, name); if (!existsSync(from) && p.optional) continue;
      mkdirSync(dirname(name), { recursive: true }); cpSync(from, name, { recursive: true });
    }`);
  shim('claude', `const fs = require('node:fs'), a = process.argv;
    if (a.includes('--version')) { console.log('9.9.0'); process.exit(); }
    const emit = (x) => console.log(JSON.stringify(x)), key = a.includes('--resume') ? '--resume' : '--session-id';
    process.stdin.resume().on('end', () => { emit({ type: 'system', subtype: 'init', session_id: a[a.indexOf(key) + 1], model: 'claude-haiku-5-5' });
      const i = setInterval(() => { if (fs.existsSync(${JSON.stringify(hold)})) { clearInterval(i); emit({ type: 'result', subtype: 'success', result: 'fixture', usage: { input_tokens: 1, output_tokens: 1 } }); } }, 30); });`);
  for (const name of ['tailscale', 'codex', 'pi', 'agy', 'gh']) writeFileSync(join(bin, WINDOWS ? `${name}.cmd` : name), WINDOWS ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** Windows의 지킴이를 그만두게 하고 데몬을 끝낸다. 뒤에 돌아가는 등록 프로세스는 건드리지 않는다. */
  const endKept = async (): Promise<void> => {
    const pid = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-aoz': '1' }, signal: AbortSignal.timeout(5000) }).then((r) => r.json()).then((v: any) => Number(v.pid), () => 0);
    const roots = [home, ...(existsSync(`${home}-update`) ? readdirSync(`${home}-update`).map((d) => join(`${home}-update`, d, 'once')) : [])], keepers: number[] = [];
    // 업데이트 프로세스는 새 데몬이 일을 받는 것까지 보고 끝난다. 그 전에 데몬을 끝내면 오래 기다린다.
    const working = (root: string): boolean => existsSync(join(root, 'work')) && readdirSync(join(root, 'work')).length > 0;
    for (const end = Date.now() + 10_000; Date.now() < end && roots.some(working); ) await delay(50);
    for (const file of roots.map((root) => join(root, 'keeper'))) if (existsSync(file)) { keepers.push(Number(readFileSync(file, 'utf8').split(' ')[0])); rmSync(file); }
    if (pid) process.kill(pid);
    // 지킴이는 다시 켜려고 기다리던 시간이 지나야 끝난다.
    for (const end = Date.now() + 20_000; Date.now() < end && [pid, ...keepers].some((p) => p && alive(p)); ) await delay(50);
  };
  t.after(async () => {
    if (WINDOWS) { await endKept(); removeTree(tmp); return; }
    let pid = 0;
    try { pid = Number(readFileSync(join(jobs, 'pid'), 'utf8')); } catch { /* 켜지 못했다 */ }
    rmSync(join(jobs, 'loaded'), { force: true });
    await delay(300);
    try { if (pid) process.kill(pid, 'SIGTERM'); } catch { /* 이미 끝났다 */ }
    await delay(2000);
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  const publish = (msg: string, branch = 'main'): string => { git(author, 'add', '-A'); git(author, 'commit', '--allow-empty', '-m', msg); git(author, 'push', '-q', 'origin', `HEAD:${branch}`); return git(author, 'rev-parse', 'HEAD'); };
  git(tmp, 'init', '-q', '--bare', '-b', 'main', remote); git(tmp, 'init', '-q', '-b', 'main', author);
  git(author, 'config', 'user.name', 'AOZ Test'); git(author, 'config', 'user.email', 'aoz@example.invalid'); git(author, 'remote', 'add', 'origin', pathToFileURL(remote).href);
  for (const d of ['bin', 'src', 'web', 'package.json', 'package-lock.json']) cpSync(join(REPO, d), join(author, d), { recursive: true });
  const first = publish('first'), anchor = '  const device = new Device(managed), link = new HubLink(device);';
  git(tmp, 'clone', '-q', pathToFileURL(remote).href, checkout);
  symlinkSync(join(REPO, 'node_modules'), join(checkout, 'node_modules'), 'junction');

  const freePort = async (): Promise<number> => {
    const sock = createServer();
    await new Promise<void>((ok) => sock.listen(0, '127.0.0.1', ok));
    const free = Number((sock.address() as { port: number }).port);
    await new Promise<void>((ok) => sock.close(() => ok()));
    return free;
  };
  const port = await freePort();
  const api = async (method: string, path: string, body?: object, status = 200, headers = {}, at = port): Promise<any> => {
    const r = await fetch(`http://127.0.0.1:${at}/api${path}`, { method, body: body && JSON.stringify(body), headers: { 'x-aoz': '1', ...headers }, signal: AbortSignal.timeout(20_000) }), v = await r.json();
    assert.equal(r.status, status, JSON.stringify(v));
    return v;
  };
  const get = async (what: string, probe: () => any, ms = 60_000): Promise<any> => {
    let last: unknown;
    for (const end = Date.now() + ms; Date.now() < end; await delay(100)) try { const v = await probe(); if (v) return v; } catch (e) { last = e; }
    const tail = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8').slice(-3000) : '');
    throw new Error(`${what}: ${last ?? '시간 초과'}\n${tail(join(home, 'daemon.log'))}\n${tail(`${home}-update/enroll.log`)}\n${tail(`${home}-update/enroll.json`)}`);
  };
  const view = () => api('GET', '/daemon-update');
  const file = join(tmp, WINDOWS ? 'roaming/Microsoft/Windows/Start Menu/Programs/Startup/agent-office-zeta.vbs' : 'Library/LaunchAgents/dev.bugcaptor.agent-office-zeta.plist');
  /** 로그인할 때의 시작 명령 */
  const definition = (): string => readFileSync(file, WINDOWS ? 'utf16le' : 'utf8');

  execFileSync(process.execPath, [join(checkout, 'bin/aoz.mjs'), 'install', '--no-open', '--port', String(port)], { env, stdio: 'pipe' });
  const before = await get('기존 서비스', () => api('GET', '/state'));
  const start = await get('등록 전', async () => { const v = await view(); return v.current.sha && v; });
  /** 컴퓨터가 꺼졌다가 켜져 로그인한 것처럼, 등록하기 전의 시작 명령으로 켠다. */
  const saved = readFileSync(file), signIn = (): void => {
    writeFileSync(file, saved);
    if (WINDOWS) execFileSync('wscript.exe', [file], { env }); else execFileSync(join(bin, 'launchctl'), ['bootstrap', `gui/${process.getuid!()}`, file], { env });
  };
  const stopService = async (): Promise<void> => {
    if (WINDOWS) return endKept();
    execFileSync(join(bin, 'launchctl'), ['bootout', `gui/${process.getuid!()}`, file], { env });
    await get('데몬 종료', () => !existsSync(join(home, 'daemon.json')));
  };
  return { tmp, home, author, remote, checkout, hold, env, git, publish, first, anchor, freePort, api, get, view, definition, before, start, signIn, stopService };
}

test('웹에서 업데이트 기준 등록: 실패하면 이전 서비스로, 성공하면 시작 명령을 바꾸고 이후 업데이트와 기준 변경', options, async (t) => {
  const { home, author, remote, hold, git, publish, first, anchor, api, get, view, definition, before, start } = await fixture(t);
  const original = definition();
  assert.equal(start.state, 'ready', start.reason);
  assert.deepEqual([start.remote, start.branch, start.current.sha, start.job], [pathToFileURL(remote).href, 'main', first, null]);
  assert.equal((await api('POST', '/daemon-update/check', {})).status, 'current');
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: first }, 403, { 'x-aoz-run': 'run_x' });
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main' }, 400);
  await api('POST', '/daemon-update/check', { source: 'https://name:pw@example.invalid/x.git', branch: 'main' }, 409);

  // 도는 작업이 있으면 끝날 때까지 기다리고, 그동안 취소할 수 있다.
  const project = await api('POST', '/projects', { name: 'work', backend: 'claude', device_id: before.devices[0].id });
  await api('POST', `/projects/${project.id}/messages`, { text: 'keep running' });
  await get('답변 시작', async () => (await api('GET', '/state')).projects[0].busy);
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: first });
  await get('하던 일 기다리기', async () => { const { job } = await view(); return job?.phase === 'draining' && /기다립니다/.test(job.detail) && job.cancellable; });
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: first }, 409);
  await api('POST', '/daemon-update/cancel');
  assert.match((await get('취소', async () => { const { job } = await view(); return job?.failed && job; })).detail, /취소/);
  writeFileSync(hold, '');
  await get('답변 끝', async () => !(await api('GET', '/state')).projects[0].busy);

  // 켜지지 않는 커밋을 등록하면 데이터와 시작 명령이 그대로인 채 이전 데몬이 다시 켜진다.
  const main = join(author, 'src/main.ts'), good = readFileSync(main, 'utf8');
  assert(good.includes(anchor));
  writeFileSync(main, good.replace(anchor, `  if (once) { writeAtomic(join(dataDir(), 'trial-left'), 'x'); throw new Error('broken'); }\n${anchor}`));
  const broken = publish('broken');
  assert.equal((await api('POST', '/daemon-update/check', {})).status, 'newer');
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: broken });
  const failed = await get('이전 데몬으로 복귀', async () => { const v = await view(); return v.job?.failed && !/취소/.test(v.job.detail) && v; });
  assert.deepEqual([failed.state, failed.current.sha], ['ready', first]);
  assert.equal(definition(), original);
  assert(!existsSync(join(home, 'trial-left')) && !existsSync(join(home, '.aoz-once-v1')));
  assert.equal((await api('GET', '/state')).projects[0].id, project.id);

  writeFileSync(main, good);
  const second = publish('fixed');
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: second });
  const done = await get('등록', async () => { const v = await view(); return v.state === 'registered' && !v.job?.running && v; });
  assert.deepEqual([done.remote, done.branch, done.current.sha, done.job?.failed ?? false], [start.remote, 'main', second, false]);
  const after = await api('GET', '/state');
  assert.deepEqual([after.devices[0].id, after.projects[0].id], [before.devices[0].id, project.id]);
  assert.match(definition(), WINDOWS ? /""update"" ""once-serve"" .*""--keep""/ : /<string>update<\/string><string>once-serve<\/string>/);
  assert.equal((await get('등록 기록', () => JSON.parse(readFileSync(`${home}-update/enroll.json`, 'utf8')).phase === 'done' && true)), true);

  // 등록한 뒤에는 화면이나 대화에서 업데이트한다.
  writeFileSync(join(author, 'web/next.txt'), 'x');
  const third = publish('third');
  assert.equal((await api('POST', '/daemon-update/check', {})).status, 'newer');
  await api('POST', '/control', { op: 'daemon update', params: { sha: third, confirmed: true } });
  await get('업데이트', async () => { const v = await view(); return v.current.sha === third && !v.job; });

  // 지금 커밋이 들어 있는 브랜치로만 바꾼다.
  const fourth = publish('fourth', 'next');
  git(author, 'checkout', '-q', '-b', 'old', first);
  const side = publish('side', 'side');
  assert.equal((await api('POST', '/daemon-update/check', { source: start.source, branch: 'side' })).status, 'blocked');
  await api('PUT', '/daemon-update', { source: start.source, branch: 'side', sha: side }, 409);
  assert.equal((await api('PUT', '/daemon-update', { source: start.source, branch: 'next', sha: fourth })).branch, 'next');
  assert.equal((await view()).current.sha, third);
  await api('POST', '/control', { op: 'daemon update', params: { confirmed: true } });
  await get('바꾼 기준으로 업데이트', async () => { const v = await view(); return v.current.sha === fourth && v.branch === 'next' && !v.job; });
});

test('허브에 연결된 기기의 등록: 허브가 새 일을 미루고, 하던 일의 결과를 받은 뒤 이어 간다', options, async (t) => {
  const { tmp, home, author, hold, env, first, checkout, freePort, api, get, view, definition, start } = await fixture(t);
  const hubPort = await freePort(), hubHome = join(tmp, 'hub');
  mkdirSync(hubHome, { mode: 0o700 });
  const child = spawn(process.execPath, [join(checkout, 'bin/aoz.mjs'), 'serve', '--port', String(hubPort)], { env: { ...env, AOZ_HOME: hubHome }, stdio: 'ignore' });
  const ended = new Promise((ok) => child.once('exit', ok));
  const hub = (method: string, path: string, body?: object): Promise<any> => api(method, path, body, 200, {}, hubPort);
  const control = (op: string, params: object = {}): Promise<any> => hub('POST', '/control', { op, params });
  try {
    await get('허브', () => hub('GET', '/state'));
    const { code } = await hub('POST', '/pair-code', {});
    await api('POST', '/link', { url: `http://127.0.0.1:${hubPort}`, code });
    const remote = async (): Promise<any> => (await hub('GET', '/state')).devices.find((d: any) => !d.self);
    const { id: device } = await get('연결', async () => { const d = await remote(); return d?.online && d; });
    const folder = await control('folder add', { path: author, name: 'fixture', access: 'full', device, confirmed: true });
    const project = await control('project create', { name: 'remote', backend: 'claude' });
    await control('project link', { project: project.id, folder: folder.id, label: 'fixture' });
    const begin = async (): Promise<number> => (await control('task start', { project: project.id, folder: 'fixture', title: 'fixture', instructions: 'fixture' })).id;
    const status = async (task: number): Promise<string> => (await control('task show', { task })).status;
    const running = await begin();
    await get('작업 시작', async () => await status(running) === 'running');

    await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: first });
    await get('하던 일 기다리기', async () => (await view()).job?.phase === 'draining');
    const queued = await begin();
    await delay(500);
    assert.deepEqual([await status(running), await status(queued)], ['running', 'queued']);
    writeFileSync(hold, '');
    const done = await get('등록', async () => { const v = await view(); return v.state === 'registered' && !v.job?.running && v; }, 90_000);
    assert.deepEqual([done.current.sha, done.job?.failed ?? false], [first, false]);
    assert.match(definition(), /once-serve/);
    // 하던 일의 결과는 데몬이 바뀌기 전에 허브가 받았고, 미룬 일은 새 데몬이 한다.
    assert.equal(await status(running), 'done');
    await get('미룬 일', async () => await status(queued) === 'done');
    const d = await remote();
    assert.deepEqual([d.id, d.online, existsSync(join(home, '.aoz-once-v1'))], [device, true, true]);
  } finally { child.kill('SIGTERM'); await ended; }
});

test('등록하는 중에 컴퓨터가 꺼지면, 이전 시작 명령으로 켜질 때 되돌리거나 남은 일을 마친다', options, async (t) => {
  const { home, author, publish, first, anchor, api, get, view, definition, before, start, signIn, stopService } = await fixture(t);
  const base = `${home}-update`, record = join(base, 'enroll.json'), left = join(home, 'trial-left'), original = definition();
  const main = join(author, 'src/main.ts'), good = readFileSync(main, 'utf8');

  // 새 데몬을 시험하던 중: 시험이 바꾼 데이터를 되돌리고 이전 데몬으로 켜진다.
  writeFileSync(main, good.replace(anchor, `  if (once?.trial) { writeAtomic(join(dataDir(), 'trial-left'), 'x'); await sleep(90_000); }\n${anchor}`));
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: publish('stalled') });
  await get('시험 중', () => existsSync(left));
  const list = WINDOWS ? execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process|ForEach-Object{"$($_.ProcessId) $($_.CommandLine)"}'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }) :
    execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  const workers = list.trim().split('\n').filter((line) => line.trimEnd().endsWith(` update once-enroll ${base}`));
  assert.equal(workers.length, 1);
  process.kill(Number(workers[0].trim().split(/\s+/)[0]), 'SIGKILL');
  await delay(500);
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).phase, 'switching');
  signIn();
  const back = await get('이전 데몬으로 복귀', async () => { const v = await view(); return v.job?.failed && v; });
  assert.deepEqual([back.state, back.current.sha], ['ready', first]);
  assert.match(back.job.detail, /되돌렸습니다/);
  assert(!existsSync(left) && !existsSync(join(home, '.aoz-once-v1')));
  assert.equal(definition(), original);

  // 시작 명령을 바꾸기 직전: 이전 명령으로 켜진 데몬이 데이터를 열지 않고 남은 등록을 마친다.
  writeFileSync(main, good);
  const fixed = publish('fixed');
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: fixed });
  await get('등록', async () => { const v = await view(); return v.state === 'registered' && !v.job?.running; });
  await stopService();
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), phase: 'switching', lock: null }));
  signIn();
  const done = await get('남은 등록 마치기', async () => { const v = await view(); return v.state === 'registered' && JSON.parse(readFileSync(record, 'utf8')).phase === 'done' && v; });
  assert.equal(done.current.sha, fixed);
  assert.match(definition(), /once-serve/);
  assert.equal((await api('GET', '/state')).devices[0].id, before.devices[0].id);
});
