import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { scopeArgs, serviceCgroup } from '../src/update/systemd.ts';
import { service } from '../src/server/service.ts';
import { eventually, fixture, freePort, project, root, type Daemon } from './fixture.ts';

test('systemd 서비스 안인지 cgroup으로 가린다', () => {
  const user = '/user.slice/user-1000.slice/user@1000.service';
  assert.equal(serviceCgroup(`0::${user}/app.slice/agent-office-zeta.service\n`), `${user}/app.slice/agent-office-zeta.service`);
  assert.equal(serviceCgroup(`0::${user}/app.slice/x.service/child\n`), `${user}/app.slice/x.service`);
  assert.equal(serviceCgroup('0::/system.slice/aoz.service\n'), '/system.slice/aoz.service');
  assert.equal(serviceCgroup(`12:pids:/a.service\n1:name=systemd:${user}/aoz.service\n0::/\n`), `${user}/aoz.service`);
  for (const out of [`0::${user}/app.slice/run-u12.scope\n`, '0::/user.slice/user-1000.slice/session-3.scope\n', `1:name=systemd:${user}/run-1.scope\n0::/x.service\n`, '0::/\n', '']) assert.equal(serviceCgroup(out), null, out);
});

test('Linux 서비스 파일: 등록한 데몬은 스스로 끝나도 늘 다시 켜고, 등록하지 않은 것은 전과 같다', () => {
  const plain = service('/a b/$x%/aoz.mjs', 7790, 'linux').text, once = service('/a/aoz.mjs', 7790, 'linux', '/r/once').text;
  assert.match(plain, /^ExecStart=.* "\/a b\/\$\$x%%\/aoz\.mjs" "serve" "--port" "7790"$/m);
  assert.match(plain, /^Restart=on-failure\nRestartSec=3$/m);
  assert.doesNotMatch(plain, /StartLimit/);
  assert.match(once, /"update" "once-serve" "\/r\/once"$/m);
  assert.match(once, /^StartLimitIntervalSec=0\n\n\[Service\]$/m);
  assert.match(once, /^Restart=always\nRestartSec=3\nTimeoutStopSec=20$/m);
});

test('systemd-run에는 그 버전이 아는 옵션만 준다', () => {
  const at = (v: number) => scopeArgs(v, 'aoz-x').filter((a) => /collect|expand/.test(a));
  assert.deepEqual([at(0), at(235), at(236), at(253)], [[], [], ['--collect'], ['--collect']]);
  for (const v of [254, 262]) assert.deepEqual(at(v), ['--collect', '--expand-environment=no']);
  assert.deepEqual(scopeArgs(249, 'aoz-x').slice(-2), ['--property=TimeoutStopSec=60', '--unit=aoz-x']);
});

/** 진짜 systemd 사용자 관리자에서 등록부터 해제까지 지난다. 이 계정의 agent-office-zeta 서비스를 만들고 지우므로,
 * 버려도 되는 계정이나 가상 머신에서만 AOZ_TEST_SYSTEMD=1로 돌린다. npm 공개 저장소에 닿아야 한다. */
const unitFile = join(homedir(), '.config/systemd/user/agent-office-zeta.service');
const skip = process.platform !== 'linux' ? 'Linux에서만 돈다' : process.env.AOZ_TEST_SYSTEMD !== '1' ? 'AOZ_TEST_SYSTEMD=1일 때만 돈다' : existsSync(unitFile) && '이 계정에 이미 서비스가 있다';
const CODE = ['bin', 'src', 'web', 'package.json', 'package-lock.json'];

test('Linux: systemd 서비스로 켠 데몬을 등록하고, 업데이트하고, 실패와 끊김에서 되돌린다', { timeout: 900_000, skip }, async (t) => {
  const f = fixture(t), ctl = (...args: string[]) => spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8' });
  rmSync(join(f.bin, 'git')); // 로컬 저장소에서 가져올 수 있어야 한다
  f.shim('npm'); // mise의 대리 명령처럼 PATH의 npm은 돌지 않는다. Node.js에 딸린 것을 써야 한다.
  // 서비스의 환경에는 시험의 변수가 없다.
  const claude = join(f.bin, 'claude');
  writeFileSync(claude, readFileSync(claude, 'utf8').replace('\n', `\nexport AOZ_FIXTURE_GATES='${f.gates}'\n`), { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...f.env, GIT_ALLOW_PROTOCOL: undefined, PATH: `${f.env.PATH}:${join(process.execPath, '..')}`, XDG_CONFIG_HOME: join(homedir(), '.config'), XDG_RUNTIME_DIR: undefined, AOZ_HOME: join(f.home, 'data') };
  const data = env.AOZ_HOME!, remote = join(f.home, 'remote.git'), tree = join(f.home, 'tree'), setup = join(f.home, 'setup'), port = await freePort();
  const git = (...args: string[]) => execFileSync('git', args, { env, encoding: 'utf8' }).trim();
  git('init', '-q', '--bare', '--shared=0644', '-b', 'main', remote);
  mkdirSync(tree);
  for (const p of CODE) cpSync(join(root, p), join(tree, p), { recursive: true });
  const push = (message: string): string => {
    git('--git-dir', remote, '--work-tree', tree, 'add', '-A', '.');
    git('--git-dir', remote, '--work-tree', tree, 'commit', '-q', '--allow-empty', '-m', message);
    return git('--git-dir', remote, 'rev-parse', 'main');
  };
  const first = push('처음'), url = pathToFileURL(remote).href;
  git('clone', '-q', url, setup);
  symlinkSync(join(root, 'node_modules'), join(setup, 'node_modules'));
  const aoz = (...args: string[]) => { const r = spawnSync(process.execPath, [join(setup, 'bin/aoz.mjs'), ...args], { env, encoding: 'utf8', timeout: 240_000 }); return { ok: r.status === 0, text: r.stdout + r.stderr }; };
  const ok = (r: { ok: boolean; text: string }) => { assert.ok(r.ok, r.text); return r.text; };
  t.after(() => { ctl('disable', '--now', 'agent-office-zeta'); rmSync(unitFile, { force: true }); ctl('daemon-reload'); });

  const origin = `http://127.0.0.1:${port}/api`;
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const r = await fetch(origin + path, { method, headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) }), text = await r.text();
    assert.equal(r.status, expected, `${method} ${path}: ${text}`);
    return JSON.parse(text);
  };
  const view = () => api('GET', '/daemon-update'), log = () => spawnSync('journalctl', ['--user', '-u', 'agent-office-zeta', '-n', '40', '--no-pager'], { encoding: 'utf8' }).stdout;
  const main = () => Number(ctl('show', 'agent-office-zeta', '-p', 'MainPID', '--value').stdout);
  const mine = async () => (await api('GET', '/state')).pid === main();
  const source = join(tree, 'src/main.ts'), good = readFileSync(source, 'utf8');

  // 새로 설치한다. 아직 등록하지 않은 서비스다.
  ok(aoz('install', '--no-open', '--port', String(port)));
  await eventually(mine, `서비스로 켜짐\n${log()}`, 60_000);
  const plain = readFileSync(unitFile, 'utf8');
  await api('POST', '/setup', { done: true });
  const repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id } = await project({ api } as unknown as Daemon, (await api('GET', '/state')).devices[0].id, repo, '리눅스');
  const names = async () => (await api('GET', '/state')).projects.map((p: any) => p.name);
  // umask 002인 배포판에서 만든 것처럼 그룹 쓰기를 연다.
  mkdirSync(join(data, 'memory', 'x'), { recursive: true }); chmodSync(join(data, 'memory', 'x'), 0o775); chmodSync(unitFile, 0o664);

  // 확인만 하면 아무것도 바꾸지 않고, 다른 커밋을 적으면 거부한다.
  assert.match(ok(aoz('update', 'register', '--port', String(port))), new RegExp(`--commit ${first}`));
  assert.ok(!aoz('update', 'register', '--commit', 'a'.repeat(40), '--port', String(port)).ok);
  assert.equal((await view()).state, 'ready');

  // 켜지지 않는 커밋으로 등록하면 이전 서비스와 데이터로 돌아간다.
  writeFileSync(source, `${good}\nthrow new Error('켜지지 않는 커밋');\n`);
  const bad = push('깨진 첫 커밋'), refused = aoz('update', 'register', '--commit', bad, '--port', String(port));
  assert.ok(!refused.ok, refused.text);
  await eventually(mine, '이전 서비스로 돌아옴', 60_000);
  assert.equal(readFileSync(unitFile, 'utf8'), plain);
  assert.equal((await view()).state, 'ready');
  assert.deepEqual(await names(), ['리눅스']);

  // 등록 프로세스가 데몬을 멈춘 뒤에 죽으면, 다시 켤 때 이전 상태로 되돌린다.
  writeFileSync(source, good);
  const second = push('고친 첫 커밋');
  await api('PUT', '/daemon-update', { source: url, branch: 'main', sha: second });
  const plan = () => JSON.parse(readFileSync(`${data}-update/enroll.json`, 'utf8'));
  await eventually(() => plan().phase === 'switching' && existsSync(join(plan().dir, 'once/install.json')) && !main(), '등록 프로세스가 데몬을 멈춤', 120_000);
  execFileSync('pkill', ['-KILL', '-f', 'once-enroll']);
  assert.match(ctl('is-enabled', 'agent-office-zeta').stdout, /^enabled/); // 재부팅해도 켜진다
  ctl('start', 'agent-office-zeta');
  await eventually(mine, `끊긴 등록을 되돌리고 켜짐\n${log()}`, 60_000);
  assert.equal(plan().phase, 'failed');
  assert.deepEqual(await names(), ['리눅스']);

  // 등록한다.
  assert.match(ok(aoz('update', 'register', '--commit', second, '--port', String(port))), /등록했습니다/);
  const once = join(plan().dir, 'once'), info = () => JSON.parse(ok(aoz('update', 'once-info', once)));
  const serving = (sha: string) => eventually(async () => { const h = await api('GET', '/update/health'); return h.sha === sha && h.ready && !h.held && h.pid === main(); }, `${sha} 가동`, 90_000).catch((e) => { throw new Error(`${e}\n${log()}`); });
  const update = (sha?: string, expected = 200) => api('POST', '/control', { op: 'daemon update', params: { sha } }, expected);
  // 결과를 적은 뒤에도 업데이트 프로세스는 데몬이 다시 켜진 것을 볼 때까지 남아 다음 요청을 막는다.
  const settled = (at: string) => eventually(() => { const v = info(); return v.id === at && !['preparing', 'draining', 'trial', 'rollback'].includes(v.phase) && spawnSync('pgrep', ['-f', `once-worker ${once}`]).status === 1 && v; }, `업데이트 ${at}`, 180_000).catch((e) => { throw new Error(`${e}\n${log()}`); });
  await serving(second);
  assert.match(readFileSync(unitFile, 'utf8'), /"once-serve"[\s\S]*Restart=always/);
  assert.equal(statSync(unitFile).mode & 0o077, 0);
  assert.equal((await view()).state, 'registered');
  assert.deepEqual(await names(), ['리눅스']);

  // 하던 일을 마치고 업데이트한다. 업데이트 프로세스는 데몬의 cgroup 밖에 있고, 겹친 요청은 받지 않는다.
  const start = async (job: string) => (await api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}` })).id;
  const status = async (task: number) => (await api('GET', `/tasks/${task}`)).task.status;
  const running = await start('hold');
  await eventually(() => existsSync(join(f.gates, 'hold.started')), '도는 작업');
  const third = push('다음 커밋'), moved = await update();
  await update(undefined, 409);
  await eventually(() => info().phase === 'draining', '하던 일을 기다림', 90_000);
  const worker = Number(execFileSync('pgrep', ['-f', 'once-worker'], { encoding: 'utf8' }).trim().split('\n')[0]), group = readFileSync(`/proc/${worker}/cgroup`, 'utf8');
  assert.match(group, /\.scope$/m);
  assert.equal(serviceCgroup(group), null);
  assert.match(group, /agent-office-zeta-update-[0-9a-f]{16}\.scope/);
  assert.match(ctl('show', /([^/\n]+\.scope)/.exec(group)![1], '-p', 'TimeoutStopUSec').stdout, /=1min$/m);
  const queued = await start('after');
  assert.equal(await status(running), 'running');
  assert.equal(await status(queued), 'queued');
  f.release('hold');
  const after = await settled(moved.id);
  assert.equal(after.phase, 'updated', JSON.stringify(after));
  assert.equal(after.currentSha, third);
  await serving(third);
  assert.equal(await status(running), 'done');
  await eventually(async () => await status(queued) === 'done', '기다리던 작업을 새 데몬이 이음', 30_000);

  // 켜지지 않는 커밋은 이전 커밋과 데이터로 돌아간다.
  writeFileSync(source, `${good}\nthrow new Error('켜지지 않는 커밋');\n`);
  const broken = await settled((await update(push('깨진 커밋'))).id);
  assert.equal(broken.phase, 'rolled-back', JSON.stringify(broken));
  assert.equal(broken.currentSha, third);
  await serving(third);
  assert.deepEqual(await names(), ['리눅스']);

  // 데몬을 멈추기 전에 업데이트 프로세스만 죽으면, 데몬이 알아채고 미뤄 둔 일을 저절로 잇는다.
  writeFileSync(source, good);
  const fourth = push('다시 고친 커밋'), pid = main(), cut = await update(fourth);
  execFileSync('pkill', ['-KILL', '-f', 'once-worker']);
  const waiting = await start('after');
  assert.equal(await status(waiting), 'queued');
  await eventually(async () => await status(waiting) === 'done', '저절로 이어서 일함', 30_000);
  assert.deepEqual([info().id, info().phase, main()], [cut.id, 'error', pid]);

  // 로그아웃이나 정전으로 업데이트와 데몬이 함께 끊겼으면, 다시 켜질 때 저절로 되돌린다. 백업한 뒤였으면 데이터까지 되돌린다.
  const halted = await update(fourth);
  execFileSync('pkill', ['-KILL', '-f', 'once-worker']);
  ctl('restart', 'agent-office-zeta');
  await serving(third);
  assert.deepEqual([info().id, info().phase], [halted.id, 'error']);
  writeFileSync(source, `await new Promise((ok) => setTimeout(ok, 600_000));\n${good}`);
  const stuck = await update(push('켜지다 멈춘 커밋'));
  const trying = (at: string) => eventually(() => info().phase === 'trial' && existsSync(join(once, 'work', at, 'started.json')), '시험 데몬이 뜸', 90_000);
  const killUpdater = () => execFileSync('pkill', ['-KILL', '-f', 'once-worker']);
  await trying(stuck.id);
  killUpdater(); // 시험 데몬은 살아 있다. 스스로 끝나고 systemd가 다시 켤 때 되돌린다.
  await serving(third);
  assert.deepEqual([info().id, info().phase], [stuck.id, 'rolled-back']);
  assert.deepEqual(await names(), ['리눅스']);
  // 여러 곳에서 한꺼번에 되돌려도 한 번만 되돌리고 데이터는 온전하다.
  const crowd = await update(push('여럿이 되돌릴 커밋'));
  await trying(crowd.id);
  killUpdater();
  const entry = join(setup, 'bin/aoz.mjs'), many = Array.from({ length: 4 }, () => new Promise<void>((done) => spawn(process.execPath, [entry, 'update', 'once-recover', once], { env, stdio: 'ignore' }).once('exit', () => done())));
  ctl('restart', 'agent-office-zeta');
  await Promise.all(many);
  await serving(third);
  assert.deepEqual([info().id, info().phase, await names()], [crowd.id, 'rolled-back', ['리눅스']]);
  // 시험 데몬이 뜨기 직전에 끊겼으면 확인할 사람이 없는 시험 데몬을 켜지 않는다.
  const early = await update(push('또 멈춘 커밋'));
  for (const end = Date.now() + 90_000; JSON.parse(readFileSync(join(once, 'state.json'), 'utf8')).attempt?.phase !== 'trial';) assert.ok(Date.now() < end, '시험 단계');
  execFileSync('pkill', ['-KILL', '-f', 'once-worker']);
  ctl('stop', 'agent-office-zeta');
  rmSync(join(once, 'work', early.id, 'started.json'), { force: true });
  ctl('start', 'agent-office-zeta');
  await serving(third);
  assert.deepEqual([info().id, info().phase], [early.id, 'rolled-back']);
  writeFileSync(source, good);

  // 재시작 한도가 있는 서비스는 시험 데몬이 죽으면 systemd가 포기한다. 되돌린 커밋을 업데이트 프로세스가 다시 켠다.
  const unit = readFileSync(unitFile, 'utf8');
  writeFileSync(unitFile, unit.replace('StartLimitIntervalSec=0', 'StartLimitIntervalSec=900\nStartLimitBurst=1'));
  ctl('daemon-reload'); ctl('restart', 'agent-office-zeta');
  await serving(third);
  writeFileSync(source, `${good}\nthrow new Error('켜지지 않는 커밋');\n`);
  const limited = await settled((await update(push('한도를 채우는 커밋'))).id);
  assert.equal(limited.phase, 'rolled-back', JSON.stringify(limited));
  await serving(third);
  writeFileSync(unitFile, unit);
  ctl('daemon-reload');
  writeFileSync(source, good);
  const sixth = push('한도 뒤의 커밋');

  // 데몬이 죽어도 systemd가 다시 켜고, 다음 업데이트가 된다.
  const died = main();
  process.kill(died, 'SIGKILL');
  await eventually(async () => main() !== died && mine(), '다시 켜짐', 60_000);
  await serving(third);

  // 스스로 끝난 데몬을 다시 켜지 않는 서비스면 멈추기 전에 거부하고, once-install로 고친다.
  writeFileSync(unitFile, readFileSync(unitFile, 'utf8').replace('Restart=always', 'Restart=on-failure'));
  ctl('daemon-reload');
  assert.match((await update(sixth, 409)).error, /once-install/);
  assert.deepEqual([info().id, info().phase], [limited.id, 'rolled-back']);
  ok(aoz('update', 'once-install', once));
  await serving(third);

  // 다른 허브에 연결하면 그 허브에서 요청하고 결과를 본다. 허브도 하던 일의 결과를 받은 뒤에 바뀐다.
  const hub = await f.daemon('hub'), { code } = await hub.api('POST', '/pair-code');
  await api('POST', '/link', { url: hub.origin, code });
  const self = (await api('GET', '/state')).devices[0].id, ask = (op: string, more = {}) => hub.api('POST', '/control', { op, params: { device: self, ...more } });
  await eventually(async () => (await ask('daemon update-status')).currentSha === third, '허브에 연결', 30_000);
  const last = await settled((await ask('daemon update', { sha: sixth })).id);
  assert.equal(last.phase, 'updated', JSON.stringify(last));
  await serving(sixth);
  await eventually(async () => { const s = await ask('daemon update-status'); return s.online && s.phase === 'updated' && s.currentSha === sixth; }, '허브가 결과를 봄', 30_000);
  assert.deepEqual(await names(), ['리눅스']);

  ok(aoz('update', 'once-uninstall', once));
  assert.ok(!existsSync(unitFile) && !main());
  assert.ok(!existsSync(join(homedir(), '.config/systemd/user/default.target.wants/agent-office-zeta.service')));
});
