import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './fixture-unread.ts';

const timeout = 100_000;

test('허브는 읽은 자리 뒤의 답과 작업 결과만 세고, 글은 보내지 않는다', { timeout }, async (t) => {
  const { f, hub, a, b, say, task, write, make } = await setup(t);
  await say(a, '옛 기록');
  const tip = await hub.api('POST', '/unread', {});
  assert.deepEqual(tip.projects, {}, '기준이 없으면 지난 기록을 새것으로 주지 않는다');
  const base = { m: tip.m, t: tip.t }, ask = (read: object = {}) => hub.api('POST', '/unread', { base, read });
  assert.deepEqual((await ask()).projects, {});

  await say(a, '비밀 이야기');
  const ids = async () => (await hub.api('GET', `/projects/${a}/messages`)).filter((m: any) => m.id > base.m && m.role === 'assistant').map((m: any) => m.id) as number[];
  const one = await ask();
  assert.deepEqual(one.projects, { [a]: { count: 1, first: (await ids())[0], tasks: [] } }, '사람의 말은 세지 않는다');
  assert.doesNotMatch(JSON.stringify(one), /비밀/);

  await hub.stop();
  write([{ project_id: a, role: 'assistant', body: '' }, { project_id: a, role: 'assistant', body: '둘째 답' }, { project_id: a, role: 'event', body: '내부 이벤트', meta: { kind: 'lookup' } },
    { project_id: a, role: 'notice', body: '답변을 중단했습니다.', meta: { quiet: true } }, { project_id: a, role: 'notice', body: '답변하지 못했습니다', meta: { retry: true } }, { project_id: a, role: 'assistant', body: '셋째 답' }]);
  await hub.start();
  assert.equal((await ask()).projects[a].count, 4, '빈 답, 내부 이벤트, 중단 안내는 세지 않는다');
  const [first, , second, third] = await ids();
  // 아래의 셋째 답만 읽어도 위의 것은 남는다.
  assert.deepEqual((await ask({ [a]: { ...base, r: [[third, third]], s: {} } })).projects[a], { count: 3, first, tasks: [] });
  assert.deepEqual((await ask({ [a]: { ...base, m: first, r: [[third, third]], s: {} } })).projects[a], { count: 2, first: second, tasks: [] });

  const done = await task(b, 'plain'), failed = await task(b, 'fail-release'), review = await task(b, 'unclear', '판단할 일');
  f.release('worker-stop');
  await task(b, 'worker-stop');
  const news = (await ask()).projects[b];
  assert.deepEqual(news.tasks.map((x: any) => [x.id, x.kind]), [[done, 'task-done'], [failed, 'task-failed'], [review, 'task-review']], '중단한 작업은 결과로 세지 않는다');
  const at = { ...base, r: [], s: { [failed]: news.tasks[1].result } };
  assert.deepEqual((await ask({ [b]: at })).projects[b].tasks.map((x: any) => x.id), [done, review], '확인한 결과만 빠진다');
  await hub.api('POST', `/tasks/${failed}/done`, {});
  assert.deepEqual((await ask({ [b]: at })).projects[b].tasks.at(-1), { id: failed, kind: 'task-done', result: (await hub.api('POST', '/unread', {})).t - 1 }, '같은 작업의 다음 결과는 다시 새것이고 한 번만 센다');

  const gone = await make('지울 프로젝트');
  await say(gone, '곧 지움');
  const before = await hub.api('POST', '/unread', {});
  await hub.api('DELETE', `/projects/${gone}`);
  assert.equal((await hub.api('POST', '/unread', {})).m, before.m, '지운 기록의 번호로 되돌아가지 않는다');
  await hub.stop();
  write(Array.from({ length: 130 }, (_, i) => ({ project_id: a, role: 'assistant', body: `답 ${i}` })));
  await hub.start();
  assert.equal((await ask()).projects[a].count, 100);
  for (const bad of [{ base: { m: -1, t: 0 } }, { base, read: [] }, { base, read: { [a]: { m: 1, t: 1, r: [['x', 1]] } } }, { base: 'x' }]) await hub.api('POST', '/unread', bad, 400);
  const bare = await fetch(`${hub.origin}/api/unread`, { method: 'POST', body: '{}' });
  assert.equal(bare.status, 403, '다른 사이트가 부를 수 없다');
});
