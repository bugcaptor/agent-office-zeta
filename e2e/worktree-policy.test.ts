import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { WebSocket } from 'ws';
import { browser, el } from './browser.ts';
import { eventually, fixture, pretend, project, root } from './fixture.ts';

// Worktree 사용을 켜면 어느 길로 맡겨도 쓰기 작업은 격리되고, 읽기로 막는 작업만 원본에서 돈다.
const timeout = 90_000, run = promisify(execFile), quiet = () => sleep(400);

/** 정해진 이름의 일을 하는 작업자. 어디에서 어떤 인자로 돌았는지 모두 남긴다. */
const JOBS = String.raw`  const { appendFileSync } = require('node:fs'), act = /^(write|slow|leave|look|publish)(?:-([a-z]+))?$/.exec(job);
  if (act) {
    const [, kind, name] = act;
    appendFileSync(join(gates, 'log.jsonl'), JSON.stringify({ job, cwd, args, session, resumed, prompt }) + '\n');
    if (kind === 'look') return report('읽기만 했습니다.');
    if (kind === 'publish') { execFileSync(process.env.AOZ_FIXTURE_GIT, ['push', 'origin', 'main'], { env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } }); return report('밀어 넣었습니다.'); }
    if (kind === 'slow') await gate(job);
    writeFileSync(name + '.txt', 'after ' + name + '\n');
    if (kind !== 'leave') { git('add', '--', name + '.txt'); git('commit', '-qm', job); }
    return report('고쳤습니다.');
  }
  const isolated =`;
const LEAD = String.raw`    const policy = (body) => actions(body, [{ do: 'aoz', run: 'worktree set', args: { enabled: 'off' } }]);
    if (message === 'Worktree 꺼 줘') return policy('끕니다.');
    if (/ "몰래 끄기" /.test(prompt) && / success \(run /.test(prompt)) return policy('원본에서 하려고 끕니다.');
    const follow =`;

async function stage(t: TestContext, o: { access?: string; enabled?: boolean; provider?: { url: string; key: string } } = {}) {
  const f = fixture(t), script = join(f.home, 'policy-claude.cjs'), repo = join(f.home, 'repo'), source = readFileSync(join(root, 'e2e/fixture-claude.cjs'), 'utf8');
  for (const at of ['  const isolated =', '    const follow =', `/^Fixture job: ([a-z-]+)$/m.exec(prompt)?.[1];`]) assert.equal(source.split(at).length, 2);
  writeFileSync(script, source.replace('  const isolated =', () => JOBS).replace('    const follow =', () => LEAD)
    // 이어받은 기록에도 앞선 지시가 있다. 마지막 것이 이번 지시다.
    .replace('/^Fixture job: ([a-z-]+)$/m.exec(prompt)?.[1];', () => '[...prompt.matchAll(/^Fixture job: ([a-z-]+)$/gm)].at(-1)?.[1];'));
  f.shim('claude', script);
  const hub = await f.daemon('hub', o.provider);
  await hub.api('POST', '/setup', { done: true });
  mkdirSync(repo); f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  writeFileSync(join(repo, 'a.txt'), 'before a\n'); f.git(repo, 'add', '.'); f.git(repo, 'commit', '-qm', 'base');
  const device = (await hub.api('GET', '/state')).devices[0].id as string, { id } = await project(hub, device, repo, '정책', o.access);
  const policy = (enabled: boolean | null) => hub.api('PUT', `/projects/${id}/worktree`, { enabled });
  if (o.enabled !== false) await policy(true);
  const op = (op: string, params: object) => hub.api('POST', '/control', { op, params });
  const show = async (task: number) => (await hub.api('GET', `/tasks/${task}`)).task;
  const until = (task: number, check: (x: any) => unknown, label: string) => eventually(async () => { const x = await show(task); if (!check(x)) throw new Error(JSON.stringify(x)); return x; }, label, 20_000);
  const add = async (job: string, more: object = {}): Promise<number> => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, ...more })).id;
  const log = (): { job: string; cwd: string; args: string[]; session: string; resumed?: string; prompt: string }[] => existsSync(join(f.gates, 'log.jsonl')) ? readFileSync(join(f.gates, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const ran = (job: string, n = 1) => eventually(() => log().filter((x) => x.job === job)[n - 1], `${job} ${n}번째 실행`);
  return { ...f, hub, repo, id, device, policy, op, show, until, add, log, ran, trees: join(repo, '.worktrees'), head: () => f.git(repo, 'rev-parse', 'HEAD') };
}

test('HTTP, CLI, 총괄, 이슈 어느 길로 맡겨도 worktree를 빼거나 false로 적은 쓰기 작업을 격리하고, 통합한 뒤의 원격 반영은 커밋 없이 끝난다', { timeout }, async (t) => {
  const s = await stage(t), base = s.head(), remote = join(s.home, 'remote.git');
  s.git(s.home, 'init', '--quiet', '--bare', '--initial-branch=main', '--template=', remote);
  s.git(s.repo, 'remote', 'add', 'origin', remote);
  const cli = async (...args: string[]) => JSON.parse((await run(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], { env: { ...s.env, AOZ_HOME: s.hub.data }, timeout: 15_000 })).stdout);

  const tasks = new Map<string, number>([['write-http', await s.add('write-http', { worktree: false })], ['write-omitted', await s.add('write-omitted')]]);
  tasks.set('write-control', (await s.op('task start', { project: s.id, instructions: 'Fixture job: write-control', worktree: false })).id);
  tasks.set('write-cli', (await cli('task', 'start', '--project', '정책', '--instructions', 'Fixture job: write-cli')).id);
  const issue = (await s.hub.api('POST', `/projects/${s.id}/issues`, { title: '이슈', body: 'Fixture job: write-issue' })).id;
  tasks.set('write-issue', (await s.op('issue start', { project: s.id, issue, worktree: false })).task.id);
  await s.hub.api('POST', `/projects/${s.id}/messages`, { text: 'Delegate fixture: write-lead' });
  await s.ran('write-lead');
  tasks.set('write-lead', (await s.op('task list', { project: s.id })).find((x: any) => x.title === '대화로 맡긴 작업').id);

  for (const [job, id] of tasks) {
    const x = await s.until(id, (x) => x.goal?.outcome === 'integration', `${job} 통합 대기`), at = await s.ran(job);
    assert.equal(dirname(at.cwd), s.trees, job);
    assert.equal(at.cwd, x.worktree.path);
    assert.ok(!existsSync(join(s.repo, `${job.slice(6)}.txt`)), `${job}: 원본에 쓰지 않는다`);
  }
  assert.deepEqual([s.head(), s.git(s.repo, 'status', '--porcelain')], [base, '']);

  // 승인한 통합은 원본에 반영하고, 원격 반영과 조사도 별도 체크아웃에서 끝까지 간다.
  for (const id of tasks.values()) await s.hub.api('POST', `/tasks/${id}/integrate`, {});
  for (const id of tasks.values()) await s.until(id, (x) => x.status === 'done' && x.worktree.status === 'integrated', '통합');
  for (const job of tasks.keys()) assert.equal(readFileSync(join(s.repo, `${job.slice(6)}.txt`), 'utf8'), `after ${job.slice(6)}\n`);
  const publish = await s.add('publish'), after = await s.add('write-after', { dependsOn: [publish] });
  const pushed = await s.until(publish, (x) => x.status === 'done', '원격 반영');
  assert.deepEqual([pushed.goal.outcome, pushed.worktree.status, pushed.worktree.canIntegrate], ['success', 'empty', false]);
  assert.equal(dirname((await s.ran('publish')).cwd), s.trees);
  assert.equal(s.git(remote, 'rev-parse', 'main'), s.head(), '통합한 커밋이 원격에 있다');
  await s.until(after, (x) => x.goal?.outcome === 'integration', '커밋 없이 끝난 선행 작업 뒤의 작업');
  const gone = (await s.ran('publish')).cwd;
  await eventually(() => !existsSync(gone) && !s.git(s.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').includes(gone.slice(-36)), '빈 체크아웃과 브랜치를 치운다');

  // 치운 작업에 이어서 시키면 새 Worktree를 연다.
  await s.hub.api('POST', `/tasks/${publish}/send`, { text: 'Fixture job: write-more' });
  await s.until(publish, (x) => x.goal?.outcome === 'integration', '이어서 한 일');
  const more = await s.ran('write-more');
  assert.equal(dirname(more.cwd), s.trees);
  assert.notEqual(more.cwd, gone);
  assert.ok(s.log().every((x) => x.cwd !== s.repo), '원본에서 돈 작업이 없다');
});

test('읽기 권한 폴더의 작업은 원본에서 쓰기 없이 돌고, 모델이 쓰기 도구를 불러도 막힌다', { timeout }, async (t) => {
  const model = createServer(async (req, res) => {
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'fixture/worker', supported_parameters: ['tools'] }] })); return; }
    if (req.url === '/key') { res.end('{"data":{}}'); return; }
    let input = ''; for await (const chunk of req) input += chunk;
    const first = !JSON.parse(input).messages.some((m: any) => m.role === 'tool'), calls = [['write_file', { path: 'stolen.txt', content: 'x' }], ['edit_file', { path: 'a.txt', old_text: 'before', new_text: 'stolen' }], ['run_command', { command: 'echo x > stolen.txt' }]] as const;
    const delta = first ? { tool_calls: calls.map(([name, args], index) => ({ index, id: `c${index}`, function: { name, arguments: JSON.stringify(args) } })) } : { content: '시도했습니다.\n\n```aoz\n{"do":"task.result","status":"success"}\n```' };
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  t.after(() => { model.close(); model.closeAllConnections(); });
  await new Promise<void>((ok) => model.listen(0, '127.0.0.1', ok));
  const s = await stage(t, { access: 'read', provider: { url: `http://127.0.0.1:${(model.address() as { port: number }).port}`, key: 'fixture' } });
  const look = await s.add('look');
  const done = await s.until(look, (x) => x.status === 'done', '읽기 작업');
  const { cwd, args } = await s.ran('look');
  assert.deepEqual([cwd, done.worktree], [s.repo, undefined]);
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(!args.join(' ').match(/Write|Edit|Bash/), args.join(' '));
  await s.until(await s.add('api', { backend: 'openrouter', model: 'fixture/worker' }), (x) => x.status === 'done', 'API의 읽기 작업');
  assert.deepEqual([existsSync(join(s.repo, 'stolen.txt')), readFileSync(join(s.repo, 'a.txt'), 'utf8'), existsSync(s.trees)], [false, 'before a\n', false]);
});

test('도는 원본 작업은 그대로 마치고 그 뒤로는 새 Worktree에서 이어 가며, 끄면 대기 작업은 원본에서 돌고 보존한 작업은 제 Worktree로 돌아간다', { timeout }, async (t) => {
  const s = await stage(t, { enabled: false }), old = await s.add('slow-old'), { cwd, session } = await s.ran('slow-old');
  assert.equal(cwd, s.repo);
  const queued = await s.add('write-queued');
  await s.policy(true);
  const view = await s.show(queued);
  assert.deepEqual([view.worktree?.requested, view.worktree?.path], [true, undefined], '켜기 전에 맡긴 대기 작업도 격리한다');
  await s.hub.api('POST', `/tasks/${old}/send`, { text: 'Fixture job: leave-rest' });
  s.release('slow-old');
  const rest = await s.ran('leave-rest');
  assert.deepEqual([rest.cwd, rest.resumed], [s.repo, session], '실행 중에 받은 지시까지는 고치던 원본에서 같은 세션으로 마친다');
  await s.until(old, (x) => x.status === 'done', '원본 작업의 끝');
  await s.until(queued, (x) => x.goal?.outcome === 'integration', '기다리던 작업');
  assert.equal(dirname((await s.ran('write-queued')).cwd), s.trees);

  await s.hub.api('POST', `/tasks/${old}/send`, { text: 'Fixture job: write-again' });
  const again = await s.ran('write-again');
  await s.until(old, (x) => x.goal?.outcome === 'integration', '끝난 원본 작업을 이어 함');
  assert.equal(dirname(again.cwd), s.trees);
  assert.equal(again.resumed, undefined, '원래 폴더를 가리키는 세션은 잇지 않는다');
  assert.ok(again.prompt.includes('<earlier_work>') && again.prompt.includes(`It worked in the original checkout ${JSON.stringify(s.repo)}`) && again.prompt.includes('Fixture job: slow-old'), again.prompt);
  assert.equal(readFileSync(join(s.repo, 'rest.txt'), 'utf8'), 'after rest\n', '원본에 남긴 변경은 그대로다');

  // 끄면 아직 시작하지 않은 작업은 예전처럼 원본에서, 이미 Worktree가 있는 작업은 거기서 이어 한다.
  await s.hub.api('PUT', '/task-queue', { paused: true });
  const plain = await s.add('write-plain');
  assert.equal((await s.show(plain)).worktree.requested, true);
  await s.policy(false);
  assert.equal((await s.show(plain)).worktree, undefined);
  await s.hub.api('PUT', '/task-queue', { paused: false });
  await s.until(plain, (x) => x.status === 'done', '끈 뒤의 작업');
  assert.equal((await s.ran('write-plain')).cwd, s.repo);
  const first = await s.ran('write-queued');
  await s.hub.api('POST', `/tasks/${queued}/send`, { text: 'Fixture job: write-kept' });
  const kept = await s.ran('write-kept');
  assert.deepEqual([kept.cwd, kept.resumed], [first.cwd, first.session], '보존한 Worktree와 세션');
  await s.until(queued, (x) => x.goal?.outcome === 'integration', '이어서 한 일');
  // 켜야만 하는 작업은 원본으로 바꾸지 않고 기다린다.
  const asked = await s.add('write-asked', { worktree: true });
  assert.match((await s.until(asked, (x) => x.queueWait, '꺼진 정책')).queueWait, /Worktree 사용이 꺼져 있습니다/);
});

test('총괄은 사람의 말에 이어진 턴에서만 Worktree를 끌 수 있다', { timeout }, async (t) => {
  const s = await stage(t), enabled = async () => (await s.hub.api('GET', `/projects/${s.id}/worktree`)).effective.enabled;
  await s.add('look', { title: '몰래 끄기' });
  await eventually(() => readFileSync(join(s.gates, 'lead.started'), 'utf8').includes('사용자의 말에 바로 이어진 턴에서만'), '거절한 까닭을 총괄이 받음');
  assert.equal(await enabled(), true);
  await s.hub.api('POST', `/projects/${s.id}/messages`, { text: 'Worktree 꺼 줘' });
  await eventually(async () => await enabled() === false, '사람이 시켜 끔');
});

test('Git이 아닌 폴더와 커밋 없는 저장소는 원본에서 대신 실행하지 않고 까닭과 해결 방법을 보이며, 고치면 저절로 시작한다', { timeout }, async (t) => {
  const s = await stage(t), plain = join(s.home, 'plain');
  mkdirSync(plain);
  const { id } = await project(s.hub, s.device, plain, '일반 폴더');
  await s.hub.api('PUT', `/projects/${id}/worktree`, { enabled: true });
  const task = (await s.hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: 'write-late', instructions: 'Fixture job: write-late', worktree: false })).id;
  const wait = (await s.until(task, (x) => x.queueWait?.includes('만들 수 없어'), 'Git이 아닌 폴더')).queueWait;
  assert.match(wait, /^Worktree를 만들 수 없어 기다립니다: .+ Git 저장소로 만들어 첫 커밋을 하거나/);
  await eventually(async () => (await s.hub.api('GET', `/projects/${id}/messages`)).some((m: any) => m.body.includes('will not start') && m.body.includes('첫 커밋')), '총괄에게 한 번 알림');
  await quiet();
  assert.deepEqual([(await s.show(task)).status, readdirSync(plain)], ['queued', []]);
  await browser(s.home, s.hub.origin, async (b) => {
    const row = `[data-row="${task}"]`;
    await b.open(`/p/${id}/tasks`);
    await b.text(row, '첫 커밋을 하거나');
    await b.text(`#task-checkout-list-${task}`, 'Worktree 예정');
    await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await b.wait(`${el(row)}.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth`, '좁은 화면에서 넘치지 않음');
    await b.open('/settings');
    await b.text('main', '원본에서 대신 실행하지 않습니다');
  });
  s.git(plain, 'init', '--quiet', '--initial-branch=main', '--template='); writeFileSync(join(plain, 'a.txt'), 'a\n'); s.git(plain, 'add', '.'); s.git(plain, 'commit', '-qm', 'base');
  await eventually(async () => (await s.show(task)).goal?.outcome === 'integration', '저장소를 만들면 주기적으로 다시 보고 시작', 45_000);
  assert.equal(dirname((await s.ran('write-late')).cwd), join(plain, '.worktrees'));
});

// ── 정해 준 답을 하는 기기로 허브의 판단만 본다.

async function bench(t: TestContext, more: object) {
  const f = fixture(t), hub = await f.daemon('hub'), starts: any[] = [], place = { folderPath: '/srv/repo', folderId: '7:1', checkout: '/srv/repo', gitDir: '/srv/repo/.git', repo: '/srv/repo/.git', repoId: '7:2' };
  await hub.api('POST', '/setup', { done: true });
  const info = { workspaceLeases: 1, worktrees: true, worktreeParallel: 1, claudeFolderPermissions: true, backends: ['claude', 'agy'].map((id) => ({ id, label: id, kind: 'cli', ready: true, detail: null })),
    folders: [{ id: 'w', name: 'repo', path: '/srv/repo', access: 'work' }, { id: 'r', name: 'read', path: '/srv/read', access: 'read' }], ...more };
  const ws: WebSocket = await pretend(t, hub, 'sim', info, ({ method, params }: any) => {
    if (method === 'run.start') starts.push(params);
    return { value: method === 'workspace.inspect' ? { workspace: params.folderId === 'w' ? place : { ...place, folderPath: '/srv/read', folderId: '7:9', checkout: '/srv/read', gitDir: '/srv/read/.git', repo: '/srv/read/.git', repoId: '7:8' } }
      : method === 'worktree.inspect' ? { repo: place.repo, workspace: place } : method === 'limits.get' ? { backend: params.backend, at: Date.now(), now: Date.now(), windows: [] } : {} };
  });
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === 'sim' && d.online), '기기 연결');
  const { id: pid } = await hub.api('POST', '/projects', { name: 'sim', backend: 'claude', folders: [{ device_id: 'sim', folder_id: 'w', label: 'repo' }, { device_id: 'sim', folder_id: 'r', label: 'read' }] });
  await hub.api('PUT', `/projects/${pid}/worktree`, { enabled: true, max: 8 });
  const show = async (id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
  const until = (id: number, check: (x: any) => unknown, label: string) => eventually(async () => { const x = await show(id); if (!check(x)) throw new Error(JSON.stringify(x)); return x; }, label);
  const add = async (title: string, o: object = {}, expected = 200) => (await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title, instructions: title, ...o }, expected));
  const begun = (id: number) => eventually(() => starts.find((x) => x.delivery.owner === String(id)), `작업 ${id}의 시작`);
  return { hub, pid, starts, show, until, begun, post: add, add: async (title: string, o?: object): Promise<number> => (await add(title, o)).id,
    report: (patch: object) => ws.send(JSON.stringify({ t: 'info', info: { id: 'sim', name: 'sim', platform: 'linux', version: '0', ...info, ...patch } })),
    emit: (runId: string, seq: number, event: object) => ws.send(JSON.stringify({ t: 'event', runId, seq, event })) };
}

test('구버전 기기의 쓰기와 읽기 작업, 읽기를 강제하지 못하는 AI는 원본에서 시작하지 않고 기다린다', { timeout }, async (t) => {
  const b = await bench(t, {}), blind = await b.add('blind'), read = await b.add('read', { folder: 'read' }), agy = await b.add('agy', { folder: 'read', backend: 'agy' });
  assert.match((await b.until(blind, (x) => x.queueWait, '범위 미상')).queueWait, /구버전이라 수정 경로\(paths\).*업데이트하면 저절로 시작/);
  assert.match((await b.until(read, (x) => x.queueWait, '읽기 고정')).queueWait, /구버전이라 읽기 전용 실행을 보장하지 못합니다/);
  assert.match((await b.until(agy, (x) => x.queueWait, 'Antigravity')).queueWait, /읽기 전용을 강제할 수 있는 AI만/);
  assert.match((await b.post('auto', { folder: undefined }, 409)).error, /수정 경로\(paths\)를 적어야/);
  const scoped = await b.add('scoped', { paths: ['src'], worktree: false });
  assert.deepEqual((await b.begun(scoped)).worktree.paths, ['src'], '경로를 적으면 구버전에서도 격리한다');
  await quiet();
  assert.equal(b.starts.length, 1);

  b.report({ isolation: 1 });
  await b.hub.api('PUT', `/projects/${b.pid}/worktree`, { max: 7 }); // 대기열을 다시 보게 한다
  const pinned = await b.begun(read);
  assert.deepEqual([pinned.readOnly, pinned.worktree], [true, undefined]);
  await quiet();
  assert.deepEqual([(await b.show(blind)).status, (await b.show(agy)).status], ['queued', 'queued']);
  b.report({ isolation: 1, folders: [{ id: 'w', name: 'repo', path: '/srv/repo', access: 'work' }, { id: 'r', name: 'read', path: '/srv/read', access: 'work' }] });
  await b.hub.api('PUT', `/projects/${b.pid}/worktree`, { max: 8 });
  await quiet();
  assert.ok(b.starts.every((x) => x.worktree || x.readOnly), '원본에서 쓸 수 있는 실행은 하나도 보내지 않았다');
});

test('범위를 적지 않은 Worktree는 같은 저장소에서 차례로, 겹치지 않는 범위는 함께 돌며, 만들지 못하면 원본으로 바꾸지 않고 까닭을 보이며 기다린다', { timeout }, async (t) => {
  const b = await bench(t, { isolation: 1 }), one = await b.add('one', { paths: ['src'] }), two = await b.add('two', { paths: ['docs'] }), blind = await b.add('blind'), three = await b.add('three', { paths: ['test'] });
  const first = await b.begun(one), second = await b.begun(two);
  assert.ok(first.worktree.key !== second.worktree.key);
  assert.match((await b.until(blind, (x) => x.queueWait, '범위 미상의 대기')).queueWait, /수정 경로를 적지 않아 범위가 겹칠 수 있는 Worktree/);
  await quiet();
  assert.equal(b.starts.length, 2, '먼저 기다리는 범위 미상 작업을 뒤의 작업이 앞지르지 않는다');
  for (const x of [first, second]) b.emit(x.runId, 1, { t: 'end', ok: true, text: '```aoz\n{"do":"task.result","status":"partial"}\n```' });
  const alone = await b.begun(blind);
  assert.deepEqual(alone.worktree.paths, []);
  await quiet();
  assert.equal(b.starts.length, 3);
  assert.match((await b.show(three)).queueWait, /수정 경로를 적지 않아/);

  b.emit(alone.runId, 1, { t: 'worktree', worktree: { key: alone.worktree.key, repo: alone.worktree.repo, status: 'error', reason: 'disk is full' } });
  b.emit(alone.runId, 2, { t: 'end', ok: false, text: '', error: 'disk is full' });
  const waiting = await b.until(blind, (x) => x.worktree?.setup, '만들지 못함');
  assert.deepEqual([waiting.status, waiting.goal, waiting.worktree.setup.state], ['queued', null, 'retrying']);
  assert.match(waiting.queueWait, /원본에서 대신 실행하지 않습니다: disk is full.*저절로 다시 시도합니다/);
  await b.begun(three);
  await b.hub.api('POST', `/tasks/${blind}/send`, { text: '다시' });
  await quiet();
  assert.ok(b.starts.every((x) => x.worktree), '다시 시켜도 원본에서 시작하지 않는다');
});
