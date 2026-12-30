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
  const s = office(t), p = s.project('project'), beforeProject = s.store.project(p);
  s.store.insert('characters', { id: 'face', name: 'face', created_at: 1 });
  const blocker = await s.start(p, { folder: 'repo' });
  const first = await s.start(p, { folder: 'repo', title: '제목', instructions: '이 지시만' });
  const second = await s.start(p, { folder: 'repo', instructions: '그 다음' });
  const before = s.task(first), neighbor = s.task(second);
  assert.equal(before.status, 'queued'); assert.equal(s.hold(first), null);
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
  assert.deepEqual([view.effort, view.lastExecution.effort, s.task(id).next_prompt, s.task(id).native_id], ['high', 'medium', 'NEW_ONLY', 'same-session']);
  s.dev.windows.codex = [win('5시간', 0, START + 3 * HOUR)]; s.dev.forget(); await s.pass(31 * MIN);
  const run = s.runs(id).at(-1)!, spec = s.dev.specs.find((sp) => sp.runId === run.id)!;
  assert.deepEqual([spec.backend, spec.model, spec.effort, spec.session, spec.prompt], ['codex', 'gpt-one', 'high', 'same-session', 'NEW_ONLY']);
  const args = ADAPTERS.codex.launch(spec, open).args;
  assert.deepEqual(args.slice(-7), ['-m', 'gpt-one', '--effort', 'high', 'resume', 'same-session', '-']);
  s.dev.end(run.id, '', 'No conversation found with session ID'); await settle();
  assert.equal(s.runs(id).length, 2, '실패해도 새 세션으로 로그를 재전송하지 않는다');
  assert.equal(s.task(id).status, 'failed');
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
    await until(`!document.querySelector('[data-row="execution-settings"]') && document.querySelector('.panel').textContent.includes('최근 실행')`, '실행이 시작되면 변경 버튼이 사라짐');
    assert.deepEqual(errors, []);
  });
});
