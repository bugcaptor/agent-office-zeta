import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WebSocket } from 'ws';
import type { Workspace } from '../src/cli/workspace.ts';
import { taskNumber } from '../web/task-number.js';
import type { Devices, DeviceView } from '../src/hub/devices.ts';
import { Store } from '../src/hub/store.ts';
import { Worktrees, type WorktreePlan } from '../src/hub/worktrees.ts';
import { browser, el } from './browser.ts';
import { eventually, fixture, pretend, project, type Daemon } from './fixture.ts';

// 원본에서 바로 하는 작업과 Worktree 작업의 공존, 승인한 통합의 대기를 허브 쪽에서 본다.
// 기기가 둘을 함께 돌리는지는 여기서 보지 않는다. 정해 준 답을 하는 기기로 허브의 판단만 가린다.

const PATH = '/srv/repo', REPO = `${PATH}/.git`;
const place = (path = PATH, n = 1): Workspace => ({ folderPath: path, folderId: `7:${n}1`, checkout: path, gitDir: `${path}/.git`, repo: `${path}/.git`, repoId: `7:${n}2` });
const HEAD = (c: string) => c.repeat(40);

// ── 배정 판단

function lab(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-hub-parallel-'))), before = process.env.AOZ_HOME;
  process.env.AOZ_HOME = join(home, 'data');
  const store = new Store(join(home, 'lab.db'));
  t.after(() => { store.db.close(); if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before; rmSync(home, { recursive: true, force: true, maxRetries: 10 }); });
  const device: Record<string, unknown> = { id: 'd', name: 'd', online: true, worktrees: true, workspaceLeases: 1, worktreeParallel: 1, folders: [] };
  const w = new Worktrees(store, { get: (id: string) => ({ ...device, id }) as unknown as DeviceView, online: () => true } as unknown as Devices, () => {});
  w.set(undefined, { enabled: true, max: 2 });
  interface Spec { pid?: string; device?: string; folder?: string; tree?: string[]; paths?: string[]; workspace?: Workspace | null }
  let n = 0;
  const add = (o: Spec, running: boolean) => {
    const workspace = o.workspace === null ? undefined : o.workspace ?? place(), now = Date.now(), key = `wt-${++n}`;
    const row = { project_id: o.pid ?? 'p', device_id: o.device ?? 'd', folder_id: o.folder ?? 'f' };
    const id = store.insert('tasks', { ...row, label: 'repo', title: 't', backend: 'claude', status: running ? 'running' : 'queued', created_at: now, updated_at: now });
    const plan: WorktreePlan = { folderPath: workspace?.folderPath ?? PATH, workspace, paths: o.tree ?? o.paths, parallel: device.worktreeParallel === 1, ...(o.tree ? { repo: workspace?.repo ?? REPO, spec: { key, repo: workspace?.repo ?? REPO, paths: o.tree } } : {}) };
    if (o.tree || o.paths) w.save(id, { requested: !!o.tree, paths: o.tree ?? o.paths!, dependsOn: [], status: 'requested' });
    if (running) store.insert('runs', { id: `run-${id}`, project_id: row.project_id, task_id: id, kind: 'task', backend: 'claude', device_id: row.device_id, status: 'running', started_at: now,
      meta: { worktree: plan.spec, repo: plan.repo, folderPath: plan.folderPath, workspace: plan.workspace } });
    return { task: store.task(id)!, plan };
  };
  const waits = (first: Spec, next: Spec) => {
    store.run('DELETE FROM runs');
    add(first, true);
    const b = add(next, false);
    return w.busy(b.task, b.plan);
  };
  return { store, device, w, add, waits };
}

test('원본 작업과 Worktree 작업은 어느 쪽이 먼저든 함께 돌고, 확인하지 못한 저장소와 적어 둔 범위가 겹치면 기다린다', (t) => {
  const { waits, device, w, add } = lab(t), tree = { tree: ['src'] };
  const both = (a: object, b: object, expected: RegExp | undefined, label: string) => {
    for (const [x, y] of [[a, b], [b, a]]) { const why = waits(x, y); if (expected) assert.match(why ?? '(함께 돎)', expected, label); else assert.equal(why, undefined, label); }
  };
  both({}, tree, undefined, '같은 저장소');
  both({ paths: ['docs'] }, tree, undefined, '겹치지 않는 범위');
  both({ paths: ['src/ui'] }, tree, /^수정 범위가 겹치는 .*작업 완료 대기$/, '적어 둔 범위가 겹침');
  both({ pid: 'q', folder: 'g' }, tree, undefined, '다른 프로젝트가 같은 체크아웃을 등록');
  const busy = /^원본\/공유 Git 저장소의 작업 완료 대기$/;
  both({}, {}, busy, '원본 작업끼리');
  both({ pid: 'q' }, {}, busy, '다른 프로젝트의 원본 작업끼리');
  both({ tree: ['src/a'] }, tree, busy, '겹치는 Worktree끼리');
  both({ tree: ['docs'] }, tree, undefined, '겹치지 않는 Worktree끼리');
  both({ pid: 'q', tree: ['docs'] }, tree, busy, '다른 프로젝트의 Worktree끼리');
  both({ workspace: null }, tree, busy, '저장소를 확인하지 못한 원본');
  both({ workspace: { ...place(), repoId: undefined } }, tree, busy, '식별자를 모르는 원본');
  both({ workspace: { ...place(), repoId: '7:99' } }, tree, busy, '같은 경로의 다른 저장소');
  both({ workspace: { ...place(), folderPath: `${PATH}/src`, folderId: '7:13' } }, tree, busy, '하위 폴더에서 하는 작업');
  both({ workspace: { ...place(), folderPath: `${PATH}/.worktrees/x`, folderId: '7:14', checkout: `${PATH}/.worktrees/x`, gitDir: `${REPO}/worktrees/x` } }, tree, busy, '다른 체크아웃');
  both({ device: 'e', folder: 'g' }, tree, busy, '다른 기기에서 본 공유 저장소');
  both({ workspace: place('/srv/other', 2), folder: 'g' }, tree, undefined, '다른 저장소');

  device.worktreeParallel = undefined;
  both({}, tree, /작업 완료 대기 \(실행 기기의 AOZ를 업데이트하면/, '구버전 기기');
  for (const value of [true, 2, '1']) { device.worktreeParallel = value; both({}, tree, /업데이트하면/, `모르는 값 ${value}`); }
  device.worktreeParallel = 1;

  // 배정을 다시 볼 때는 계획이 아니라 지금의 기기 능력을 본다.
  const stale = (add({}, true), add(tree, false));
  device.worktreeParallel = undefined;
  assert.match(w.busy(stale.task, stale.plan)!, /작업 완료 대기/);
});

test('원본 작업이 돌아도 Worktree 동시 실행 한도를 지키고, 같은 대기열에서는 함께 돌 수 있는 것만 앞선다', (t) => {
  const { w, add, device } = lab(t);
  add({}, true); add({ tree: ['a'] }, true); add({ tree: ['b'] }, true);
  const third = add({ tree: ['c'] }, false);
  assert.match(w.busy(third.task, third.plan)!, /동시 실행 한도/);
  const main = add({}, false).plan, src = add({ tree: ['src'] }, false).plan, scoped = add({ paths: ['src'] }, false).plan;
  assert.equal(w.orderedTogether(main, src), false);
  assert.equal(w.orderedTogether(src, main), false);
  assert.equal(w.orderedTogether(main, main), true);
  assert.equal(w.orderedTogether(scoped, src), true);
  assert.equal(w.orderedTogether(src, scoped), true);
  device.worktreeParallel = undefined;
  const old = add({}, false).plan;
  assert.equal(w.orderedTogether(old, src), true);
  assert.equal(w.orderedTogether(src, old), true);
});

// ── 정해 준 답을 하는 기기와 실제 허브

interface Call { n: number; method: string; params: any }
async function bench(t: TestContext, more: object = {}) {
  const f = fixture(t), hub = await f.daemon('hub'), starts: Call['params'][] = [], merges: Call['params'][] = [];
  await hub.api('POST', '/setup', { done: true });
  let ws: WebSocket, merge: (p: any, n: number) => object | null = (p) => ({ value: { key: p.worktree.key, repo: p.worktree.repo, status: 'integrated', head: HEAD('f'), baseBranch: 'main' } });
  const inspect: { value: object } = { value: { repo: REPO, workspace: place() } };
  const connect = async () => {
    ws = await pretend(t, hub, 'sim', { workspaceLeases: 1, worktrees: true, worktreeParallel: 1, isolation: 1, claudeFolderPermissions: true, backends: [{ id: 'claude', label: 'Claude Code', kind: 'cli', ready: true, detail: null }],
      folders: [{ id: 'f', name: 'repo', path: PATH, access: 'work' }, { id: 'g', name: 'other', path: '/srv/other', access: 'work' }], ...more }, ({ method, params, n }: Call) => {
      if (method === 'run.start') starts.push(params);
      if (method === 'worktree.integrate') { merges.push(params); return merge(params, n); }
      return { value: method === 'workspace.inspect' ? { workspace: params.folderId === 'f' ? place() : place('/srv/other', 2) } : method === 'worktree.inspect' ? inspect.value : method === 'limits.get' ? { backend: params.backend, at: Date.now(), now: Date.now(), windows: [] } : {} };
    });
    await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === 'sim' && d.online), '기기 연결');
  };
  await connect();
  const open = async (name: string) => (await hub.api('POST', '/projects', { name, backend: 'claude', folders: [{ device_id: 'sim', folder_id: 'f', label: 'repo' }, { device_id: 'sim', folder_id: 'g', label: 'other' }] })).id as string;
  // Worktree를 켠 프로젝트는 원본에서 고치지 않는다. 원본 작업은 같은 폴더를 쓰는, 끈 프로젝트에서 한다.
  const pid = await open('sim'), plain = await open('plain');
  await hub.api('PUT', `/projects/${pid}/worktree`, { enabled: true, max: 4 });
  const show = async (id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
  const until = (id: number, check: (x: any) => unknown, label: string) => eventually(async () => { const x = await show(id); if (!check(x)) throw new Error(JSON.stringify(x)); return x; }, label);
  const create = async (project: string, title: string, o: object): Promise<number> => (await hub.api('POST', `/projects/${project}/tasks`, { folder: 'repo', title, instructions: title, ...o })).id;
  const add = (title: string, o: object = {}) => create(plain, title, o);
  const tree = (title: string, path = title, o: object = {}) => create(pid, title, { paths: [path], ...o });
  const running = (id: number, label = '실행') => until(id, (x) => x.status === 'running', label);
  const spec = async (id: number) => (await eventually(() => starts.findLast((s) => s.delivery.owner === String(id)), `작업 ${id}의 시작`));
  const seqs = new Map<string, number>();
  const emit = (runId: string, event: object) => { const seq = (seqs.get(runId) ?? 0) + 1; seqs.set(runId, seq); ws.send(JSON.stringify({ t: 'event', runId, seq, event })); };
  const end = async (id: number, head?: string) => {
    const s = await spec(id);
    if (head) emit(s.runId, { t: 'worktree', worktree: { key: s.worktree.key, repo: REPO, status: 'ready', branch: `aoz/${s.worktree.key}`, baseBranch: 'main', base: HEAD('0'), head, changedPaths: s.worktree.paths } });
    emit(s.runId, { t: 'end', ok: true, text: `보고\n\n\`\`\`aoz\n${JSON.stringify({ do: 'task.result', status: 'success' })}\n\`\`\`` });
    return until(id, (x) => x.status !== 'running', '실행이 끝남');
  };
  /** 턴만 끝낸다. 기본은 결과를 정하지 않고 데몬 명령의 답을 기다린다. */
  const turn = async (id: number, action: object = { do: 'aoz', run: 'task queue' }) => emit((await spec(id)).runId, { t: 'end', ok: true, text: `\`\`\`aoz\n${JSON.stringify(action)}\n\`\`\`` });
  /** 커밋을 마쳐 통합할 수 있는 Worktree 작업 */
  const ready = async (title: string, head: string) => { const id = await tree(title); await running(id); assert.equal((await end(id, head)).goal.outcome, 'integration'); return id; };
  const approve = (id: number, head?: string, expected = 200) => hub.api('POST', `/tasks/${id}/integrate`, { head }, expected);
  return { f, hub, pid, starts, merges, inspect, connect, drop: () => ws.terminate(), reply: (n: number, m: object) => ws.send(JSON.stringify({ t: 'result', n, ...m })),
    onMerge: (fn: typeof merge) => { merge = fn; }, show, until, add, tree, running, spec, end, turn, ready, approve,
    runs: (id: number) => starts.filter((s) => s.delivery.owner === String(id)).length, told: async () => (await hub.api('GET', `/projects/${pid}/messages`)).filter((m: any) => m.meta.kind === 'task').map((m: any) => m.body as string) };
}
const quiet = () => sleep(400);

test('원본 작업이 도는 동안 Worktree를 열고, Worktree가 도는 동안 원본 작업을 시작한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t);
  const main = await b.add('main'); await b.running(main);
  const side = await b.tree('src'); await b.running(side, '원본 작업 중에 시작한 Worktree');
  const second = await b.add('second');
  assert.match((await b.until(second, (x) => x.queueWait, '원본 작업끼리는 차례로')).queueWait, /작업 완료 대기/);
  const clash = await b.tree('src-clash', 'src/ui');
  assert.match((await b.until(clash, (x) => x.queueWait?.includes('완료'), '겹치는 Worktree')).queueWait, /작업 완료 대기/);
  await b.end(main);
  await b.running(second, 'Worktree가 도는 중에 시작한 원본 작업');
  assert.equal((await b.show(side)).status, 'running');
  assert.equal((await b.show(clash)).status, 'queued');
  assert.equal((await b.spec(side)).worktree.repo, REPO);
  assert.equal((await b.spec(second)).worktree, undefined);

  await b.end(side, HEAD('a'));
  await b.running(clash, '겹치던 Worktree가 끝난 뒤');
});

test('고치는 중인 원본을 기기가 거절해도 총괄이 정할 일로 알리지 않고, 원본 작업이 끝나면 다시 확인한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), main = await b.add('main');
  await b.running(main);
  b.inspect.value = { repo: REPO, reason: 'The original Git checkout is not clean' };
  const late = await b.tree('late'), stuck = async () => (await b.told()).some((m: string) => m.includes('will not start'));
  assert.match((await b.until(late, (x) => x.queueWait?.includes('clean'), '거절한 까닭')).queueWait, /not clean/);
  await quiet();
  assert.equal(await stuck(), false);
  b.inspect.value = { repo: REPO, reason: 'Git operation in progress: index.lock', busy: true };
  await b.end(main);
  await b.until(late, (x) => x.queueWait?.includes('index.lock'), '원본 작업은 없지만 잠깐 잠긴 저장소');
  await quiet();
  assert.equal(await stuck(), false);
  b.inspect.value = { repo: REPO, reason: 'The original Git checkout is not clean' };
  const nudge = async () => { await b.hub.api('POST', `/tasks/${await b.add('nudge', { folder: 'other' })}/stop`); };
  await eventually(async () => { await nudge(); return stuck(); }, '원본 작업이 없는데도 거절하면 총괄에게 알림');
  b.inspect.value = { repo: REPO, workspace: place() };
  await eventually(async () => { await nudge(); return (await b.show(late)).status === 'running'; }, '다시 확인해 시작');
});

test('구버전 기기에서는 원본 작업과 Worktree를 차례로 돌리고 까닭을 알린다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t, { worktreeParallel: undefined });
  const main = await b.add('main'); await b.running(main);
  const side = await b.tree('src');
  assert.match((await b.until(side, (x) => /업데이트/.test(x.queueWait), '구버전 기기의 대기')).queueWait, /작업 완료 대기 \(실행 기기의 AOZ를 업데이트/);
  await b.end(main);
  await b.running(side, '원본 작업이 끝난 뒤의 Worktree');
  const next = await b.add('next');
  await quiet();
  assert.equal((await b.show(next)).status, 'queued', '원본 작업도 Worktree를 기다림');
  await b.end(side, HEAD('a'));
  await b.running(next, '마지막 원본 작업');
});

test('원본 작업 중에 승인한 통합은 커밋을 적어 두고 기다렸다가, 새 원본 작업보다 먼저 승인한 차례대로 한 번씩 통합한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), two = await b.ready('two', HEAD('b')), three = await b.ready('three', HEAD('c'));
  const after = await b.tree('after', 'after', { dependsOn: [two] });
  const main = await b.add('main'); await b.running(main);
  await b.approve(two, HEAD('a'), 409);
  await b.approve(two, HEAD('b'));
  const first = await b.show(two);
  assert.deepEqual([first.status, first.goal.outcome, first.worktree.status, first.worktree.canIntegrate], ['blocked', 'integration', 'waiting', false], '승인했으면 다시 승인할 것이 없다');
  assert.deepEqual({ ...first.worktree.integration, approvedAt: 0 }, { state: 'waiting', head: HEAD('b'), approvedBy: 'browser', approvedAt: 0, reason: first.worktree.reason });
  assert.match(first.worktree.reason, new RegExp(`원본 작업 ${taskNumber(main)} 완료 대기`));
  await b.approve(one);
  assert.match((await b.approve(one)).worktree.reason, /완료 대기/, '거듭 승인해도 그대로');
  assert.match((await b.hub.api('POST', `/tasks/${one}/done`, {}, 409)).error, /승인한 통합이 끝나면 저절로 완료/);
  await b.hub.api('POST', `/tasks/${one}/integrate`, { cancel: 'yes' }, 400);
  const next = await b.add('next'), other = await b.add('other', { folder: 'other' });
  await b.running(other, '다른 저장소는 막지 않음');
  const side = await b.tree('side'); await b.running(side, '원본 작업을 기다리는 동안에는 Worktree도 시작');
  await quiet();
  assert.equal(b.merges.length, 0);
  assert.equal((await b.show(next)).status, 'queued');

  // 원본이 비면 도는 Worktree만 기다린다. 그사이 새로 온 작업은 앞서지 않는다.
  await b.end(main);
  const late = await b.tree('late');
  for (const id of [next, late]) assert.match((await b.until(id, (x) => x.queueWait?.includes('통합'), '승인한 통합이 먼저')).queueWait, /먼저 승인한 .*Git 통합 완료 대기/);
  assert.match((await b.until(two, (x) => x.worktree.reason.includes('Worktree 작업'), '기다리는 까닭이 바뀜')).worktree.reason, new RegExp(taskNumber(side)));
  assert.equal(b.merges.length, 0);
  let calls = 0, most = 0, now = 0;
  b.onMerge((p, n) => { calls++; most = Math.max(most, ++now); setTimeout(() => { now--; b.reply(n, { value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }); }, 150); return null; });
  await b.end(side, HEAD('d'));
  for (const id of [two, one]) { const x = await b.until(id, (x) => x.status === 'done', '자동 통합'); assert.deepEqual([x.worktree.status, x.worktree.integration, x.goal.outcome], ['integrated', undefined, 'success']); }
  await b.running(late, '통합 뒤의 Worktree');
  await eventually(async () => (await Promise.all([next, after].map(b.show))).some((x) => x.status === 'running'), '통합 뒤의 다른 작업');
  assert.deepEqual(b.merges.map((m) => m.head), [HEAD('b'), HEAD('a')]);
  assert.deepEqual([calls, most], [2, 1]);
  assert.equal((await b.show(three)).worktree.status, 'ready', '승인하지 않은 작업은 통합하지 않음');
  for (const id of [main, side, late, other]) assert.equal(b.runs(id), 1);
  const told = (await b.told()).filter((m: string) => m.includes(') integrated ('));
  assert.equal(told.length, 2);
  assert.ok(!(await b.told()).some((m: string) => m.includes('will not start')), '통합을 승인한 선행 작업은 풀리지 않는 대기가 아님');
});

test('기다리는 승인은 거두거나, 이어서 지시하거나, 작업을 멈추면 사라지고 막던 작업이 시작한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), ids = [await b.ready('one', HEAD('a')), await b.ready('two', HEAD('b')), await b.ready('three', HEAD('c'))], [one, two, three] = ids;
  const main = await b.add('main'); await b.running(main);
  for (const id of ids) await b.approve(id);
  const control = (params: object, expected?: number) => b.hub.api('POST', '/control', { op: 'task integrate', params }, expected);
  await control({ task: one, cancel: true });
  const back = await b.show(one);
  assert.deepEqual([back.worktree.status, back.worktree.integration, back.worktree.head, back.worktree.canIntegrate, back.goal.outcome], ['ready', undefined, HEAD('a'), true, 'integration']);
  await control({ task: one, cancel: true }, 409);
  await b.hub.api('POST', `/tasks/${two}/send`, { text: '더 고쳐 줘' });
  await b.running(two, '원본 작업과 함께 이어서 함');
  await b.hub.api('POST', `/tasks/${three}/stop`);
  assert.deepEqual([(await b.show(three)).status, (await b.show(three)).worktree.integration], ['stopped', undefined]);
  await b.end(two, HEAD('e'));
  await b.end(main);
  await quiet();
  assert.equal(b.merges.length, 0, '거둔 승인으로 통합하지 않음');
  assert.deepEqual([(await b.show(two)).worktree.head, (await b.show(two)).worktree.status], [HEAD('e'), 'ready']);
  await b.approve(two, HEAD('b'), 409);
  await b.approve(two, HEAD('e'));
  await b.approve(one);
  assert.deepEqual(b.merges.map((m) => m.head), [HEAD('e'), HEAD('a')]);
  const next = await b.add('next'); await b.running(next);
});

test('원본 작업이 조회 결과나 추가 지시로 이어지는 사이에는 승인한 통합이 끼어들지 않고, 사람이 보류하면 먼저 통합한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), two = await b.ready('two', HEAD('b')), main = await b.add('main');
  await b.running(main);
  await b.approve(one);
  const turns = (n: number) => eventually(() => b.runs(main) === n, `원본 작업의 ${n}번째 턴`);
  await b.turn(main); await turns(2);
  await b.hub.api('POST', `/tasks/${main}/send`, { text: '이어서 더' });
  await b.turn(main, { do: 'task.result', status: 'success' }); await turns(3);
  await quiet();
  assert.equal(b.merges.length, 0, '고치던 원본에 턴 사이에 통합하지 않음');
  assert.match((await b.show(one)).worktree.reason, new RegExp(`원본 작업 ${taskNumber(main)} 완료 대기`));
  await b.end(main);
  await b.until(one, (x) => x.status === 'done', '원본 작업이 정말 끝난 뒤의 통합');

  const held = await b.add('held'); await b.running(held);
  await b.approve(two);
  await b.hub.api('POST', `/tasks/${held}/hold`, {});
  await b.turn(held);
  await b.until(two, (x) => x.status === 'done', '보류한 작업은 통합을 막지 않음');
  assert.equal((await b.show(held)).status, 'queued');
  await b.hub.api('POST', `/tasks/${held}/resume`, {});
  await eventually(() => b.runs(held) === 2, '보류를 푼 작업');
  assert.deepEqual(b.merges.map((m) => m.head), [HEAD('a'), HEAD('b')]);
});

test('충돌하거나 거절된 자동 통합은 승인을 끝내고 총괄에게 알리며 다음 통합을 막지 않는다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), two = await b.ready('two', HEAD('b')), three = await b.ready('three', HEAD('c'));
  const main = await b.add('main'); await b.running(main);
  for (const id of [one, two, three]) await b.approve(id);
  b.onMerge((p) => p.head === HEAD('a') ? { value: { key: p.worktree.key, repo: REPO, status: 'conflict', reason: 'overlapping paths' } } : p.head === HEAD('b') ? { error: '읽기 전용 폴더', status: 403 }
    : { value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } });
  await b.end(main);
  await b.until(three, (x) => x.worktree.status === 'integrated', '마지막 통합');
  const clash = await b.show(one), denied = await b.show(two);
  assert.deepEqual([clash.status, clash.worktree.status, clash.worktree.integration, clash.worktree.canIntegrate], ['blocked', 'conflict', undefined, true]);
  assert.match(clash.goal.reason, /overlapping paths/);
  assert.deepEqual([denied.worktree.status, denied.worktree.reason, denied.worktree.integration], ['failed', '읽기 전용 폴더', undefined]);
  await quiet();
  assert.deepEqual(b.merges.map((m) => m.head), [HEAD('a'), HEAD('b'), HEAD('c')], '저절로 되풀이하지 않음');
  const told = await b.told();
  for (const why of ['overlapping paths', '읽기 전용 폴더']) assert.equal(told.filter((m: string) => m.includes('not integrated') && m.includes(why)).length, 1);
  const next = await b.add('next'); await b.running(next, '실패한 통합은 저장소를 잡지 않음');
});

test('허브를 다시 켜도 기다리던 승인을 이어 가고, 결과를 받지 못한 통합은 같은 커밋으로 확인한다', { timeout: 90_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), two = await b.ready('two', HEAD('b'));
  const main = await b.add('main'); await b.running(main);
  for (const id of [one, two]) await b.approve(id);
  await b.hub.stop(); await b.hub.start();
  const kept = (await b.show(one)).worktree;
  assert.deepEqual([kept.status, kept.integration.head], ['waiting', HEAD('a')]);
  const next = await b.add('next');
  await b.connect();
  await quiet();
  assert.equal(b.merges.length, 0, '기기의 원본 작업이 아직 돈다');
  // 첫 통합을 시작한 채 답하지 않고 허브를 끈다.
  b.onMerge(() => null);
  await b.end(main);
  await eventually(() => b.merges.length === 1, '첫 통합 시작');
  assert.deepEqual([(await b.show(one)).worktree.integration.state, (await b.show(next)).status], ['running', 'queued']);
  await b.hub.api('POST', `/tasks/${one}/stop`, undefined, 409);
  await b.hub.signal('SIGKILL'); await b.hub.start();
  assert.equal((await b.show(one)).worktree.status, 'integrating');
  await quiet();
  assert.equal(b.merges.length, 1, '기기가 없으면 시작하지 않음');
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }));
  await b.connect();
  for (const id of [one, two]) await b.until(id, (x) => x.status === 'done' && x.worktree.status === 'integrated', '다시 켠 뒤의 통합');
  await b.running(next, '통합 뒤의 작업');
  assert.deepEqual(b.merges.map((m) => m.head), [HEAD('a'), HEAD('a'), HEAD('b')]);
  assert.equal(new Set(b.merges.slice(0, 2).map((m) => m.worktree.key)).size, 1);
  assert.deepEqual([b.runs(main), b.runs(next)], [1, 1]);

  // 통합 중에 연결만 끊겼다 붙어도 같다.
  await b.end(next);
  const three = await b.ready('three', HEAD('c'));
  b.onMerge(() => { b.drop(); return null; });
  await b.approve(three, HEAD('c'), 503);
  assert.match((await b.show(three)).worktree.reason, /저절로 확인/);
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }));
  await b.connect();
  await b.until(three, (x) => x.status === 'done', '다시 붙은 기기에서 확인');
  assert.equal(b.merges.filter((m) => m.head === HEAD('c')).length, 2);
});

test('기기가 결과를 정하지 못한 통합은 되풀이하지 않고, 사람이 다시 요청하면 기다리는 승인보다 먼저 확인한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), two = await b.ready('two', HEAD('b')), main = await b.add('main');
  await b.running(main);
  for (const id of [one, two]) await b.approve(id);
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'interrupted', reason: 'manual recovery' } }));
  await b.end(main);
  await b.until(one, (x) => x.worktree.status === 'integrating' && !x.worktree.integration, '확인이 필요한 통합');
  await quiet();
  assert.equal(b.merges.length, 1);
  assert.match((await b.show(two)).worktree.reason, new RegExp(`${taskNumber(one)}의 Git 통합 완료 대기`));
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }));
  await b.approve(one);
  await b.until(two, (x) => x.status === 'done', '이어진 통합');
});

test('기기가 다른 일로 저장소를 쓰는 중이라고 답하면 승인을 버리지 않고 간격을 두고 다시 한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a'));
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'error', reason: 'The repository is busy with another device run or integration' } }));
  await b.approve(one);
  assert.deepEqual([(await b.show(one)).worktree.status, (await b.show(one)).worktree.integration.head], ['waiting', HEAD('a')]);
  await quiet();
  assert.equal(b.merges.length, 1, '바로 되풀이하지 않음');
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }));
  await eventually(async () => (await b.show(one)).status === 'done', '주기적으로 다시 시도', 45_000);
  assert.equal(b.merges.length, 2);
});

test('보관했거나 폴더 연결이 풀린 프로젝트의 승인은 다른 작업을 막지 않고, 되돌리면 이어서 통합한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), main = await b.add('main');
  await b.running(main);
  await b.approve(one);
  const { id: second } = await b.hub.api('POST', '/projects', { name: 'second', backend: 'claude', folders: [{ device_id: 'sim', folder_id: 'f', label: 'repo' }] });
  await b.hub.api('PATCH', `/projects/${b.pid}`, { archived: true });
  await b.end(main);
  const { id: next } = await b.hub.api('POST', `/projects/${second}/tasks`, { folder: 'repo', instructions: 'next' });
  await b.running(next, '다른 프로젝트의 작업');
  assert.match((await b.show(one)).worktree.reason, /보관 해제/);
  await b.end(next);
  await quiet();
  assert.equal(b.merges.length, 0);
  await b.hub.api('PATCH', `/projects/${b.pid}`, { archived: false });
  await b.until(one, (x) => x.status === 'done', '꺼낸 뒤의 통합');

  const two = await b.ready('two', HEAD('b')), again = await b.add('again');
  await b.running(again);
  await b.approve(two);
  const link = (folders: string[]) => b.hub.api('PUT', `/projects/${b.pid}/folders`, { folders: folders.map((folder_id) => ({ device_id: 'sim', folder_id, label: folder_id })) });
  await link(['g']);
  await b.end(again);
  await b.until(two, (x) => /폴더 연결 대기/.test(x.worktree.reason), '연결이 풀린 폴더');
  assert.equal(b.merges.length, 1);
  await link(['f', 'g']);
  await b.until(two, (x) => x.status === 'done', '다시 연결한 뒤의 통합');
});

test('화면은 승인한 통합의 대기와 까닭을 보이며 다시 승인하게 하지 않고, 승인을 거두면 되돌아간다', { timeout: 90_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), main = await b.add('main');
  await b.running(main);
  await browser(b.f.home, b.hub.origin, async (page) => {
    const row = `[data-row="${one}"]`, section = '[data-row="worktree"]', list = `/p/${b.pid}/tasks`;
    const buttons = () => page.js<string[]>(`[...document.querySelectorAll('${section} button')].map((x) => x.textContent)`);
    await page.open(list);
    await page.text(row, '통합 준비됨');
    await page.click(`${row} a`);
    await page.button(`${section} button`, '원래 브랜치에 통합');
    await page.button(`${section} button`, '통합 확인');
    await page.text(`${section} h3`, '승인됨, 통합 대기');
    await page.text(section, `원본 작업 ${taskNumber(main)} 완료 대기`);
    await page.text(section, HEAD('a'));
    await page.text(section, '승인: 웹 사용자');
    assert.deepEqual(await buttons(), ['통합 승인 거두기']);
    assert.equal(await page.js(`[...document.querySelectorAll('.panel button')].some((x) => x.textContent === '완료로 정하기')`), false);
    await page.click('.panel .backlink');
    await page.text(row, '승인됨, 통합 대기');
    await page.text(row, '완료 대기. 풀리면 저절로 통합합니다');
    for (const width of [1440, 390]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 500 });
      await page.wait(`${el(row)}.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth`, `${width}px에서 넘치지 않음`);
    }

    await page.click(`${row} a`);
    await page.button(`${section} button`, '통합 승인 거두기');
    await page.button(`${section} button`, '승인 거두기 확인');
    await page.text(`${section} h3`, '통합 준비됨');
    assert.deepEqual(await buttons(), ['원래 브랜치에 통합']);
    await b.approve(one);
    await page.text(`${section} h3`, '승인됨, 통합 대기');

    // 기기가 결과를 정하지 못했으면 통합 중이라고 하지 않고 다시 확인하게 한다.
    b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'interrupted', reason: 'manual recovery' } }));
    await b.end(main);
    await page.text(`${section} h3`, '통합 결과 확인 필요');
    await page.text(section, 'manual recovery');
    b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }));
    await page.button(`${section} button`, '통합 결과 다시 확인');
    await page.button(`${section} button`, '통합 확인');
    await page.text(`${section} h3`, '통합됨');
  });
  assert.equal(b.merges.length, 2);
});

// ── 실제 기기와 Git

test('실제 저장소에서도 원본 작업이 끝나면 승인한 커밋만 차례로 원래 브랜치에 들어간다', { timeout: 90_000 }, async (t) => {
  const f = fixture(t), hub: Daemon = await f.daemon('hub'), repo = join(f.home, 'repo'), names = ['left', 'right', 'cancel'];
  await hub.api('POST', '/setup', { done: true });
  mkdirSync(repo); f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const name of names) writeFileSync(join(repo, `${name}.txt`), `before ${name}\n`);
  f.git(repo, 'add', '.'); f.git(repo, 'commit', '-qm', 'base');
  const device = (await hub.api('GET', '/state')).devices[0].id, { id, folder } = await project(hub, device, repo, '자동 통합 대기');
  // 원본 작업은 Worktree를 켜지 않은 프로젝트에서 한다.
  const plain = (await hub.api('POST', '/projects', { name: '원본', backend: 'claude', folders: [{ device_id: device, folder_id: folder, label: 'repo' }] })).id;
  await hub.api('PUT', `/projects/${id}/worktree`, { enabled: true, max: 3 });
  const show = async (task: number) => (await hub.api('GET', `/tasks/${task}`)).task;
  const until = (task: number, check: (x: any) => unknown, label: string) => eventually(async () => { const x = await show(task); if (!check(x)) throw new Error(JSON.stringify(x)); return x; }, label, 20_000);
  const add = async (job: string, project = plain, more: object = {}): Promise<number> => (await hub.api('POST', `/projects/${project}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, ...more })).id;
  const trees: number[] = [];
  for (const name of names) { trees.push(await add(`edit-${name}`, id, { paths: [`${name}.txt`] })); f.release(`edit-${name}`); }
  const heads = [];
  for (const task of trees) heads.push((await until(task, (x) => x.goal?.outcome === 'integration', '통합 대기')).worktree.head as string);
  const hold = await add('hold');
  await until(hold, (x) => x.status === 'running', '원본 작업');
  for (const i of [1, 0]) await hub.api('POST', `/tasks/${trees[i]}/integrate`, { head: heads[i] });
  const after = await add('after');
  await quiet();
  for (const name of names) assert.equal(readFileSync(join(repo, `${name}.txt`), 'utf8'), `before ${name}\n`);
  f.release('hold');
  const done = [];
  for (const i of [1, 0]) done.push(await until(trees[i], (x) => x.status === 'done' && x.worktree.status === 'integrated', '자동 통합'));
  await until(after, (x) => x.status === 'done', '통합 뒤의 원본 작업');
  for (const name of names) assert.equal(readFileSync(join(repo, `${name}.txt`), 'utf8'), `${name === 'cancel' ? 'before' : 'after'} ${name}\n`);
  for (const i of [0, 1]) f.git(repo, 'merge-base', '--is-ancestor', heads[i], 'HEAD');
  assert.equal(f.git(repo, 'rev-parse', 'HEAD'), done[1].worktree.integratedHead, '승인한 차례의 마지막 통합');
  f.git(repo, 'merge-base', '--is-ancestor', done[0].worktree.integratedHead, done[1].worktree.integratedHead);
  assert.equal(f.git(repo, 'status', '--porcelain'), '');
  const left = await show(trees[2]);
  assert.deepEqual([left.worktree.status, existsSync(left.worktree.path)], ['ready', true]);

  // 원본에 커밋하지 않은 변경이 남았으면 덮어쓰지 않고 총괄에게 돌려준다.
  rmSync(join(f.gates, 'hold.release'));
  const again = await add('hold');
  await until(again, (x) => x.status === 'running', '다음 원본 작업');
  await hub.api('POST', `/tasks/${trees[2]}/integrate`, {});
  writeFileSync(join(repo, 'left.txt'), 'uncommitted\n');
  f.release('hold');
  const refused = await until(trees[2], (x) => x.worktree.status === 'failed', '더러운 원본');
  assert.match(refused.worktree.reason, /not clean/);
  assert.equal(readFileSync(join(repo, 'left.txt'), 'utf8'), 'uncommitted\n');
  assert.ok(existsSync(refused.worktree.path));
});
