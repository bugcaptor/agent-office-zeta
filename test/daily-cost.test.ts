import { FakeDevice, home, tokens } from './helpers.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ADAPTERS } from '../src/cli/adapters.ts';
import type { CliId, Parser, RunSpec } from '../src/cli/types.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';
import { projectDailyCost } from '../src/usage/daily.ts';
import { costOf } from '../src/usage/pricing.ts';

const day = Date.UTC(2026, 9, 3, 15), end = day + 86_400_000;

function insertRun(store: Store, id: string, row: Record<string, unknown>) {
  store.insert('runs', { id, project_id: 'p', status: 'done', kind: 'chat', backend: 'pi', device_id: 'local', started_at: day, ended_at: day + 10, ...row });
}

test('현지 자정 포함, 현재 이후 제외, 대화와 모든 작업을 프로젝트별로 한 번만 더한다', (t) => {
  const store = new Store(':memory:'); t.after(() => store.close());
  insertRun(store, 'chat', { input: 1, cost_usd: 1, native_id: 'chat-s' });
  insertRun(store, 'summary', { kind: 'compact', input: 1, cost_usd: 0.5 });
  for (let task = 1; task <= 64; task++) insertRun(store, `task-${task}`, { kind: 'task', task_id: task, input: 1, cost_usd: 0.25 });
  insertRun(store, 'other', { project_id: 'q', task_id: 65, input: 1, cost_usd: 7 });
  insertRun(store, 'yesterday', { started_at: day - 10, ended_at: day - 1, cost_usd: 100, native_id: 'chat-s' });
  insertRun(store, 'future', { started_at: end, ended_at: end + 1, cost_usd: 200 });
  assert.deepEqual(projectDailyCost(store, 'p', day, end - 1), { costUsd: 17.5, incomplete: false });
  assert.deepEqual(projectDailyCost(store, 'q', day, end - 1), { costUsd: 7, incomplete: false });
  assert.deepEqual(projectDailyCost(store, 'p', end, end + 1), { costUsd: 200, incomplete: false });
});

test('실제 0, 사용량 수집 실패, 입력/캐시만 있는 단가 미상, 확인된 일부 금액을 구분한다', (t) => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const today = (pid: string) => projectDailyCost(store, pid, day, day + 100);
  assert.deepEqual(today('p'), { costUsd: 0, incomplete: false });
  insertRun(store, 'zero', { cost_usd: 0, usage_at: day + 10 });
  assert.deepEqual(today('p'), { costUsd: 0, incomplete: false });
  insertRun(store, 'absent', { project_id: 'q', cost_usd: 0 }); // 구버전은 자료가 없어도 0을 저장하기도 했다.
  insertRun(store, 'unpriced', { cache_read: 100, project_id: 'q', usage_at: day + 10 });
  assert.deepEqual(today('q'), { costUsd: null, incomplete: true });
  insertRun(store, 'known', { project_id: 'q', cost_usd: 0.00001, input: 3 });
  assert.deepEqual(today('q'), { costUsd: 0.00001, incomplete: true });
  insertRun(store, 'crosses', { project_id: 'r', started_at: day - 10, ended_at: day + 10, cost_usd: 3, usage_at: day + 5 });
  assert.deepEqual(today('r'), { costUsd: null, incomplete: true });
  insertRun(store, 'finished-late', { project_id: 's', started_at: day - 10, ended_at: day + 10, cost_usd: 3, usage_at: day - 1 });
  assert.deepEqual(today('s'), { costUsd: 0, incomplete: false });
});

test('작업의 개별 응답은 자정으로 나누고, 재접속/합계가 와도 두 번 더하지 않는다', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: day - 100 });
  const store = new Store(':memory:'); t.after(() => store.close());
  const device = new FakeDevice(), devices = new Devices(store, device as any);
  new Engine(store, devices);
  // 작업을 마무리하는 경로와 별도로, 이미 재개 중인 작업 실행의 회계만 확인한다.
  insertRun(store, 'running', { status: 'running', kind: 'task', task_id: 1, device_id: device.id, started_at: day - 100, ended_at: null });
  const send = (seq: number, at: number, costUsd: number) => device.onEvent('running', seq, { t: 'usage-part', at, tokens: tokens({ input: 1 }), costUsd });
  t.mock.timers.setTime(day + 20);
  send(1, day - 1, 1); // 어제 기기가 만든 이벤트가 오늘 허브에 도착했다.
  send(2, day, 2);
  send(3, day + 1, 0);
  new Engine(store, devices);
  send(3, day + 1, 0); // 디스크에 남은 순번으로도 중복 방지
  assert.deepEqual(projectDailyCost(store, 'p', day, Date.now()), { costUsd: 2, incomplete: true });
  device.onEvent('running', 4, { t: 'usage', at: day + 1, tokens: tokens({ input: 3 }), cumulative: false, costUsd: 3 });
  assert.equal(store.runRow('running')?.cost_usd, 3);
  assert.deepEqual(projectDailyCost(store, 'p', day, Date.now()), { costUsd: 2, incomplete: false });
  assert.deepEqual(projectDailyCost(store, 'p', day - 86_400_000, day - 1), { costUsd: 1, incomplete: false });
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM usage_parts')?.n, 3);
});

test('이전 대화와 작업의 누적 사용량 중 오늘 재개한 실행의 차이만 기존 단가로 계산한다', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: day - 10 });
  const store = new Store(':memory:'); t.after(() => store.close());
  const device = new FakeDevice(), devices = new Devices(store, device as any);
  new Engine(store, devices);
  const model = 'gpt-6.3-astra';
  const report = (id: string, kind: 'chat' | 'task', input: number, cacheRead: number) => {
    const task = kind === 'task';
    insertRun(store, id, { kind, task_id: task ? 1 : null, status: 'running', started_at: Date.now(), ended_at: null, native_id: kind, backend: 'codex', model });
    device.send(id, { t: 'usage', at: Date.now(), cumulative: true, model, tokens: tokens({ input, cacheRead, output: 5 }) });
    store.update('runs', { id }, { status: 'done', ended_at: Date.now() });
  };
  report('old-chat', 'chat', 30, 20);
  report('old-task', 'task', 60, 40);
  t.mock.timers.setTime(day + 1);
  report('new-chat', 'chat', 33, 22);
  report('new-task', 'task', 64, 41);
  const want = costOf(model, tokens({ input: 3, cacheRead: 2 }))! + costOf(model, tokens({ input: 4, cacheRead: 1 }))!;
  assert.deepEqual(projectDailyCost(store, 'p', day, Date.now()), { costUsd: want, incomplete: false });
});

test('v4의 사용량 기록은 유지한 채 새 스키마로 연다', () => {
  const db = join(home, 'daily-migration.db');
  const old = new Store(db);
  old.db.exec('DROP TABLE usage_parts; DROP INDEX runs_project_end; DROP INDEX runs_task_started; ALTER TABLE runs DROP COLUMN usage_at; PRAGMA user_version=4;');
  insertRun(old, 'old', { input: 100, cost_usd: 0.01 });
  old.close();
  const upgraded = new Store(db);
  try {
    assert.deepEqual(projectDailyCost(upgraded, 'p', day, day + 10), { costUsd: 0.01, incomplete: false });
    assert.equal(upgraded.one<{ user_version: number }>('PRAGMA user_version')?.user_version, 6);
  } finally { upgraded.close(); }
});

test('API 응답 시각을 수집하고 최종 사용량 누락을 0 토큰으로 기록하지 않는다', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: day });
  const parse = (backend: CliId) => {
    const parser: (spec: RunSpec, session: string, access: 'read') => Parser = ADAPTERS[backend].parser;
    return parser({ runId: 'r', backend, mode: 'chat', prompt: '' }, 'session', 'read');
  };
  const pi = parse('pi');
  const part = pi.line({ type: 'message_end', message: { role: 'assistant', provider: 'p', model: 'm', usage: { input: 10, output: 5, cost: { total: 0.02 } } } }).find((e) => e.t === 'usage-part');
  assert.deepEqual(part, { t: 'usage-part', at: day, model: 'p/m', tokens: tokens({ input: 10, output: 5 }), costUsd: 0.02 });
  assert.equal(pi.line({ type: 'agent_end' }).find((e) => e.t === 'usage')?.costUsd, 0.02);
  const agy = parse('agy');
  assert.equal(agy.line({ event: 'step_update', step_update: { step_type: 'agent_response', usage: { cache_read_tokens: 3 } } }).find((e) => e.t === 'usage-part')?.at, day);
  const codex = parse('codex');
  assert.ok(!codex.line({ type: 'turn.completed' }).some((e) => e.t === 'usage'));
});

test('브라우저 현지 자정은 DST의 23시간/25시간 하루를 따르고 아주 작은 금액도 0과 구분한다', () => {
  const helper = new URL('../web/daily-cost.js', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { localDay, dailyCostText } from ${JSON.stringify(helper)};
    for (const [noon, start, next] of [
      ['2026-03-08T16:00Z', '2026-03-08T05:00Z', '2026-03-09T04:00Z'],
      ['2026-11-01T17:00Z', '2026-11-01T04:00Z', '2026-11-02T05:00Z'],
    ]) {
      assert.deepEqual(localDay(Date.parse(noon)), { since: Date.parse(start), next: Date.parse(next) });
      assert.equal(localDay(Date.parse(next) - 1).since, Date.parse(start));
      assert.equal(localDay(Date.parse(next)).since, Date.parse(next));
    }
    assert.equal(dailyCostText({ costUsd: 0, incomplete: false }), '$0');
    assert.equal(dailyCostText({ costUsd: null, incomplete: true }), '—');
    assert.equal(dailyCostText({ costUsd: .000001, incomplete: false }), '<$0.0001');
    assert.equal(dailyCostText({ costUsd: 1.24, incomplete: true }), '$1.24+');
  `], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
