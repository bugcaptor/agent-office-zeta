import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { eventually, fixture, project, root, type Daemon } from './fixture.ts';

const timeout = 55_000, SECRET = 'sk-fixture-비밀';
type Notice = { type: 'notification'; id: string; projectId: string; kind: string; taskId?: number };

/** 대역에 조회가 끼는 대화와 작업, 오류로 죽는 작업을 더한다. */
function customize(f: ReturnType<typeof fixture>): void {
  let source = readFileSync(join(root, 'e2e', 'fixture-claude.cjs'), 'utf8');
  const before = (anchor: string, code: string) => { assert.ok(source.includes(anchor), anchor); source = source.replace(anchor, () => `${code}\n    ${anchor}`); };
  before("if (message === '빈 답')", String.raw`if (message === '조회하고 답하기') return actions('찾아보겠습니다.', [{ do: 'log.search', query: '조회' }]);
    if (message === '말 없이 맡기기') return actions('', [{ do: 'task.start', folder: 'repo', title: '말 없이', instructions: 'Fixture job: silent' }]);
    if (message === '오류로 실패') { console.error('${SECRET}'); process.exitCode = 1; return; }`);
  before('const job = /^Fixture job', String.raw`const block = (list) => finish('명령을 부릅니다.\n\n' + '${'```'}aoz\n' + list.map((a) => JSON.stringify(a)).join('\n') + '\n${'```'}');
  const tell = { do: 'aoz', run: 'message send', args: { to: '알림', text: '진행 소식' } };
  if (prompt.includes('<event>\naoz task list')) return report('조회 결과로 마쳤습니다.');
  if (/^Fixture job: lookup$/m.test(prompt)) return block([{ do: 'aoz', run: 'task list', args: {} }]);
  if (/^Fixture job: tell-only$/m.test(prompt)) return block([tell]);
  if (/^Fixture job: tell-done$/m.test(prompt)) return block([tell, { do: 'task.result', status: 'success' }]);
  if (/^Fixture job: crash$/m.test(prompt)) { console.error('${SECRET}'); process.exitCode = 1; return; }`);
  const script = join(f.home, 'claude.cjs');
  writeFileSync(script, source);
  f.shim('claude', script);
}

/** 화면과 같은 SSE 연결. 받은 알림을 온 차례대로 모은다. */
async function listen(t: TestContext, hub: Daemon) {
  const stop = new AbortController(), notices: Notice[] = [], deltas: string[] = [];
  const response = await fetch(`${hub.origin}/api/events`, { signal: stop.signal });
  assert.equal(response.status, 200);
  const done = (async () => {
    let text = '';
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      const lines = (text += chunk).split('\n\n');
      text = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const e = JSON.parse(line.slice(6));
        if (e.type === 'notification') notices.push(e);
        if (e.type === 'delta') deltas.push(e.text);
      }
    }
  })().catch(() => {});
  const close = async () => { stop.abort(); await done; };
  t.after(close);
  return { notices, deltas, close };
}

async function setup(t: TestContext) {
  const f = fixture(t);
  customize(f);
  const hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const device = (await hub.api('GET', '/state')).devices[0].id as string, repo = join(f.home, 'repo');
  mkdirSync(repo);
  return { f, hub, device, repo };
}

/** 이어지는 턴과 작업까지 모두 끝나고 잠시 조용할 때까지 기다린다. */
async function quiet(hub: Daemon): Promise<void> {
  const busy = async () => (await hub.api('GET', '/state')).projects.some((p: any) => p.busy || p.runningTasks || p.queuedTasks);
  await eventually(async () => {
    for (let i = 0; i < 5; i++) { if (await busy()) return false; await sleep(60); }
    return true;
  }, '모든 일이 끝남', 20_000);
}

const started = (f: ReturnType<typeof fixture>, job: string) => eventually(() => JSON.parse(readFileSync(join(f.gates, `${job}.started`), 'utf8')) as { runId: string }, `${job} 시작`);
const kinds = (list: Notice[]) => list.map((n) => n.kind);

test('대화는 확정된 답만 한 번 알리고, 스트리밍·조회·빈 답·실패·중단·요약은 알리지 않는다', { timeout }, async (t) => {
  const { f, hub, device, repo } = await setup(t), { id } = await project(hub, device, repo, '알림');
  let sse = await listen(t, hub);
  const other = await listen(t, hub);
  let at = 0;
  const since = () => { const list = sse.notices.slice(at); at = sse.notices.length; return list; };
  const say = (text: string, pid = id) => hub.api('POST', `/projects/${pid}/messages`, { text });
  const messages = async (pid = id) => (await hub.api('GET', `/projects/${pid}`)).messages as any[];

  // 글이 흘러나오는 동안에는 알리지 않고, 답이 저장된 뒤에 한 번 알린다.
  await say('브라우저 첫 메시지');
  await eventually(() => sse.deltas.length, '스트리밍');
  await sleep(150);
  assert.equal(sse.notices.length, 0);
  f.release('chat');
  await eventually(() => sse.notices.length, '답 알림');
  const saved = (await messages()).findLast((m) => m.role === 'assistant');
  await quiet(hub);
  assert.deepEqual(since(), [{ type: 'notification', id: `${saved.meta.runId}:reply`, projectId: id, kind: 'reply' }]);

  // 찾아보겠다는 말이 아니라 찾은 뒤의 답을 알린다.
  await say('조회하고 답하기');
  await quiet(hub);
  const answers = (await messages()).filter((m) => m.role === 'assistant').slice(-2);
  assert.equal(answers[0].body, '찾아보겠습니다.');
  assert.deepEqual(since().map((n) => n.id), [`${answers[1].meta.runId}:reply`]);

  for (const text of ['빈 답', '오류로 실패']) {
    await say(text);
    await quiet(hub);
    assert.equal((await messages()).at(-1).role, 'notice', text);
    assert.deepEqual(since(), [], text);
  }

  await hub.api('POST', `/projects/${id}/compact`);
  await quiet(hub);
  assert.deepEqual(since(), [], '요약');

  // 글 없이 일만 맡긴 답은 빼고, 그 작업과 결과를 본 뒤의 답은 알린다.
  await say('말 없이 맡기기');
  await eventually(() => sse.notices.length >= at + 2, '말 없이 맡긴 작업의 결과');
  await quiet(hub);
  assert.deepEqual(kinds(since()), ['task-done', 'reply']);

  // 캐릭터와의 대화도 같다.
  const character = (await hub.api('POST', '/characters', { name: '말벗' })).id, solo = (await hub.api('POST', '/chats', { character_id: character, backend: 'claude' })).id;
  await say('혼자 하는 대화', solo);
  await eventually(() => sse.notices.length > at, '캐릭터의 답');
  await quiet(hub);
  assert.deepEqual(since().map(({ projectId, kind }) => ({ projectId, kind })), [{ projectId: solo, kind: 'reply' }]);

  // 여러 화면은 같은 번호를 받는다.
  await eventually(() => other.notices.length === sse.notices.length, '다른 화면');
  assert.deepEqual(other.notices, sse.notices);
  assert.equal(new Set(sse.notices.map((n) => n.id)).size, sse.notices.length);

  // 다시 켜도 지난 일을 다시 알리지 않는다.
  await sse.close(); await other.close();
  await hub.stop();
  await hub.start();
  sse = await listen(t, hub);
  at = 0;
  await sleep(300);
  assert.equal(sse.notices.length, 0);
  await say('다시 켠 뒤');
  await eventually(() => sse.notices.length, '다시 켠 뒤의 답');
  await quiet(hub);
  assert.deepEqual(kinds(since()), ['reply']);
});

test('답변을 멈추면 알리지 않고, 이어서 한 말의 답은 알린다', { timeout }, async (t) => {
  const { hub, device, repo } = await setup(t), { id } = await project(hub, device, repo, '알림'), sse = await listen(t, hub);
  await hub.api('POST', `/projects/${id}/messages`, { text: '브라우저 첫 메시지' });
  await eventually(() => sse.deltas.length, '스트리밍');
  await hub.api('POST', `/projects/${id}/stop`);
  await quiet(hub);
  assert.deepEqual(sse.notices, []);
  await hub.api('POST', `/projects/${id}/messages`, { text: '이어서' });
  await eventually(() => sse.notices.length, '이어서 한 답');
  await quiet(hub);
  assert.deepEqual(kinds(sse.notices), ['reply']);
});

test('작업은 저장된 최종 결과만 실행마다 한 번 알린다', { timeout }, async (t) => {
  const { f, hub, device, repo } = await setup(t), { id } = await project(hub, device, repo, '알림'), sse = await listen(t, hub);
  let at = 0;
  const start = async (job: string) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}\n${SECRET}` })).id as number;
  const status = async (tid: number) => (await hub.api('GET', `/tasks/${tid}`)).task.status as string;
  const settled = async (tid: number, want: string) => {
    await eventually(async () => await status(tid) === want, `작업 ${tid}: ${want}`);
    await quiet(hub);
    const list = sse.notices.slice(at);
    at = sse.notices.length;
    for (const n of list) {
      const task = n.kind !== 'reply';
      assert.deepEqual(Object.keys(n).sort(), [...(task ? ['taskId'] : []), 'type', 'id', 'projectId', 'kind'].sort());
      assert.equal(n.projectId, id);
      if (task) assert.equal(n.taskId, tid);
    }
    return list;
  };

  const done = await start('after'), first = await settled(done, 'done');
  assert.deepEqual(kinds(first), ['task-done', 'reply']);
  assert.equal(first[0].id, `${(await started(f, 'after')).runId}:task-done`);
  // 이미 끝난 작업을 다시 완료로 정해도 알리지 않는다.
  await hub.api('POST', `/tasks/${done}/done`, {});
  assert.deepEqual(await settled(done, 'done'), []);
  // 같은 작업을 이어 하면 새 알림이다.
  await hub.api('POST', `/tasks/${done}/send`, { text: 'Fixture job: again' });
  await eventually(() => sse.notices.length > at, '이어 한 작업');
  const next = await settled(done, 'done');
  assert.deepEqual(kinds(next), ['task-done', 'reply']);
  assert.notEqual(next[0].id, first[0].id);

  for (const [job, end, want] of [
    ['fail-release', 'failed', ['task-failed', 'reply']],
    ['crash', 'failed', ['task-failed', 'reply']],
    ['partial-release', 'done', ['task-review', 'reply', 'task-done', 'reply']], // 총괄이 이어서 맡겨 끝낸다
    ['unclear', 'done', ['task-review', 'task-done', 'reply']], // 총괄이 확인하고 완료로 정한다
    ['lookup', 'done', ['task-done', 'reply']], // 조회하느라 다시 대기한 것은 알리지 않는다
    ['worker-stop', 'stopped', ['reply']],
  ] as const) {
    if (job === 'worker-stop') f.release(job);
    const tid = await start(job);
    assert.deepEqual(kinds(await settled(tid, end)), want, job);
  }

  // 작업의 메시지로 시작한 총괄의 답은 작업의 알림과 차례가 겹칠 수 있다.
  for (const [job, end, want] of [['tell-only', 'blocked', 'task-review'], ['tell-done', 'done', 'task-done']] as const) {
    const list = await settled(await start(job), end);
    assert.deepEqual(kinds(list).filter((k) => k !== 'reply'), [want], job);
  }

  // 실행 중에 더한 지시는 이어서 하고, 마지막 결과만 알린다.
  const fed = await start('hold');
  await started(f, 'hold');
  await hub.api('POST', `/tasks/${fed}/send`, { text: 'Fixture job: fed' });
  f.release('hold');
  const last = await settled(fed, 'done');
  assert.deepEqual(kinds(last), ['task-done', 'reply']);
  assert.equal(last[0].id, `${(await started(f, 'fed')).runId}:task-done`);

  assert.equal(new Set(sse.notices.map((n) => n.id)).size, sse.notices.length);
  assert.ok(!JSON.stringify(sse.notices).includes(SECRET));
});

test('사람이 중단한 작업은 알리지 않는다', { timeout }, async (t) => {
  const { f, hub, device, repo } = await setup(t), { id } = await project(hub, device, repo, '알림'), sse = await listen(t, hub);
  const start = async (job: string) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}` })).id as number;
  const running = await start('hold');
  await started(f, 'hold');
  const waiting = await start('after');
  for (const tid of [waiting, running]) await hub.api('POST', `/tasks/${tid}/stop`);
  for (const tid of [waiting, running]) await eventually(async () => (await hub.api('GET', `/tasks/${tid}`)).task.status === 'stopped', `작업 ${tid} 중단`);
  await quiet(hub);
  assert.deepEqual(sse.notices, []);
});

test('Worktree 작업은 통합 대기와 통합 완료를 따로 알리고, 충돌은 거듭 알리지 않는다', { timeout }, async (t) => {
  const { f, hub, device, repo } = await setup(t);
  f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const job of ['left', 'right']) writeFileSync(join(repo, `${job}.txt`), `before ${job}\n`);
  f.git(repo, 'add', '.');
  f.git(repo, 'commit', '-qm', 'Fixture base');
  const { id } = await project(hub, device, repo, '알림'), sse = await listen(t, hub);
  await hub.api('PUT', `/projects/${id}/worktree`, { enabled: true, max: 1 });
  const make = async (job: string) => {
    const from = sse.notices.length;
    const tid = (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: edit-${job}`, worktree: true, paths: [`${job}.txt`] })).id as number;
    f.release(`edit-${job}`);
    await eventually(async () => (await hub.api('GET', `/tasks/${tid}`)).task.status === 'blocked', `${job} 통합 대기`);
    await quiet(hub);
    const { runId } = await started(f, `edit-${job}`), list = sse.notices.slice(from);
    assert.deepEqual(kinds(list), ['task-review', 'reply'], job);
    assert.deepEqual(list[0], { type: 'notification', id: `${runId}:task-review`, projectId: id, kind: 'task-review', taskId: tid });
    return { tid, runId };
  };
  const { tid, runId } = await make('left');
  let from = sse.notices.length;
  await hub.api('POST', `/tasks/${tid}/integrate`, {});
  await quiet(hub);
  assert.deepEqual(sse.notices.slice(from), [{ type: 'notification', id: `${runId}:task-done`, projectId: id, kind: 'task-done', taskId: tid }]);
  await hub.api('POST', `/tasks/${tid}/integrate`, {}, 409);

  const clash = await make('right');
  writeFileSync(join(repo, 'right.txt'), 'changed elsewhere\n');
  f.git(repo, 'commit', '-qam', 'Conflicting change');
  from = sse.notices.length;
  await hub.request('POST', `/tasks/${clash.tid}/integrate`, {});
  await quiet(hub);
  const { task } = await hub.api('GET', `/tasks/${clash.tid}`);
  assert.deepEqual([task.status, task.worktree.status], ['blocked', 'conflict']);
  assert.deepEqual(sse.notices.slice(from), []);
});
