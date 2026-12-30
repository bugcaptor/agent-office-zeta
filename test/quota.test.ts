import { FakeDevice, home } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import type { BackendId, LimitWindow } from '../src/cli/types.ts';
import { saveConfig } from '../src/config.ts';
import { Control } from '../src/hub/control.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { applicable, estimate, judge } from '../src/hub/quota.ts';
import { Store, type RunRow, type Task } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { chromeSession, eventually } from './chat-chrome.ts';

const MIN = 60_000, HOUR = 60 * MIN, START = Date.UTC(2026, 11, 30, 3);
const file = join(home, 'quota.json');

/** 한도를 시험이 정하는 가짜 기기. 실제 CLI처럼 5분 동안 읽은 값을 다시 쓴다. */
class LimitDevice extends FakeDevice {
  windows: Partial<Record<BackendId, LimitWindow[]>> = {};
  account: Partial<Record<BackendId, string>> = { claude: 'acc', codex: 'acc' };
  asked: { backend: BackendId; force: boolean }[] = [];
  /** 실제로 CLI에 물어본 횟수 */
  fetched = 0;
  broken = false;
  silent = false;
  private cache = new Map<BackendId, any>();
  info(): any { return { ...super.info(), backends: ['claude', 'codex', 'pi', 'agy', 'openrouter'].map((id) => ({ id, label: id, kind: 'cli', ready: true, detail: '1' })) }; }
  async call(method: string, p: any): Promise<any> {
    if (method !== 'limits.get') return super.call(method, p);
    this.asked.push(p);
    if (this.silent) return new Promise(() => {});
    const old = this.cache.get(p.backend), now = Date.now();
    if (!old || p.force || now - old.at >= 5 * MIN) {
      this.fetched++;
      this.cache.set(p.backend, this.broken ? { backend: p.backend, windows: old?.windows ?? [], error: '읽지 못함', at: now, read: old?.read, account: old?.account }
        : { backend: p.backend, windows: structuredClone(this.windows[p.backend as BackendId] ?? []), account: this.account[p.backend as BackendId], at: now, read: now });
    }
    return { ...this.cache.get(p.backend), now };
  }
  /** 기기의 데몬을 다시 켠 것처럼 읽은 값을 잊는다. */
  forget(): void { this.cache.clear(); }
}

const win = (name: string, usedPercent: number, resetsAt: number | null = START + 2 * HOUR): LimitWindow => ({ name, usedPercent, resetsAt });
const settle = async (): Promise<void> => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

function setup(t: TestContext, o: { keep?: boolean; store?: Store; dev?: LimitDevice } = {}) {
  if (!o.keep) { rmSync(file, { force: true }); saveConfig({ quota: { hold: true, reserve: 5 }, setup: true }); mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: START }); t.after(() => mock.timers.reset()); }
  const store = o.store ?? new Store(':memory:'), dev = o.dev ?? new LimitDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  const control = new Control({ store, device: dev as any, devices, engine, link: { status: () => ({ url: null }) } as any }, { urls: () => [], access: async () => ({}), lan: () => ({}), setTailnet: async () => ({}) });
  const project = (id: string, work_backend: BackendId = 'codex') => {
    store.insert('projects', { id, name: id, device_id: dev.id, backend: 'pi', work_backend, created_at: 1 });
    for (const [label, folder_id] of [['repo', 'f1'], ['docs', 'f2']]) store.insert('project_folders', { project_id: id, device_id: dev.id, folder_id, label });
    return id;
  };
  const start = async (pid: string, a: object = {}) => { const id = engine.startTask(pid, { folder: 'docs', instructions: '일', ...a }); await settle(); return id; };
  const task = (id: number): Task => store.task(id)!, hold = (id: number) => control.hold(task(id));
  /** 시계를 옮기고 데몬의 20초 주기를 한 번 돌린다. */
  const pass = async (ms: number) => { mock.timers.setTime(Date.now() + ms); (engine as any).wake(); await settle(); };
  const runs = (id: number) => store.all<RunRow>('SELECT * FROM runs WHERE task_id=? ORDER BY rowid', id);
  const finish = async (id: number, session = `s${id}`) => { const r = runs(id).at(-1)!; dev.send(r.id, { t: 'session', id: session }); dev.end(r.id, '끝'); await settle(); };
  const work = () => dev.specs.filter((s) => s.mode === 'work').length;
  return { store, dev, devices, engine, control, project, start, task, hold, pass, runs, finish, work };
}

test('모델이 쓰는 한도만 고른다', () => {
  const names = (b: BackendId, m: string | null, ...w: string[]) => applicable(b, m, w.map((n) => win(n, 0))).map((x) => x.name);
  const claude = ['5시간', '주간', '주간 Opus', '주간 Sonnet only', 'seven_day_overage'];
  assert.deepEqual(names('claude', 'claude-opus-5-5', ...claude), ['5시간', '주간', '주간 Opus']);
  assert.deepEqual(names('claude', 'sonnet', ...claude), ['5시간', '주간', '주간 Sonnet only']);
  assert.deepEqual(names('claude', null, ...claude), ['5시간', '주간'], '모델을 모르면 모델별 한도로 막지 않는다');
  const codex = ['5시간', '주간', '5시간 GPT-5.3-Codex-Spark'];
  assert.deepEqual(names('codex', 'gpt-5.3-codex-spark', ...codex), ['5시간 GPT-5.3-Codex-Spark'], '한도가 따로 있는 모델');
  assert.deepEqual(names('codex', 'gpt-5.3-codex', ...codex), ['5시간', '주간']);
  const agy = ['5시간 Gemini', '주간 Gemini', '5시간 Claude and GPT'];
  assert.deepEqual(names('agy', 'gemini-3-pro', ...agy), ['5시간 Gemini', '주간 Gemini']);
  assert.deepEqual(names('agy', 'gpt-oss-120b', ...agy), ['5시간 Claude and GPT']);
  assert.deepEqual(names('agy', null, ...agy), []);
});

test('필요량은 자료가 충분하고 고를 때만 어림한다', () => {
  assert.equal(estimate([4, 5]), null);
  assert.deepEqual(estimate([4, 5, 6]), { percent: 6, runs: 3 });
  assert.equal(estimate([1, 2, 30, 40]), null, '들쭉날쭉하면 모른다고 한다');
  assert.deepEqual(estimate([0, 0, 0]), { percent: 0, runs: 3 });
});

test('판정: 여유, 실측 필요량, 다 쓴 한도, 오래된 값', () => {
  const j = (o: object) => judge({ windows: [win('5시간', 90), win('주간', 40)], fresh: true, now: START, reserve: 5, ...o });
  assert.equal(j({}), null);
  assert.equal(j({ windows: [win('5시간', 95)] }), null, '딱 여유만큼 남으면 시작한다');
  assert.equal(j({ windows: [win('5시간', 96)] })!.kind, 'short');
  assert.deepEqual(j({ need: new Map([['5시간', { percent: 8, runs: 3 }]]) })!.windows, [{ name: '5시간', left: 10, resetsAt: START + 2 * HOUR, need: { percent: 8, runs: 3 } }]);
  assert.equal(j({ windows: [win('5시간', 96)], fresh: false }), null, '오래된 값으로 예상하지 않는다');
  assert.equal(j({ windows: [win('5시간', 96)], override: true }), null);
  assert.equal(j({ windows: [win('5시간', 100)], fresh: false, override: true })!.kind, 'exhausted', '다 쓴 한도는 초기화 시각까지 믿는다');
  assert.equal(j({ windows: [win('5시간', 100, null)], fresh: false }), null, '초기화 시각을 모르는 오래된 값으로 끝없이 막지 않는다');
  assert.equal(j({ windows: [win('5시간', 100, START - 1)] }), null, '이미 초기화된 한도');
  assert.equal(j({ windows: [win('5시간', 5)], need: new Map([['5시간', { percent: 97, runs: 3 }]]) }), null, '초기화 직후에도 모자란 작업을 영영 세워 두지 않는다');
});

test('넉넉하면 바로 시작하고, 부족하면 세워 두었다가 초기화되면 한 번만 시작한다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.windows.codex = [win('5시간', 40), win('주간', 50, START + 72 * HOUR)];
  const ok = await s.start(a);
  assert.equal(s.task(ok).status, 'running');
  await s.finish(ok);

  s.dev.windows.codex = [win('5시간', 97), win('주간', 50, START + 72 * HOUR)];
  await s.pass(6 * MIN);
  const id = await s.start(a), before = s.work();
  assert.deepEqual([s.task(id).status, s.hold(id)?.kind, s.hold(id)?.windows.map((w) => [w.name, w.left])], ['queued', 'short', [['5시간', 3]]]);
  const shown = await s.control.run('task show', { task: id }) as any;
  assert.deepEqual([shown.status, shown.waiting.for, shown.waiting.limits], ['queued', '사용량 회복 대기', [{ name: '5시간', remainingPercent: 3, resetsAt: new Date(START + 2 * HOUR).toISOString() }]], '자료가 없으면 예상 필요량을 적지 않는다');
  assert.equal(s.control.projectTasks(a).find((x) => x.id === id)!.hold!.kind, 'short');

  // 기다리는 동안 거듭 읽지 않는다
  const fetched = s.dev.fetched;
  for (let i = 0; i < 60; i++) await s.pass(20_000);
  assert.equal(s.dev.fetched, fetched, '20분 동안 다시 읽지 않는다');
  s.dev.windows.codex = [win('5시간', 1, START + 7 * HOUR), win('주간', 51, START + 72 * HOUR)];
  mock.timers.setTime(START + 2 * HOUR + 31_000);
  await s.pass(0); await s.pass(20_000); await s.pass(20_000);
  assert.deepEqual([s.task(id).status, s.hold(id), s.work(), s.runs(id).length], ['running', null, before + 1, 1]);
  assert.ok(!readFileSync(file, 'utf8').includes('"kind"'));
});

test('주간 한도와 모델별 한도: 다른 모델의 작업은 막지 않는다', async (t) => {
  const s = setup(t), a = s.project('a', 'claude'), week = START + 60 * HOUR;
  s.dev.windows.claude = [win('5시간', 10), win('주간', 60, week), win('주간 Opus', 98, week)];
  const opus = await s.start(a, { model: 'opus' }), sonnet = await s.start(a, { model: 'sonnet' });
  assert.deepEqual([s.hold(opus)?.windows.map((w) => w.name), s.task(sonnet).status], [['주간 Opus'], 'running']);
  // 5시간 한도가 초기화되어도 주간 한도가 막고 있으면 기다린다
  s.dev.windows.claude = [win('5시간', 0, START + 8 * HOUR), win('주간', 60, week), win('주간 Opus', 98, week)];
  await s.pass(3 * HOUR);
  assert.equal(s.task(opus).status, 'queued');
  s.dev.windows.claude = [win('5시간', 0, week + 5 * HOUR), win('주간', 0, week + 168 * HOUR), win('주간 Opus', 0, week + 168 * HOUR)];
  await s.pass(57 * HOUR + MIN);
  assert.equal(s.task(opus).status, 'running');
});

test('기다리는 작업은 폴더, 다른 백엔드, 대화를 막지 않는다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.windows.codex = [win('5시간', 99)];
  s.dev.windows.claude = [win('5시간', 10)];
  const held = await s.start(a, { folder: 'repo' });
  const other = await s.start(a, { folder: 'repo', backend: 'claude' }), pi = await s.start(a, { backend: 'pi' }), api = await s.start(a, { backend: 'openrouter' });
  assert.deepEqual([held, other, pi, api].map((i) => s.task(i).status), ['queued', 'running', 'running', 'running']);
  assert.ok(!s.dev.asked.some((x) => x.backend === 'pi' || x.backend === 'openrouter'), '구독이 없는 백엔드에는 묻지 않는다');
  s.engine.say(a, '안녕');
  assert.equal(s.dev.last.mode, 'chat');
  // 총괄이 같은 백엔드를 써도 대화는 그대로다
  s.store.update('projects', { id: a }, { backend: 'codex' });
  s.dev.answer('응'); s.engine.say(a, '또');
  assert.deepEqual([s.dev.last.mode, s.dev.last.backend], ['chat', 'codex']);
});

test('작업에 이어서 시킬 때도 보고, 도는 작업은 멈추지 않는다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.windows.codex = [win('5시간', 60)];
  const id = await s.start(a);
  s.dev.windows.codex = [win('5시간', 98)];
  await s.pass(10 * MIN);
  s.engine.sendTask(s.task(id), '하나 더'); await settle();
  assert.deepEqual([s.task(id).status, s.dev.stopped.length], ['running', 0]);
  await s.finish(id, 'thread');
  assert.deepEqual([s.task(id).status, s.hold(id)?.kind, s.task(id).next_prompt], ['queued', 'short', '하나 더']);
  s.engine.sendTask(s.task(id), '그리고 이것도'); await settle();
  assert.equal(s.work(), 1);
  s.dev.windows.codex = [win('5시간', 2, START + 9 * HOUR)];
  await s.pass(3 * HOUR);
  assert.deepEqual([s.dev.last.session, s.dev.last.prompt], ['thread', '하나 더\n\n그리고 이것도']);
});

test('취소하면 초기화되어도 시작하지 않고, 권한에 막힌 작업과 섞이지 않는다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.windows.codex = [win('5시간', 99)];
  const id = await s.start(a);
  await s.control.run('task stop', { task: id });
  assert.deepEqual([s.task(id).status, s.hold(id)], ['stopped', null]);
  s.dev.windows.codex = [win('5시간', 0, START + 9 * HOUR)];
  await s.pass(3 * HOUR);
  assert.equal(s.work(), 0);
  await assert.rejects(s.control.run('task run', { task: id }), /기다리는 작업이 아닙니다/);
  const denied = await s.start(a), run = s.runs(denied).at(-1)!;
  s.dev.send(run.id, { t: 'end', ok: false, text: '', error: '도구 권한 거부', blocked: true }); await settle();
  assert.deepEqual([s.task(denied).status, (s.control.taskView(s.task(denied)) as any).waiting], ['blocked', undefined]);
  s.dev.windows.codex = [win('5시간', 99, START + 9 * HOUR)]; await s.pass(6 * MIN);
  assert.ok(s.hold(await s.start(a)));
  await s.control.run('session stop', { project: 'a' }); await settle(); // 막힌 작업을 알리던 대화 턴
  await s.control.run('project delete', { project: 'a', confirmed: true });
  await s.pass(6 * HOUR);
  assert.deepEqual([s.engine.quota.waiting(true), s.work(), JSON.parse(readFileSync(file, 'utf8')).holds], [[], 1, []]);
});

test('지금 실행: 예상은 한 번 넘기고, 다 쓴 한도는 넘기지 않는다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.windows.codex = [win('5시간', 97)];
  const id = await s.start(a);
  await s.control.run('task run', { task: id }); await settle();
  assert.equal(s.task(id).status, 'running');
  await s.finish(id);
  s.engine.sendTask(s.task(id), '또'); await settle(); await s.pass(MIN);
  assert.equal(s.hold(id)?.kind, 'short', '다음 실행은 다시 본다');
  s.dev.windows.codex = [win('5시간', 100)];
  await s.pass(2 * MIN);
  await assert.rejects(s.control.run('task run', { task: id }), /공급자의 한도를 다 써서/);
  assert.deepEqual([s.task(id).status, s.work()], ['queued', 1]);
  // 작업 세션이나 사람의 말에 이어지지 않은 턴은 쓸 수 없다
  const chain = { depth: 0, hops: 0, person: false };
  await assert.rejects(s.control.run('task run', { task: id }, { kind: 'project', project: s.store.project(a)!, chain }), /사용자에게 먼저 확인/);
  await assert.rejects(s.control.run('limits set', { hold: 'off' }, { kind: 'task', task: s.task(id), chain }), /조회와 message send만/);
});

test('한도를 모르거나 읽지 못하면 그대로 시작하고, 다 쓴 신호는 지킨다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.broken = true;
  assert.equal(s.task(await s.start(a)).status, 'running', '읽지 못함');
  s.dev.broken = false; s.dev.forget(); await s.pass(2 * MIN);
  assert.equal(s.task(await s.start(a, { backend: 'agy' })).status, 'running', '한도 정보가 없음');

  s.dev.windows.claude = [win('5시간', 97)];
  const soft = await s.start(a, { backend: 'claude' });
  assert.equal(s.hold(soft)?.kind, 'short');
  s.dev.broken = true;
  await s.pass(31 * MIN);
  assert.equal(s.task(soft).status, 'running', '오래된 예상만으로 계속 세워 두지 않는다');

  s.dev.broken = false; s.dev.windows.codex = [win('5시간', 100)]; await s.pass(10 * MIN);
  const full = await s.start(a);
  assert.equal(s.hold(full)?.kind, 'exhausted');
  s.dev.broken = true;
  await s.pass(31 * MIN);
  assert.equal(s.task(full).status, 'queued', '초기화 전에는 다 쓴 한도를 믿는다');
  await s.pass(60 * MIN);
  assert.equal(s.task(full).status, 'running', '초기화 시각이 지나면 읽지 못해도 시작한다');
});

test('기기가 한도를 답하지 않아도 작업은 20초 안에 시작한다', async (t) => {
  const s = setup(t), a = s.project('a');
  mock.timers.reset(); mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  s.dev.silent = true;
  const id = await s.start(a);
  assert.deepEqual([s.task(id).status, s.hold(id)], ['queued', null]);
  mock.timers.tick(20_000); await settle();
  assert.equal(s.task(id).status, 'running');
});

test('함께 시작하는 작업: 필요량을 모르면 하나씩 여유를 더 두고, 사용량이 보이면 푼다', async (t) => {
  const s = setup(t), a = s.project('a'), b = s.project('b');
  s.dev.windows.codex = [win('5시간', 88)];
  const ids = [s.engine.startTask(a, { folder: 'docs', instructions: '1' }), s.engine.startTask(b, { folder: 'docs', instructions: '2' }), s.engine.startTask(a, { folder: 'docs', instructions: '3' })];
  await settle();
  assert.equal(s.dev.asked.length, 1, '같은 한도는 한 번만 읽는다');
  const waiting = ids.filter((i) => s.task(i).status === 'queued');
  assert.deepEqual([waiting.length, s.hold(waiting[0])?.others], [1, 2]);
  s.dev.windows.codex = [win('5시간', 90)];
  await s.pass(5 * MIN + 1000);
  assert.equal(s.task(waiting[0]).status, 'running', '두 작업의 사용량이 반영된 값을 읽었다');
});

test('실측으로 필요량을 배우고, 섞인 실행은 자료로 쓰지 않으며, 예산을 두 번 쓰지 않는다', async (t) => {
  const s = setup(t), a = s.project('a'), b = s.project('b');
  let used = 10;
  const read = () => { s.dev.windows.codex = [win('5시간', used, START + 5 * HOUR)]; };
  read();
  for (const n of [7, 8, 9]) {
    const id = await s.start(a, { model: 'gpt-6.3-astra' });
    mock.timers.setTime(Date.now() + 2 * MIN); used += n; read();
    await s.finish(id);
    assert.deepEqual(s.runs(id)[0].meta.quota.used, { '5시간': n });
    await s.pass(6 * MIN);
  }
  // 같은 계정의 대화가 겹치면 누가 썼는지 알 수 없다
  const mixed = await s.start(a, { model: 'gpt-6.3-astra' });
  s.store.update('projects', { id: b }, { backend: 'codex' });
  mock.timers.setTime(Date.now() + 1000);
  s.engine.say(b, '겹침'); mock.timers.setTime(Date.now() + 1000); s.dev.answer('응');
  mock.timers.setTime(Date.now() + 2 * MIN); used += 20; read();
  await s.finish(mixed);
  assert.equal(s.runs(mixed)[0].meta.quota.used, undefined);

  used = 74; read(); await s.pass(6 * MIN);
  const list = [1, 2, 3].map(() => s.engine.startTask(a, { folder: 'docs', instructions: '일', model: 'gpt-6.3-astra' }));
  await settle();
  assert.deepEqual(list.map((i) => s.task(i).status), ['running', 'running', 'queued'], '26% 남음: 9+5, 9+9+5, 9+9+9+5');
  const h = s.hold(list[2])!;
  assert.deepEqual([h.others, h.windows[0].need], [2, { percent: 9, runs: 3 }]);
  assert.deepEqual((await s.control.run('task show', { task: list[2] }) as any).waiting.limits[0].expectedPercent, 9);
  // 다른 프로젝트나 모델의 작업에는 이 자료를 쓰지 않는다
  const other = await s.start(b, { model: 'gpt-6.3-mini' });
  assert.equal(s.hold(other)?.windows[0]?.need, undefined);
});

test('같은 계정의 기기끼리만 한도와 예산을 함께 본다', async (t) => {
  const s = setup(t), far = new LimitDevice('dev_b'), a = s.project('a');
  const list = s.devices.list.bind(s.devices), call = s.devices.call.bind(s.devices), online = s.devices.online.bind(s.devices);
  s.devices.list = () => [...list(), { ...far.info(), online: true, self: false, lastSeen: 0 }];
  s.devices.online = (d) => d === far.id || online(d);
  s.devices.call = (d, m, p) => (d === far.id ? far.call(m, p) : call(d, m, p));
  s.store.insert('project_folders', { project_id: a, device_id: far.id, folder_id: 'f2', label: 'far' });
  s.dev.windows.codex = far.windows.codex = [win('5시간', 88)];
  await s.start(a); await s.start(a, { folder: 'far' });
  const third = await s.start(a, { folder: 'far' });
  assert.equal(s.hold(third)?.others, 2, '다른 기기에서 먼저 시작한 작업도 센다');
  // 계정이 다르면 따로다
  const u = setup(t), b = u.project('b');
  far.account.codex = '다른 계정'; far.forget(); far.windows.codex = [win('5시간', 10)];
  const l2 = u.devices.list.bind(u.devices), c2 = u.devices.call.bind(u.devices), o2 = u.devices.online.bind(u.devices);
  u.devices.list = () => [...l2(), { ...far.info(), online: true, self: false, lastSeen: 0 }];
  u.devices.online = (d) => d === far.id || o2(d);
  u.devices.call = (d, m, p) => (d === far.id ? far.call(m, p) : c2(d, m, p));
  u.store.insert('project_folders', { project_id: b, device_id: far.id, folder_id: 'f2', label: 'far' });
  u.dev.windows.codex = [win('5시간', 99)];
  assert.deepEqual([u.task(await u.start(b)).status, u.task(await u.start(b, { folder: 'far' })).status], ['queued', 'running']);
});

test('데몬을 다시 켜거나 기기가 다시 붙어도 이어서 기다리고, 한 번만 시작한다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.windows.codex = [win('5시간', 100)];
  const id = await s.start(a);
  assert.ok(existsSync(file));
  // 다시 켠 뒤 기기는 한도를 읽지 못하지만, 다 썼다는 근거는 남아 있다
  s.dev.forget(); s.dev.broken = true;
  const again = setup(t, { keep: true, store: s.store, dev: s.dev });
  again.engine.start(); again.engine.stop();
  assert.equal(again.hold(id)?.kind, 'exhausted', '읽기 전에도 까닭을 보인다');
  await settle();
  assert.equal(again.task(id).status, 'queued');
  // 꺼진 기기의 작업은 초기화되어도 붙을 때까지 기다린다
  let up = false;
  const online = again.devices.online.bind(again.devices);
  again.devices.online = (d) => up && online(d);
  s.dev.broken = false; s.dev.windows.codex = [win('5시간', 0, START + 9 * HOUR)];
  await again.pass(3 * HOUR);
  assert.equal(again.work(), 0);
  up = true;
  again.devices.onOnline(s.dev.id); again.devices.onOnline(s.dev.id); await settle(); await again.pass(20_000);
  assert.deepEqual([again.task(id).status, again.runs(id).length, again.work()], ['running', 1, 1]);
});

test('설정: 끄면 바로 풀리고 묻지 않으며, 값은 남고 틀린 값은 거절한다', async (t) => {
  const s = setup(t), a = s.project('a');
  s.dev.windows.codex = [win('5시간', 93)];
  const first = await s.start(a);
  assert.equal(s.task(first).status, 'running');
  await s.control.run('limits set', { reserve: 20 });
  const id = await s.start(a);
  assert.equal(s.hold(id)?.reserve, 20);
  for (const reserve of [-1, 51, 2.5, '', 'x']) await assert.rejects(s.control.run('limits set', { reserve }), /0~50/);
  await assert.rejects(s.control.run('limits set', { hold: 'maybe' }), /켜기/);
  assert.deepEqual(await s.control.run('limits set', { hold: 'off' }), { hold: false, reserve: 20 });
  await settle();
  assert.deepEqual([s.task(id).status, s.hold(id)], ['running', null]);
  const asked = s.dev.asked.length;
  await s.pass(10 * MIN); await s.start(a);
  assert.equal(s.dev.asked.length, asked);
  assert.deepEqual(await setup(t, { keep: true }).control.run('limits policy', {}), { hold: false, reserve: 20 });
});

const chrome = process.env.AOZ_TEST_CHROME;
for (const width of [1440, 390]) test(`Chrome 사용량 회복 대기 ${width}px: 작업 탭, 진행 요약, 지금 실행, 설정`, { skip: !chrome, timeout: 60_000 }, async (t) => {
  rmSync(file, { force: true }); saveConfig({ quota: { hold: true, reserve: 5 }, setup: true });
  const store = new Store(':memory:'), dev = new LimitDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices), pid = 'prj_000000000001', reset = Date.now() + 2 * HOUR + 10 * MIN + 30_000;
  const call = dev.call.bind(dev);
  dev.call = (m, p) => (m === 'models.list' ? Promise.resolve([]) : call(m, p));
  store.insert('projects', { id: pid, name: '게임', device_id: dev.id, backend: 'pi', work_backend: 'codex', created_at: 1 });
  store.insert('project_folders', { project_id: pid, device_id: dev.id, folder_id: 'f2', label: 'docs' });
  dev.windows.codex = [win('5시간', 97, reset), win('주간', 40, reset + 72 * HOUR)];
  dev.windows.claude = [win('5시간', 100, reset)];
  dev.windows.agy = [win('5시간 Gemini', 20, reset)];
  const make = async (title: string, backend: string) => { const id = engine.startTask(pid, { folder: 'docs', title, instructions: '일', backend }); await eventually(() => store.task(id)!.status === 'running' || engine.quota.hold(id), title); return id; };
  await make('도는 작업', 'pi');
  const short = await make('저장 형식을 새로 정리하고 옛 파일을 옮기는 긴 제목의 작업', 'codex'), full = await make('다 쓴 한도', 'claude');
  const hub = new HttpHub({ store, devices, engine, device: dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => { hub.close(); store.close(); });
  await hub.listen(true);
  const origin = `http://127.0.0.1:${(hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port}`;
  await chromeSession(chrome!, join(home, `quota-${width}`), async ({ send, js, errors }) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
    const wait = (condition: string, label: string) => eventually(() => js(condition), label);
    const shot = async (name: string) => { if (process.env.AOZ_TEST_SHOTS) (await import('node:fs')).writeFileSync(join(process.env.AOZ_TEST_SHOTS, `${name}-${width}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64')); };
    const fits = async (selector: string) => assert.ok(await js(`(() => { const e = document.querySelector('${selector}'), r = e.getBoundingClientRect(); return r.width > 0 && r.right <= innerWidth + 1 && e.scrollWidth <= e.clientWidth + 1; })()`), `${selector}이(가) 화면을 넘지 않음`);
    await send('Page.navigate', { url: `${origin}/p/${pid}` });
    await wait(`document.querySelector('.task-summary')?.textContent.includes('진행 중 1 · 대기 0 · 사용량 회복 대기 2')`, '진행 요약');
    assert.match(await js(`document.querySelector('.task-summary-item.held').textContent`), /5시간 3% 남음 · 2시간 10분 뒤 초기화/);
    await fits('.task-summary'); await shot('summary');

    await send('Page.navigate', { url: `${origin}/p/${pid}/tasks` });
    await wait(`document.querySelectorAll('.tasks .dot.held').length === 2`, '작업 목록');
    assert.match(await js(`document.querySelector('.tasks a[href$="/${short}"]').textContent`), /사용량 회복 대기.*5시간 3% 남음/);
    await fits('.panel .tasks'); await shot('list');
    await js(`document.querySelector('.tasks a[href$="/${full}"]').click()`);
    await wait(`document.querySelector('.hold')?.textContent.includes('구독 한도를 다 써서')`, '다 쓴 한도');
    assert.equal(await js(`!!document.querySelector('.hold button')`), false, '다 쓴 한도는 지금 실행할 수 없다');
    await js(`document.querySelector('.panel .backlink').click()`);
    await wait(`!!document.querySelector('.tasks a[href$="/${short}"]')`, '목록');
    await js(`document.querySelector('.tasks a[href$="/${short}"]').click()`);
    await wait(`document.querySelector('.hold')?.textContent.includes('모자랄 수 있어')`, '부족 예상');
    assert.equal(await js(`document.querySelector('.hold').textContent.includes('예상 필요량')`), false, '자료가 없으면 예상치를 보이지 않는다');
    await fits('.hold'); await shot('detail');
    await js(`document.querySelector('.hold button').click()`);
    await wait(`!document.querySelector('.hold') && !!document.querySelector('.log .waiting')`, '지금 실행');
    assert.equal(store.task(short)!.status, 'running');

    await send('Page.navigate', { url: `${origin}/settings` });
    await wait(`!!document.querySelector('.check input') && document.querySelector('input[type=number]')?.value === '5'`, '설정');
    await js(`document.querySelector('input[type=number]').scrollIntoView({ block: 'center' })`); await shot('settings');
    await js(`(() => { const i = document.querySelector('input[type=number]'); i.value = '12'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(`[...document.querySelectorAll('button')].some((b) => b.textContent === '저장')`, '저장 단추');
    await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === '저장').click()`);
    await eventually(() => engine.quota.view().reserve === 12, '여유 저장');
    await wait(`!document.querySelector('.check input').disabled`, '저장 끝');
    await js(`document.querySelector('.check input').click()`);
    await eventually(() => !engine.quota.view().hold && store.task(full)!.status === 'running', '끄면 바로 시작');
    assert.deepEqual(errors, []);
  });
});
