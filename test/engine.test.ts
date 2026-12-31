import './helpers.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeDevice, tokens, until } from './helpers.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store, type Message, type Project } from '../src/hub/store.ts';
import { id } from '../src/util.ts';

function setup(p: Partial<Project> = {}) {
  const store = new Store(':memory:'), dev = new FakeDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  const pid = id('prj');
  store.insert('projects', { id: pid, name: '시험', device_id: dev.id, backend: 'claude', work_backend: 'codex', created_at: 1, ...p });
  for (const [label, folder_id] of [['repo', 'f1'], ['docs', 'f2']]) store.insert('project_folders', { project_id: pid, device_id: dev.id, folder_id, label });
  const messages = (role?: string) => store.all<Message>('SELECT * FROM messages WHERE project_id=? ORDER BY id', pid).filter((m) => !role || m.role === role);
  const age = (ms: number) => store.run('UPDATE sessions SET last_used_at=last_used_at-? WHERE project_id=?', ms, pid);
  return { store, dev, devices, engine, pid, messages, age };
}
const aoz = (...a: unknown[]): string => '\n```aoz\n' + a.map((x) => JSON.stringify(x)).join('\n') + '\n```';
const MIN = 60_000;

test('첫 턴은 시스템 프롬프트로 열고 다음 턴은 새 말만 보낸다', () => {
  const { dev, engine, pid, messages } = setup();
  engine.say(pid, '안녕');
  assert.ok(dev.last.system?.includes('orchestrator'));
  assert.equal(dev.last.session, undefined);
  dev.answer('반가워요');
  engine.say(pid, '이어서');
  assert.equal(dev.last.session, 'native-1');
  assert.equal(dev.last.system, undefined);
  assert.ok(!dev.last.prompt.includes('반가워요'));
  dev.answer('네');
  assert.deepEqual(messages().map((m) => [m.role, m.body, m.state]), [['user', '안녕', 1], ['assistant', '반가워요', 1], ['user', '이어서', 1], ['assistant', '네', 1]]);
});

test('답하는 동안 온 말은 모아서 다음 턴에 함께 보낸다', () => {
  const { dev, engine, pid } = setup();
  engine.say(pid, '하나'); engine.say(pid, '둘'); engine.say(pid, '셋');
  assert.equal(dev.specs.length, 1);
  dev.answer('ok');
  assert.equal(dev.specs.length, 2);
  assert.ok(dev.last.prompt.includes('둘') && dev.last.prompt.includes('셋') && !dev.last.prompt.includes('하나'));
});

test('캐시가 식으면 요약과 최근 대화로 새로 연다', () => {
  const { dev, engine, pid, age, store } = setup();
  engine.say(pid, '옛날 이야기'); dev.answer('기억할게요');
  engine.say(pid, '더 길게'); dev.answer('길어짐', { cacheRead: 60_000, output: 500 });
  engine.compact(pid);
  assert.equal(dev.last.session, 'native-1');
  dev.answer('```summary\n요약된 내용\n```', { cacheRead: 60_500, output: 300 });
  assert.equal(store.summary(pid)!.body, '요약된 내용');
  age(2 * 60 * MIN);
  engine.say(pid, '다시 왔어');
  assert.equal(dev.last.session, undefined);
  assert.ok(dev.last.prompt.includes('요약된 내용') && dev.last.prompt.includes('길어짐') && dev.last.prompt.includes('다시 왔어'));
});

test('요약은 캐시가 식기 전에 한 번만 하고, 실패하면 거듭하지 않는다', () => {
  const { dev, engine, pid, age } = setup();
  engine.say(pid, 'a'); dev.answer('b');
  engine.say(pid, 'c'); dev.answer('d', { cacheRead: 40_000, output: 100 });
  const check = () => (engine as any).compactIdle();
  check(); assert.equal(dev.specs.length, 2, '막 끝난 대화는 두고 본다');
  age(45 * MIN);
  check(); assert.equal(dev.specs.length, 3);
  dev.end(dev.last.runId, '', '오류');
  check(); assert.equal(dev.specs.length, 3, '실패한 요약을 거듭하지 않는다');
  engine.say(pid, '새 말'); dev.answer('응', { cacheRead: 40_000, output: 100 });
  age(45 * MIN);
  check(); assert.equal(dev.specs.length, 5, '새 말이 오간 뒤에는 다시 한다');
});

test('세션을 잃어버리면 새 세션으로 한 번 다시 연다', () => {
  const { dev, engine, pid, messages } = setup();
  engine.say(pid, 'a'); dev.answer('b');
  engine.say(pid, 'c');
  dev.end(dev.last.runId, '', 'No conversation found with session ID: x');
  assert.equal(dev.specs.length, 3);
  assert.equal(dev.last.session, undefined);
  assert.ok(dev.last.prompt.includes('c'));
  dev.end(dev.last.runId, '', 'No conversation found');
  assert.equal(dev.specs.length, 3, '새 세션의 같은 실패는 되풀이하지 않는다');
  assert.equal(messages('notice').length, 1);
  engine.retry(pid);
  assert.equal(dev.specs.length, 4);
});

test('모델을 바꾸면 새로 열고, 밖에서 바뀐 기억은 알리고, 스스로 바꾼 기억은 알리지 않는다', () => {
  const { dev, engine, pid, store } = setup();
  engine.say(pid, 'a'); dev.answer('기억함' + aoz({ do: 'memory.save', key: 'mine', type: 'fact', description: 'd', body: '내가 씀' }));
  engine.memory(pid).save({ key: 'yours', type: 'rule', description: 'd', body: '사람이 씀' });
  engine.say(pid, 'b');
  assert.ok(dev.last.prompt.includes('사람이 씀') && !dev.last.prompt.includes('mine'));
  dev.answer('ok');
  store.update('projects', { id: pid }, { model: 'opus' });
  engine.say(pid, 'c');
  assert.equal(dev.last.session, undefined);
  assert.ok(dev.last.system!.includes('사람이 씀') && dev.last.system!.includes('mine'));
});

test('작업: 같은 폴더는 하나씩, 다른 폴더는 함께, 결과는 대화로 돌아온다', () => {
  const { dev, engine, pid, messages, store } = setup();
  engine.say(pid, '해줘');
  dev.answer('시작' + aoz({ do: 'task.start', folder: 'repo', title: '첫째', instructions: 'A' }, { do: 'task.start', folder: 'repo', title: '둘째', instructions: 'B' }, { do: 'task.start', folder: 'docs', title: '셋째', instructions: 'C' }));
  const work = () => dev.specs.filter((s) => s.mode === 'work');
  assert.deepEqual(work().map((s) => s.prompt.split('\n')[0]), ['Task: 첫째', 'Task: 셋째']);
  assert.equal(work()[0].backend, 'codex');
  dev.send(work()[0].runId, { t: 'session', id: 'thread-1' });
  dev.end(work()[0].runId, '다 했음');
  assert.equal(work().length, 3);
  assert.ok(dev.specs.find((s) => s.mode === 'chat' && s.prompt.includes('다 했음')), '결과가 다음 대화 턴으로 간다');
  assert.equal(messages('event')[0].meta.status, 'done');
  engine.sendTask(store.task(1)!, '하나 더');
  dev.end(work()[2].runId, '둘째 끝');
  assert.equal(work()[3].session, 'thread-1');
  assert.equal(work()[3].prompt, '하나 더');
});

test('없는 폴더나 틀린 명령은 오류로 돌려주고, 조회만 이어지면 멈춘다', () => {
  const { dev, engine, pid, messages } = setup();
  engine.say(pid, 'x');
  dev.answer(aoz({ do: 'task.start', folder: 'nope', instructions: 'A' }));
  assert.ok(dev.last.prompt.includes('no linked folder "nope"'));
  for (let i = 0; i < 20 && engine.conversationRun(pid); i++) dev.answer(aoz({ do: 'log.search', query: 'x' }));
  assert.equal(engine.conversationRun(pid), null);
  assert.equal(messages('notice').length, 1);
  assert.equal(dev.specs.length, 9);
});

test('기기가 꺼져 있으면 기다렸다가 켜지면 보내고, 돌던 실행은 이어 받는다', () => {
  const { dev, devices, engine, pid, store } = setup();
  let up = false;
  const online = devices.online.bind(devices);
  devices.online = (d) => up && online(d);
  engine.say(pid, 'a');
  assert.equal(dev.specs.length, 0);
  up = true; devices.onOnline(dev.id);
  assert.equal(dev.specs.length, 1);
  dev.send(dev.last.runId, { t: 'session', id: 's' });
  // 허브만 다시 시작한 상황
  const again = new Engine(store, devices);
  devices.onOnline(dev.id);
  assert.deepEqual(dev.replays.at(-1), [dev.last.runId, 1]);
  dev.end(dev.last.runId, '이어 받음');
  assert.equal(again.conversationRun(pid), null);
  assert.equal(store.session(pid)!.native_id, 's');
});

test('같은 이벤트를 두 번 받아도 한 번만 센다. 누적 사용량은 차이만 센다', () => {
  const { dev, engine, pid, store } = setup({ backend: 'codex', model: 'gpt-6.3-astra' });
  const turn = (t: object) => { const r = dev.last.runId; dev.send(r, { t: 'session', id: 'th' }); dev.send(r, { t: 'usage', tokens: tokens(t), cumulative: true, model: 'gpt-6.3-astra' }); dev.end(r, 'ok'); return store.runRow(r)!; };
  engine.say(pid, 'a');
  const one = turn({ input: 5000, cacheRead: 9000, output: 20 });
  engine.say(pid, 'b');
  const run = dev.last.runId, two = turn({ input: 5100, cacheRead: 23_000, output: 50 });
  assert.deepEqual([one.input, one.cache_read, two.input, two.cache_read, two.output], [5000, 9000, 100, 14_000, 30]);
  assert.equal(two.context, 100 + 14_000 + 30);
  dev.onEvent(run, 3, { t: 'end', ok: true, text: '두 번째' });
  assert.equal(store.all('SELECT 1 FROM messages WHERE project_id=? AND role=?', pid, 'assistant').length, 2);
});

test('멈추면 말을 잃지 않고 다시 시도할 수 있다', async () => {
  const { dev, engine, pid, messages } = setup();
  engine.say(pid, 'a');
  dev.send(dev.last.runId, { t: 'text', delta: '쓰던 글' });
  await engine.stopTurn(pid);
  await until(() => messages('notice').length === 1);
  assert.ok(messages('notice')[0].body.includes('쓰던 글'));
  assert.equal(messages('user')[0].state, 2);
});

test('프로필 시안은 대화를 막지 않고, 대화에 섞이지 않는다', () => {
  const { dev, engine, pid } = setup();
  const info = dev.info.bind(dev);
  dev.info = () => ({ ...info(), backends: [{ id: 'codex', ready: true, image: true }] });
  const run = engine.draw('chr1', 'codex', dev.id, '그림');
  engine.say(pid, 'a');
  assert.equal(dev.last.mode, 'chat');
  dev.answer('b');
  dev.onEvent(run, 1, { t: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/AV0AAAAASUVORK5CYII=' });
  dev.onEvent(run, 2, { t: 'end', ok: true, text: '' });
  assert.equal(engine.drafts('chr1')[0].status, 'done');
  assert.throws(() => engine.draw('chr1', 'claude', dev.id, '그림'), /만들지 못합니다/);
});
