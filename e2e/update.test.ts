import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { eventually, fixture, freePort, project, root, stopProcess, type Daemon } from './fixture.ts';

/** 등록해 둔 데몬이 다음 커밋으로 넘어가는 길 전체를 실제 Git, npm, 프로세스로 지난다. npm 공개 저장소에 닿아야 한다.
 * AOZ_TEST_BASE=<커밋>을 주면 그 커밋으로 등록하고 돌던 데몬이 지금 코드로 넘어올 수 있는지 본다. 배포하기 전에 쓴다. */
const base = process.env.AOZ_TEST_BASE;
const online = await fetch('https://registry.npmjs.org/-/ping', { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
const skip = process.platform === 'win32' ? 'POSIX 신호와 프로세스 검색을 쓴다' : !online && 'npm 저장소에 연결할 수 없다';
const CODE = ['bin', 'src', 'web', 'package.json', 'package-lock.json'];

test('등록한 데몬은 하던 일을 마치고 업데이트하며, 새 커밋이 켜지지 않거나 도중에 끊기면 되돌린다', { timeout: 420_000, skip }, async (t) => {
  const f = fixture(t);
  rmSync(join(f.bin, 'git')); // 이 시험의 Git은 로컬 저장소에서 가져올 수 있어야 한다
  const env: NodeJS.ProcessEnv = { ...f.env, GIT_ALLOW_PROTOCOL: undefined, PATH: `${f.env.PATH}:${join(process.execPath, '..')}` };
  const remote = join(f.home, 'remote.git'), tree = join(f.home, 'tree'), launcher = join(f.home, 'launcher'), once = join(f.home, 'once'), data = join(f.home, 'data');
  const git = (...args: string[]) => execFileSync('git', args, { env, encoding: 'utf8' }).trim();
  git('init', '-q', '--bare', '--shared=0644', '-b', 'main', remote);
  const checkout = (dir: string, commit?: string) => {
    for (const p of CODE) rmSync(join(dir, p), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    if (commit) execFileSync('tar', ['-x', '-C', dir], { input: execFileSync('git', ['-C', root, 'archive', commit, '--', ...CODE], { maxBuffer: 1 << 28 }) });
    else for (const p of CODE) cpSync(join(root, p), join(dir, p), { recursive: true });
  };
  const push = (message: string): string => {
    git('--git-dir', remote, '--work-tree', tree, 'add', '-A', '.');
    git('--git-dir', remote, '--work-tree', tree, 'commit', '-q', '--allow-empty', '-m', message);
    return git('--git-dir', remote, 'rev-parse', 'main');
  };
  checkout(tree, base); checkout(launcher, base);
  symlinkSync(join(root, 'node_modules'), join(launcher, 'node_modules'));
  const first = push('처음'), port = await freePort(), entry = join(launcher, 'bin/aoz.mjs');
  const aoz = (...args: string[]) => execFileSync(process.execPath, [entry, ...args], { env: { ...env, AOZ_HOME: data }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  mkdirSync(data, { mode: 0o700 });
  assert.equal(JSON.parse(aoz('update', 'once-init', once, pathToFileURL(remote).href, '--from-home', data, '--port', String(port), '--branch', 'main', '--commit', first)).phase, 'updated');

  // 로그인 서비스를 대신해 꺼진 데몬을 다시 켠다.
  let closing = false, log = '', stopDaemon = async (): Promise<void> => {};
  const keeper = (async () => {
    while (!closing) {
      const child = spawn(process.execPath, [entry, 'update', 'once-serve', once], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { log = (log + d).slice(-8000); });
      const exited = new Promise<void>((ok) => child.once('close', () => ok()));
      stopDaemon = () => stopProcess(child, exited);
      await exited;
      await new Promise((r) => setTimeout(r, 200));
    }
  })();
  t.after(async () => { closing = true; await stopDaemon(); await keeper; });

  const origin = `http://127.0.0.1:${port}/api`;
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const r = await fetch(origin + path, { method, headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) }), text = await r.text();
    assert.equal(r.status, expected, `${method} ${path}: ${text}`);
    return JSON.parse(text);
  };
  const info = () => JSON.parse(aoz('update', 'once-info', once));
  const serving = (sha: string) => eventually(async () => { const h = await api('GET', '/update/health'); return h.sha === sha && h.ready && !h.held; }, `${sha} 가동\n${log}`, 60_000);
  const update = (sha: string) => api('POST', '/control', { op: 'daemon update', params: { sha } });
  // 결과를 적은 뒤에도 업데이트 프로세스는 데몬이 다시 켜진 것을 볼 때까지 남아 다음 요청을 막는다.
  const settled = async (id: string) => eventually(() => { const v = info(); return v.id === id && !['preparing', 'draining', 'trial', 'rollback'].includes(v.phase) && spawnSync('pgrep', ['-f', `once-worker ${once}`]).status === 1 && v; }, `업데이트 ${id}\n${log}`, 120_000);
  const names = async () => (await api('GET', '/state')).projects.map((p: any) => p.name);
  await serving(first);

  // 도는 작업은 끝까지 하고, 그동안 맡긴 일은 새 데몬이 잇는다.
  await api('POST', '/setup', { done: true });
  const repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id } = await project({ api } as unknown as Daemon, (await api('GET', '/state')).devices[0].id, repo, '업데이트');
  const start = async (job: string) => (await api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}` })).id;
  const status = async (task: number) => (await api('GET', `/tasks/${task}`)).task.status;
  const running = await start('hold');
  await eventually(() => existsSync(join(f.gates, 'hold.started')), '도는 작업');
  checkout(tree);
  const second = push('다음 커밋'), moved = await update(second);
  await eventually(() => info().phase === 'draining', '하던 일을 기다림', 60_000);
  const queued = await start('after');
  assert.equal(await status(running), 'running');
  assert.equal(await status(queued), 'queued');
  f.release('hold');
  assert.equal((await settled(moved.id)).phase, 'updated', log);
  await serving(second);
  assert.equal(await status(running), 'done');
  await eventually(async () => await status(queued) === 'done', '기다리던 작업을 새 데몬이 이음', 30_000);

  // 시안은 업데이트에 실패하든 성공하든 복사하지 않고 제자리의 같은 파일로 남는다.
  const drawn = await start('draw');
  await eventually(async () => await status(drawn) === 'done', '시안 등록', 30_000);
  const [art] = await api('GET', `/projects/${id}/artifacts`), shelf = readdirSync(data).find((n) => n.startsWith('aoz-artifacts-'))!, file = join(data, shelf, art.key), node = statSync(file).ino, drawing = readFileSync(file);
  const whole = async (attempt: string) => {
    assert.deepEqual(await api('GET', `/projects/${id}/artifacts`), [art]);
    const got = await fetch(new URL(art.url, origin));
    assert.ok(got.status === 200 && drawing.equals(Buffer.from(await got.arrayBuffer())));
    if (base) return; // 이전 커밋의 시작 프로그램은 전처럼 모두 복사한다
    assert.equal(statSync(file).ino, node);
    const saved = join(once, 'backups', attempt);
    assert.equal(JSON.parse(readFileSync(join(saved, 'snapshot.json'), 'utf8')).format, 2);
    assert.deepEqual(readdirSync(join(saved, 'data', shelf)), ['.aoz-artifacts.json']);
  };

  // 켜지지 않는 커밋은 이전 커밋과 데이터로 돌아간다.
  const main = join(tree, 'src/main.ts'), good = readFileSync(main, 'utf8');
  writeFileSync(main, `${good}\nthrow new Error('켜지지 않는 커밋');\n`);
  const broken = await settled((await update(push('깨진 커밋'))).id);
  assert.equal(broken.phase, 'rolled-back');
  assert.equal(broken.currentSha, second);
  await serving(second);
  assert.deepEqual(await names(), ['업데이트']);
  await whole(broken.id!);

  // 업데이트 프로세스가 죽으면 새 배정을 멈춘 채 기다리다가, 복구 명령 뒤에 이어서 일한다.
  writeFileSync(main, good);
  const third = push('고친 커밋'), cut = await update(third);
  execFileSync('pkill', ['-KILL', '-f', `once-worker ${once}`]);
  assert.equal(info().id, cut.id);
  const waiting = await start('after');
  assert.equal(await status(waiting), 'queued');
  assert.equal(JSON.parse(aoz('update', 'once-recover', once)).phase, 'error');
  await eventually(async () => await status(waiting) === 'done', '복구한 뒤 이어서 일함', 30_000);
  const last = await settled((await update(third)).id);
  assert.equal(last.phase, 'updated', log);
  await serving(third);
  await whole(last.id);
  assert.deepEqual(await names(), ['업데이트']);
});
