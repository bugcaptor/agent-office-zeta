import { FakeDevice, home } from './helpers.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { RunEvent, RunSpec, WorktreeResult, WorktreeSpec } from '../src/cli/types.ts';
import { readConfig, saveConfig } from '../src/config.ts';
import type { Device, DeviceInfo } from '../src/device/device.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store, type RunRow } from '../src/hub/store.ts';
import { HttpError } from '../src/util.ts';

const REPO = '/synthetic/common/main.git';
const OTHER_REPO = '/synthetic/common/other.git';
const HEAD = 'b'.repeat(40);
type Verification = 'passed' | 'failed' | 'missing';
const workerReport = (verification: Verification) => 'synthetic result' + (verification === 'missing' ? '' :
  `\n\n\`\`\`aoz\n${JSON.stringify({ do: 'worktree.verify', passed: verification === 'passed' })}\n\`\`\``);
const folders = {
  repo: { id: 'f1', path: '/synthetic/checkout-one', access: 'work' },
  docs: { id: 'f2', path: '/synthetic/docs', access: 'read' },
  alias: { id: 'f3', path: '/synthetic/checkout-two', access: 'work' },
  plain: { id: 'f4', path: '/synthetic/plain', access: 'work' },
  other: { id: 'f5', path: '/synthetic/checkout-three', access: 'work' },
} as const;

class WorktreeDevice extends FakeDevice {
  capable = true;
  readOnlyCapable = true;
  inspections: string[] = [];
  integrations: { folderId: string; worktree: WorktreeSpec; head: string }[] = [];
  integrationStatus: 'integrated' | 'conflict' = 'integrated';
  integrationTimeout = false;
  replayTail = new Map<string, RunEvent[]>();

  override info(): DeviceInfo {
    return {
      id: this.id, name: this.id, platform: 'linux', version: '0', backends: [{ id: 'openrouter', label: 'Fixture API', kind: 'api', ready: true, detail: null }],
      ...(this.readOnlyCapable ? { readOnlyTasks: 1 } : {}),
      folders: Object.entries(folders).map(([name, folder]) => ({ name, ...folder })),
      ...(this.capable ? { worktrees: true } : {}),
    };
  }

  override async call(method: string, params: unknown): Promise<unknown> {
    if (method === 'run.startReadOnly') {
      assert.equal((params as RunSpec).readOnly, true);
      return super.call('run.start', params);
    }
    if (method === 'worktree.inspect') {
      const { folderId } = params as { folderId: string };
      this.inspections.push(folderId);
      if (folderId === folders.plain.id) return { reason: 'not a Git repository' };
      return { repo: folderId === folders.other.id ? OTHER_REPO : REPO };
    }
    if (method === 'worktree.integrate') {
      const p = params as (typeof this.integrations)[number];
      this.integrations.push(p);
      if (this.integrationTimeout) throw new HttpError(504, 'synthetic integration timeout');
      return this.result(p.worktree, this.integrationStatus);
    }
    if (method === 'run.stop') {
      const { runId } = params as { runId: string };
      // A worker that already ended while disconnected has nothing left to stop.
      if (this.replayTail.get(runId)?.some((event) => event.t === 'end')) { this.stopped.push(runId); return null; }
    }
    return super.call(method, params);
  }

  override replay(runId: string, seq: number): void {
    super.replay(runId, seq);
    const tail = this.replayTail.get(runId) ?? [];
    this.replayTail.delete(runId);
    for (const event of tail) this.send(runId, event);
  }

  result(worktree: WorktreeSpec, status: WorktreeResult['status']): WorktreeResult {
    return {
      key: worktree.key, repo: worktree.repo, status,
      branch: `aoz/${worktree.key}`, path: `/synthetic/worktrees/${worktree.key}`,
      base: 'a'.repeat(40), baseBranch: 'main', head: HEAD,
      ...(status === 'conflict' ? { reason: 'synthetic merge conflict' } : {}),
    };
  }
}

function office(t: TestContext, { file = ':memory:', dev = new WorktreeDevice(), restart = false } = {}) {
  if (!restart) saveConfig({ quota: { hold: false, reserve: 5 }, worktree: { enabled: true, max: 3 }, projectWorktrees: {} });
  const store = new Store(file), devices = new Devices(store, dev as unknown as Device), engine = new Engine(store, devices);
  let closed = false;
  const close = () => { if (!closed) { closed = true; engine.pause(); store.close(); } };
  t.after(close);
  const project = (pid: string) => {
    store.insert('projects', { id: pid, name: pid, device_id: dev.id, backend: 'pi', work_backend: 'codex', created_at: 1 });
    for (const [label, folder] of Object.entries(folders)) store.insert('project_folders', { project_id: pid, device_id: dev.id, folder_id: folder.id, label });
    return pid;
  };
  const start = async (pid: string, args: { folder?: keyof typeof folders; paths?: string[]; dependsOn?: number[]; readOnly?: boolean } = {}) => {
    const { folder = 'repo', paths, dependsOn, readOnly } = args;
    const id = engine.startTask(pid, { folder, instructions: 'Synthetic task', ...(paths ? { worktree: true, paths } : {}), dependsOn,
      ...(readOnly ? { readOnly, backend: 'openrouter', model: 'fixture/read', confirmed: true } : {}) });
    await settle();
    return id;
  };
  const task = (id: number) => store.task(id)!;
  const runs = (id: number) => store.all<RunRow>('SELECT * FROM runs WHERE task_id=? ORDER BY rowid', id);
  const launches = () => dev.specs.filter((sp) => sp.mode === 'work');
  const spec = (id: number): RunSpec => {
    const launch = launches().find((sp) => sp.runId === runs(id).at(-1)?.id);
    assert.ok(launch, `task ${id} has a dispatched run`);
    return launch;
  };
  const worktree = (id: number): WorktreeSpec => {
    const allocation = spec(id).worktree;
    assert.ok(allocation?.key, `task ${id} has a pinned WorktreeSpec`);
    return allocation;
  };
  const waiting = (id: number) => {
    assert.equal(task(id).status, 'queued', `task ${id} waits`);
    assert.equal(runs(id).length, 0, `task ${id} has not been dispatched`);
  };
  const finish = async (id: number, status?: 'ready' | 'dirty' | 'error', verification: Verification = 'passed') => {
    const { runId } = spec(id);
    if (status) dev.send(runId, { t: 'worktree', worktree: dev.result(worktree(id), status) });
    dev.end(runId, workerReport(status === 'ready' ? verification : 'missing'), status === 'error' ? 'synthetic worktree error' : undefined);
    await settle();
  };
  return { store, dev, devices, engine, project, start, task, runs, launches, spec, worktree, waiting, finish, close };
}

test('Worktree scheduler runs disjoint paths concurrently and waits for a parent/child path conflict', async (t) => {
  const s = office(t), pid = s.project('paths');
  const first = await s.start(pid, { paths: ['src/ui'] });
  const overlap = await s.start(pid, { paths: ['src/ui/button.ts'] });
  const disjoint = await s.start(pid, { paths: ['src/api'] });

  assert.deepEqual([s.task(first).status, s.task(disjoint).status], ['running', 'running']);
  s.waiting(overlap);
  assert.equal(s.launches().length, 2);
  const a = s.worktree(first), b = s.worktree(disjoint);
  assert.deepEqual([a.repo, a.paths, b.repo, b.paths], [REPO, ['src/ui'], REPO, ['src/api']]);
  assert.notEqual(a.key, b.key);

  await s.finish(first, 'ready');
  assert.equal(s.engine.worktrees.view(first)?.status, 'ready');
  assert.deepEqual([s.task(overlap).status, s.task(disjoint).status], ['running', 'running']);
  assert.deepEqual(s.worktree(overlap).paths, ['src/ui/button.ts']);
  assert.equal(s.runs(overlap).length, 1);
});

test('Worktree scheduler excludes a legacy writer and a foreign project across folders sharing one Git repository', async (t) => {
  const s = office(t), a = s.project('primary'), b = s.project('foreign');
  const legacy = await s.start(a);
  assert.equal(s.spec(legacy).worktree, undefined);
  const isolated = await s.start(a, { folder: 'alias', paths: ['a'] });
  s.waiting(isolated);
  await s.finish(legacy);
  assert.equal(s.task(isolated).status, 'running');
  assert.equal(s.worktree(isolated).repo, REPO);

  const foreign = await s.start(b, { paths: ['b'] });
  s.waiting(foreign);
  await s.finish(isolated, 'ready');
  assert.equal(s.task(foreign).status, 'running');
  assert.equal(s.worktree(foreign).repo, REPO);

  const nextLegacy = await s.start(a, { folder: 'alias' });
  s.waiting(nextLegacy);
  assert.ok(s.dev.inspections.includes(folders.repo.id));
  assert.ok(s.dev.inspections.includes(folders.alias.id));
  await s.finish(foreign, 'ready');
  assert.equal(s.task(nextLegacy).status, 'running');
  assert.equal(s.spec(nextLegacy).worktree, undefined);
  assert.equal(s.runs(nextLegacy).length, 1);
});

test('Worktree policy overrides are per project, and lowering max drains existing runs without stopping them', async (t) => {
  const s = office(t), limited = s.project('limited'), independent = s.project('independent');
  const policy = s.engine.worktrees;
  assert.deepEqual(policy.globalView().effective, { enabled: true, max: 3 });
  s.engine.setWorktreePolicy(limited, { enabled: null, max: 2 });
  assert.deepEqual(policy.projectView(limited).effective, { enabled: true, max: 2 });
  assert.deepEqual(policy.projectView(independent).effective, { enabled: true, max: 3 });

  const first = await s.start(limited, { paths: ['a'] });
  const second = await s.start(limited, { paths: ['b'] });
  const third = await s.start(limited, { paths: ['c'] });
  const unrelated = await s.start(independent, { folder: 'other', paths: ['a'] });
  assert.deepEqual([first, second, unrelated].map((id) => s.task(id).status), ['running', 'running', 'running']);
  assert.equal(s.worktree(unrelated).repo, OTHER_REPO);
  s.waiting(third);

  s.engine.setWorktreePolicy(limited, { enabled: null, max: 1 });
  await settle();
  assert.deepEqual(policy.projectView(limited).effective, { enabled: true, max: 1 });
  assert.deepEqual([first, second].map((id) => s.task(id).status), ['running', 'running']);
  assert.equal(s.launches().length, 3);
  assert.deepEqual(s.dev.stopped, []);
  s.waiting(third);
  await s.finish(first, 'ready');
  s.waiting(third);
  await s.finish(second, 'ready');
  assert.equal(s.task(third).status, 'running');
  assert.equal(s.runs(third).length, 1);
  assert.deepEqual(s.dev.stopped, []);

  s.engine.setWorktreePolicy(undefined, { enabled: true, max: 4 });
  s.engine.setWorktreePolicy(limited, { enabled: null, max: null });
  assert.deepEqual(policy.projectView(limited).effective, { enabled: true, max: 4 });
});

for (const [fallback, reason] of Object.entries({ 'policy off': /정책이 꺼져/, 'read-only folder': /읽기 권한/, 'non-Git folder': /not a Git repository/, 'unsupported device': /지원하지 않습니다/ })) {
  test(`Worktree request never falls back to the original checkout on ${fallback}`, async (t) => {
    const s = office(t), pid = s.project('legacy');
    if (fallback === 'policy off') {
      s.engine.setWorktreePolicy(pid, { enabled: false, max: null });
      assert.equal(s.engine.worktrees.projectView(pid).effective.enabled, false);
      assert.equal(s.engine.worktrees.globalView().effective.enabled, true);
    }
    if (fallback === 'unsupported device') s.dev.capable = false;
    const readOnly = fallback === 'read-only folder';
    const folder = readOnly ? 'docs' : fallback === 'non-Git folder' ? 'plain' : 'repo';
    const first = await s.start(pid, { folder, paths: ['a'] });
    const direct = await s.start(pid, { folder });
    s.waiting(first);
    assert.match(s.engine.worktrees.view(first)?.reason ?? '', reason);
    assert.equal(s.task(direct).status, 'running', 'the ineligible Worktree never reserves the folder');
    assert.equal(s.spec(direct).worktree, undefined);
    assert.deepEqual([...new Set(s.dev.inspections)], fallback === 'non-Git folder' ? [folders.plain.id] : []);
    await s.finish(direct);
    s.waiting(first);
    if (fallback === 'policy off') {
      s.engine.setWorktreePolicy(pid, { enabled: true });
      await settle();
      assert.equal(s.task(first).status, 'running');
      assert.deepEqual(s.worktree(first).paths, ['a']);
    }
    assert.deepEqual(s.dev.integrations, []);
  });
}

test('Worktree ready waits for explicit integration; afterward the dependent retains its Worktree request', async (t) => {
  const s = office(t), pid = s.project('dependency');
  const prerequisite = await s.start(pid, { paths: ['a'] });
  const dependent = await s.start(pid, { paths: ['b'], dependsOn: [prerequisite] });
  s.waiting(dependent);
  assert.deepEqual(s.engine.worktrees.view(dependent)?.dependsOn, [prerequisite]);

  const pinned = s.worktree(prerequisite);
  await s.finish(prerequisite, 'ready');
  const ready = s.engine.worktrees.view(prerequisite);
  assert.equal(ready?.status, 'ready');
  assert.equal(ready?.canIntegrate, true);
  assert.deepEqual([ready?.branch, ready?.baseBranch, ready?.repo], [`aoz/${pinned.key}`, 'main', REPO]);
  assert.notEqual(s.task(prerequisite).status, 'done');
  assert.deepEqual(s.dev.integrations, []);
  s.waiting(dependent);

  await assert.rejects(s.engine.integrateWorktree(s.task(prerequisite), undefined), { status: 400 });
  await assert.rejects(s.engine.integrateWorktree(s.task(prerequisite), 'f'.repeat(40)), { status: 409 });
  assert.deepEqual(s.dev.integrations, []);
  assert.equal(s.engine.worktrees.view(prerequisite)?.status, 'ready');
  await s.engine.integrateWorktree(s.task(prerequisite), HEAD);
  await settle();
  assert.deepEqual(s.dev.integrations, [{ folderId: folders.repo.id, worktree: pinned, head: HEAD }]);
  assert.equal(s.engine.worktrees.view(prerequisite)?.status, 'integrated');
  assert.equal(s.task(prerequisite).status, 'done');
  assert.equal(s.task(dependent).status, 'running');
  assert.deepEqual(s.worktree(dependent).paths, ['b']);
  assert.equal(s.engine.worktrees.view(dependent)?.status, 'preparing');

  const next = await s.start(pid, { paths: ['c'] });
  assert.equal(s.task(next).status, 'running');
  assert.deepEqual(s.worktree(next).paths, ['c']);
});

test('Worktree integration conflict preserves the task and does not release its dependent', async (t) => {
  const s = office(t), pid = s.project('conflict');
  const id = await s.start(pid, { paths: ['a'] });
  const next = await s.start(pid, { paths: ['b'], dependsOn: [id] });
  await s.finish(id, 'ready');
  s.dev.integrationStatus = 'conflict';
  await s.engine.integrateWorktree(s.task(id), HEAD);
  await settle();
  const view = s.engine.worktrees.view(id);
  assert.equal(view?.status, 'conflict');
  assert.equal(view?.reason, 'synthetic merge conflict');
  assert.notEqual(s.task(id).status, 'done');
  assert.equal(s.dev.integrations.length, 1);
  s.waiting(next);
});

test('Worktree integration timeout keeps the repository blocked until an explicit retry succeeds', async (t) => {
  const s = office(t), a = s.project('merge'), b = s.project('waiting');
  const id = await s.start(a, { paths: ['a'] });
  const pinned = s.worktree(id);
  await s.finish(id, 'ready');

  s.dev.integrationTimeout = true;
  await assert.rejects(s.engine.integrateWorktree(s.task(id), HEAD), { status: 504 });
  assert.equal(s.engine.worktrees.view(id)?.status, 'integrating');
  assert.notEqual(s.task(id).status, 'done');
  const blocked = await s.start(b, { folder: 'alias', paths: ['b'] });
  s.waiting(blocked);
  const unrelated = await s.start(b, { folder: 'other', paths: ['a'] });
  assert.equal(s.worktree(unrelated).repo, OTHER_REPO);

  s.dev.integrationTimeout = false;
  await s.engine.integrateWorktree(s.task(id), HEAD);
  await settle();
  const approval = { folderId: folders.repo.id, worktree: pinned, head: HEAD };
  assert.deepEqual(s.dev.integrations, [approval, approval]);
  assert.equal(s.engine.worktrees.view(id)?.status, 'integrated');
  assert.equal(s.task(id).status, 'done');
  assert.equal(s.task(blocked).status, 'running');
  assert.equal(s.runs(blocked).length, 1);
});

for (const status of ['dirty', 'error'] as const) {
  test(`Worktree ${status} result cannot be integrated or mark the task done`, async (t) => {
    const s = office(t), pid = s.project('unverified');
    const id = await s.start(pid, { paths: ['a'] });
    await s.finish(id, status);
    assert.notEqual(s.task(id).status, 'done');
    assert.equal(s.engine.worktrees.view(id)?.canIntegrate, false);
    await assert.rejects(async () => s.engine.integrateWorktree(s.task(id), HEAD), { status: 409 });
    assert.deepEqual(s.dev.integrations, []);
  });
}

for (const verification of ['failed', 'missing'] as const) {
  test(`Worktree ready checkout with ${verification} worker verification cannot be integrated`, async (t) => {
    const s = office(t), pid = s.project('verification');
    const id = await s.start(pid, { paths: ['a'] });
    await s.finish(id, 'ready', verification);
    assert.equal(s.task(id).status, 'failed');
    assert.equal(s.engine.worktrees.view(id)?.canIntegrate, false);
    await assert.rejects(async () => s.engine.integrateWorktree(s.task(id), HEAD), { status: 409 });
    assert.deepEqual(s.dev.integrations, []);
  });
}

test('Worktree restart replays without redispatching, and task resume reuses the pinned allocation', async (t) => {
  const file = join(home, 'worktree-restart.db');
  const first = office(t, { file }), pid = first.project('restart');
  const id = await first.start(pid, { paths: ['a'] });
  const { runId } = first.spec(id), pinned = first.worktree(id), dev = first.dev;
  const native = 'synthetic-worker-session';
  dev.send(runId, { t: 'worktree', worktree: dev.result(pinned, 'running') });
  dev.send(runId, { t: 'session', id: native });
  assert.equal(first.runs(id)[0].seq, 2);
  const overlap = await first.start(pid, { paths: ['a/child'] });
  first.waiting(overlap);
  first.close();

  const second = office(t, { file, dev, restart: true });
  second.engine.start();
  second.engine.stop();
  await settle();
  assert.deepEqual(dev.replays, [[runId, 2]]);
  assert.deepEqual(second.launches().map((spec) => spec.runId), [runId]);
  assert.deepEqual(second.runs(id).map((run) => run.id), [runId]);
  assert.equal(second.engine.worktrees.view(id)?.status, 'running');
  second.waiting(overlap);

  dev.replayTail.set(runId, [
    { t: 'worktree', worktree: dev.result(pinned, 'ready') },
    { t: 'end', ok: true, text: workerReport('passed') },
  ]);
  // Reconnect with the tail the device retained after the stored cursor.
  second.devices.onOnline(dev.id);
  await settle();
  assert.deepEqual(dev.replays, [[runId, 2], [runId, 2]]);
  assert.equal(second.engine.worktrees.view(id)?.status, 'ready');
  assert.notEqual(second.task(id).status, 'done');
  assert.equal(second.launches().filter((spec) => spec.runId === runId).length, 1);
  assert.equal(second.runs(id).length, 1);
  assert.equal(second.runs(overlap).length, 1);
  await second.finish(overlap, 'ready');

  second.engine.sendTask(second.task(id), 'Continue in the same synthetic checkout');
  await settle();
  const resumed = second.spec(id);
  assert.notEqual(resumed.runId, runId);
  assert.equal(resumed.session, native);
  assert.deepEqual(resumed.worktree, pinned);
  assert.deepEqual(second.runs(id).map((run) => run.id), [runId, resumed.runId]);
});

test('Worktree stop requested offline survives restart and overrides a replayed successful finish', async (t) => {
  const file = join(home, 'worktree-stop.db');
  const first = office(t, { file }), pid = first.project('offline-stop');
  const id = await first.start(pid, { paths: ['a'] });
  const { runId } = first.spec(id), pinned = first.worktree(id), dev = first.dev;
  dev.send(runId, { t: 'worktree', worktree: dev.result(pinned, 'running') });
  t.mock.method(first.devices, 'online', () => false);
  await first.engine.stopTask(first.task(id));
  assert.deepEqual(dev.stopped, []);
  first.close();

  dev.replayTail.set(runId, [
    { t: 'worktree', worktree: dev.result(pinned, 'ready') },
    { t: 'end', ok: true, text: workerReport('passed') },
  ]);
  const second = office(t, { file, dev, restart: true });
  second.engine.start();
  second.engine.stop();
  await settle();
  assert.deepEqual(dev.stopped, [runId]);
  assert.deepEqual(dev.replays, [[runId, 1]]);
  assert.deepEqual(second.launches().map((sp) => sp.runId), [runId]);
  assert.equal(second.task(id).status, 'stopped');
  assert.equal(second.engine.worktrees.view(id)?.status, 'stopped');
  assert.equal(second.engine.worktrees.view(id)?.canIntegrate, false);
  await assert.rejects(async () => second.engine.integrateWorktree(second.task(id), HEAD), { status: 409 });
  assert.deepEqual(dev.integrations, []);
});

test('Read-only tasks do not block worktree runs or integration, and broken worktree sessions wait cleanly', async (t) => {
  const s = office(t), pid = s.project('mixed');
  const reader = await s.start(pid, { readOnly: true });
  assert.equal(s.task(reader).status, 'running');
  const isolated = await s.start(pid, { paths: ['a'] });
  assert.equal(s.task(isolated).status, 'running');
  const readerWhileWorktree = await s.start(pid, { readOnly: true });
  assert.equal(s.task(readerWhileWorktree).status, 'running');

  await s.finish(isolated, 'ready');
  // Integration succeeds while read-only tasks are still active.
  await s.engine.integrateWorktree(s.task(isolated), HEAD);
  assert.equal(s.task(isolated).status, 'done');

  // Resuming a worktree whose session is lost moves worktree status out of running while re-queued.
  const resumed = await s.start(pid, { paths: ['b'] });
  s.dev.send(s.spec(resumed).runId, { t: 'session', id: 'wt-sess' });
  await s.finish(resumed, 'ready');
  s.engine.sendTask(s.task(resumed), 'continue');
  await settle();
  const run2 = s.spec(resumed).runId;
  s.dev.send(run2, { t: 'worktree', worktree: s.dev.result(s.worktree(resumed), 'running') });
  t.mock.method(s.devices, 'online', () => false);
  s.dev.end(run2, '', 'No conversation found with session ID: lost');
  await settle();
  assert.equal(s.task(resumed).status, 'queued');
  assert.equal(s.engine.worktrees.view(resumed)?.status, 'waiting');
});

test('The first eligible isolated writer keeps queue order during inspection, not during a dependency wait', async (t) => {
  const s = office(t), pid = s.project('ordered');
  s.engine.pause();
  const dir = await s.start(pid), isolated = await s.start(pid, { paths: ['src/known'] });
  const waiting = await s.start(pid, { paths: ['src/next'], dependsOn: [dir] });
  s.engine.moveTask(pid, waiting, { first: true });
  s.engine.moveTask(pid, isolated, { after: waiting });
  assert.deepEqual(s.engine.taskQueue.list(pid).map((t) => t.id), [waiting, isolated, dir]);
  s.engine.start();
  assert.equal(s.launches().length, 0, 'the direct writer cannot preempt the first eligible isolation while its Git probe is in flight');
  await settle();
  assert.equal(s.task(isolated).status, 'running');
  s.waiting(dir); s.waiting(waiting);
  await s.finish(isolated, 'ready');
  assert.equal(s.task(dir).status, 'running');
  s.waiting(waiting);
  s.dev.end(s.spec(dir).runId, '', 'fixture failure');
  await settle();
  assert.equal(s.task(dir).status, 'failed');
  s.waiting(waiting);
  assert.match(s.engine.worktrees.view(waiting)?.reason ?? '', /선행 작업 .*대기/);
  assert.equal(s.task(await s.start(pid, { paths: ['independent'] })).status, 'running');
});

test('A successful CLI turn with an outstanding host lookup has not yet completed a dependency', async (t) => {
  const s = office(t), pid = s.project('continuation');
  const writer = await s.start(pid), dependent = await s.start(pid, { paths: ['b'], dependsOn: [writer] });
  const lookup = Promise.withResolvers<string>();
  s.engine.daemon = () => lookup.promise;
  s.dev.send(s.spec(writer).runId, { t: 'session', id: 'writer-session' });
  s.dev.end(s.spec(writer).runId, 'looking up\n\n```aoz\n{"do":"aoz","run":"task show","args":{"task":1}}\n```');
  await settle();
  assert.equal(s.task(writer).status, 'blocked');
  s.waiting(dependent);
  lookup.resolve('lookup results');
  await settle();
  assert.equal(s.task(writer).status, 'running');
  assert.match(s.spec(writer).prompt, /lookup results/);
  s.waiting(dependent);
  await s.finish(writer);
  assert.equal(s.task(dependent).status, 'running');
  assert.deepEqual(s.worktree(dependent).paths, ['b']);
});

test('Worktree policy and read-only capabilities reach fresh and resumed orchestrators', async (t) => {
  const s = office(t), pid = s.project('prompt');
  s.engine.say(pid, 'Plan independent modifications and investigation.');
  assert.match(s.dev.last.system!, /Effective Worktree for this project: on \(global\), max 3/);
  assert.match(s.dev.last.system!, /FIRST independently deliverable edit/);
  assert.match(s.dev.last.system!, /enforced read-only backend: openrouter/);
  s.dev.answer('I will plan.');
  s.engine.setWorktreePolicy(pid, { enabled: false, max: 1 });
  s.engine.say(pid, 'Continue planning.');
  assert.ok(s.dev.last.session);
  assert.match(s.dev.last.prompt, /Effective Worktree for this project: off \(project\), max 1 \(project\)/);
  assert.match(s.dev.last.prompt, /readOnly:true/);
  s.store.update('projects', { id: pid }, { work_backend: 'openrouter', work_model: 'fixture/read' });
  s.dev.answer('I delegated the inspection.\n\n```aoz\n{"do":"task.start","folder":"repo","readOnly":true,"instructions":"inspect"}\n```');
  await settle();
  assert.equal(s.dev.last.readOnly, true);
  assert.equal(s.store.taskReadOnly(1), true);
});

test('Explicit read-only survives persistence and resume, stays parallel with a direct writer, and ignores daemon actions', async (t) => {
  const file = join(home, 'read-only-restart.db');
  const s = office(t, { file }), pid = s.project('read-only');
  const direct = await s.start(pid);
  const reader = await s.start(pid, { readOnly: true });
  assert.equal(s.task(direct).status, 'running');
  assert.equal(s.spec(reader).readOnly, true);
  assert.equal(s.runs(reader)[0].meta.readOnlyEnforced, true);
  const calls = t.mock.fn(async () => 'unexpected');
  s.engine.daemon = calls;
  s.dev.send(s.spec(reader).runId, { t: 'session', id: 'read-session' });
  s.dev.end(s.spec(reader).runId, 'finding\n\n```aoz\n{"do":"aoz","run":"message send","args":{"to":"other","text":"do work"}}\n```');
  await settle();
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(s.task(reader).status, 'done');
  await s.finish(direct);
  s.close();

  const re = office(t, { file, dev: s.dev, restart: true });
  assert.equal(re.store.taskReadOnly(reader), true);
  const writer = await re.start(pid);
  re.engine.sendTask(re.task(reader), 'Read more, no edits.');
  await settle();
  assert.equal(re.task(writer).status, 'running');
  assert.equal(re.spec(reader).session, 'read-session');
  assert.equal(re.spec(reader).readOnly, true);
  await re.finish(reader);
  re.dev.readOnlyCapable = false;
  re.engine.sendTask(re.task(reader), 'Try the same session with an old device.');
  assert.equal(re.task(reader).status, 'blocked');
  assert.match(re.task(reader).result!, /업데이트/);
  assert.equal(re.runs(reader).length, 2);
});

test('Unsupported explicit read-only starts are blocked and a read folder or text does not exempt an ordinary CLI', async (t) => {
  const s = office(t), pid = s.project('read-only-denied');
  const id = s.engine.startTask(pid, { folder: 'repo', readOnly: true, instructions: 'investigate' });
  assert.equal(s.task(id).status, 'blocked');
  assert.match(s.task(id).result!, /백엔드는 강제 읽기 전용/);
  assert.equal(s.runs(id).length, 0);
  assert.throws(() => s.engine.startTask(pid, { folder: 'repo', readOnly: true, instructions: 'read', backend: 'openrouter', model: 'fixture/read' }), /confirmed:true/);
  const old = await s.start(pid, { folder: 'docs' });
  assert.equal(s.spec(old).readOnly, undefined);
  const text = s.engine.startTask(pid, { folder: 'docs', instructions: 'readOnly:true, never write' });
  s.waiting(text);
  assert.equal(s.runs(old)[0].meta.readOnlyEnforced, undefined);
});

test('Deleting a project without preserved worktrees cleans up its project worktree override', async (t) => {
  const s = office(t), pid = s.project('cleanup');
  s.engine.setWorktreePolicy(pid, { enabled: false, max: 5 });
  assert.deepEqual(readConfig().projectWorktrees[pid], { enabled: false, max: 5 });
  const control = new (await import('../src/hub/control.ts')).Control({ store: s.store, device: s.dev as any, devices: s.devices, engine: s.engine, link: { status: () => ({ state: 'off' }) } as any }, { urls: () => [], access: async () => ({}), lan: () => ({}), setTailnet: async () => ({}) });
  control.deleteProject(s.store.project(pid)!);
  assert.equal(readConfig().projectWorktrees[pid], undefined);
});
