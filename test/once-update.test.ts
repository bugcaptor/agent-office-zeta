import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifySnapshot } from '../src/update/backup.ts';
import { removeTree, WINDOWS, windowsPrivate } from '../src/update/platform.ts';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const delay = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const waitExit = (p: ChildProcess): Promise<number | null> => p.exitCode !== null || p.signalCode !== null ? Promise.resolve(p.exitCode) : new Promise((ok) => p.once('exit', ok));

const options = { skip: !WINDOWS && (!process.getuid?.() || !['darwin', 'linux'].includes(process.platform)), timeout: WINDOWS ? 240_000 : 100_000 };

// The actual daemon + detached updater run against a local bare Git repo and a local
// mock of the launch service's keepalive (on Windows the real keeper, but no login entry).
// No service manager, npm network or AI is used.
async function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-once-')));
  const author = join(tmp, 'repo'), remote = join(tmp, 'remote.git'), root = join(tmp, 'once'), home = join(tmp, 'data'), bin = join(tmp, 'bin');
  const definition = join(tmp, 'fixture.plist'), entry = join(REPO, 'bin/aoz.mjs'), released = join(tmp, 'release-live'), tx = join(tmp, 'trial-migrated');
  // Other accounts may write to the Windows temporary directory; the updater refuses such parents.
  windowsPrivate([], [tmp]);
  const which = (name: string): string => execFileSync(WINDOWS ? 'where.exe' : 'which', [name], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  const system = process.env.SystemRoot ?? 'C:\\Windows', none = WINDOWS ? '/dev/null' : devNull;
  const trigger = join(tmp, 'asked'), env: NodeJS.ProcessEnv = { HOME: tmp, AOZ_HOME: home, TMPDIR: tmp,
    PATH: WINDOWS ? [bin, dirname(which('git')), join(system, 'System32')].join(delimiter) : `${bin}:/usr/bin:/bin`,
    ...(WINDOWS ? { SystemRoot: system, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, USERPROFILE: tmp, APPDATA: join(tmp, 'roaming'), LOCALAPPDATA: join(tmp, 'local'), TEMP: tmp, TMP: tmp } : {}),
    GIT_CONFIG_SYSTEM: none, GIT_CONFIG_GLOBAL: none, GIT_CONFIG_NOSYSTEM: '1' };
  for (const d of [home, bin]) mkdirSync(d, { mode: 0o700 });
  writeFileSync(definition, 'fixture launch definition');
  function git(cwd: string, ...args: string[]): string { return execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim(); }
  if (!WINDOWS) symlinkSync(which('git'), join(bin, 'git'));
  function shim(name: string, code: string): void {
    if (WINDOWS) {
      const file = join(bin, 'node_modules', name, 'bin', `${name}-cli.js`); // where npm keeps its own
      mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, code);
      writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${file}" %*\r\n`);
      return;
    }
    const file = join(bin, `${name}.cjs`);
    writeFileSync(file, code);
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(file)} "$@"\n`, { mode: 0o700 });
  }
  shim('npm', `const assert = require('node:assert/strict');
    const {cpSync,existsSync,mkdirSync,readFileSync} = require('node:fs'), {join,dirname} = require('node:path');
    const pinned = JSON.parse(readFileSync(join(${JSON.stringify(REPO)},'package-lock.json'),'utf8')).packages;
    const lock = JSON.parse(readFileSync('package-lock.json','utf8')).packages;
    assert(process.argv.includes('--ignore-scripts') && process.argv.includes('--omit=dev'));
    for (const [name,p] of Object.entries(lock)) if (name && !p.dev) {
      assert.equal(p.integrity,pinned[name].integrity);
      assert.equal(p.resolved,pinned[name].resolved);
      const source = join(${JSON.stringify(REPO)},name);
      if (!existsSync(source) && p.optional) continue;
      mkdirSync(dirname(name),{recursive:true}); cpSync(source,name,{recursive:true});
    }`);
  shim('claude', `const fs = require('node:fs');
    if (process.argv.includes('--version')) { console.log('9.9.0'); process.exit(); }
    const args = process.argv, key = args.includes('--resume') ? '--resume' : '--session-id';
    const emit = x => console.log(JSON.stringify(x));
    let input = ''; process.stdin.on('data', x => input += x).on('end', () => {
      emit({type:'system',subtype:'init',session_id:args[args.indexOf(key)+1],model:'claude-haiku-5-5'});
      let answer = 'fixture result';
      if (input.includes('direct-update-trigger') && !fs.existsSync(${JSON.stringify(trigger)})) {
        fs.writeFileSync(${JSON.stringify(trigger)},'asked');
        answer += '\\n\\n\x60\x60\x60aoz\\n' + JSON.stringify({do:'aoz',run:'daemon update',args:{confirmed:true}}) + '\\n\x60\x60\x60';
      }
      const i = setInterval(() => { if (!input.includes('protect-live-run') || fs.existsSync(${JSON.stringify(released)})) {
        clearInterval(i); emit({type:'result',subtype:'success',result:answer,usage:{input_tokens:2,output_tokens:2}});
      } }, 30);
    });`);
  for (const name of ['tailscale', 'codex', 'pi', 'agy', 'gh']) writeFileSync(join(bin, WINDOWS ? `${name}.cmd` : name), WINDOWS ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  git(tmp, 'init', '--bare', '-b', 'stable', remote); git(tmp, 'init', '-b', 'stable', author);
  git(author, 'config', 'user.name', 'AOZ Test'); git(author, 'config', 'user.email', 'aoz@example.invalid');
  git(author, 'remote', 'add', 'origin', pathToFileURL(remote).href);
  for (const d of ['bin', 'src', 'web', 'package.json', 'package-lock.json']) cpSync(join(REPO, d), join(author, d), { recursive: true });
  function publish(msg: string): string {
    git(author, 'add', '-A'); git(author, 'commit', '-m', msg); git(author, 'push', 'origin', 'HEAD:stable');
    return git(author, 'rev-parse', 'HEAD');
  }
  const first = publish('baseline');
  async function freePort(): Promise<number> {
    const sock = createServer();
    await new Promise<void>((ok, no) => sock.once('error', no).listen(0, '127.0.0.1', ok));
    const free = Number((sock.address() as { port: number }).port);
    await new Promise<void>((ok) => sock.close(() => ok()));
    return free;
  }
  const port = await freePort(), portArgs = ['--port', String(port)];
  const url = `http://127.0.0.1:${port}`, logs: string[] = [], children = new Set<ChildProcess>();
  const launch = (...args: string[]): ChildProcess => launchWith({}, ...args);
  function launchWith(extra: NodeJS.ProcessEnv, ...args: string[]): ChildProcess {
    const p = spawn(process.execPath, [entry, ...args], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(p); p.once('exit', () => children.delete(p));
    p.stdout!.on('data', (b) => logs.push(String(b))); p.stderr!.on('data', (b) => logs.push(String(b)));
    return p;
  }
  let keep = false;
  const launchService = (): void => {
    // The keeper restarts the daemon by itself; launchd is imitated here.
    if (keep) launch('update', 'once-serve', root, ...(WINDOWS ? ['--keep'] : [])).once('exit', () => { setTimeout(launchService, 200); });
  };
  const startService = (): void => { keep = true; launchService(); };
  t.after(async () => {
    keep = false;
    await Promise.all([...children].map((p) => { p.kill('SIGTERM'); return waitExit(p); }));
    removeTree(tmp); // a CLI that outlived its daemon may still be closing
  });
  const cli = (...args: string[]) => {
    const p = spawnSync(process.execPath, [entry, 'update', ...args], { env, encoding: 'utf8', timeout: 35_000 });
    assert.equal(p.status, 0, `${p.error ?? ''} ${p.stderr} ${p.stdout}`);
    return JSON.parse(p.stdout);
  };
  async function get(what: string, probe: () => any, timeout = 30_000): Promise<any> {
    const end = Date.now() + timeout;
    let error: unknown;
    do { try { const v = await probe(); if (v) return v; } catch (e) { error = e; } await delay(80); } while (Date.now() < end);
    const state = existsSync(join(root, 'state.json')) ? readFileSync(join(root, 'state.json'), 'utf8') : '';
    throw new Error(`${what}: ${error ?? '시간 초과'}\n${logs.join('').slice(-4000)}\n${state}`);
  }
  async function api(path: string, body?: object, expected = 200, base = url): Promise<any> {
    const r = await fetch(`${base}/api${path}`, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { 'content-type': 'application/json', 'x-aoz': '1' }, signal: AbortSignal.timeout(10_000) });
    const v = await r.json(); assert.equal(r.status, expected, JSON.stringify(v)); return v;
  }
  const control = (op: string, params: object = {}, code = 200, run?: string) => api('/control', { op, params, run }, code);
  const view = () => control('daemon update-status');
  const liveDB = join(home, 'aoz.db');
  function db<T>(file: string, fn: (conn: DatabaseSync) => T): T {
    const s = new DatabaseSync(file, { readOnly: true }); try { return fn(s); } finally { s.close(); }
  }
  const task = (id: number) => db(liveDB, (s) => s.prepare('SELECT status FROM tasks WHERE id=?').get(id)?.status);
  const health = () => api('/update/health');
  return { tmp, author, remote, root, home, definition, entry, released, tx, trigger, first, port, portArgs, url, logs, git, publish, freePort, launch, launchWith, startService, cli, get, api, control, view, liveDB, db, task, health };
}

test('비관리형 일회성 업데이트: 최초 적용, 사용자 요청, 안전한 인계, 대기열 재개, 실패 복원', options, async (t) => {
  const { author, remote, root, home, definition, released, tx, first, portArgs, url, git, publish, launch, startService, cli, get, api, control, view, liveDB, db, task, health } = await fixture(t);
  const legacy = launch('serve', ...portArgs), before = await get('legacy', () => api('/state'));
  const saved = await api('/projects', { name: 'work', backend: 'claude', device_id: before.devices[0].id });
  legacy.kill('SIGTERM'); assert.equal(await waitExit(legacy), WINDOWS ? null : 0); // Windows ends it at once
  const installed = cli('once-init', root, pathToFileURL(remote).href, '--branch', 'stable', '--commit', first, '--from-home', home, '--service-file', definition, ...portArgs);
  assert.equal(installed.currentSha, first); assert.equal(installed.phase, 'updated');
  assert.equal(readFileSync(join(root, 'backups', installed.id, 'service-config'), 'utf8'), 'fixture launch definition');
  assert(!existsSync(join(home, '.aoz-managed-v1')));
  assert.equal(await waitExit(launch('serve', ...portArgs)), 1);
  startService();
  const initial = await get('stable launcher', () => api('/state'));
  assert.equal(initial.devices[0].id, before.devices[0].id);
  assert.equal((await api('/update')).once.currentSha, first);
  assert.equal((await api('/update')).managed, false);
  await control('daemon update', {}, 409);
  assert.equal((await view()).id, installed.id);
  const f = await control('folder add', { path: author, name: 'fixture', access: 'full', confirmed: true });
  assert(f.id);
  await control('project link', { project: saved.id, folder: f.id, label: 'fixture' });
  const start = async (text: string, extra: object = {}) => (await control('task start', { project: saved.id, folder: 'fixture', title: 'fixture', instructions: text, ...extra })).id as number;
  const running = await start('protect-live-run');
  await get('task running', async () => {
    if (task(running) === 'running') return true;
    throw new Error(JSON.stringify(await control('task show', { task: running })));
  }, 5000);
  const run = db(liveDB, (s) => s.prepare('SELECT id FROM runs WHERE task_id=?').get(running)?.id as string);
  await control('daemon update', { confirmed: true }, 403, run);
  const a = await start('one'), b = await start('two'), c = await start('three', { depends_on: String(b) });
  await control('task move', { task: b, first: true });
  writeFileSync(join(author, 'web/once.txt'), 'same version, new SHA');
  const second = publish('fast forward');
  // Publication alone never checks or schedules updates. The direct user chat does.
  assert.equal((await view()).currentSha, first);
  await api(`/projects/${saved.id}/messages`, { text: 'direct-update-trigger' });
  const pending = await get('chat requested drain', async () => { const v = await view(); return v.phase === 'draining' && v; });
  assert.equal(pending.targetSha, second);
  assert.equal((await health()).pid, initial.pid);
  assert.equal(task(running), 'running');
  assert.equal(task(b), 'queued');
  await control('daemon update', { sha: second, confirmed: true }, 409);
  const during = await start('arrived while draining');
  // Hold a real HTTP handler open across the running job's end.
  const req = request(`${url}/api/setup`, { method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'application/json' } });
  const requestDone = new Promise<number>((ok, no) => { req.once('error', no); req.once('response', (r) => { r.resume(); ok(r.statusCode!); }); });
  req.write('{"done":');
  await delay(150); writeFileSync(released, 'go');
  await get('await in-flight handler', async () => /처리 중인 요청/.test((await view()).detail));
  assert.equal((await health()).pid, initial.pid);
  assert.equal(task(running), 'done'); assert.equal(task(b), 'queued');
  req.end('true}'); assert.equal(await requestDone, 200);
  await get('same version promoted', async () => { const v = await view(); return v.phase === 'updated' && v.currentSha === second; });
  const promoted = await api('/state');
  assert.notEqual(promoted.pid, initial.pid); assert.equal(promoted.version, initial.version);
  const snapshot = join(root, 'backups', pending.id);
  verifySnapshot(snapshot);
  db(join(snapshot, 'data', 'aoz.db'), (s) => {
    for (const id of [a, b, c, during]) assert.equal(s.prepare('SELECT status FROM tasks WHERE id=?').get(id)?.status, 'queued');
    assert(s.prepare('SELECT 1 FROM sessions WHERE project_id=?').get(saved.id));
    assert(s.prepare('SELECT 1 FROM task_log WHERE task_id=? AND kind=\'dispatch-chain\'').get(during));
  });
  await get('queued tasks resumed', () => task(during) === 'done' && task(c) === 'done');
  const runOrder = () => db(liveDB, (s) => s.prepare('SELECT task_id FROM runs WHERE task_id IS NOT NULL ORDER BY rowid').all().map((r) => r.task_id));
  assert.deepEqual(runOrder(), [running, b, a, c, during]);
  assert.equal((await view()).id, pending.id);
  await control('daemon update', { confirmed: true, sha: second }, 409);

  // Break the candidate only after a real write to SQLite and a data file.
  const main = join(author, 'src/main.ts'), src = readFileSync(main, 'utf8'), anchor = '  const device = new Device(managed), link = new HubLink(device);';
  assert(src.includes(anchor));
  writeFileSync(main, src.replace(anchor, `  if (once?.trial) {
    store.db.exec('CREATE TABLE did_migrate(v); PRAGMA user_version=999;');
    writeAtomic(join(dataDir(), 'restore-me'), 'trial side effect');
    writeAtomic(${JSON.stringify(tx)}, 'ran');
    throw new Error('failed candidate');
  }\n${anchor}`));
  const bad = publish('bad startup');
  const epoch = db(liveDB, (s) => s.prepare('PRAGMA user_version').get()?.user_version);
  rmSync(released);
  const rollbackGate = await start('protect-live-run');
  await get('running before rollback', () => task(rollbackGate) === 'running');
  const failed = await control('daemon update', { confirmed: true, sha: bad });
  assert.equal(failed.targetSha, bad);
  const backlog = await start('resume after rollback', { depends_on: String(rollbackGate) });
  await get('pending before rollback', async () => (await view()).phase === 'draining');
  assert.equal(task(backlog), 'queued');
  writeFileSync(released, 'go');
  const rolled = await get('rollback to old executable and schema', async () => { const v = await view(); return v.phase === 'rolled-back' && v; });
  assert.equal(rolled.id, failed.id); assert.equal(rolled.currentSha, second);
  assert(existsSync(tx)); assert(!existsSync(join(home, 'restore-me')));
  assert.notEqual((await health()).pid, promoted.pid);
  assert.equal(db(liveDB, (s) => s.prepare('PRAGMA user_version').get()?.user_version), epoch);
  assert.equal(db(liveDB, (s) => s.prepare("SELECT name FROM sqlite_schema WHERE name='did_migrate'").get()), undefined);
  const failedBackup = join(root, 'backups', failed.id);
  verifySnapshot(failedBackup);
  assert.equal(db(join(failedBackup, 'data', 'aoz.db'), (s) => s.prepare('SELECT status FROM tasks WHERE id=?').get(backlog)?.status), 'queued');
  await get('queued task resumed after rollback', () => task(backlog) === 'done');
  assert.deepEqual(runOrder(), [running, b, a, c, during, rollbackGate, backlog]);
  assert.equal(cli('once-info', root).id, failed.id);
  assert.equal(readFileSync(definition, 'utf8'), 'fixture launch definition');

  git(author, 'push', '--force', 'origin', `${first}:refs/heads/stable`);
  await control('daemon update', { confirmed: true, sha: first });
  const refused = await get('pinned-source rewind refused', async () => { const v = await view(); return v.phase === 'error' && v; });
  assert.match(refused.detail, /역행/);
  assert.equal(refused.currentSha, second);

  // Simulate loss of just this test's detached worker while the trial owns the DB.
  rmSync(tx);
  writeFileSync(main, src.replace(anchor, `  if (once?.trial) {
    writeAtomic(join(dataDir(), 'restore-me'), 'interrupted trial side effect');
    writeAtomic(${JSON.stringify(tx)}, 'holding');
    await sleep(90_000);
  }\n${anchor}`));
  const stalled = publish('interrupted trial');
  const interrupted = await control('daemon update', { confirmed: true, sha: stalled });
  await get('trial wrote data but is not ready', () => existsSync(tx));
  await api('/state', undefined, 503).catch((e) => { // the trial may not have bound HTTP yet
    if (!(e instanceof TypeError)) throw e;
  });
  const list = WINDOWS ? execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process|ForEach-Object{"$($_.ProcessId) $($_.CommandLine)"}'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }) :
    execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  const workers = list.trim().split('\n').filter((line) => line.trimEnd().endsWith(` update once-worker ${root} ${stalled}`));
  assert.equal(workers.length, 1);
  process.kill(Number(workers[0].trim().split(/\s+/)[0]), 'SIGKILL');
  await delay(200);
  assert.equal(cli('once-info', root).phase, 'trial');
  assert.equal(cli('once-recover', root).phase, 'rolled-back');
  await get('service resumed after offline recovery', async () => (await view()).currentSha === second);
  assert.equal((await view()).id, interrupted.id);
  assert(!existsSync(join(home, 'restore-me')));
  assert.deepEqual(runOrder(), [running, b, a, c, during, rollbackGate, backlog]);
});

test('연결된 기기의 일회성 업데이트: 허브가 새 일을 미루고, 하던 일의 결과를 받은 뒤 이어 간다', options, async (t) => {
  const { tmp, author, remote, root, home, released, first, portArgs, publish, freePort, launch, launchWith, startService, cli, get, api, view } = await fixture(t);
  const hubPort = await freePort(), hubURL = `http://127.0.0.1:${hubPort}`, hubHome = join(tmp, 'hub');
  mkdirSync(hubHome, { mode: 0o700 });
  launchWith({ AOZ_HOME: hubHome }, 'serve', '--port', String(hubPort));
  const hub = (op: string, params: object = {}, code = 200) => api('/control', { op, params }, code, hubURL);
  await get('hub', () => api('/state', undefined, 200, hubURL));
  const legacy = launch('serve', ...portArgs);
  await get('device', () => api('/state'));
  const { code } = await api('/pair-code', {}, 200, hubURL);
  await api('/link', { url: hubURL, code });
  const remoteDevice = async () => (await api('/state', undefined, 200, hubURL)).devices.find((d: any) => !d.self);
  const { id: device } = await get('linked', async () => { const d = await remoteDevice(); return d?.online && d; });
  await hub('daemon update', { device, confirmed: true }, 409); // not registered on that device
  legacy.kill('SIGTERM'); await waitExit(legacy);
  cli('once-init', root, pathToFileURL(remote).href, '--branch', 'stable', '--commit', first, '--from-home', home, ...portArgs);
  startService();
  await get('relinked', async () => (await hub('daemon update-status', { device })).currentSha === first && (await remoteDevice()).online);

  const folder = await hub('folder add', { path: author, name: 'fixture', access: 'full', device, confirmed: true });
  const project = await hub('project create', { name: 'remote', backend: 'claude' });
  await hub('project link', { project: project.id, folder: folder.id, label: 'fixture' });
  const start = async (instructions: string) => (await hub('task start', { project: project.id, folder: 'fixture', title: 'fixture', instructions })).id as number;
  const status = async (task: number) => (await hub('task show', { task })).status;
  const running = await start('protect-live-run');
  await get('remote task running', async () => await status(running) === 'running');
  const second = (writeFileSync(join(author, 'web/once.txt'), 'next'), publish('fast forward'));
  await hub('daemon update', { device }, 409); // unconfirmed
  const asked = await hub('daemon update', { device, confirmed: true });
  assert.match(asked.id, /^[a-f0-9]{32}$/);
  const queued = await start('queued during the update');
  await get('drain seen by the hub', async () => (await hub('daemon update-status', { device })).phase === 'draining');
  assert.equal(await status(running), 'running'); assert.equal(await status(queued), 'queued');
  writeFileSync(released, 'go');
  await get('remote device promoted', async () => { const v = await hub('daemon update-status', { device }); return v.online && v.phase === 'updated' && v.currentSha === second && v.id === asked.id; }, 90_000);
  // The result of the work that was running reached the hub before the device restarted.
  assert.equal(await status(running), 'done');
  await get('held work resumed', async () => await status(queued) === 'done');
  assert.equal((await api('/state')).link.state, 'online');

  // A refused update lets the hub assign work again without a reconnection.
  const chat = await hub('project create', { name: 'chat there', backend: 'claude', device });
  await hub('daemon update', { device, sha: first, confirmed: true });
  const after = await start('asked during a refused update');
  await api(`/projects/${chat.id}/messages`, { text: 'said during a refused update' }, 200, hubURL);
  assert.equal(await status(after), 'queued');
  assert.equal((await hub('session messages', { project: chat.id })).length, 1);
  await get('refused', async () => (await view()).phase === 'error');
  await get('work after a refused update', async () => await status(after) === 'done');
  await get('chat after a refused update', async () => (await hub('session messages', { project: chat.id })).length > 1);
});
