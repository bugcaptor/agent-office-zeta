import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { INDEX_BYTES, Memory, NOTE_BYTES, RULE_BYTES, type Change } from '../src/hub/memory.ts';
import { eventually, fixture, project } from './fixture.ts';

const timeout = 60_000;
const size = (s: string): number => Buffer.byteLength(s);

function notes(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aoz-memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, memory: new Memory(dir) };
}
/** 전문이 정확히 n바이트를 차지하는 규칙의 본문. 제목 줄과 끝의 줄바꿈까지 센다. */
const ruleBody = (key: string, n: number): string => 'x'.repeat(n - size(`### ${key}\n`) - 1);
/** 규칙을 정확히 n바이트까지 채운다. 노트 하나는 4096바이트를 넘지 못한다. */
function fill(save: (key: string, body: string) => void, n: number): void {
  for (let i = 1; n > 0; i++) { const part = n > 4000 ? 3000 : n; save(`r${i}`, ruleBody(`r${i}`, part)); n -= part; }
}

test('사용량은 저장을 받는 계산과 같은 UTF-8 바이트로 세고, 경계에서 정확히 거절한다', (t) => {
  const { memory } = notes(t);
  assert.equal(memory.usage(), `rules 0/${RULE_BYTES} bytes (0%, ${RULE_BYTES} left, 0 notes); index of other notes 0/${INDEX_BYTES} bytes (0%, ${INDEX_BYTES} left, 0 notes)`);
  assert.match(memory.snapshot(), /^Usage: rules 0\/8192 bytes[^]*\(empty\)$/);

  memory.save({ key: '말투', type: 'rule', description: '존댓말', body: '존댓말로 답한다' });
  const rule = size('### 말투\n존댓말로 답한다') + 1;
  assert.equal(rule, 34, '한글은 한 글자에 3바이트다');
  memory.save({ key: '색', type: 'fact', description: '초록을 좋아한다', body: '본문은 목차의 크기에 들지 않는다' });
  const index = size('- 색 (fact): 초록을 좋아한다') + 1;
  assert.equal(memory.usage(), `rules ${rule}/8192 bytes (0%, ${8192 - rule} left, 1 note); index of other notes ${index}/6144 bytes (0%, ${6144 - index} left, 1 note)`);

  // 정확히 가득 차는 것은 받고, 한 바이트를 넘으면 거절한다.
  const rest = RULE_BYTES - rule - 4090;
  memory.save({ key: 'a', type: 'rule', body: ruleBody('a', 4090) });
  assert.throws(() => memory.save({ key: 'b', type: 'rule', body: ruleBody('b', rest - 50) + '가'.repeat(17) }), /규칙 전문이 8193\/8192바이트가 되어 저장하지 않았습니다\(1바이트 초과\)/);
  assert.equal(memory.get('b'), null, '거절한 저장은 파일을 남기지 않는다');
  memory.save({ key: 'b', type: 'rule', body: ruleBody('b', rest) });
  assert.match(memory.usage(), /^rules 8192\/8192 bytes \(100%, 0 left, 3 notes; make room/);
  assert.doesNotMatch(memory.snapshot(), /do not fit/);
  assert.equal(memory.snapshot().split('\n').filter((l) => l.startsWith('### ')).length, 3, '가득 차도 규칙은 모두 전문으로 실린다');

  // 같은 키를 고치면 앞의 크기를 빼고 센다.
  memory.save({ key: 'b', type: 'rule', body: '가'.repeat(10) });
  assert.match(memory.usage(), new RegExp(`^rules ${rule + 4090 + size('### b\n') + 31}/8192 .*?3 notes`));
  // 종류를 바꾸면 다른 쪽으로 옮겨 센다.
  memory.save({ key: 'a', type: 'reference', description: '자료' });
  assert.match(memory.usage(), new RegExp(`^rules ${rule + 37}/8192 .*?2 notes\\); index of other notes ${index + size('- a (reference): 자료') + 1}/6144 .*?2 notes`));
  memory.forget('a'); memory.forget('b');
  assert.match(memory.usage(), new RegExp(`^rules ${rule}/8192 .*?1 note\\); index of other notes ${index}/6144`));

  memory.save({ key: 'max', body: '가'.repeat(1365) + 'x' });
  assert.throws(() => memory.save({ key: 'max', body: '가'.repeat(1365) + 'xx' }), new RegExp(`${NOTE_BYTES}바이트까지입니다 \\(지금 4097\\)`));
});

test('목차도 경계까지 받고, 빈 설명은 실제로 실릴 첫 줄로 센다', (t) => {
  const { memory } = notes(t), one = (key: string, n: number) => memory.save({ key, type: 'fact', description: 'd'.repeat(n - size(`- ${key} (fact): `) - 1), body: 'x' });
  for (let i = 0; i < 40; i++) one(`n${10 + i}`, 150);
  one('last', 144);
  assert.match(memory.usage(), /index of other notes 6144\/6144 bytes \(100%, 0 left, 41 notes; make room/);
  assert.doesNotMatch(memory.snapshot(), /do not fit/);
  assert.throws(() => one('last', 145), /기억 목차가 6145\/6144바이트/);
  assert.match(memory.usage(), /6144\/6144/, '거절된 수정은 앞의 노트를 그대로 둔다');
  memory.forget('last');
  assert.throws(() => memory.save({ key: 'blank', description: ' ', body: '가'.repeat(60) }), /기억 목차가/);
  memory.forget('n10');
  memory.save({ key: 'blank', description: ' ', body: '가'.repeat(60) });
  assert.match(memory.usage(), new RegExp(`index of other notes ${39 * 150 + size(`- blank (fact): ${'가'.repeat(60)}`) + 1}/6144`));
});

test('80%와 90%를 정확히 넘은 때부터 알리고, 밖에서 넘긴 양도 적는다', (t) => {
  const { dir, memory } = notes(t), rules = () => memory.usage().split('; index')[0];
  const at = (n: number) => { for (const x of memory.list()) memory.forget(x.key); fill((key, body) => memory.save({ key, type: 'rule', body }), n); return rules(); };
  assert.equal(at(6553), 'rules 6553/8192 bytes (79%, 1639 left, 2 notes)');
  assert.match(at(6554), /\(80%, 1638 left, 2 notes; review due\)$/);
  assert.match(at(7372), /\(89%, .*; review due\)$/);
  assert.match(at(7373), /\(90%, .*; make room before adding notes\)$/);
  // 사람이 파일을 직접 늘리면 상한을 넘을 수 있다.
  at(8000);
  writeFileSync(join(dir, '손으로.md'), `---\ntype: rule\ndescription: 직접\n---\n\n${ruleBody('손으로', 292)}\n`);
  assert.match(rules(), /^rules 8292\/8192 bytes \(101%, 100 over, 4 notes; make room/);
});

/** 저장소에 실제로 있는 파일과 내용 */
const files = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile()).sort().map((f) => [f.normalize('NFC'), readFileSync(join(dir, f), 'utf8')]));
const save = (key: string, body: string, type = 'rule'): Change => ({ do: 'memory.save', key, type, description: key, body });
const forget = (key: string): Change => ({ do: 'memory.forget', key });
const keys = (list: { change: Change }[] | Change[]) => list.map((x) => { const c = 'change' in x ? x.change : x; return `${c.do.slice(7)} ${c.key}`; });

test('합친 노트를 저장할 수 있을 때만 원래 노트를 지우거나 고친다', (t) => {
  const { dir, memory } = notes(t), big = (n: number) => 'x'.repeat(n);
  const reset = () => { for (const n of memory.list()) memory.forget(n.key); memory.save(save('가', `가의 원문 ${big(3900)}`)); memory.save(save('나', `나의 원문 ${big(3900)}`)); memory.save(save('색', '초록', 'fact')); return files(dir); };
  /** 있던 노트가 파일까지 그대로인지 보고 결과를 돌려준다. */
  const held = (changes: Change[], added: string[] = [], broken = false) => {
    const before = reset(), r = memory.apply(changes, broken), after = files(dir);
    assert.deepEqual(r.changed, added);
    for (const key of added) { assert(after[`${key}.md`], key); delete after[`${key}.md`]; }
    assert.deepEqual(after, before, '있던 노트는 바이트까지 그대로다');
    return r;
  };

  // 자리를 비우면 들어가는 저장은 순서와 관계없이 된다.
  for (const changes of [[save('합침', big(3000)), forget('나')], [forget('나'), save('합침', big(3000))]]) {
    reset();
    assert.deepEqual(memory.apply(changes), { refused: [], failed: [], kept: [], changed: ['합침', '나'] });
    assert.deepEqual(Object.keys(files(dir)), ['가.md', '색.md', '합침.md']);
  }
  // 있던 키에 합쳐 적는 것도 같다.
  reset();
  assert.deepEqual(memory.apply([save('가', `합침 ${big(4000)}`), forget('나')]).refused, []);
  assert.match(memory.get('가')!.body, /^합침/);
  assert.equal(memory.get('나'), null);

  // 영구 실패: 노트 하나의 상한, 잘못된 종류, 빈 본문
  for (const bad of [save('합침', big(NOTE_BYTES + 1)), save('합침', '내용', 'no-such'), save('합침', ' '), save('a/b', '내용')]) {
    for (const changes of [[bad, forget('가'), forget('나')], [forget('가'), forget('나'), bad]]) {
      const r = held(changes);
      assert.deepEqual([keys(r.refused), keys(r.kept)], [[`save ${bad.key}`], ['forget 가', 'forget 나']]);
    }
  }
  // 한도 초과: 지워도 모자란다.
  const over = held([save('합침1', big(4000)), save('합침2', big(4000)), forget('나')]);
  assert.deepEqual(keys(over.refused), ['save 합침1', 'save 합침2']);
  assert.match(over.refused[0].why, /규칙 전문이 \d+\/8192바이트/);
  assert.deepEqual(keys(over.kept), ['forget 나']);

  // 자리를 내려고 있던 노트를 줄여 적은 것도 되돌린다. 거절된 수정은 그 까닭만 남긴다.
  assert.deepEqual(keys(held([save('가', '요지만'), save('합침', big(NOTE_BYTES + 1)), forget('나')]).kept), ['save 가', 'forget 나']);
  const same = held([save('가', big(NOTE_BYTES + 1)), forget('나')]);
  assert.deepEqual([keys(same.refused), keys(same.kept)], [['save 가'], ['forget 나']]);
  // 고치기에 실패한 노트를 이어서 지우라고 해도 옮겨 적은 곳이 없으므로 남긴다.
  const both = held([save('가', big(NOTE_BYTES + 1)), forget('가')]);
  assert.deepEqual([keys(both.refused), keys(both.kept)], [['save 가'], ['forget 가']]);
  const twice = held([save('가', '첫 수정'), save('가', big(NOTE_BYTES + 1)), forget('나')]);
  assert.deepEqual([keys(twice.refused), keys(twice.kept)], [['save 가'], ['forget 나']]);

  // 다시 적은 것이 되면 앞의 거절은 잊는다.
  reset();
  assert.deepEqual(memory.apply([save('메모', big(NOTE_BYTES + 1)), save('메모', '짧게'), forget('나')]), { refused: [], failed: [], kept: [], changed: ['메모', '나'] });
  // 잃을 것이 없는 새 노트는 다른 저장이 안 되어도 저장한다.
  assert.deepEqual(keys(held([save('새것', '새 선호', 'fact'), save('합침', big(NOTE_BYTES + 1)), forget('나')], ['새것']).kept), ['forget 나']);
  // 읽지 못한 명령이 저장이었을 수 있다.
  assert.deepEqual(keys(held([forget('나'), save('색', '파랑', 'fact')], [], true).kept), ['forget 나', 'save 색']);
  // 없는 노트를 지우라는 것은 다른 명령을 막지 않는다.
  reset();
  const missing = memory.apply([forget('없음'), forget('나')]);
  assert.deepEqual([keys(missing.failed), missing.kept, missing.changed], [['forget 없음'], [], ['나']]);

  // 대소문자만 다른 이름은 같은 파일일 수 있어, 덮고 나서 지우지 않는다.
  reset(); memory.save(save('Style', '원문', 'fact'));
  const before = files(dir), twin = memory.apply([save('style', '합침', 'fact'), forget('Style')]);
  assert.match(twin.refused[0].why, /대소문자만 다른 기억이 있습니다: Style/);
  assert.deepEqual(files(dir), before);
  memory.save(save('Style', '고침', 'fact'));
  assert.equal(memory.get('Style')?.body, '고침');
});

test('파일에 쓰다 실패하면 쓴 것을 되돌리고 원래 노트를 지우지 않는다', (t) => {
  const { dir, memory } = notes(t);
  memory.save(save('가', '가의 원문')); memory.save(save('나', '나의 원문'));
  mkdirSync(join(dir, '합침.md')); // 이 이름으로는 파일을 쓸 수 없다
  const before = files(dir), r = memory.apply([save('먼저', '새 노트'), save('합침', '합친 내용'), save('가', '줄임'), forget('나')]);
  assert.deepEqual([keys(r.refused), keys(r.kept), r.changed], [['save 먼저', 'save 합침', 'save 가'], ['forget 나'], []]);
  assert.deepEqual(files(dir), before, '새 노트와 임시 파일도 남기지 않는다');
});

/** 정해 준 답을 차례로 하는 총괄의 대역. 받은 글은 번호를 붙여 남긴다. */
async function lead(t: TestContext) {
  const f = fixture(t), desk = join(f.home, 'desk'), script = join(f.home, 'lead.cjs'), repo = join(f.home, 'repo');
  mkdirSync(desk); mkdirSync(repo);
  writeFileSync(script, `const fs = require('node:fs'), { join } = require('node:path'), args = process.argv.slice(2), desk = ${JSON.stringify(desk)};
if (args.includes('--version')) console.log('9.9.9');
else if (args[0] === 'auth') console.log('{"loggedIn":true}');
else {
  const flag = (n) => args.includes(n) ? args[args.indexOf(n) + 1] : undefined, session_id = flag('--resume') ?? flag('--session-id');
  const n = fs.readdirSync(desk).filter((x) => x.endsWith('.in')).length + 1, prompt = fs.readFileSync(0, 'utf8'), reply = join(desk, n + '.out');
  fs.writeFileSync(join(desk, n + '.tmp'), JSON.stringify({ prompt, resumed: args.includes('--resume') }));
  fs.renameSync(join(desk, n + '.tmp'), join(desk, n + '.in'));
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id, model: 'claude-haiku-5-5' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id, result: fs.existsSync(reply) ? fs.readFileSync(reply, 'utf8') : '알겠습니다' }));
}
`);
  f.shim('claude', script);
  const hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const { id } = await project(hub, (await hub.api('GET', '/state')).devices[0].id, repo, '기억');
  let n = 0;
  const block = (actions: object[], text = '했습니다') => `${text}\n\n\`\`\`aoz\n${actions.map((a) => JSON.stringify(a)).join('\n')}\n\`\`\``;
  const idle = () => eventually(async () => !(await hub.api('GET', `/projects/${id}`)).status.running, '대화가 쉼');
  const got = (i: number) => eventually((): { prompt: string; resumed: boolean } | null => existsSync(join(desk, `${i}.in`)) ? JSON.parse(readFileSync(join(desk, `${i}.in`), 'utf8')) : null, `${i}번째 턴`);
  return {
    hub, id, block, memory: new Memory(join(hub.data, 'projects', id, 'memory')), dir: join(hub.data, 'projects', id, 'memory'),
    /** 이어질 답들을 정하고 말을 건다. 답마다 받은 글을 돌려준다. */
    async say(text: string, ...replies: string[]) {
      const first = n + 1;
      replies.forEach((r, i) => writeFileSync(join(desk, `${first + i}.out`), r));
      await hub.api('POST', `/projects/${id}/messages`, { text });
      const out = [];
      for (let i = 0; i < Math.max(1, replies.length); i++) out.push(await got(++n));
      await idle();
      assert.equal(existsSync(join(desk, `${n + 1}.in`)), false, '예상보다 많은 턴이 돌았다');
      return out;
    },
    async compact(reply: string) {
      writeFileSync(join(desk, `${n + 1}.out`), reply);
      await hub.api('POST', `/projects/${id}/compact`);
      const turn = await got(++n);
      await idle();
      return turn.prompt;
    },
  };
}
const told = (prompt: string) => /^memory usage is now: (.*)$/m.exec(prompt)?.[1];

test('새 세션은 사용량과 관리 기준을 받고, 이어지는 턴은 달라진 사용량만 끝에 받는다', { timeout }, async (t) => {
  const l = await lead(t);
  fill((key, body) => l.memory.save({ key, type: 'rule', body }), 6600);
  const start = l.memory.usage();
  const [first] = await l.say('시작', l.block([save('말투', '존댓말로 답한다')]));
  assert.equal(first.resumed, false);
  assert(first.prompt.includes(`<memory>\nUsage: ${start}\n`), first.prompt);
  assert.match(start, /80%.*review due/);
  for (const rule of ['From 80% of a budget', 'From 90%, do that before you add', 'never save secrets', 'never recreate a note the person deleted', 'use rule only for principles you must follow in every turn', 'send it once more', 'Never say it was saved']) assert(first.prompt.includes(rule), rule);
  assert.equal(told(first.prompt), undefined, '앞부분과 겹쳐 싣지 않는다');

  const [second] = await l.say('스스로 저장한 뒤');
  assert.equal(second.resumed, true, '사용량이 바뀌어도 세션을 이어 간다');
  assert.equal(told(second.prompt), l.memory.usage());
  assert(!second.prompt.includes('memory added'), '스스로 저장한 내용은 다시 싣지 않는다');
  assert(!second.prompt.includes('<memory>') && !second.prompt.includes('Long-term memory'), '고정된 안내는 되풀이하지 않는다');

  const [quiet] = await l.say('그대로');
  assert(!quiet.prompt.includes('changed_since_you_last_saw'), '그대로면 아무것도 덧붙이지 않는다');

  await l.hub.api('PUT', `/projects/${l.id}/memory/${encodeURIComponent('말투')}`, { body: '반말로 답한다' });
  unlinkSync(join(l.dir, 'r1.md'));
  const [outside] = await l.say('밖에서 바꾼 뒤');
  assert.match(outside.prompt, /memory changed: ### 말투\n반말로 답한다/);
  assert.match(outside.prompt, /memory removed: r1/);
  assert.equal(told(outside.prompt), l.memory.usage());

  await l.say('지워', l.block([{ do: 'memory.forget', key: 'r2' }]));
  const [after] = await l.say('스스로 지운 뒤');
  assert.equal(told(after.prompt), l.memory.usage());
  assert(!after.prompt.includes('memory removed'));
});

test('합친 노트를 먼저 적어도 원래 노트를 지운 뒤 한 번 더 저장하고, 끝내 안 되면 한 번만 알린다', { timeout }, async (t) => {
  const l = await lead(t);
  l.memory.save({ key: '가', type: 'rule', body: ruleBody('a', 4000) });
  l.memory.save({ key: '나', type: 'rule', body: ruleBody('a', 4000) });
  const merged = `합친 내용 ${'x'.repeat(3000)}`;
  await l.say('정리해', l.block([save('합침', merged), { do: 'memory.forget', key: '나' }]));
  assert.equal(l.memory.get('합침')?.body, merged, '거절된 저장을 블록 끝에 다시 한다');
  assert.equal(l.memory.get('나'), null);

  const before = l.memory.list();
  const [, failed] = await l.say('더 기억해', l.block([save('큰것', 'y'.repeat(3000))], '기억했습니다'), '자리가 없어 저장하지 못했습니다');
  assert.equal(failed.prompt.match(/memory\.save 큰것 failed: 규칙 전문이 \d+\/8192바이트가 되어 저장하지 않았습니다/g)?.length, 1, failed.prompt);
  assert.deepEqual(l.memory.list(), before, '실패한 저장은 기존 기억을 바꾸지 않는다');
  const { messages } = await l.hub.api('GET', `/projects/${l.id}`);
  assert.equal(messages.filter((m: any) => m.role === 'assistant').at(-1).body, '자리가 없어 저장하지 못했습니다');

  // 합친 노트를 끝내 저장하지 못하면 원래 노트는 저장소에 그대로 있고, 그 원문을 이벤트에 싣지 않는다.
  const secret = '합치려던 원문';
  await l.hub.api('PUT', `/projects/${l.id}/memory/${encodeURIComponent('원본')}`, { type: 'fact', description: '원본', body: secret });
  await l.say('원본을 봐');
  const kept = files(l.dir), tooBig = 'z'.repeat(NOTE_BYTES + 1);
  const aoz = (run: string, args: object) => ({ do: 'aoz', run, args: { project: '기억', ...args } });
  for (const merge of [
    [save('새합침', tooBig, 'fact'), forget('원본')],
    [forget('원본'), save('새합침', tooBig, 'fact')],
    [save('새합침', 'z'.repeat(3900)), forget('원본')],
    [aoz('memory save', save('새합침', tooBig, 'fact')), aoz('memory forget', { key: '원본' })],
  ]) {
    const [, again] = await l.say('합쳐', l.block(merge), '합치지 못했습니다');
    assert.deepEqual(files(l.dir), kept);
    assert.match(again.prompt, /memory\.save 새합침 failed: [^]*not done: memory\.forget 원본\./);
    assert(!again.prompt.includes(secret));
    assert(!again.prompt.includes('memory removed'));
  }
  // 저장을 적은 줄이 깨져 읽지 못했을 때도 지우지 않는다.
  const [, unread] = await l.say('합쳐', `\`\`\`aoz\n{"do":"memory.save","key":"새합침","body":"끊긴\n${JSON.stringify(forget('원본'))}\n\`\`\``, '합치지 못했습니다');
  assert.deepEqual(files(l.dir), kept);
  assert.match(unread.prompt, /action error: not valid JSON[^]*not done: memory\.forget 원본/);
  // 고쳐서 다시 보내면 합쳐진다. 같은 블록의 앞선 조회는 지우기 전의 본문을 읽는다.
  const [, merged2] = await l.say('다시', l.block([{ do: 'memory.read', keys: ['원본'] }, save('새합침', '합쳤다', 'fact'), forget('원본')]), '합쳤습니다');
  assert(merged2.prompt.includes(secret));
  assert.equal(l.memory.get('원본'), null);
  assert.equal(l.memory.get('새합침')?.body, '합쳤다');

  // 같은 노트를 뒤에서 줄여 적었으면 그것만 남는다.
  await l.say('줄여', l.block([save('메모', 'z'.repeat(3000)), save('메모', '짧게')]));
  assert.equal(l.memory.get('메모')?.body, '짧게');
});

test('요약할 때도 바뀐 기억과 사용량을 알리고, 저장하지 못하면 원래 노트를 남긴 채 다음 턴에 넘긴다', { timeout }, async (t) => {
  const l = await lead(t), summary = '\n\n```summary\n요약했다\n```';
  l.memory.save({ key: '가', type: 'rule', body: ruleBody('a', 4000) });
  l.memory.save({ key: '나', type: 'rule', description: '나', body: `나의 본문 ${'x'.repeat(3000)}` });
  l.memory.save({ key: '지울것', type: 'fact', description: '낡음', body: '낡음' });
  await l.say('시작');

  // 마지막 턴 뒤에 사람이 지운 것을 요약하는 쪽도 안다.
  l.memory.forget('지울것');
  const now = l.memory.usage(), asked = await l.compact(l.block([save('합침', '합친 내용 '.repeat(200)), { do: 'memory.forget', key: '나' }], '') + summary);
  assert.match(asked, /memory removed: 지울것/);
  assert.equal(told(asked), now);
  assert.match(asked, /From 80% of a budget/);
  assert.match(asked, /only notes whose full body you have already seen/);
  assert.ok(l.memory.get('합침'), '요약 중에도 자리를 비운 뒤 다시 저장한다');

  const [next] = await l.say('이어서');
  assert.equal(next.resumed, true);
  assert(!next.prompt.includes('memory removed'), '요약하며 알린 것은 되풀이하지 않는다');
  assert.equal(told(next.prompt), l.memory.usage(), '요약하며 바꾼 뒤의 사용량');

  // 4096바이트를 넘는 노트는 자리를 비워도 저장할 수 없다.
  const kept = files(l.dir), original = l.memory.get('합침')!.body;
  await l.compact(l.block([save('너무큼', '큰 내용 '.repeat(500)), { do: 'memory.forget', key: '합침' }, save('가', '고쳐 쓴 글')], '') + summary);
  assert.deepEqual(files(l.dir), kept, '요약 중에도 원래 노트는 그대로다');
  const [lost] = await l.say('그다음');
  assert.match(lost.prompt, /were NOT saved to memory[^]*memory\.save 너무큼 was refused: 노트는 4096바이트까지[^]*"body":"큰 내용 /);
  assert.match(lost.prompt, /not done: memory\.forget 합침; memory\.save 가\.[^]*"body":"고쳐 쓴 글"/);
  assert(!lost.prompt.includes(original.slice(0, 40)), '남아 있는 노트의 원문은 싣지 않는다');
  assert(!lost.prompt.includes('memory removed') && !lost.prompt.includes('memory changed'));
});
