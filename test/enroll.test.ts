import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const delay = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

// 실제 데몬과 등록 프로세스를 임시 홈, 로컬 Git과 가짜 launchctl로 돌린다. 진짜 로그인 서비스는 건드리지 않는다.
test('웹에서 업데이트 기준 등록: 실패하면 이전 서비스로, 성공하면 시작 명령을 바꾸고 이후 업데이트와 기준 변경', { skip: process.platform !== 'darwin', timeout: 170_000 }, async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-enroll-'))), bin = join(tmp, 'bin'), jobs = join(tmp, 'jobs'), home = join(tmp, 'data');
  const author = join(tmp, 'author'), remote = join(tmp, 'remote.git'), checkout = join(tmp, 'checkout'), hold = join(tmp, 'finish');
  for (const d of [bin, jobs]) mkdirSync(d, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { HOME: tmp, AOZ_HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: tmp, GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const shim = (name: string, code: string): void => {
    writeFileSync(join(bin, `${name}.cjs`), code);
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(bin, `${name}.cjs`))} "$@"\n`, { mode: 0o700 });
  };
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
  shim('launchctl', `const fs = require('node:fs'), { spawn, execFileSync } = require('node:child_process'), J = ${JSON.stringify(jobs)};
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
  for (const name of ['tailscale', 'codex', 'pi', 'agy', 'gh']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  t.after(async () => {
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
  const first = publish('first');
  git(tmp, 'clone', '-q', pathToFileURL(remote).href, checkout);
  symlinkSync(join(REPO, 'node_modules'), join(checkout, 'node_modules'));

  const sock = createServer();
  await new Promise<void>((ok) => sock.listen(0, '127.0.0.1', ok));
  const port = Number((sock.address() as { port: number }).port);
  await new Promise<void>((ok) => sock.close(() => ok()));
  const api = async (method: string, path: string, body?: object, status = 200, headers = {}): Promise<any> => {
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, body: body && JSON.stringify(body), headers: { 'x-aoz': '1', ...headers }, signal: AbortSignal.timeout(20_000) }), v = await r.json();
    assert.equal(r.status, status, JSON.stringify(v));
    return v;
  };
  const get = async (what: string, probe: () => any, ms = 60_000): Promise<any> => {
    let last: unknown;
    for (const end = Date.now() + ms; Date.now() < end; await delay(100)) try { const v = await probe(); if (v) return v; } catch (e) { last = e; }
    const tail = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8').slice(-3000) : '');
    throw new Error(`${what}: ${last ?? '시간 초과'}\n${tail(join(home, 'daemon.log'))}\n${tail(`${home}-update/enroll.log`)}\n${tail(`${home}-update/enroll.json`)}`);
  };
  const view = () => api('GET', '/daemon-update'), plist = join(tmp, 'Library/LaunchAgents/dev.bugcaptor.agent-office-zeta.plist');

  execFileSync(process.execPath, [join(checkout, 'bin/aoz.mjs'), 'install', '--no-open', '--port', String(port)], { env, stdio: 'pipe' });
  const before = await get('기존 서비스', () => api('GET', '/state')), definition = readFileSync(plist, 'utf8');
  const start = await get('등록 전', async () => { const v = await view(); return v.current.sha && v; });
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
  const main = join(author, 'src/main.ts'), good = readFileSync(main, 'utf8'), anchor = '  const device = new Device(managed), link = new HubLink(device);';
  assert(good.includes(anchor));
  writeFileSync(main, good.replace(anchor, `  if (once) { writeAtomic(join(dataDir(), 'trial-left'), 'x'); throw new Error('broken'); }\n${anchor}`));
  const broken = publish('broken');
  assert.equal((await api('POST', '/daemon-update/check', {})).status, 'newer');
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: broken });
  const failed = await get('이전 데몬으로 복귀', async () => { const v = await view(); return v.job?.failed && !/취소/.test(v.job.detail) && v; });
  assert.deepEqual([failed.state, failed.current.sha], ['ready', first]);
  assert.equal(readFileSync(plist, 'utf8'), definition);
  assert(!existsSync(join(home, 'trial-left')) && !existsSync(join(home, '.aoz-once-v1')));
  assert.equal((await api('GET', '/state')).projects[0].id, project.id);

  writeFileSync(main, good);
  const second = publish('fixed');
  await api('PUT', '/daemon-update', { source: start.source, branch: 'main', sha: second });
  const done = await get('등록', async () => { const v = await view(); return v.state === 'registered' && !v.job?.running && v; });
  assert.deepEqual([done.remote, done.branch, done.current.sha, done.job?.failed ?? false], [start.remote, 'main', second, false]);
  const after = await api('GET', '/state');
  assert.deepEqual([after.devices[0].id, after.projects[0].id], [before.devices[0].id, project.id]);
  assert.match(readFileSync(plist, 'utf8'), /<string>update<\/string><string>once-serve<\/string>/);
  assert.equal((await get('등록 기록', () => JSON.parse(readFileSync(`${home}-update/enroll.json`, 'utf8')).phase === 'done' && true)), true);

  // 시작 명령을 바꾸기 직전에 컴퓨터가 꺼졌으면, 이전 명령으로 켜진 데몬이 데이터를 열지 않고 남은 등록을 마친다.
  const job = `gui/${process.getuid!()}`, record = `${home}-update/enroll.json`;
  execFileSync(join(bin, 'launchctl'), ['bootout', job, plist], { env });
  await get('데몬 종료', () => !existsSync(join(home, 'daemon.json')));
  writeFileSync(plist, definition);
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), phase: 'switching', lock: null }));
  execFileSync(join(bin, 'launchctl'), ['bootstrap', job, plist], { env });
  await get('남은 등록 마치기', async () => (await view()).state === 'registered' && JSON.parse(readFileSync(record, 'utf8')).phase === 'done');
  assert.match(readFileSync(plist, 'utf8'), /once-serve/);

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
