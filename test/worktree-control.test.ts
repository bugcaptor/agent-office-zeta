import './helpers.ts';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { chromeSession, eventually } from './chat-chrome.ts';
import { FakeDevice, home } from './helpers.ts';
import { saveConfig } from '../src/config.ts';
import { Control } from '../src/hub/control.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine, type Caller } from '../src/hub/engine.ts';
import { Store, type Task } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';

function setup(t: TestContext) {
  const store = new Store(':memory:'), device = new FakeDevice(), devices = new Devices(store, device as any), engine = new Engine(store, devices);
  engine.pause();
  const parts = { store, device: device as any, devices, engine, link: { status: () => ({ url: null }) } as any };
  const control = new Control(parts, { urls: () => [], access: async () => ({}), lan: () => ({}), setTailnet: async () => ({}) });
  const make = (name: string) => control.createProject({ name, folders: [{ device_id: device.id, folder_id: 'f1' }] }).id;
  t.after(() => store.close());
  return { store, engine, parts, control, make };
}
const args = { folder: 'repo', instructions: 'work' };
const personChain = { person: true, depth: 0, hops: 0 };
const verifiedHead = 'a'.repeat(40);

function readyTask(store: Store, tid: number): void {
  store.update('tasks', { id: tid }, { status: 'blocked', next_prompt: null });
  store.run(`UPDATE task_log SET body=json_set(body, '$.status', 'ready', '$.spec', json(?), '$.result', json(?)) WHERE task_id=? AND kind='worktree'`,
    JSON.stringify({ key: 'private-key', repo: '/repo/.git', paths: ['src/a'] }), JSON.stringify({ status: 'ready', branch: 'worktree-branch', path: '/checkout', head: verifiedHead, changedPaths: ['src/a/file.ts'] }), tid);
}

test('worktree policy/set: inherited fields, caller limits, and explicit global intent', async (t) => {
  const { store, engine, control, make } = setup(t), pid = make('one'), other = make('two');
  const userTurn: Caller = { kind: 'project', project: store.project(pid)!, chain: personChain };
  const worker: Caller = { kind: 'task', task: store.task(engine.startTask(pid, args))!, chain: personChain };
  const global = await control.run('worktree policy', {}) as any;
  assert.deepEqual(global, { global: { enabled: false, max: 3 }, override: null, effective: { enabled: false, max: 3 }, source: { enabled: 'global', max: 'global' }, maxLimit: 8 });
  assert.deepEqual((await control.run('worktree set', { scope: 'global', enabled: 'on', max: '4' }, userTurn) as any).effective, { enabled: true, max: 4 });
  assert.deepEqual((await control.run('worktree set', { enabled: 'off' }, userTurn) as any).source, { enabled: 'project', max: 'global' });
  const combined = await control.run('worktree set', { project: 'one', max: '2' }) as any;
  assert.deepEqual(combined.override, { enabled: false, max: 2 });
  const inherited = await control.run('worktree set', { project: pid, enabled: 'inherit' }, userTurn) as any;
  assert.deepEqual(inherited.effective, { enabled: true, max: 2 });
  assert.deepEqual(inherited.source, { enabled: 'global', max: 'project' });
  assert.deepEqual((await control.run('worktree policy', { project: other }, worker) as any).effective, { enabled: true, max: 4 });
  await assert.rejects(control.run('worktree set', { max: 9 }), { status: 400 });
  await assert.rejects(control.run('worktree set', { max: 'inherit' }), { status: 400 });
  await assert.rejects(control.run('worktree set', { scope: 'global', project: pid, enabled: 'off' }, userTurn), { status: 400 });
  await assert.rejects(control.run('worktree set', { project: other, enabled: 'off' }, userTurn), { status: 403 });
  await assert.rejects(control.run('worktree set', { enabled: 'off' }, { ...userTurn, chain: { ...personChain, person: false } }), { status: 403 });
  await assert.rejects(control.run('worktree set', { scope: 'global', enabled: 'off' }, worker), { status: 403 });
});

test('task start/show/list and integrate: control options and own-project person guard', async (t) => {
  const { store, engine, control, make } = setup(t), pid = make('start'), other = make('other');
  const original = await control.run('task start', { project: pid, ...args }) as any;
  assert.equal(original.worktree, undefined);
  assert.equal(original.readOnly, undefined);
  const investigation = await control.run('task start', { project: pid, ...args, read_only: true }) as any;
  assert.equal(investigation.readOnly, true);
  assert.equal((await control.run('task show', { task: investigation.id }) as any).readOnly, true);
  await assert.rejects(control.run('task start', { project: pid, ...args, read_only: true, readOnly: false }), { status: 400 });
  await assert.rejects(control.run('task start', { project: pid, ...args, readOnly: 'true' }), { status: 400 });
  await assert.rejects(control.run('task start', { project: pid, ...args, readOnly: true, worktree: true }), { status: 400 });
  await assert.rejects(control.run('task start', { project: pid, ...args, readOnly: true, skill: 'skill-x' }), { status: 400 });
  await assert.rejects(control.run('message send', { to: other, text: 'edit' }, { kind: 'task', task: store.task(investigation.id)!, chain: personChain }), { status: 403 });
  await assert.rejects(engine.approveSwitch(store.task(investigation.id)!, { to: 'codex' }), /읽기 전용 작업은 다른 서비스로 전환/);
  await assert.rejects(engine.changeTaskExecution(investigation.id, { backend: 'openrouter' }), /읽기 전용 작업은 다른 서비스로 전환/);
  await assert.rejects(control.run('task start', { project: pid, ...args, worktree: true, depends_on: '1,,2' }), { status: 400 });
  const started = await control.run('task start', { project: pid, ...args, worktree: true, paths: 'src/a, src/b', depends_on: ` ${original.id} ` }) as any;
  assert.deepEqual(started.worktree.paths, ['src/a', 'src/b']);
  assert.deepEqual(started.worktree.dependsOn, [original.id]);
  const structured = await control.run('task start', { project: pid, ...args, worktree: true, paths: ['src/c'], dependsOn: [original.id] }) as any;
  assert.deepEqual(structured.worktree.dependsOn, [original.id]);
  const show = await control.run('task show', { task: started.id }) as any;
  assert.deepEqual(show.worktree, started.worktree);
  const listed = await control.run('task list', { project: pid }) as any[];
  assert.deepEqual(listed.find((row) => row.id === started.id).worktree, started.worktree);
  readyTask(store, started.id);
  const integrate = t.mock.method(engine, 'integrateWorktree', async (task: Task) => engine.worktrees.view(task.id));
  const own: Caller = { kind: 'project', project: store.project(pid)!, chain: personChain };
  await assert.rejects(control.run('task integrate', { task: started.id, head: verifiedHead }, { ...own, project: store.project(other)! }), { status: 403 });
  await assert.rejects(control.run('task integrate', { task: started.id }, { ...own, chain: { ...personChain, person: false } }), { status: 403 });
  await assert.rejects(control.run('task integrate', { task: started.id }, { kind: 'task', task: store.task(original.id)!, chain: personChain }), { status: 403 });
  assert.equal(integrate.mock.callCount(), 0);
  assert.equal((await control.run('task integrate', { task: started.id, head: verifiedHead }, own) as any).worktree.status, 'ready');
  assert.equal((await control.run('task integrate', { task: started.id, head: verifiedHead }) as any).id, started.id);
  assert.equal(integrate.mock.callCount(), 2);
  await assert.rejects(control.run('project delete', { project: pid, confirmed: true }), { status: 409 });
  assert.ok(store.project(pid));
});

test('worktree HTTP routes: settings, task detail filtering, and blocked run header', async (t) => {
  const { store, engine, parts, make } = setup(t), pid = make('http'), hub = new HttpHub(parts, 0);
  t.after(() => hub.close());
  // Dispatch the defined routes in memory without starting a daemon or binding any ports.
  const request = async (method: string, path: string, body?: object, run?: string): Promise<any> => {
    const url = new URL(`/api${path}`, 'http://localhost');
    for (const [verb, pattern, handler] of hub['routes']) {
      const match = verb === method && pattern.exec(url.pathname);
      if (match) {
        const stream = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
        const req = Object.assign(stream, { headers: run ? { 'x-aoz-run': run } : {} }) as unknown as IncomingMessage;
        return handler(req, match.slice(1), url.searchParams);
      }
    }
    assert.fail(`No route: ${method} ${path}`);
  };
  const settings = `/projects/${pid}/worktree`;
  assert.deepEqual((await request('PUT', '/worktree', { enabled: false, max: 5 })).effective, { enabled: false, max: 5 });
  assert.equal((await request('GET', '/worktree')).maxLimit, 8);
  assert.deepEqual((await request('PUT', settings, { enabled: true })).source, { enabled: 'project', max: 'global' });
  assert.deepEqual((await request('GET', settings)).effective, { enabled: true, max: 5 });
  assert.deepEqual((await request('PUT', settings, { enabled: null })).effective, { enabled: false, max: 5 });
  await assert.rejects(request('PUT', '/worktree', { enabled: true }, 'worker-run'), { status: 403 });
  await assert.rejects(request('PUT', settings, { max: 8 }, 'worker-run'), { status: 403 });
  await assert.rejects(request('PUT', settings, { max: '8' }), { status: 400 });
  await assert.rejects(request('PUT', '/projects/missing/worktree', { enabled: true }), { status: 404 });
  await assert.rejects(request('POST', `/projects/${pid}/tasks`, { ...args, worktree: true, paths: 'src/a,src/b' }), { status: 400 });
  const { id: readId } = await request('POST', `/projects/${pid}/tasks`, { ...args, readOnly: true });
  const read = await request('GET', `/tasks/${readId}`);
  assert.equal(read.task.readOnly, true);
  assert.ok(!read.log.some((row: any) => row.kind === 'read-only'));
  const { id } = await request('POST', `/projects/${pid}/tasks`, { ...args, worktree: true, paths: ['src/a'] });
  readyTask(store, id);
  const view = await request('GET', `/tasks/${id}`);
  assert.deepEqual(view.task.worktree.paths, ['src/a']);
  assert.equal(view.task.worktree.head, verifiedHead);
  assert.deepEqual(view.task.worktree.changedPaths, ['src/a/file.ts']);
  assert.equal(view.task.worktree.canIntegrate, true);
  assert.ok(view.log.some((row: any) => row.kind === 'user'));
  assert.ok(!JSON.stringify(view).includes('private-key'));
  assert.deepEqual((await request('GET', `/projects/${pid}`)).tasks.find((task: any) => task.id === id).worktree, view.task.worktree);
  const integrate = t.mock.method(engine, 'integrateWorktree', async (task: Task) => engine.worktrees.view(task.id));
  await assert.rejects(request('POST', `/tasks/${id}/integrate`, undefined, 'worker-run'), { status: 403 });
  store.insert('runs', { id: 'worker-run', project_id: pid, task_id: id, kind: 'task', backend: 'claude', device_id: parts.device.id, status: 'done', started_at: Date.now(), meta: { chain: personChain } });
  await assert.rejects(request('POST', '/control', { run: 'worker-run', op: 'worktree set', params: { enabled: 'on' } }), { status: 403 });
  await assert.rejects(request('POST', '/control', { run: 'worker-run', op: 'task integrate', params: { task: id } }), { status: 403 });
  assert.equal((await request('POST', `/tasks/${id}/integrate`, { head: verifiedHead })).id, id);
  assert.equal(integrate.mock.callCount(), 1);
});

const chrome = process.env.AOZ_TEST_CHROME;
test('Chrome worktree: global and inherited project settings, reviewed manual integration', { skip: !chrome, timeout: 40_000 }, async (t) => {
  const { store, engine, parts, make } = setup(t), pid = make('browser');
  saveConfig({ setup: true, worktree: { enabled: false, max: 3 } });
  const hub = new HttpHub(parts, 0);
  t.after(() => hub.close());
  t.mock.method(hub as any, 'accessView', async () => ({ state: 'missing', open: false }));
  t.mock.method(parts.device, 'call', async (method: string) => method === 'models.list' ? [] : null);
  await hub.listen(true);
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
  const id = engine.startTask(pid, { ...args, title: 'reviewed task', worktree: true, paths: ['src/a'] });
  readyTask(store, id);
  const integrate = t.mock.method(engine, 'integrateWorktree', async (task: Task) => {
    store.run(`UPDATE task_log SET body=json_set(body, '$.status', 'integrated') WHERE task_id=? AND kind='worktree'`, task.id);
    store.update('tasks', { id: task.id }, { status: 'done' });
    engine.bus.emit('event', { type: 'task', projectId: pid, id: task.id });
    return engine.worktrees.view(task.id);
  });
  await chromeSession(chrome!, join(home, 'worktree-chrome'), async ({ send, js, errors }) => {
    const until = (expr: string, label: string) => eventually(() => js(expr), label);
    const open = (path: string) => send('Page.navigate', { url: `${origin}${path}` });
    const global = `Array.from(document.querySelectorAll('.page section')).find(e => e.querySelector('h2')?.textContent === 'Git worktree')`;
    const project = `Array.from(document.querySelectorAll('.panel fieldset')).find(e => e.querySelector('legend')?.textContent === 'Git worktree')`;
    const detail = `document.querySelector('[data-row="worktree"]')`;
    const text = (scope: string, value: string) => until(`(${scope})?.textContent.includes(${JSON.stringify(value)})`, value);
    const select = (scope: string, i: number, value: string) => until(`(() => { const e = (${scope})?.querySelectorAll('select')[${i}]; if (!e || e.disabled) return false; e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, value);
    const click = (scope: string, label: string) => until(`(() => { const b = Array.from((${scope})?.querySelectorAll('button') ?? []).find(x => x.textContent === ${JSON.stringify(label)} && !x.disabled); b?.click(); return !!b; })()`, label);
    await open('/settings');
    await text(global, '꺼짐 (전역 설정) · 최대 3개');
    await select(global, 0, 'on'); await select(global, 1, '6');
    await click(global, '정책 저장');
    await text(global, '켜짐 (전역 설정) · 최대 6개');
    await open(`/p/${pid}/settings`);
    await text(project, '켜짐 (전역 설정) · 최대 6개');
    await select(project, 0, 'off'); await click(project, '정책 저장');
    await text(project, '꺼짐 (프로젝트 설정) · 최대 6개 (전역 설정)');
    engine.setWorktreePolicy(undefined, { max: 5 });
    await text(project, '꺼짐 (프로젝트 설정) · 최대 5개 (전역 설정)');
    await select(project, 0, 'inherit'); await click(project, '정책 저장');
    await text(project, '켜짐 (전역 설정) · 최대 5개');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 850, deviceScaleFactor: 1, mobile: true });
    await open(`/p/${pid}/tasks`);
    const row = `document.querySelector('.tasks [data-row="${id}"]')`;
    await text(row, 'Git worktree · 통합 준비됨');
    assert.equal(await js(`(${row}).textContent.includes('권한에 막힘')`), false);
    await js(`(${row}).querySelector('a').click()`);
    await text(detail, '통합 준비됨');
    await text(detail, verifiedHead);
    await text(detail, 'src/a/file.ts');
    await click(detail, '원래 브랜치에 통합');
    assert.equal(integrate.mock.callCount(), 0);
    await click(detail, '통합 확인');
    await text(detail, '통합됨');
    assert.equal(await js(`!!(${detail}).querySelector('button')`), false);
    assert.equal(integrate.mock.callCount(), 1);
    assert.deepEqual(errors, []);
  });
});
