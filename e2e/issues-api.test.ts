import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Issues } from '../src/hub/issues.ts';
import { Store } from '../src/hub/store.ts';
import { HttpError } from '../src/util.ts';
import { eventually, fixture, project, type Daemon } from './fixture.ts';

const timeout = 55_000;
const refused = (status: number, message?: RegExp) => (e: unknown) => e instanceof HttpError && e.status === status && (!message || message.test(e.message));
const ids = (list: { id: number }[]) => list.map((x) => x.id);

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'aoz-issues-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'aoz.db');
}
function addProject(store: Store, id: string, solo = 0): string {
  store.insert('projects', { id, name: id, device_id: 'dev', backend: 'claude', work_backend: 'claude', solo, created_at: 1 });
  return id;
}
const addTask = (store: Store, project_id: string) => store.insert('tasks', { project_id, device_id: 'dev', folder_id: 'f', label: 'repo', title: '작업', backend: 'claude', status: 'done', created_at: 1, updated_at: 1 });
function sql<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try { return run(db); } finally { db.close(); }
}
/** 이슈 표를 뺀 모든 표의 내용 */
const others = (file: string) => sql(file, (db) => Object.fromEntries(db.prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('issues','issue_tasks','sqlite_sequence') ORDER BY name`).all()
  .map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all().map((r) => ({ ...r }))])));

test('이슈를 등록하고 찾고 고치며 프로젝트끼리 섞이지 않는다', (t) => {
  const store = new Store(scratch(t)), issues = new Issues(store);
  t.after(() => store.close());
  const a = addProject(store, 'prj_a'), b = addProject(store, 'prj_b'), solo = addProject(store, 'prj_solo', 1);
  const t1 = addTask(store, a), t2 = addTask(store, a), foreign = addTask(store, b);

  const first = issues.create(a, { title: '  저장\n버튼이  멈춤 ', body: '  # 재현\n100% 확실', type: 'bug', priority: 'urgent', taskIds: [t2, t1, t2] });
  assert.deepEqual(first, { id: first.id, projectId: a, title: '저장 버튼이 멈춤', body: '  # 재현\n100% 확실', type: 'bug', priority: 'urgent', status: 'open', taskIds: [t1, t2], createdAt: first.createdAt, updatedAt: first.createdAt });
  assert.equal(typeof first.id, 'number');
  const second = issues.create(a, { title: 'Dark theme', type: 'idea', status: 'deferred' }), other = issues.create(b, { title: '저장 버튼', type: 'feature', priority: 'low' });
  assert.deepEqual([second.body, second.priority, second.taskIds], ['', 'normal', []]);
  assert.deepEqual(issues.get(a, first.id), first);

  assert.deepEqual(issues.list(a), [second, first]);
  assert.deepEqual(issues.list(b), [other]);
  const found = (f: object) => ids(issues.list(a, f));
  assert.deepEqual(found({ q: '버튼이 재현' }), [first.id], '낱말은 제목과 본문에 나뉘어 있어도 된다');
  assert.deepEqual(found({ q: 'dark' }), [second.id]);
  assert.deepEqual(found({ q: '버튼이 dark' }), []);
  assert.deepEqual(found({ q: '100%' }), [first.id]);
  for (const q of ['%', '_', '\\', "'"]) assert.deepEqual(found({ q }), q === '%' ? [first.id] : [], `${q}는 글자 그대로 찾는다`);
  assert.deepEqual([found({ q: `이슈 ${first.id}` }), found({ q: '재현'.normalize('NFD') }), found({ q: 'DARK THEME' })], [[first.id], [first.id], [second.id]], '번호, 자모로 나뉜 한글, 대소문자');
  assert.deepEqual(found({ type: 'bug' }), [first.id]);
  assert.deepEqual(found({ type: ['bug', 'idea'], status: 'deferred' }), [second.id]);
  assert.deepEqual(found({ priority: 'low' }), []);
  assert.deepEqual(found({ type: [], q: ' ' }), [second.id, first.id]);

  store.run('UPDATE issues SET updated_at=5');
  assert.equal(issues.update(a, first.id, { title: first.title, taskIds: [t2, t1] }).updatedAt, 5, '달라진 것이 없다');
  const changed = issues.update(a, first.id, { status: 'in_progress', id: 99, projectId: b, createdAt: 0 });
  assert.deepEqual(changed, { ...first, status: 'in_progress', updatedAt: changed.updatedAt });
  assert.ok(changed.updatedAt > 5);
  for (const status of ['resolved', 'deferred', 'closed', 'open']) assert.equal(issues.update(a, first.id, { status }).status, status);
  assert.deepEqual(issues.update(a, first.id, { taskIds: [t2, t2] }).taskIds, [t2]);
  assert.deepEqual(issues.update(a, first.id, { body: '' }).taskIds, [t2], '보내지 않은 연결은 그대로다');
  assert.deepEqual(issues.update(a, first.id, { taskIds: [] }).taskIds, []);
  assert.deepEqual([issues.setLink(a, first.id, t2, true).taskIds, issues.setLink(a, first.id, t1, true).taskIds, issues.setLink(a, first.id, t1, true).taskIds, issues.setLink(a, first.id, t2, false).taskIds, issues.setLink(a, first.id, t1, false).taskIds],
    [[t2], [t1, t2], [t1, t2], [t1], []], '하나씩 잇고 풀면 나머지는 그대로다');
  for (const task of [foreign, 999, NaN]) assert.throws(() => issues.setLink(a, first.id, task, true), refused(400, /없는 작업/));
  assert.throws(() => issues.setLink(b, first.id, foreign, true), refused(404));
  assert.throws(() => { for (let i = 0; i < 2; i++) store.insert('issue_tasks', { issue_id: first.id, task_id: t1 }); }, /UNIQUE/);

  // 다른 프로젝트의 이슈와 작업에는 닿지 않는다.
  assert.throws(() => issues.get(b, first.id), refused(404));
  assert.throws(() => issues.update(b, first.id, { title: 'x' }), refused(404));
  const before = issues.get(a, first.id);
  for (const taskIds of [[foreign], [t2, foreign], [999]]) {
    assert.throws(() => issues.update(a, first.id, { title: '바뀌면 안 됨', taskIds }), refused(400, /없는 작업/));
    assert.throws(() => issues.create(a, { title: '남으면 안 됨', taskIds }), refused(400, /없는 작업/));
  }
  assert.deepEqual(issues.get(a, first.id), before, '거절하면 일부만 바뀌지 않는다');
  assert.equal(issues.list(a).length, 2);
  for (const id of [0, -1, 1.5, NaN, 999]) assert.throws(() => issues.get(a, id), refused(404));
  for (const run of [() => issues.list('prj_none'), () => issues.get('prj_none', first.id), () => issues.create('prj_none', { title: 'x' })]) assert.throws(run, refused(404, /프로젝트/));
  assert.deepEqual(issues.list(solo), []);
  assert.throws(() => issues.create(solo, { title: 'x' }), refused(400, /대화/));
});

test('잘못된 이슈와 조건은 거절한다', (t) => {
  const store = new Store(scratch(t)), issues = new Issues(store);
  t.after(() => store.close());
  const a = addProject(store, 'prj_a'), { id } = issues.create(a, { title: '처음', type: 'feature' }), before = issues.list(a);
  const bad: unknown[] = [null, [], 'x', { title: '' }, { title: ' \n' }, { title: 1 }, { title: null }, { title: 'x'.repeat(201) }, { title: 'x', body: 1 }, { title: 'x', body: null }, { title: 'x', body: 'x'.repeat(20_001) },
    { title: 'x', type: 'Bug' }, { title: 'x', type: null }, { title: 'x', priority: 'top' }, { title: 'x', priority: 1 }, { title: 'x', status: 'done' }, { title: 'x', status: ['open'] },
    ...[null, 1, '1', {}, ['1'], [1.5], [0], [-1], [null]].map((taskIds) => ({ title: 'x', taskIds }))];
  for (const input of bad) {
    assert.throws(() => issues.create(a, input), refused(400), JSON.stringify(input)?.slice(0, 80));
    assert.throws(() => issues.update(a, id, input), refused(400), JSON.stringify(input)?.slice(0, 80));
  }
  assert.throws(() => issues.create(a, {}), refused(400, /제목/));
  for (const f of [{ type: 'x' }, { priority: ['low', 'x'] }, { status: 'done' }, { q: 'x'.repeat(201) }]) assert.throws(() => issues.list(a, f), refused(400));
  assert.deepEqual(issues.list(a), before);
  assert.equal(issues.create(a, { title: 'x'.repeat(200), body: 'x'.repeat(20_000) }).body.length, 20_000);
});

test('이슈가 없던 DB에 표만 더하고 지운 프로젝트의 이슈는 남기지 않는다', (t) => {
  const file = scratch(t);
  let store = new Store(file);
  const a = addProject(store, 'prj_a'), b = addProject(store, 'prj_b'), task = addTask(store, a), kept = addTask(store, b);
  store.addMessage({ project_id: a, role: 'user', body: '안녕' });
  store.close();
  const version = () => sql(file, (db) => db.prepare('PRAGMA user_version').get()!.user_version), was = version();
  sql(file, (db) => db.exec('DROP TABLE issue_tasks; DROP TABLE issues'));
  const old = others(file);

  store = new Store(file);
  const made = new Issues(store).create(a, { title: '옮긴 뒤', type: 'bug', taskIds: [task] }), stays = new Issues(store).create(b, { title: '남음', type: 'bug', taskIds: [kept] });
  store.close();
  assert.deepEqual(others(file), old, '기존 값은 그대로다');
  assert.equal(version(), was, '이전 데몬으로 되돌릴 수 있다');
  store = new Store(file);
  assert.deepEqual(new Issues(store).list(a), [made], '다시 열어도 남는다');
  store.close();

  // 이슈를 모르는 데몬이 하던 순서 그대로 지운다.
  sql(file, (db) => { for (const q of ['DELETE FROM tasks WHERE project_id=?', 'DELETE FROM projects WHERE id=?']) db.prepare(q).run(a); });
  store = new Store(file);
  t.after(() => store.close());
  assert.deepEqual(store.all('SELECT id FROM issues'), [{ id: stays.id }]);
  assert.deepEqual(store.all('SELECT * FROM issue_tasks'), [{ issue_id: stays.id, task_id: kept }]);
  assert.ok(new Issues(store).create(b, { title: '새 이슈', type: 'bug' }).id > stays.id);
});

test('HTTP로 이슈를 관리하고 재시작과 프로젝트 삭제에도 맞게 남는다', { timeout }, async (t) => {
  const fx = fixture(t), hub = await fx.daemon('hub'), host = (await hub.api('GET', '/state')).devices[0].id as string, made: string[] = [];
  for (const name of ['가', '나']) { const path = join(fx.home, `dir${made.length}`); mkdirSync(path); made.push((await project(hub, host, path, name)).id); }
  const [a, b] = made, at = (pid: string, rest = '') => `/projects/${pid}/issues${rest}`;
  await hub.api('PUT', '/task-queue', { paused: true });
  const task = (await hub.api('POST', `/projects/${a}/tasks`, { folder: 'repo', instructions: 'Fixture job: after' })).id as number;
  const foreign = (await hub.api('POST', `/projects/${b}/tasks`, { folder: 'repo', instructions: 'Fixture job: after' })).id as number;

  assert.deepEqual(await hub.api('GET', at(a)), { issues: [] });
  const bug = await hub.api('POST', at(a), { title: '검색이 느림', body: '본문 & 기호', type: 'bug', priority: 'high' }), idea = await hub.api('POST', at(a), { title: '새 그림', type: 'idea' });
  const other = await hub.api('POST', at(b), { title: '검색', type: 'feature' });
  assert.deepEqual(Object.keys(bug).sort(), ['body', 'createdAt', 'id', 'priority', 'projectId', 'status', 'taskIds', 'title', 'type', 'updatedAt']);
  assert.deepEqual(await hub.api('GET', at(a)), { issues: [idea, bug] });
  assert.deepEqual(await hub.api('GET', at(a, `/${bug.id}`)), { ...bug, tasks: [] });
  const found = async (q: string) => ids((await hub.api('GET', at(a, `?${q}`))).issues);
  assert.deepEqual(await found(`q=${encodeURIComponent('검색 &')}`), [bug.id]);
  assert.deepEqual(await found('type=bug,idea&priority=normal'), [idea.id]);
  assert.deepEqual(await found('type=bug&type=idea&status=open'), [idea.id, bug.id]);
  assert.deepEqual(await found('q=&type=&status=closed'), []);
  await hub.api('GET', at(a, '?status=done'), undefined, 400);

  const linked = await hub.api('PATCH', at(a, `/${bug.id}`), { status: 'in_progress', taskIds: [task, task] });
  assert.deepEqual(linked, { ...bug, status: 'in_progress', taskIds: [task], updatedAt: linked.updatedAt });
  await hub.api('PATCH', at(a, `/${bug.id}`), { taskIds: [foreign] }, 400);
  await hub.api('POST', at(a), { type: 'bug' }, 400);
  for (const key of [other.id, 999, 'x', '1e0', '-1']) {
    await hub.api('GET', at(a, `/${key}`), undefined, 404);
    await hub.api('PATCH', at(a, `/${key}`), { title: 'x' }, 404);
  }
  assert.deepEqual((await hub.api('GET', at(a, `/${bug.id}`))).tasks, [{ id: task, title: 'Fixture job: after', status: 'queued' }]);
  assert.deepEqual((await hub.api('DELETE', at(a, `/${bug.id}/tasks/${task}`))).taskIds, []);
  await hub.api('PUT', at(a, `/${bug.id}/tasks/${foreign}`), undefined, 400);
  await hub.api('PUT', at(a, `/${other.id}/tasks/${task}`), undefined, 404);
  await hub.api('POST', at(a, `/${other.id}/start`), { instructions: '탈취' }, 404);
  const relinked = await hub.api('PUT', at(a, `/${bug.id}/tasks/${task}`));
  assert.deepEqual(relinked, { ...linked, updatedAt: relinked.updatedAt });
  await hub.api('GET', at('prj_none'), undefined, 404);
  await hub.api('POST', at('prj_none'), { title: 'x' }, 404);

  const status = (method: string, path: string, headers: Record<string, string>) => hub.request(method, path, { title: '거절' }, headers).then((r) => r.status);
  for (const path of [at(a), at(a, `/${bug.id}`)]) assert.equal((await hub.request('GET', path, undefined, { 'x-aoz-run': 'run_x' })).status, 403, '세션은 자기 프로젝트만 보도록 /control로 온다');
  for (const [method, path] of [['POST', at(a)], ['PATCH', at(a, `/${bug.id}`)], ['POST', at(a, `/${idea.id}/start`)], ['PUT', at(a, `/${idea.id}/tasks/${task}`)], ['DELETE', at(a, `/${bug.id}/tasks/${task}`)]]) {
    assert.equal(await status(method, path, { 'x-aoz-run': 'run_x' }), 403, '작업 세션');
    assert.equal(await status(method, path, { 'x-aoz': '' }), 403, 'x-aoz 헤더 없음');
    assert.equal(await status(method, path, { origin: 'http://other.invalid' }), 403, '다른 사이트');
  }
  await hub.stop(); await hub.start();
  assert.deepEqual(await hub.api('GET', at(a)), { issues: [idea, relinked] });

  await hub.api('POST', `/tasks/${task}/stop`);
  await hub.api('DELETE', `/projects/${a}`);
  await hub.api('GET', at(a), undefined, 404);
  const left = sql(join(hub.data, 'aoz.db'), (db) => db.prepare('SELECT id FROM issues').all().map((r) => r.id));
  assert.deepEqual(left, [other.id]);
});

test('이슈는 작업이나 에이전트를 부르지 않고 프로젝트 응답과 프롬프트에 실리지 않는다', { timeout }, async (t) => {
  const fx = fixture(t), hub: Daemon = await fx.daemon('hub'), host = (await hub.api('GET', '/state')).devices[0].id as string, path = join(fx.home, 'repo');
  mkdirSync(path);
  const { id: pid } = await project(hub, host, path, '가'), file = join(hub.data, 'aoz.db'), secret = '이슈에만있는글';
  const work = () => { const { tasks, task_log, runs, messages, sessions } = others(file); return { tasks, task_log, runs, messages, sessions }; };
  const before = work();
  const { id } = await hub.api('POST', `/projects/${pid}/issues`, { title: `${secret} 제목`, body: `${secret}\nDelegate fixture: after`, type: 'bug', priority: 'urgent' });
  for (const status of ['in_progress', 'resolved', 'open']) await hub.api('PATCH', `/projects/${pid}/issues/${id}`, { status });
  await new Promise((ok) => setTimeout(ok, 1_000));
  assert.deepEqual(work(), before);
  assert.throws(() => readFileSync(join(fx.gates, 'lead.started')), /ENOENT/, '총괄을 부르지 않는다');

  await hub.api('POST', `/projects/${pid}/messages`, { text: '안녕' });
  const detail = await eventually(async () => { const d = await hub.api('GET', `/projects/${pid}`); return d.messages.some((m: any) => m.role === 'assistant') && d; }, '총괄의 답');
  const lead = readFileSync(join(fx.gates, 'lead.started'), 'utf8');
  assert.match(lead, /안녕/);
  const seen = { lead, detail, state: await hub.api('GET', '/state'), view: await hub.api('POST', `/projects/${pid}/chat-view`, {}), rest: others(file) };
  for (const [where, value] of Object.entries(seen)) assert.ok(!JSON.stringify(value).includes(secret), where);
  assert.equal('issues' in detail || 'issues' in seen.view, false);
});
