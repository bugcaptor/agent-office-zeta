import './helpers.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeDevice } from './helpers.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store, type Message, type Project } from '../src/hub/store.ts';
import { id } from '../src/util.ts';

function setup(p: Partial<Project> = {}) {
  const store = new Store(':memory:'), dev = new FakeDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices), pid = id('prj');
  store.insert('projects', { id: pid, name: '시험', device_id: dev.id, backend: 'claude', work_backend: 'codex', created_at: 1, ...p });
  store.insert('project_folders', { project_id: pid, device_id: dev.id, folder_id: 'f1', label: 'repo' });
  const messages = (role: string) => store.all<Message>('SELECT * FROM messages WHERE project_id=? AND role=? ORDER BY id', pid, role);
  const age = (ms: number) => store.run('UPDATE sessions SET last_used_at=last_used_at-? WHERE project_id=?', ms, pid);
  const fail = (error: string) => dev.end(dev.last.runId, '', error);
  const work = () => dev.specs.filter((s) => s.mode === 'work').at(-1)!;
  /** 다 합쳐 최근 원문에 실리지 않을 만큼 긴 대화 */
  const long = (tokens: number) => {
    engine.say(pid, '결정: 색은 청록'); dev.answer('기억할게요');
    for (let i = 0; i < 20; i++) { engine.say(pid, `${i} ${'가'.repeat(600)}`); dev.answer('네'.repeat(300), { cacheRead: i === 19 ? tokens : 1000 * i }); }
  };
  return { store, dev, engine, pid, messages, age, fail, work, long };
}
const HOUR = 3_600_000, SUMMARY = '```summary\n색은 청록으로 정함\n```';
const compacting = (s: { prompt: string }) => s.prompt.includes('```summary');

test('한도를 넘은 세션은 버리고 새로 열어 같은 말에 답한다', () => {
  for (const [backend, error] of [['openrouter', "OpenRouter 400: This endpoint's maximum context length is 131072 tokens."], ['pi', 'prompt is too long: 210000 tokens > 200000 maximum'], ['agy', 'conversation "00000000-0000-4000-8000-000000000000" not found']] as const) {
    const { dev, engine, pid, fail, messages } = setup({ backend });
    engine.say(pid, 'a'); dev.answer('b');
    engine.say(pid, 'c'); fail(error);
    assert.equal(dev.specs.length, 3, backend);
    assert.equal(dev.last.session, undefined);
    assert.ok(dev.last.prompt.includes('c') && dev.last.prompt.includes('b'));
    dev.answer('d');
    engine.say(pid, 'e');
    assert.equal(dev.last.session, 'native-3', '다음 말은 새 세션을 이어 간다');
    assert.equal(messages('notice').length, 0);
  }
});

test('새로 연 것도 한도를 넘으면 앞 대화를 줄여 한 번 더 하고, 그래도 넘는 글은 다음 말을 막지 않는다', () => {
  const { dev, engine, pid, fail, messages, long } = setup();
  long(30_000);
  const n = dev.specs.length, huge = '나'.repeat(50_000), size = () => Buffer.byteLength(dev.last.prompt);
  engine.say(pid, huge); fail('Prompt is too long');
  const first = size();
  fail('Prompt is too long');
  assert.ok(size() < first - 10_000 && dev.last.prompt.includes(huge));
  fail('Prompt is too long');
  assert.equal(dev.specs.length, n + 3, '거듭하지 않는다');
  assert.match(messages('notice').at(-1)!.body, /문맥 한도를 넘어/);
  engine.say(pid, '짧은 말');
  assert.ok(dev.last.prompt.includes('짧은 말') && !dev.last.prompt.includes(huge) && dev.last.prompt.includes('나나나'));
  dev.answer('네');
  assert.equal(messages('user').at(-2)!.state, 2, '전해지지 않은 채로 보인다');
  engine.say(pid, '그다음');
  assert.ok(!dev.last.prompt.includes('나나나'), '줄인 것을 거듭 싣지 않는다');
  dev.answer('네');
  engine.retry(pid);
  assert.ok(dev.last.prompt.includes(huge), '사람이 다시 시도하면 원문을 보낸다');
});

test('모델 한도를 알면 상한이 그보다 커도 넘기 전에 요약하고 새로 연다', () => {
  const { dev, engine, pid, store } = setup({ backend: 'pi', max_context: 1_000_000 });
  const answer = (context: number) => { const r = dev.last.runId; dev.send(r, { t: 'session', id: 's1' }); dev.send(r, { t: 'usage', tokens: { input: context, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 10 }, cumulative: false, model: 'local/small', window: 32_000 }); dev.end(r, '네'); };
  engine.say(pid, 'a'); answer(3_000);
  engine.say(pid, 'b'); answer(27_000);
  assert.equal((engine.status(store.project(pid)!) as any).session.maxContext, 25_600);
  engine.say(pid, 'c');
  assert.ok(compacting(dev.last) && dev.last.session === 's1');
  dev.answer(SUMMARY, { input: 27_500 });
  assert.equal(dev.last.session, undefined);
  assert.ok(dev.last.prompt.includes('색은 청록으로 정함') && dev.last.prompt.includes('c'));
  // 허브를 다시 켜도 한도를 안다
  assert.equal((new Engine(store, (engine as any).devices) as any).window('pi', 'local/small'), 32_000);
});

test('초과 오류에 적힌 한도를 배운다', () => {
  const { dev, engine, pid, fail } = setup({ backend: 'openrouter', model: 'x/y' });
  engine.say(pid, 'a'); dev.answer('b');
  engine.say(pid, 'c'); fail("OpenRouter 400: This endpoint's maximum context length is 16384 tokens.");
  assert.equal((engine as any).window('openrouter', 'x/y'), 16_384);
});

test('쉬지 않고 상한을 넘으면 요약부터 하고 새로 연다', () => {
  const { dev, engine, pid, long, messages } = setup();
  long(110_000);
  engine.say(pid, '색이 뭐였지?');
  assert.ok(compacting(dev.last) && !!dev.last.session, '같은 세션에서 요약한다');
  assert.equal(messages('user').at(-1)!.state, 0);
  dev.answer(SUMMARY, { cacheRead: 111_000 });
  assert.equal(dev.last.session, undefined);
  assert.ok(dev.last.prompt.includes('색은 청록으로 정함') && dev.last.prompt.includes('색이 뭐였지?'));
});

test('요약이 실패하면 앞 내용을 들고 이어 가고, 거듭 실패해야 알리고 새로 연다', () => {
  const { dev, engine, pid, long, messages, fail } = setup();
  long(110_000);
  for (let i = 0; i < 2; i++) {
    engine.say(pid, `말 ${i}`);
    assert.ok(compacting(dev.last));
    fail('한도에 걸림');
    assert.ok(!compacting(dev.last) && !!dev.last.session, '요약 없이 버리지 않는다');
    dev.answer('네', { cacheRead: 112_000 });
  }
  engine.say(pid, '마지막'); fail('한도에 걸림');
  assert.equal(dev.last.session, undefined);
  assert.ok(dev.last.prompt.includes('are not shown') || dev.last.prompt.includes('결정: 색은 청록'));
  dev.answer('네');
  engine.say(pid, '그다음');
  assert.ok(!compacting(dev.last) && !!dev.last.session);
  assert.equal(messages('notice').length, 0, '넉넉한 원문에 다 실렸으면 알릴 것이 없다');
});

test('캐시가 식었어도 요약하지 못한 앞 내용이 원문에 다 실리지 않으면 이어 간다', () => {
  const { dev, engine, pid, long, age } = setup();
  long(60_000); age(3 * HOUR);
  engine.say(pid, '다시');
  assert.ok(!!dev.last.session);
});

test('요약 없이 새로 열 수밖에 없으면 원문을 더 싣고, 그래도 빠지면 알린다', () => {
  const { dev, engine, pid, long, store, messages, fail } = setup();
  long(60_000); long(60_000);
  engine.say(pid, 'x'); fail('No conversation found');
  assert.ok(Buffer.byteLength(dev.last.prompt) > 50_000 && dev.last.prompt.includes('are not shown; use log.search'));
  dev.answer('네');
  assert.match(messages('notice').at(-1)!.body, /요약하지 못한 채/);
  assert.ok(store.session(pid));
});

test('답이 실패해도 작업 결과는 다음 턴에 실린다', () => {
  const { dev, engine, pid, messages, fail, work, store } = setup();
  engine.startTask(pid, { folder: 'repo', instructions: '일' });
  dev.end(work().runId, '빌드 성공 7f3a');
  assert.ok(dev.last.prompt.includes('7f3a'));
  fail("You've hit your session limit");
  assert.equal(messages('event')[0].state, 2);
  engine.say(pid, '어떻게 됐어?');
  assert.ok(dev.last.prompt.includes('7f3a') && dev.last.prompt.includes('어떻게 됐어?'));
  dev.answer('성공했어요');
  assert.equal(messages('event')[0].state, 1);
  engine.say(pid, '고마워');
  assert.ok(!dev.last.prompt.includes('7f3a'), '받은 것은 다시 싣지 않는다');
  dev.answer('네');
  // 이어서 온 작업 결과만으로도 앞의 실패한 말이 함께 간다
  engine.say(pid, '배포는?'); fail('기기의 데몬이 재시작되어 실행이 끊겼습니다');
  engine.sendTask(store.task(1)!, '하나 더'); dev.end(work().runId, '둘째 끝');
  assert.ok(dev.last.prompt.includes('배포는?') && dev.last.prompt.includes('둘째 끝'));
});

test('멈춘 작업의 소식은 답을 재촉하지 않고 다음 턴에 실린다', () => {
  const { dev, engine, pid, work } = setup();
  engine.say(pid, 'a'); dev.answer('b');
  engine.startTask(pid, { folder: 'repo', instructions: '일' });
  const n = dev.specs.length;
  dev.end(work().runId, '', '중단됨');
  assert.equal(dev.specs.length, n);
  engine.say(pid, 'c');
  assert.ok(dev.last.prompt.includes('stopped after'));
  dev.answer('d');
  engine.say(pid, 'e');
  assert.ok(!dev.last.prompt.includes('stopped after'));
});

test('멈춘 말은 멈췄다고 알리고, 사람이 지금 한 말로 치지 않는다', () => {
  const { dev, engine, pid, fail, work, store, messages } = setup();
  engine.say(pid, '전부 지워'); fail('중단됨');
  engine.startTask(pid, { folder: 'repo', instructions: '일' }); dev.end(work().runId, '끝');
  assert.match(dev.last.prompt, /answer="stopped by the person">\n전부 지워/);
  dev.answer('```aoz\n{"do":"log.search","query":"없는말"}\n```');
  assert.equal(store.all<Message>("SELECT * FROM messages WHERE project_id=? AND role='event' ORDER BY id DESC LIMIT 1", pid)[0].meta.person, false);
  assert.equal(messages('user')[0].state, 1);
});

test('답하는 동안 온 말로 새 세션을 열어도 방금 한 답이 실린다', () => {
  const { dev, engine, pid, store } = setup();
  engine.say(pid, '첫 말'); engine.say(pid, '둘째 말');
  store.update('projects', { id: pid }, { model: 'opus' });
  dev.answer('방금 한 답');
  assert.equal(dev.last.session, undefined);
  assert.ok(dev.last.prompt.includes('방금 한 답') && dev.last.prompt.includes('첫 말'));
  assert.equal(dev.last.prompt.split('둘째 말').length, 2, '이번 말은 한 번만 싣는다');
});

test('옛 버전에서 실패하거나 멈춘 채 남은 말은 되살아나지 않는다', () => {
  const { store, dev, engine, pid, fail } = setup();
  for (const [role, body, state] of [['user', '배포해', 2], ['user', '삭제해', 2], ['user', '안녕', 1], ['assistant', '네', 1]] as const) store.addMessage({ project_id: pid, role, body, state });
  const given = () => dev.last.prompt.slice(dev.last.prompt.indexOf('<now>'));
  engine.say(pid, '새 말');
  assert.ok(!/배포해|삭제해/.test(given()));
  fail('network error'); engine.retry(pid);
  assert.ok(given().includes('새 말') && !/배포해|삭제해/.test(given()), '다시 시도해도 마지막에 실패한 것만 보낸다');
});

test('긴 말도 일시적인 오류 뒤에는 원문 그대로 다시 싣는다', () => {
  const { dev, engine, pid, fail } = setup();
  engine.say(pid, 'a'); dev.answer('b');
  for (const n of [12_000, 30_000]) {
    engine.say(pid, '가'.repeat(n) + '끝표시'); fail("You've hit your session limit");
    engine.say(pid, '계속');
    assert.ok(dev.last.prompt.includes('끝표시'));
    dev.answer('네');
  }
});

test('세션과 상관없는 OpenRouter 오류로는 세션을 버리지 않는다', () => {
  const { dev, engine, pid, fail, store } = setup({ backend: 'openrouter' });
  engine.say(pid, 'a'); dev.answer('b');
  engine.say(pid, 'c'); fail('OpenRouter 400: temperature is not supported');
  assert.equal(dev.specs.length, 2);
  engine.say(pid, 'd'); dev.answer('e');
  engine.compact(pid); fail('OpenRouter 400: temperature is not supported');
  assert.equal(store.session(pid)!.native_id, 'native-1');
});

test('줄여 열 때도 직전 답은 싣는다', () => {
  const { dev, engine, pid, fail } = setup();
  engine.say(pid, '앞말'); dev.answer('답'.repeat(1900));
  engine.say(pid, '이번 말'); fail('Prompt is too long'); fail('Prompt is too long');
  assert.equal(dev.specs.length, 4);
  assert.match(dev.last.prompt, /<recent_messages>[^]*답답답/);
});

test('같은 세션에서 OpenRouter 400이 잇따르면 새로 연다', () => {
  const { dev, engine, pid, fail } = setup({ backend: 'openrouter' }), bad = 'OpenRouter 400: Provider returned error';
  engine.say(pid, 'a'); dev.answer('b');
  engine.say(pid, 'c'); fail(bad); engine.say(pid, 'd'); dev.answer('e');
  engine.say(pid, 'f'); fail(bad);
  assert.equal(dev.specs.length, 4, '사이에 성공했으면 잇따른 것이 아니다');
  engine.say(pid, 'g'); fail(bad);
  assert.deepEqual([dev.specs.length, dev.last.session], [6, undefined]);
  fail(bad);
  assert.equal(dev.specs.length, 6, '새 세션도 거절하면 되풀이하지 않는다');
});

test('작업 세션이 막히면 한 일을 넘기고 새 세션에서 같은 지시를 한다', () => {
  for (const error of ['Prompt is too long', 'No conversation found with session ID: x']) {
    const { store, dev, engine, pid, messages } = setup();
    const work = () => dev.specs.filter((s) => s.mode === 'work'), chat = () => { if (!engine.conversationRun(pid)) return; const { runId } = dev.specs.filter((s) => s.mode === 'chat').at(-1)!; dev.send(runId, { t: 'session', id: 'c1' }); dev.end(runId, '네'); };
    const tid = engine.startTask(pid, { folder: 'repo', title: '고치기', instructions: '처음 지시' });
    assert.ok(!work()[0].prompt.includes('earlier_work'));
    dev.send(work()[0].runId, { t: 'session', id: 't1' }); dev.send(work()[0].runId, { t: 'tool', name: 'Edit', detail: 'a.ts' }); dev.send(work()[0].runId, { t: 'text', delta: '첫 보고' }); dev.end(work()[0].runId, '첫 보고'); chat();
    const events = messages('event').length;
    engine.sendTask(store.task(tid)!, '둘째 지시');
    assert.equal(work()[1].session, 't1');
    dev.end(work()[1].runId, '', error);
    const again = work()[2];
    assert.deepEqual([work().length, again.session, store.task(tid)!.status, messages('event').length], [3, undefined, 'running', events], '실패로 알리지 않고 다시 한다');
    assert.match(again.prompt, /<original_instructions>\n처음 지시\n<\/original_instructions>[^]*you used: Edit a.ts\nyou: 첫 보고\n<\/log>[^]*<\/earlier_work>\n\n둘째 지시$/);
    assert.equal(again.prompt.split('둘째 지시').length, 2);
    // 새 세션도 막히면 되풀이하지 않고 알리되, 다음 지시는 새 세션에서 받는다.
    dev.end(again.runId, '', error);
    assert.deepEqual([work().length, store.task(tid)!.status, messages('event').length], [3, 'failed', events + 1]);
    chat();
    engine.sendTask(store.task(tid)!, '셋째 지시');
    assert.equal(work().at(-1)!.session, undefined);
    assert.ok(work().at(-1)!.prompt.includes('첫 보고'));
    dev.send(work().at(-1)!.runId, { t: 'session', id: 't2' }); dev.end(work().at(-1)!.runId, '됨');
    assert.deepEqual([store.task(tid)!.status, store.task(tid)!.native_id], ['done', 't2']);
  }
});

test('넘겨받은 기록까지 더해 한도를 넘으면 줄여서 한 번 더 한다', () => {
  const { store, dev, engine, pid } = setup(), work = () => dev.specs.filter((s) => s.mode === 'work');
  const tid = engine.startTask(pid, { folder: 'repo', instructions: '지시' });
  dev.send(work()[0].runId, { t: 'session', id: 't1' });
  for (let i = 0; i < 30; i++) { dev.send(work()[0].runId, { t: 'text', delta: '글'.repeat(600) }); dev.send(work()[0].runId, { t: 'tool', name: 'Bash', detail: String(i) }); }
  dev.end(work()[0].runId, '됨');
  engine.sendTask(store.task(tid)!, '더');
  for (let i = 0; i < 3; i++) dev.end(work().at(-1)!.runId, '', 'Prompt is too long');
  assert.equal(work().length, 4);
  assert.ok(Buffer.byteLength(work()[2].prompt) > 20_000 && Buffer.byteLength(work()[3].prompt) < 6_000);
  assert.equal(store.task(tid)!.status, 'failed');
});

test('프로젝트와 단독 대화의 기본 시스템 지침과 요약에 같은 장기 기억 기준을 싣는다', () => {
  for (const solo of [0, 1]) {
    const { dev, engine, pid } = setup({ solo });
    engine.say(pid, '안녕');
    const system = dev.last.system!;
    assert.match(system, /<memory>\n\(empty\)\n<\/memory>/, '기억 노트가 없어도 지침은 실린다');
    const guide = system.match(/^Long-term memory: .+$/m)?.[0];
    assert.ok(guide);
    assert.match(guide, /save only lasting user preferences, recurring work principles, and corrections that prevent the same mistakes/);
    assert.match(guide, /Do not save individual feature specs, implementation approaches or decisions, anything you can look up in code, repositories or docs, or temporary work status/);
    assert.match(guide, /explicit requests to remember other things, but never save secrets or recreate a note the person deleted as unnecessary/);
    assert.doesNotMatch(system, /decisions with their reason|stable facts/);
    dev.answer('네');
    engine.compact(pid);
    assert.ok(dev.last.session && dev.last.prompt.includes(guide), '같은 세션에서 요약할 때도 새 기준을 알린다');
    assert.match(dev.last.prompt, /If anything qualifies, put memory\.save/);
    assert.doesNotMatch(dev.last.prompt, /beyond the next few days/);
  }
});

test('열려 있던 세션에도 다음 대화 턴에서 장기 기억 기준 변경을 알린다', () => {
  const { store, dev, engine, pid } = setup();
  engine.say(pid, '안녕'); dev.answer('네');
  const { native_id, seen } = store.session(pid)!;
  store.update('sessions', { project_id: pid }, { seen: { ...seen, settings: seen.settings.replace(/^Long-term memory: .+\n/m, '') } });
  engine.say(pid, '계속');
  assert.equal(dev.last.session, native_id);
  assert.match(dev.last.prompt, /<changed_since_you_last_saw>\nproject settings are now:[^]*Long-term memory:/);
  dev.answer('네'); engine.say(pid, '그다음');
  assert.doesNotMatch(dev.last.prompt, /Long-term memory:/, '바뀐 지침을 되풀이하지 않는다');
});

test('요약하며 옮기다 거절된 기억은 다음 턴에 내용까지 알린다', () => {
  const { store, dev, engine, pid, messages } = setup(), note = (key: string, n: number) => JSON.stringify({ do: 'memory.save', key, type: 'rule', description: 'd', body: key + '가'.repeat(n) });
  engine.say(pid, 'a'); dev.answer('```aoz\n' + note('옛규칙', 1300) + '\n' + note('둘째규칙', 1000) + '\n```');
  engine.compact(pid);
  // 자리를 비우는 명령이 뒤에 와도 저장된다. 노트 하나의 한도를 넘은 것은 거절된다.
  dev.answer('```aoz\n' + [note('새규칙', 1300), note('큰규칙', 1500), '{"do":"memory.forget","key":"옛규칙"}', '{"do":"memory.forget","key":"없음"}'].join('\n') + '\n```\n```summary\n큰규칙은 기억에 옮겼다\n```');
  assert.deepEqual(engine.memory(pid).list().map((n) => n.key).sort(), ['둘째규칙', '새규칙']);
  assert.ok(store.summary(pid));
  assert.deepEqual([messages('event').length, engine.conversationRun(pid) ?? null], [1, null], '재촉하지 않고 다음 말에 함께 싣는다');
  store.run('DELETE FROM sessions'); // 새 세션으로 열려도 내용이 남아 있다
  engine.say(pid, 'b');
  assert.ok(dev.last.prompt.includes('NOT saved') && dev.last.prompt.includes('큰규칙' + '가'.repeat(1500)));
  assert.match(dev.last.prompt, /Retry only notes that still qualify under the long-term memory policy/);
  assert.ok(!dev.last.prompt.includes('새규칙 was refused'));
  dev.answer('네'); engine.say(pid, 'c');
  assert.ok(!dev.last.prompt.includes('NOT saved'));
});

test('log.read는 긴 메시지와 이벤트를 나눠서 끝까지 읽는다', () => {
  const { store, dev, engine, pid, messages } = setup(), read = (a: object) => { dev.answer('```aoz\n' + JSON.stringify({ do: 'log.read', ...a }) + '\n```'); return dev.last.prompt; };
  const mid = store.addMessage({ project_id: pid, role: 'user', body: '가'.repeat(5_990) + '중간끝표시', state: 1 });
  const long = store.addMessage({ project_id: pid, role: 'event', body: Array.from({ length: 4_000 }, (_, i) => `줄${i}😀`).join(' '), state: 1 });
  const after = store.addMessage({ project_id: pid, role: 'user', body: '뒤의 말', state: 1 });
  engine.say(pid, '찾아봐');
  assert.ok(read({ from: mid, to: mid }).includes('중간끝표시'));
  // 안내를 따라가면 빠지거나 겹치는 글자 없이 끝까지 읽는다
  let p = read({ from: long, to: after }), got = '', parts = 0;
  for (;;) {
    parts++;
    const m = /event: (?:\[from character \d+\] …)?([^]*?)(?:\n… \[\d+ of \d+ characters left: log\.read (\{.*\})\]|\n#)/.exec(p.slice(p.lastIndexOf('<event>')))!;
    got += m[1];
    if (!m[2]) break;
    assert.ok(!p.slice(p.lastIndexOf('<event>')).includes('뒤의 말'));
    p = read(JSON.parse(m[2]));
  }
  assert.equal(got, messages('event')[0].body);
  assert.ok(parts > 1 && p.includes('뒤의 말'));
  assert.ok(read({ from: 9_000, to: 9_001 }).includes('(nothing in that range)'));
});

test('요약하며 같은 기억을 고쳐 쓰면 뒤의 것이 남는다', () => {
  const { dev, engine, pid, messages } = setup(), save = (key: string, body: string) => JSON.stringify({ do: 'memory.save', key, type: 'rule', description: 'd', body });
  engine.say(pid, 'a'); dev.answer('```aoz\n' + save('옛규칙', '가'.repeat(1300)) + '\n' + save('둘째', '나'.repeat(1000)) + '\n```');
  engine.compact(pid);
  dev.answer('```aoz\n' + [save('새규칙', '다'.repeat(1300)), '{"do":"memory.forget","key":"옛규칙"}', save('새규칙', '짧게')].join('\n') + '\n```\n```summary\nS\n```');
  assert.equal(engine.memory(pid).get('새규칙')!.body, '짧게');
  assert.equal(messages('event').length, 0);
});
