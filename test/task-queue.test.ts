import { home } from './helpers.ts';
import { HOUR, MIN, settle, setup, START, win } from './limit-device.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { Caller } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';

function office(t: TestContext, opts?: Parameters<typeof setup>[1]) {
  const s = setup(t, opts);
  t.after(() => s.engine.pause());
  const order = (pid: string) => s.engine.taskQueue.list(pid).map((q) => q.id);
  const move = (id: number, args: Parameters<typeof s.engine.moveTask>[2]) => s.engine.moveTask(undefined, id, args);
  const work = (pid: string, more: object = {}) => s.start(pid, { folder: 'repo', ...more });
  return { ...s, order, move, work, writes: s.work };
}

async function http(t: TestContext, s: ReturnType<typeof office>) {
  const hub = new HttpHub({ store: s.store, devices: s.devices, engine: s.engine, device: s.dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => hub.close()); await hub.listen(true);
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const get = (path: string) => fetch(`${origin}/api${path}`);
  const post = (op: string, params: object, run?: string, headers: Record<string, string> = { 'x-aoz': '1' }) => fetch(`${origin}/api/control`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ op, params, run }),
  });
  return { port, get, post };
}

test('같은 쓰기 대기열의 이동을 원자적으로 저장해 재시작 후에도 실제 실행에 반영한다', async (t) => {
  const file = join(home, 'queue.db'), store = new Store(file), s = office(t, { store }), p = s.project('a');
  s.store.insert('characters', { id: 'face', name: 'face', created_at: 1 });
  s.store.insert('project_folders', { project_id: p, device_id: s.dev.id, folder_id: 'f1', label: 'alias' });
  const blocker = await s.work(p), a = await s.work(p), b = await s.work(p, { folder: 'alias', model: 'one', effort: 'high', instructions: '보존할 지시' }), c = await s.work(p);
  const before = [blocker, a, b, c].map(s.task);
  const events: unknown[] = [];
  s.engine.bus.on('event', (e) => events.push(e));
  assert.deepEqual(s.order(p), [a, b, c]);
  assert.deepEqual(s.move(c, { first: true }).order, [c, a, b]);
  assert.deepEqual(s.move(b, { before: a }).order, [c, b, a]);
  assert.deepEqual(s.move(c, { after: a }).order, [b, a, c]);
  assert.deepEqual(s.move(b, { last: true }).order, [a, c, b]);
  assert.deepEqual(s.move(c, { first: true }).order, [c, a, b]);
  assert.equal(s.move(c, { first: true }).changed, false);
  assert.equal(events.length, 5); assert.deepEqual(events.at(-1), { type: 'task', projectId: p, id: c });
  assert.deepEqual([blocker, a, b, c].map(s.task), before);
  assert.equal(s.writes(), 1);
  assert.throws(() => s.move(blocker, { last: true }), { status: 409 });
  assert.throws(() => s.move(c, { before: blocker }), { status: 409 });
  const d = await s.work(p);
  assert.deepEqual(s.order(p), [c, a, b, d]);
  const initial = [[blocker, null], [c, 1], [a, 2], [b, 3], [d, 4]];
  const listed = ({ control }: ReturnType<typeof office>) => control.projectTasks(p).map((q) => [q.id, q.queuePosition]);
  assert.deepEqual(listed(s), initial);
  s.engine.pause(); store.close();
  const restored = new Store(file, { epoch: 6 }), next = office(t, { keep: true, store: restored, dev: s.dev });
  t.after(() => restored.close());
  next.engine.start(); next.engine.stop(); await settle();
  assert.deepEqual(next.order(p), [c, a, b, d]);
  assert.deepEqual(listed(next), initial);
  assert.deepEqual(next.dev.replays, [[next.runs(blocker)[0].id, 0]]);
  const scheduled = [c, a, b, d], ended: number[] = [];
  let current = blocker;
  for (const [i, id] of scheduled.entries()) {
    await next.finish(current);
    ended.push(current);
    assert.deepEqual([next.task(id).status, next.runs(id).length], ['running', 1]);
    assert.deepEqual(listed(next), [[id, null], ...scheduled.slice(i + 1).map((q, j) => [q, j + 1]), ...ended.toSorted((a, b) => b - a).map((q) => [q, null])]);
    assert.equal(next.store.one(`SELECT 1 FROM task_log WHERE task_id=? AND kind='queue'`, id), null);
    current = id;
  }
  await next.finish(d);
  assert.deepEqual(listed(next), [d, c, b, a, blocker].map((q) => [q, null]));
  assert.deepEqual(next.dev.stopped, []);
});

test('프로젝트·기기·폴더의 경계를 지키고 공유 폴더에서 다른 프로젝트의 기존 잠금을 보존한다', async (t) => {
  const s = office(t), a = s.project('a'), b = s.project('b'), remote = 'dev_remote';
  s.store.insert('devices', { id: remote, token_hash: 'fake', info: { ...s.dev.info(), id: remote }, last_seen: 1 });
  s.store.insert('project_folders', { project_id: a, device_id: remote, folder_id: 'f1', label: 'remote' });
  const blocker = await s.work(b), foreign = await s.work(b), parallel = await s.start(a);
  const first = await s.work(a), off1 = await s.work(a, { folder: 'remote' }), second = await s.work(a);
  const docs1 = await s.start(a), off2 = await s.work(a, { folder: 'remote' }), docs2 = await s.start(a);
  assert.deepEqual([s.task(blocker).status, s.task(parallel).status], ['running', 'running']);
  assert.deepEqual(s.order(a), [first, off1, second, docs1, off2, docs2]);
  const by: Caller = { kind: 'project', project: s.store.project(a)!, chain: { depth: 0, hops: 0, person: true } };
  await assert.rejects(s.control.run('task move', { task: foreign, first: true }, by), { status: 404 });
  await assert.rejects(s.control.run('task move', { task: first, before: foreign }, by), { status: 404 });
  await assert.rejects(s.control.run('task move', { task: first, before: foreign }), { status: 404 });
  await assert.rejects(s.control.run('task queue', { project: b }, by), { status: 403 });
  await assert.rejects(s.control.run('task move', { task: first, first: true }, { ...by, chain: { ...by.chain, person: false } }), { status: 403 });
  assert.throws(() => s.move(first, { before: off1 }), { status: 409 });
  assert.throws(() => s.move(first, { before: docs1 }), { status: 409 });
  // Lane slots stay interleaved, even when an earlier slot of one lane has a higher number than another lane.
  s.move(off2, { first: true }); s.move(second, { first: true }); s.move(docs2, { first: true });
  assert.deepEqual(s.order(a), [second, off2, first, docs2, off1, docs1]);
  const positions = (rows: { id: number; queuePosition: number | null }[]) => rows.map((q) => [q.id, q.queuePosition]);
  const check = (queue: number[][]) => {
    assert.deepEqual(positions(s.control.queueView(a)), queue);
    assert.deepEqual(positions(s.control.projectTasks(a).filter((q) => q.status === 'queued')), queue);
  };
  check([[second, 1], [off2, 1], [first, 2], [docs2, 1], [off1, 2], [docs1, 2]]);
  assert.deepEqual(s.order(b), [foreign]);
  await s.finish(blocker);
  assert.deepEqual([s.task(foreign).status, s.task(second).status], ['running', 'queued']);
  // Reconnect only the fake remote transport: its first start follows the saved rank while b holds f1 locally.
  const attach = () => {
    const ws = new EventEmitter(), replays: string[] = [];
    s.devices.attach(remote, Object.assign(ws, {
      send: (raw: string) => {
        const m = JSON.parse(raw);
        if (m.t === 'replay') replays.push(m.runId);
        if (m.t === 'call') ws.emit('message', JSON.stringify({ t: 'result', n: m.n, value: null }));
      },
    }) as any);
    ws.emit('message', JSON.stringify({ t: 'info', info: s.dev.info() }));
    return { ws, replays };
  };
  const firstConnection = attach(); await settle();
  assert.deepEqual([s.task(off2).status, s.task(off1).status, s.task(second).status], ['running', 'queued', 'queued']);
  firstConnection.ws.emit('close');
  const { replays } = attach(); await settle();
  assert.deepEqual(replays, [s.runs(off2)[0].id]);
  assert.equal(s.runs(off2).length, 1);
  await s.finish(foreign);
  assert.deepEqual([s.task(second).status, s.task(first).status, s.task(off2).status, s.task(parallel).status], ['running', 'queued', 'running', 'running']);
  assert.deepEqual(s.control.projectTasks(a).slice(0, 3).map((q) => q.id), [off2, second, parallel]);
  check([[first, 1], [off1, 1], [docs2, 1], [docs1, 2]]);
});

test('높은 순위도 구독·전환 확인을 건너뛰지 않으며 같은 폴더의 실행 가능한 작업은 시작한다', async (t) => {
  const s = office(t), p = s.project('a'), f = s.engine.fallback;
  s.dev.windows = { codex: [win('5시간', 100)], claude: [win('5시간', 15)] };
  s.dev.models = { claude: ['opus'], codex: ['one'] };
  await f.set({ services: { claude: { model: 'opus' } } });
  const held1 = await s.work(p, { model: 'one' }), held2 = await s.work(p);
  const hold = s.hold(held2), choices = f.choices(s.task(held2));
  assert.equal(hold?.kind, 'exhausted');
  assert.deepEqual(f.brief(held2).ready, ['claude']);
  s.move(held2, { first: true });
  assert.deepEqual(s.hold(held2), hold); assert.deepEqual(f.choices(s.task(held2)), choices);
  f.wait(held2, true);
  s.move(held2, { last: true }); s.move(held2, { first: true });
  assert.equal(f.brief(held2).waiting, true);
  const eligible = await s.work(p, { backend: 'claude' });
  assert.deepEqual(s.order(p), [held2, held1]); assert.equal(s.task(eligible).status, 'running');
  assert.deepEqual(s.control.projectTasks(p).map((q) => [q.id, q.status, q.queuePosition, q.hold?.kind]), [
    [eligible, 'running', null, undefined], [held2, 'queued', 1, 'exhausted'], [held1, 'queued', 2, 'exhausted'],
  ]);
  assert.equal(s.runs(held1).length + s.runs(held2).length, 0);
  s.dev.windows.codex = [win('5시간', 10, START + 3 * HOUR)]; s.dev.forget();
  await s.pass(2 * HOUR + 10 * MIN); await s.finish(eligible);
  assert.equal(s.task(held2).status, 'running'); assert.equal(s.task(held1).status, 'queued');
});

test('동시 HTTP 이동, 비동기 모델 변경, 시작·중단이 순위를 유실시키거나 중복 실행하지 않는다', async (t) => {
  const s = office(t), p = s.project('a'), { post } = await http(t, s);
  s.dev.models.codex = ['one']; s.dev.modelEfforts.codex = { one: ['high'] };
  const blocker = await s.work(p), a = await s.work(p, { model: 'one' }), b = await s.work(p), c = await s.work(p);
  const read = s.dev.call.bind(s.dev);
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  t.mock.method(s.dev, 'call', async (m: string, args: any) => { if (m === 'models.list') await gate; return read(m, args); });
  const editing = s.engine.changeTaskExecution(a, { effort: 'high' });
  const move = (task: number, args: object) => post('task move', { task, ...args });
  const rs = await Promise.all([move(c, { first: true }), move(a, { last: true })]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200]);
  const expected = [c, b, a];
  assert.deepEqual(s.order(p), expected);
  release(); await editing;
  assert.deepEqual(s.order(p), expected); assert.equal(s.task(a).effort, 'high');
  const stopped = await Promise.all([move(b, { first: true }), post('task stop', { task: b })]);
  assert.ok([200, 409].includes(stopped[0].status)); assert.equal(stopped[1].status, 200);
  assert.equal(s.task(b).status, 'stopped'); assert.deepEqual(s.order(p), [c, a]);
  // Start wins before the in-flight HTTP move is dispatched; it cannot move the running task.
  const late = move(c, { last: true });
  await s.finish(blocker);
  assert.equal((await late).status, 409); assert.equal(s.runs(c).length, 1); assert.equal(s.runs(b).length, 0);
  await s.finish(c);
  assert.deepEqual([s.runs(a).length, s.runs(a)[0].meta.effort], [1, 'high']);
});

test('실제 aoz 블록, 명령 도움말, CLI/HTTP를 통해 같은 순서를 보고 바꾼다', async (t) => {
  const s = office(t), p = s.project('project'), { port, get, post } = await http(t, s);
  const running = await s.work(p), a = await s.work(p), b = await s.work(p), c = await s.work(p);
  s.engine.say(p, `${c}번을 앞으로`);
  assert.match(s.dev.last.system!, /task move/);
  const block = (run: string, args?: object) => `\n\`\`\`aoz\n${JSON.stringify({ do: 'aoz', run, args })}\n\`\`\``;
  s.dev.answer(block('help', { command: 'task move' }) + '\n' + block('task queue'));
  await settle(); assert.match(s.dev.last.prompt, /first \(boolean\)/); assert.match(s.dev.last.prompt, /"queuePosition":3/);
  s.dev.answer(block('task move', { task: c, first: true })); await settle();
  assert.match(s.dev.last.prompt, new RegExp(`"order":\\[${c},${a},${b}\\]`));
  s.dev.answer('저장했습니다.');
  const worker = s.runs(running)[0].id;
  assert.equal((await post('task move', { task: c, last: true }, worker)).status, 403);
  assert.equal((await post('task queue', { project: p }, worker)).status, 403);
  assert.equal((await post('task move', { task: c, last: true }, undefined, {})).status, 403);
  for (const params of [{ task: a }, { task: a, first: 'true' }, { task: a, first: true, before: c }, { task: a, before: a }, { task: a, after: {} }, { task: 1.5, last: true }])
    assert.equal((await post('task move', params)).status, 400);
  const env = { ...process.env, AOZ_PORT: String(port), AOZ_RUN: '' }, cli = (...args: string[]) => promisify(execFile)(process.execPath, ['bin/aoz.mjs', 'task', ...args], { env });
  assert.match((await cli('move', '--help')).stdout, /--before/);
  assert.deepEqual(JSON.parse((await cli('move', String(b), '--before', String(c))).stdout).order, [b, c, a]);
  assert.deepEqual(JSON.parse((await cli('queue', '--project', p)).stdout).map((q: any) => q.id), [b, c, a]);
  const view = await (await get(`/projects/${p}`)).json() as any;
  assert.deepEqual(view.tasks.map((q: any) => [q.id, q.queuePosition]), [[running, null], [b, 1], [c, 2], [a, 3]]);
  const detail = await (await get(`/tasks/${b}`)).json() as any;
  assert.deepEqual(detail.log.map((r: any) => r.kind), ['user'], '순위 메타데이터는 사용자 이력이 아니다');
  assert.match((await cli('start', '--help')).stdout, /--read-only/);
  const reader = JSON.parse((await cli('start', '--project', p, '--folder', 'repo', '--instructions', 'Only inspect', '--read-only')).stdout);
  assert.equal(reader.readOnly, true);
  assert.equal(reader.status, 'blocked', 'an older CLI device is not silently treated as a writable worker');
  assert.match(reader.result, /업데이트/);
  assert.equal(s.runs(reader.id).length, 0);
  assert.deepEqual(s.order(p), [b, c, a]);
});
