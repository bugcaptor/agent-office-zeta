import { home } from './helpers.ts';
import { file, HOUR, LimitDevice, MIN, settle, setup, START, win } from './limit-device.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ADAPTERS } from '../src/cli/adapters.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { chromeSession, eventually } from './chat-chrome.ts';

const PIN = 'example-123', policy = join(home, 'fallback.json');
const open = { access: 'work', systemFile: null, newSession: 'new-s' } as const;
function catalog(dev: LimitDevice) {
  dev.models = { codex: ['gpt-one', 'gpt-two'], claude: ['opus', 'haiku'], agy: ['gemini'], pi: ['one/model', 'two/model'] };
  dev.modelEfforts = { codex: { 'gpt-one': ['medium', 'high'], 'gpt-two': ['low'] }, claude: { opus: ['high'], haiku: [] }, pi: { 'one/model': ['off'], 'two/model': ['off'] } };
}
function office(t: TestContext, store?: Store) {
  const s = setup(t, { store }); catalog(s.dev);
  s.engine.fallback.setPin(undefined, PIN, false);
  t.after(() => s.engine.pause());
  return { ...s, change: (id: number, body: Parameters<typeof s.engine.changeTaskExecution>[1]) => s.engine.changeTaskExecution(id, body) };
}
const cross = { confirmed: true, pin: PIN };

// A normal folder queue cannot be reordered by editing a task, including when a lookup takes time.
test('일반 대기: 작업 하나만 제자리에서 바꾸고 대기 순서와 실제 어댑터 인자를 보존한다', async (t) => {
  const s = office(t), p = s.project('project');
  s.store.update('projects', { id: p }, { work_model: 'gpt-one', work_effort: 'medium' });
  const beforeProject = s.store.project(p);
  s.store.insert('characters', { id: 'face', name: 'face', created_at: 1 });
  const blocker = await s.start(p, { folder: 'repo' });
  const first = await s.start(p, { folder: 'repo', title: '제목', instructions: '이 지시만' });
  const second = await s.start(p, { folder: 'repo', instructions: '그 다음' });
  const before = s.task(first), neighbor = s.task(second);
  assert.equal(before.status, 'queued'); assert.equal(s.hold(first), null);
  assert.deepEqual(s.control.projectTasks(p).find((t) => t.id === first)?.execution, { source: 'next', backend: 'codex', model: 'gpt-one', effort: 'medium', effortState: 'configured' });
  await assert.rejects(s.change(first, { backend: 'claude', model: 'opus' }), /동의/);
  await assert.rejects(s.change(first, { backend: 'claude', model: 'opus', confirmed: true }), /승인 암호/);
  const saved = await s.control.run('task configure', { task: first, backend: 'claude', model: 'opus', effort: 'high', ...cross }) as any;
  assert.deepEqual([saved.id, saved.status, saved.backend, saved.model, saved.effort], [first, 'queued', 'claude', 'opus', 'high']);
  assert.deepEqual(s.task(first), { ...before, backend: 'claude', model: 'opus', effort: 'high', updated_at: s.task(first).updated_at });
  assert.deepEqual(s.task(second), neighbor); assert.deepEqual(s.store.project(p), beforeProject);
  assert.equal(s.runs(first).length, 0);
  await settle(); // 한도를 확인 중인 작업을 건너뛰는 기존 정책과, 폴더의 FIFO를 구분한다.
  await s.finish(blocker);
  assert.deepEqual([s.task(first).status, s.task(second).status], ['running', 'queued']);
  const spec = s.dev.specs.find((sp) => sp.runId === s.runs(first)[0].id)!;
  assert.deepEqual([spec.backend, spec.model, spec.effort, spec.session, spec.folderId], ['claude', 'opus', 'high', undefined, 'f1']);
  const { args, stdin } = ADAPTERS.claude.launch(spec, open);
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4), ['--model', 'opus', '--effort', 'high']);
  assert.match(stdin, /Task: 제목\n\n이 지시만$/); assert.doesNotMatch(stdin, /earlier_work|그 다음/);
  assert.equal(s.runs(first)[0].meta.effort, 'high');
  await s.finish(first); assert.equal(s.task(second).status, 'running');
});

test('실행 기기의 모델별 effort만 허용한다. 오프라인, 제거된 CLI, 목록 실패, 옛 기기 응답은 안전하게 처리한다', async (t) => {
  const s = office(t), p = s.project('project');
  await s.start(p, { folder: 'repo' });
  const id = await s.start(p, { folder: 'repo' }), before = s.task(id);
  assert.deepEqual((await s.engine.taskExecution.options(id)).models, [{ id: 'gpt-one', efforts: ['medium', 'high'] }, { id: 'gpt-two', efforts: ['low'] }]);
  for (const args of [{ model: 123 }, { effort: {} }, { backend: 'unknown' }, { model: 'invented' }, { model: 'gpt-two', effort: 'high' }, { effort: 'xhigh' }])
    await assert.rejects(s.change(id, args), { status: 400 });
  await assert.rejects(s.change(id, { backend: 'agy', ...cross }), /모델을 지정/);
  s.dev.missing = ['claude']; await assert.rejects(s.change(id, { backend: 'claude', model: 'opus', ...cross }), /사용할 수 없는/);
  s.dev.models.claude = []; s.dev.missing = [];
  await assert.rejects(s.change(id, { backend: 'claude', model: 'opus', ...cross }), /모델 목록/);
  delete s.dev.modelEfforts.codex;
  assert.deepEqual((await s.engine.taskExecution.options(id)).models.map((m) => m.efforts), [[], []]);
  await assert.rejects(s.change(id, { model: 'gpt-one', effort: 'high' }), /지원이 확인되지 않은/);
  assert.deepEqual(s.task(id), before);
  s.store.insert('devices', { id: 'dev_remote', token_hash: 'synthetic', info: { ...s.dev.info(), id: 'dev_remote' }, last_seen: 1 });
  s.store.update('tasks', { id }, { device_id: 'dev_remote' });
  await assert.rejects(s.engine.taskExecution.options(id), { status: 503 });
  await assert.rejects(s.change(id, { model: 'gpt-one' }), { status: 503 });
  assert.equal(s.engine.taskExecution.view(s.task(id))?.online, false);
  assert.equal(s.task(id).model, null);
});

test('구독 대기: 새 계정과 모델의 한도를 다시 읽고 종전 후보·허용·예약을 폐기하여 수동 선택을 유지한다', async (t) => {
  const db = join(home, 'task-settings.db'), store = new Store(db), s = office(t, store), p = s.project('project'), f = s.engine.fallback;
  s.dev.windows = { codex: [win('5시간', 100)], claude: [win('5시간', 99)], agy: [win('5시간 Gemini', 4)] };
  s.dev.account.claude = 'new-account';
  await f.set({ services: { agy: { model: 'gemini' } } });
  const id = await s.start(p, { model: 'gpt-one', effort: 'medium' });
  const old = s.hold(id)!, options = f.choices(s.task(id)) as any, agy = options.options.find((o: any) => o.backend === 'agy');
  assert.equal(old.kind, 'exhausted'); assert.equal(agy.ok, true);
  f.wait(id, true);
  const oldWait = readFileSync(policy, 'utf8'), oldQuota = { ...JSON.parse(readFileSync(file, 'utf8')), allowed: [id] };
  await f.set({ pin: PIN, mode: 'auto', services: { agy: { auto: true } } });
  await s.change(id, { backend: 'claude', model: 'opus', effort: 'high', ...cross }); await settle();
  assert.deepEqual([s.task(id).status, s.hold(id)?.backend, s.hold(id)?.kind, f.brief(id).waiting], ['queued', 'claude', 'short', false]);
  assert.equal((f.choices(s.task(id)) as any).pinned, true);
  assert.equal((f.choices(s.task(id)) as any).options.find((o: any) => o.backend === 'agy').allowed, false);
  await assert.rejects(s.engine.approveSwitch(s.task(id), { to: 'agy', token: agy.token, pin: PIN }), /다시 보고/);
  assert.equal(s.work(), 0);
  s.engine.pause(); store.close();
  // Simulate a restart after SQLite committed but before the auxiliary files were cleaned up.
  writeFileSync(file, JSON.stringify(oldQuota)); writeFileSync(policy, oldWait);
  const restored = new Store(db, { epoch: 6 }), again = setup(t, { keep: true, store: restored, dev: s.dev });
  t.after(() => { again.engine.pause(); restored.close(); });
  again.engine.start(); again.engine.stop(); await settle();
  assert.deepEqual([again.task(id).model, again.task(id).effort, again.hold(id)?.backend, again.engine.fallback.brief(id).waiting, again.work()], ['opus', 'high', 'claude', false, 0]);
  assert.equal(again.control.projectTasks(p)[0].requested, null);
  s.dev.windows.claude = [win('5시간', 10, START + 3 * HOUR)]; s.dev.forget(); await again.pass(31 * MIN);
  assert.deepEqual([again.task(id).status, again.runs(id).length, again.runs(id)[0].meta.quota.account, again.runs(id)[0].meta.quota.effort], ['running', 1, 'new-account', 'high']);
});

test('모델별 구독 대기와 진행 중인 지금 실행 요청을 새 설정으로 재평가한다', async (t) => {
  const s = office(t), p = s.project('project');
  s.dev.windows.codex = [win('5시간 gpt-one', 98), win('5시간 gpt-two', 100)];
  const id = await s.start(p, { model: 'gpt-one', effort: 'medium' });
  assert.equal(s.hold(id)?.kind, 'short');
  const read = s.dev.call.bind(s.dev);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  t.mock.method(s.dev, 'call', async (m: string, a: any) => { if (m === 'limits.get' && a.force) await gate; return read(m, a); });
  const allow = s.engine.runTask(s.task(id));
  await s.change(id, { model: 'gpt-two', effort: 'low' });
  release(); await assert.rejects(allow, /실행 설정이 바뀌었습니다/); await settle();
  await assert.rejects(s.engine.runTask(s.task(id), 0), /실행 설정이 바뀌었습니다/);
  assert.deepEqual(s.hold(id)?.windows.map((w) => [w.name, w.left]), [['5시간 gpt-two', 0]]);
  assert.equal(s.work(), 0);
});

test('실행 시작 및 두 수정 요청의 경쟁: 이미 실행했으면 거절하고 중복 실행하지 않는다', async (t) => {
  const s = office(t), p = s.project('project'), read = s.dev.call.bind(s.dev);
  let release!: () => void;
  let gate = new Promise<void>((r) => { release = r; });
  t.mock.method(s.dev, 'call', async (m: string, a: any) => { if (m === 'models.list') await gate; return read(m, a); });
  const blocker = await s.start(p, { folder: 'repo' }), q = await s.start(p, { folder: 'repo', model: 'gpt-one' });
  const stale = s.change(q, { effort: 'high' });
  await s.finish(blocker); assert.equal(s.task(q).status, 'running');
  release(); await assert.rejects(stale, { status: 409 }); assert.equal(s.runs(q).length, 1);
  assert.equal(s.runs(q)[0].meta.effort, null);
  const blocked = await s.start(p, { folder: 'repo', model: 'gpt-one' });
  gate = new Promise<void>((r) => { release = r; });
  const a = s.change(blocked, { effort: 'high' }), b = s.change(blocked, { effort: 'medium' });
  release();
  const results = await Promise.allSettled([a, b]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.status, 409);
  assert.equal(s.store.all(`SELECT id FROM task_log WHERE task_id=? AND kind='execution'`, blocked).length, 1);
  await s.finish(q); assert.equal(s.runs(blocked).length, 1);
  assert.equal(s.runs(blocked)[0].meta.effort, s.task(blocked).effort);
  await s.finish(blocked);
  await assert.rejects(s.change(blocked, { effort: 'low' }), { status: 409 });
  assert.equal(s.engine.taskExecution.view(s.task(blocked)), null);
  const running = await s.start(p, { folder: 'repo' }), stopping = await s.start(p, { folder: 'repo' });
  await s.engine.stopTask(s.task(stopping)); await s.finish(running);
  await assert.rejects(s.change(stopping, { model: 'gpt-two' }), { status: 409 });
  assert.equal(s.runs(stopping).length, 0);
});

test('설정을 읽는 동안 한 차례 실행을 끝내고 다시 대기해도 처음 대기의 수정을 받아들이지 않는다', async (t) => {
  const s = office(t), p = s.project('project'), read = s.dev.call.bind(s.dev);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  t.mock.method(s.dev, 'call', async (m: string, a: any) => { if (m === 'models.list') await gate; return read(m, a); });
  const blocker = await s.start(p, { folder: 'repo' }), id = await s.start(p, { folder: 'repo', model: 'gpt-one' });
  const editing = s.change(id, { effort: 'high' });
  await s.finish(blocker);
  s.engine.pause();
  s.engine.sendTask(s.task(id), '이어서'); await s.finish(id, 's1');
  assert.deepEqual([s.task(id).status, s.task(id).native_id, s.runs(id).length], ['queued', 's1', 1]);
  release(); await assert.rejects(editing, { status: 409 });
  assert.equal(s.store.taskConfig(id), null);
});

test('task send 재개 대기: 검증된 CLI·모델의 effort만 바뀌고 세션이나 과거 로그를 다른 곳에 보내지 않는다', async (t) => {
  const s = office(t), p = s.project('project');
  const id = await s.start(p, { model: 'gpt-one', effort: 'medium', instructions: 'OLD_SECRET' });
  await s.finish(id, 'same-session');
  s.dev.windows.codex = [win('5시간', 100)]; s.dev.forget(); await s.pass(6 * MIN);
  s.engine.sendTask(s.task(id), 'NEW_ONLY'); await settle();
  assert.deepEqual([s.task(id).status, s.engine.taskExecution.view(s.task(id))?.mode], ['queued', 'effort']);
  assert.deepEqual((await s.engine.taskExecution.options(id)).models.map((m) => m.id), ['gpt-one']);
  await assert.rejects(s.change(id, { backend: 'claude', model: 'opus', ...cross }), /문맥/);
  await assert.rejects(s.change(id, { model: 'gpt-two', effort: 'low' }), /문맥/);
  await s.change(id, { effort: 'high' }); await settle();
  const view = await s.control.run('task show', { task: id }) as any;
  assert.deepEqual([view.executionSource, view.effort, view.lastExecution.effort, s.task(id).next_prompt, s.task(id).native_id], ['next', 'high', 'medium', 'NEW_ONLY', 'same-session']);
  assert.equal(s.control.projectTasks(p)[0].execution.effort, 'high');
  s.dev.windows.codex = [win('5시간', 0, START + 3 * HOUR)]; s.dev.forget(); await s.pass(31 * MIN);
  const run = s.runs(id).at(-1)!, spec = s.dev.specs.find((sp) => sp.runId === run.id)!;
  assert.deepEqual([spec.backend, spec.model, spec.effort, spec.session, spec.prompt], ['codex', 'gpt-one', 'high', 'same-session', 'NEW_ONLY']);
  const args = ADAPTERS.codex.launch(spec, open).args;
  assert.deepEqual(args.slice(-7), ['-m', 'gpt-one', '--effort', 'high', 'resume', 'same-session', '-']);
  s.dev.end(run.id, '', 'No conversation found with session ID'); await settle();
  assert.equal(s.runs(id).length, 2, '실패해도 새 세션으로 로그를 재전송하지 않는다');
  assert.equal(s.task(id).status, 'failed');
  const resumed = await s.control.run('task show', { task: id }) as any;
  assert.deepEqual([resumed.executionSource, resumed.effort, resumed.lastExecution.effort], ['last', 'high', 'high']);
  s.dev.windows.codex = [win('5시간', 100)]; s.dev.forget(); await s.pass(6 * MIN);
  s.engine.sendTask(s.task(id), '다음'); await settle();
  assert.equal(s.engine.taskExecution.view(s.task(id))?.mode, 'locked');
  await assert.rejects(s.change(id, { effort: 'medium' }), /호환성/);
});

async function http(t: TestContext, s: ReturnType<typeof office>) {
  const hub = new HttpHub({ store: s.store, devices: s.devices, engine: s.engine, device: s.dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => hub.close()); await hub.listen(true);
  return `http://127.0.0.1:${(hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port}`;
}

test('HTTP와 CLI 제어 경로는 설정/이력을 구분하고 기존 사용자 경계를 지킨다', async (t) => {
  const s = office(t), p = s.project('project'), origin = await http(t, s);
  const run = await s.start(p, { folder: 'repo' }), id = await s.start(p, { folder: 'repo', model: 'gpt-one' });
  const req = (path: string, body?: object, headers?: Record<string, string>) => fetch(`${origin}/api${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) } : {});
  assert.equal((await req(`/tasks/${id}/execution?backend=codex`)).status, 200);
  assert.equal((await req(`/tasks/${id}/execution`, { effort: 'high' })).status, 403);
  assert.equal((await req(`/tasks/${id}/execution`, { effort: 'high' }, { 'x-aoz': '1', 'x-aoz-run': s.runs(run)[0].id })).status, 403);
  assert.equal((await req('/control', { op: 'task configure', params: { task: id, effort: 'high' }, run: s.runs(run)[0].id }, { 'x-aoz': '1' })).status, 403);
  assert.equal((await req(`/tasks/${id}/execution`, { effort: 'high', revision: 999 }, { 'x-aoz': '1' })).status, 409);
  const patched = await req(`/tasks/${id}/execution`, { effort: 'high', revision: 0 }, { 'x-aoz': '1' });
  assert.equal(patched.status, 200);
  const { task, log } = await (await req(`/tasks/${id}`)).json() as any;
  assert.deepEqual([task.effort, task.lastExecution, task.executionEdit.mode, log.at(-1).kind], ['high', null, 'first', 'execution']);
  assert.equal((await req(`/tasks/${id}/execution`, { effort: 'medium', revision: 0 }, { 'x-aoz': '1' })).status, 409);
  const env = { ...process.env, AOZ_PORT: new URL(origin).port }; delete (env as NodeJS.ProcessEnv).AOZ_RUN;
  const cli = promisify(execFile);
  const models = await cli(process.execPath, ['bin/aoz.mjs', 'task', 'models', String(id)], { env });
  assert.deepEqual(JSON.parse(models.stdout).models[0].efforts, ['medium', 'high']);
  const changed = await cli(process.execPath, ['bin/aoz.mjs', 'task', 'configure', String(id), '--effort', 'medium'], { env });
  assert.equal(JSON.parse(changed.stdout).effort, 'medium');
  assert.equal(s.task(id).effort, 'medium');
});

test('AGY가 보고한 강도 변형을 우선 표시하지만 실행 인자와 세션 모델은 그대로 둔다', async (t) => {
  const s = office(t), p = s.project('project', 'agy');
  s.store.update('projects', { id: p }, { work_model: 'gemini-4-neon-high', work_effort: 'high' });
  const blocker = await s.start(p, { folder: 'repo' });
  const id = await s.start(p, { folder: 'repo' });
  const shown = () => s.control.projectTasks(p).find((task) => task.id === id)!.execution;
  assert.deepEqual(shown(), { source: 'next', backend: 'agy', model: 'gemini-4-neon-high', effort: 'high', effortState: 'model' });
  await s.finish(blocker);
  const run = s.runs(id)[0], spec = s.dev.specs.find((sp) => sp.runId === run.id)!;
  assert.deepEqual([spec.model, spec.effort, shown().model, shown().effort], ['gemini-4-neon-high', 'high', 'gemini-4-neon-high', 'high']);
  for (const event of ADAPTERS.agy.parser(spec, 'agy-session', 'work').line({ event: 'init', conversation_id: 'agy-session', model: 'gemini-4-neon-xhigh' })) s.dev.send(run.id, event);
  assert.deepEqual([shown().model, shown().effort, shown().effortState], ['gemini-4-neon-xhigh', 'xhigh', 'model']);
  await s.finish(id, 'agy-session');
  assert.deepEqual([shown().model, shown().effort, s.runs(id)[0].model, s.task(id).model], ['gemini-4-neon-xhigh', 'xhigh', 'gemini-4-neon-high', 'gemini-4-neon-high']);
});

function recorded(s: ReturnType<typeof office>, projectId: string, task: object, run?: object) {
  const id = s.store.insert('tasks', { project_id: projectId, device_id: s.dev.id, folder_id: 'f1', label: 'repo', title: '이력', backend: 'claude', model: 'current-setting', effort: 'high', status: 'done', created_at: START, updated_at: START, ...task });
  if (run) s.store.insert('runs', { id: `old-${id}`, project_id: projectId, device_id: s.dev.id, task_id: id, kind: 'task', status: 'done', backend: 'codex', started_at: START, ...run });
  return id;
}

test('CLI와 웹 API: 과거 실행의 미확인·기본값·미지원을 구분하고 현재 설정을 빌리지 않는다', async (t) => {
  const s = office(t), p = s.project('project'), origin = await http(t, s);
  s.store.update('projects', { id: p }, { work_model: 'current-project-model', work_effort: 'xhigh' });
  const unknown = recorded(s, p, {}, {});
  const legacyDefault = recorded(s, p, {}, { model: 'old-default', meta: { quota: { effort: '' } } });
  const legacyExplicit = recorded(s, p, {}, { model: 'old-explicit', meta: { quota: { effort: 'medium' } } });
  const explicitDefault = recorded(s, p, {}, { model: 'default-trumps-quota', meta: { effort: null, quota: { effort: 'high' } } });
  const image = recorded(s, p, {}, { backend: 'agy', model: 'gemini-3-pro-image', meta: { effort: null } });
  const notVariant = recorded(s, p, {}, { backend: 'agy', model: 'unlisted-high', meta: {} });
  const unstarted = recorded(s, p, { status: 'stopped' });
  const api = async (path: string) => {
    const r = await fetch(`${origin}/api${path}`);
    assert.equal(r.status, 200, path);
    return r.json() as Promise<any>;
  };
  const list = (await api(`/projects/${p}`)).tasks;
  for (const [id, expected] of [
    [unknown, ['last', 'codex', null, null, 'unknown']],
    [legacyDefault, ['last', 'codex', 'old-default', null, 'auto']],
    [legacyExplicit, ['last', 'codex', 'old-explicit', 'medium', 'configured']],
    [explicitDefault, ['last', 'codex', 'default-trumps-quota', null, 'auto']],
    [image, ['last', 'agy', 'gemini-3-pro-image', null, 'unsupported']],
    [notVariant, ['last', 'agy', 'unlisted-high', null, 'unknown']],
    [unstarted, ['none', 'claude', 'current-setting', null, 'unknown']],
  ] as const) {
    const view = ({ source, backend, model, effort, effortState }: any) => [source, backend, model, effort, effortState];
    assert.deepEqual(view(list.find((x: any) => x.id === id).execution), expected);
    assert.deepEqual(view((await api(`/tasks/${id}`)).task.execution), expected);
    const shown = await s.control.run('task show', { task: id }) as any;
    assert.deepEqual(view({ ...shown, source: shown.executionSource }), expected);
  }
  const env = { ...process.env, AOZ_PORT: new URL(origin).port, AOZ_RUN: '' };
  const { stdout } = await promisify(execFile)(process.execPath, ['bin/aoz.mjs', 'task', 'show', String(unknown)], { env });
  const shown = JSON.parse(stdout);
  assert.deepEqual([shown.backend, shown.model, shown.effort, shown.effortState, shown.executionSource], ['codex', null, null, 'unknown', 'last']);
});

const chrome = process.env.AOZ_TEST_CHROME;
for (const width of [1440, 390]) test(`Chrome ${width}px: 대기 상세에서 기기의 모델과 effort를 고르고 저장한다`, { skip: !chrome, timeout: 45_000 }, async (t) => {
  const s = office(t), pid = s.project('prj_000000000092'), origin = await http(t, s);
  s.dev.windows.codex = [win('5시간', 100)]; s.dev.windows.claude = [win('5시간', 98)];
  const q = await s.start(pid, { model: 'gpt-one' });
  await chromeSession(chrome!, join(home, `execution-${width}`), async ({ send, js, errors }) => {
    const until = (value: string, label: string) => eventually(() => js(value), label);
    await send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: width < 500 });
    await send('Page.navigate', { url: `${origin}/p/${pid}/tasks/${q}` });
    const click = (text: string, scope = 'body') => until(`(() => { const b = [...document.querySelectorAll('${scope} button')].find(x => x.textContent.trim() === ${JSON.stringify(text)} && !x.disabled); b?.click(); return !!b; })()`, text);
    const select = (n: number, value: string) => until(`(() => { const x = document.querySelectorAll('dialog select')[${n}]; if (!x || x.disabled || ![...x.options].some(o => o.value === '${value}')) return false; x.value='${value}'; x.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, value);
    await until(`document.querySelector('.hold')?.textContent.includes('구독 한도를 다 써서')`, '기존 회복 대기');
    await click('실행 설정 변경');
    await select(0, 'claude'); await select(1, 'opus'); await select(2, 'high');
    assert.deepEqual(await js(`Array.from(document.querySelectorAll('dialog select')[2].options, o => o.value)`), ['', 'high']);
    assert.equal(await js(`document.querySelector('dialog .primary').disabled`), true);
    assert.ok(await js(`document.querySelector('dialog .outside').textContent.includes('Anthropic')`));
    assert.ok(await js(`document.querySelector('dialog').getBoundingClientRect().right <= innerWidth`));
    await js(`document.querySelector('dialog input[type=checkbox]').click(); { const p = document.querySelector('dialog input[type=password]'); p.value = '${PIN}'; p.dispatchEvent(new Event('input', { bubbles:true })); }`);
    await click('저장', 'dialog');
    await until(`!document.querySelector('dialog') && document.querySelector('.panel').textContent.includes('다음 실행: Claude Code opus · Effort: high')`, '변경된 예정 설정');
    await until(`document.querySelector('.hold')?.textContent.includes('2% 남음') && document.querySelector('.log .execution')?.textContent.includes('실행 설정 변경')`, '새 대기 사유와 변경 이력');
    assert.deepEqual([s.task(q).backend, s.task(q).status, s.work()], ['claude', 'queued', 0]);
    s.dev.windows.claude = [win('5시간', 0, START + 3 * HOUR)]; s.dev.forget(); await s.pass(31 * MIN);
    await until(`!document.querySelector('[data-row="execution-settings"]') && document.querySelector('.panel').textContent.includes('현재 실행')`, '실행이 시작되면 변경 버튼이 사라짐');
    assert.deepEqual(errors, []);
  });
});

test('Chrome 작업 목록·상세: 실제 CLI 배지와 Effort, 320px 다크 모드에서 긴 모델명 줄바꿈', { skip: !chrome, timeout: 35_000 }, async (t) => {
  const s = office(t), pid = s.project('prj_000000000093'), origin = await http(t, s);
  const long = `provider/${'verylongmodel'.repeat(12)}-high`;
  const pi = recorded(s, pid, { title: '긴 모델' }, { backend: 'pi', model: long, meta: { effort: 'off' } });
  const agy = recorded(s, pid, { title: 'AGY' }, { backend: 'agy', model: 'gemini-4-neon-xhigh' });
  const codex = recorded(s, pid, { title: 'Codex' }, { model: 'gpt-one', meta: { effort: null } });
  const claude = recorded(s, pid, { title: 'Claude' }, { backend: 'claude', model: 'opus' });
  const image = recorded(s, pid, { title: '미지원' }, { backend: 'agy', model: 'gemini-3-pro-image' });
  const router = recorded(s, pid, { title: 'API 대기', status: 'queued', backend: 'openrouter', model: 'provider/api-model', effort: 'medium' });
  await chromeSession(chrome!, join(home, 'task-effort'), async ({ send, js, errors }) => {
    const row = (id: number) => `document.querySelector('.tasks [data-row="${id}"]')`;
    const model = (id: number) => `${row(id)}.querySelector('.task-model')`;
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${origin}/p/${pid}/tasks` });
    await eventually(() => js(`!!${row(router)}`), '작업 목록');
    assert.deepEqual(await js(`[${[pi, agy, codex, claude, image, router].map((id) => `${model(id)}.querySelector('.backend-badge').title`)}]`), ['Pi', 'Antigravity', 'Codex', 'Claude Code', 'Antigravity', 'OpenRouter API']);
    assert.match(await js(`${model(pi)}.textContent`), /-high · off$/);
    assert.equal(await js(`${model(agy)}.textContent`), 'Antigravity gemini-4-neon-xhigh');
    assert.match(await js(`${model(codex)}.textContent`), /자동/);
    assert.match(await js(`${model(claude)}.textContent`), /미확인/);
    assert.match(await js(`${model(image)}.textContent`), /미지원/);
    assert.match(await js(`${model(router)}.textContent`), /api-model · medium$/);
    assert.ok(await js(`!!${row(pi)}.querySelector('.task-machine')`));
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    assert.ok(await js(`matchMedia('(prefers-color-scheme: dark)').matches && ${row(pi)}.scrollWidth <= ${row(pi)}.clientWidth`));
    const detail = `document.querySelector('.panel .lead')`;
    await js(`${row(pi)}.querySelector('a').click()`);
    await eventually(() => js(`${detail}?.textContent.includes('Effort: off')`), '긴 모델의 상세');
    assert.ok(await js(`${detail}.scrollWidth <= ${detail}.clientWidth`));
    await js(`document.querySelector('.panel .backlink').click()`);
    await eventually(() => js(`!!${row(agy)}`), '목록으로 복귀');
    await js(`${row(agy)}.querySelector('a').click()`);
    await eventually(() => js(`${detail}?.textContent.includes('Effort: 모델명에 포함')`), 'AGY의 상세');
    const text = await js(`${detail}.querySelector('.task-model').textContent`);
    assert.equal(text.match(/xhigh/g).length, 1);
    assert.deepEqual(errors, []);
  });
});
