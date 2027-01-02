import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { guide } from '../src/hub/control.ts';
import { WORKER_PREFACE } from '../src/hub/prompt.ts';
import { eventually, fixture, project, root } from './fixture.ts';

const SECRET = '비밀표식'; // 이슈의 제목과 본문에만 쓴다

/** 총괄이 받은 입력을 모두 남기고, 사람의 말에 든 JSON을 aoz 블록으로 답한다. 작업자는 총괄 프롬프트가 아니면 보고만 한다. */
const LEAD = `
const { appendFileSync, existsSync } = require('node:fs'), { join } = require('node:path');
const args = process.argv.slice(2), gates = process.env.AOZ_FIXTURE_GATES, flag = (n) => args.includes(n) ? args[args.indexOf(n) + 1] : undefined;
(async () => {
  if (args.includes('--version')) return console.log('9.9.9');
  if (args[0] === 'auth') return console.log(JSON.stringify({ loggedIn: true }));
  let prompt = ''; for await (const c of process.stdin.setEncoding('utf8')) prompt += c;
  const session_id = flag('--resume') ?? flag('--session-id'), emit = (e) => console.log(JSON.stringify(e));
  emit({ type: 'system', subtype: 'init', session_id, model: 'claude-haiku-5-5', permissionMode: flag('--permission-mode'), cwd: process.cwd() });
  const finish = (result) => emit({ type: 'result', subtype: 'success', session_id, result }), block = (v) => '\\n\\n\`\`\`aoz\\n' + v + '\\n\`\`\`';
  if (args.includes('/usage')) return finish('');
  const worker = /^End your final message with a fenced aoz block/m.test(prompt);
  appendFileSync(join(gates, worker ? 'worker.jsonl' : 'lead.jsonl'), JSON.stringify({ prompt, args, run: process.env.AOZ_RUN }) + '\\n');
  if (worker) {
    while (existsSync(join(gates, 'hold'))) await new Promise((r) => setTimeout(r, 20));
    return finish('끝냈습니다' + block('{"do":"task.result","status":"success"}'));
  }
  const said = [...prompt.matchAll(/<person message="#\\d+">\\n([^]*?)\\n<\\/person>/g)].at(-1)?.[1];
  finish(said?.startsWith('{') ? '그렇게 했습니다.' + block(said) : '알겠습니다.');
})();
`;

async function setup(t: TestContext) {
  const f = fixture(t), script = join(f.home, 'lead.cjs');
  writeFileSync(script, LEAD);
  f.shim('claude', script);
  const hub = await f.daemon('hub'), target = (await hub.api('GET', '/state')).devices[0].id;
  await hub.api('POST', '/setup', { done: true });
  const make = async (name: string) => { const path = join(f.home, name); mkdirSync(path); return (await project(hub, target, path, name)).id; };
  const seen = (who: 'lead' | 'worker'): { prompt: string; args: string[]; run: string }[] => { try { return readFileSync(join(f.gates, `${who}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const op = (name: string, params: object, expected = 200, run?: string) => hub.api('POST', '/control', { op: name, params, run }, expected);
  const say = async (pid: string, text: string) => {
    await hub.api('POST', '/control', { op: 'session send', params: { project: pid, text, wait: true, timeout: 4 } });
    await eventually(async () => (await op('session show', { project: pid })).state === 'idle', '답변 끝');
  };
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], { env: { ...f.env, AOZ_HOME: hub.data, AOZ_PORT: new URL(hub.origin).port }, encoding: 'utf8', timeout: 5000 }));
  const tasks = async (pid: string): Promise<any[]> => op('task list', { project: pid });
  return { f, hub, make, seen, op, say, cli, tasks };
}

test('이슈 명령은 필요한 만큼만 보이고, 등록과 수정은 작업을 시작하지 않는다', { timeout: 60_000 }, async (t) => {
  const { make, op, cli, tasks } = await setup(t), a = await make('가'), b = await make('나');
  const one = cli('issue', 'create', '저장이 느리다', '--project', '가', '--body', '큰 파일에서 Save가 멈춘다', '--type', 'bug', '--priority', 'high');
  assert.deepEqual([one.title, one.type, one.priority, one.status, 'body' in one, 'tasks' in one], ['저장이 느리다', 'bug', 'high', 'open', false, false]);
  const two = await op('issue create', { project: a, title: '어두운 화면' }), other = await op('issue create', { project: b, title: '남의 이슈' });
  assert.deepEqual([two.type, two.priority], ['bug', 'normal']);

  const ids = async (more: object = {}) => (await op('issue list', { project: a, ...more })).issues.map((i: any) => i.id);
  assert.deepEqual(await ids(), [one.id, two.id], '급한 것부터, 이 프로젝트의 것만');
  assert.deepEqual(await ids({ query: 'save 파일' }), [one.id], '본문도 대소문자 없이 찾는다');
  assert.deepEqual(await ids({ query: 'save 화면' }), []);
  assert.deepEqual(await ids({ priority: 'high' }), [one.id]);
  assert.ok(!JSON.stringify(await op('issue list', { project: a })).includes('Save가'), '목록에는 본문이 없다');
  const page = await op('issue list', { project: a, limit: 1 });
  assert.deepEqual([page.total, page.issues.length, page.nextOffset], [2, 1, 1]);
  assert.deepEqual(await ids({ limit: 1, offset: 1 }), [two.id]);

  await op('issue update', { project: a, issue: two.id, body: '나'.repeat(6000), status: 'deferred', priority: 'urgent' });
  const first = cli('issue', 'show', String(two.id), '--project', '가');
  assert.deepEqual([first.status, first.priority, first.title, first.body.length, first.bodyLength, first.nextOffset], ['deferred', 'urgent', '어두운 화면', 5000, 6000, 5000]);
  const rest = await op('issue show', { project: a, issue: two.id, offset: 5000 });
  assert.deepEqual([rest.body.length, 'nextOffset' in rest], [1000, false]);
  const listed = async (more: object = {}) => op('issue list', { project: a, ...more });
  assert.deepEqual([await ids(), (await listed()).otherStatuses, await ids({ status: 'deferred' }), await ids({ status: 'all' })], [[one.id], { deferred: 1 }, [two.id], [two.id, one.id]], '보류한 것은 화면처럼 처리할 목록에서 빠지고 수만 알린다');
  await op('issue update', { project: a, issue: two.id, status: 'resolved' });
  assert.deepEqual([await ids(), await ids({ status: 'resolved' }), await ids({ status: 'all' })], [[one.id], [two.id], [one.id, two.id]], '끝낸 것은 급해도 뒤로');
  assert.deepEqual([(await listed({ query: '없는 말' })).otherStatuses, (await listed({ status: 'all' })).otherStatuses], [undefined, undefined]);
  assert.deepEqual(await ids({ query: `이슈 ${one.id}` }), [one.id], '화면처럼 번호로도 찾는다');

  for (const params of [{ issue: one.id }, { issue: one.id, status: 'done' }, { issue: one.id, title: ' ' }, { issue: one.id, type: 'task' }]) await op('issue update', { project: a, ...params }, 400);
  await op('issue list', { project: a, limit: 0 }, 400);
  await op('issue list', {}, 400);
  for (const name of ['issue show', 'issue update', 'issue start']) await op(name, { project: a, issue: other.id, title: '탈취' }, 404);
  assert.equal((await op('issue show', { project: b, issue: other.id })).title, '남의 이슈');
  assert.deepEqual([await tasks(a), await tasks(b)], [[], []], '작업은 하나도 생기지 않았다');
});

test('이슈를 작업으로 바꿀 때 배정 규칙을 지키고, 겹치거나 실패하면 이슈를 그대로 둔다', { timeout: 60_000 }, async (t) => {
  const { f, hub, make, op, tasks, seen } = await setup(t), a = await make('가'), b = await make('나');
  const { id: issue } = await op('issue create', { project: a, title: '저장이 느리다', body: '원인을 찾는다' });
  const show = () => op('issue show', { project: a, issue }), start = (more: object = {}, expected = 200) => op('issue start', { project: a, issue, ...more }, expected);
  const foreign = (await op('task start', { project: b, folder: 'repo', instructions: '남의 일' })).id;

  for (const bad of [{ folder: '없는 폴더' }, { depends_on: [foreign] }, { paths: ['../밖'] }, { worktree: 'yes' }]) await start(bad, 400);
  assert.deepEqual([await tasks(a), (await show()).status, (await show()).tasks], [[], 'open', []], '거절된 배정은 흔적이 없다');
  for (const status of ['deferred', 'resolved', 'closed']) { await op('issue update', { project: a, issue, status }); await start({}, 409); }
  await op('issue update', { project: a, issue, status: 'open' });

  await hub.api('PUT', '/task-queue', { paused: true });
  const before = (await op('task start', { project: a, folder: 'repo', instructions: '먼저 할 일' })).id;
  const both = await Promise.all([1, 2].map(() => hub.request('POST', '/control', { op: 'issue start', params: { project: a, issue, instructions: '시험도 더한다', paths: 'src', depends_on: String(before) } })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], '동시에 시작해도 작업은 하나다');
  const { issue: line, task } = await both.find((r) => r.status === 200)!.json() as any;
  assert.deepEqual([line.status, line.tasks, task.title, task.editPaths ?? task.worktree.paths, task.dependencies.map((d: any) => d.id)], ['in_progress', [task.displayId], '저장이 느리다', ['src'], [before]]);
  assert.deepEqual((await show()).tasks.map((x: any) => [x.id, x.status]), [[task.id, 'queued']]);
  assert.equal((await tasks(a)).length, 2);

  await hub.api('PUT', '/task-queue', { paused: false });
  await eventually(async () => (await op('task show', { task: task.id })).status === 'done', '이슈 작업 완료');
  const given = seen('worker').find((w) => w.prompt.includes('저장이 느리다'))!.prompt;
  for (const part of [`이슈 ${issue}: 저장이 느리다`, '원인을 찾는다', '시험도 더한다']) assert.ok(given.includes(part), part);
  await start({}, 409);
  writeFileSync(join(f.gates, 'hold'), '');
  const again = (await start({ again: true })).task.id;
  await start({ again: true }, 409);
  await op('task stop', { task: again });
  await op('issue update', { project: a, issue, title: '저장이 아주 느리다' });
  assert.deepEqual((await show()).tasks.map((x: any) => x.id), [task.id, again], '수정해도 연결은 남는다');

  // 작업과 연결은 함께 남거나 함께 사라진다.
  const db = new DatabaseSync(join(hub.data, 'aoz.db'));
  db.exec(`CREATE TRIGGER refuse_issue BEFORE UPDATE ON issues BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  const count = (await tasks(a)).length, ran = seen('worker').length, logs = () => db.prepare('SELECT count(*) n FROM task_log').get()!.n, had = logs();
  await start({ again: true }, 500);
  await hub.api('POST', `/projects/${a}/issues/${issue}/start`, { instructions: '화면에서', again: true }, 500);
  db.exec('DROP TRIGGER refuse_issue');
  assert.deepEqual([(await tasks(a)).length, logs(), (await show()).tasks.map((x: any) => x.id)], [count, had, [task.id, again]]);
  db.close();
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(seen('worker').length, ran, '연결하지 못한 작업은 돌지 않는다');

  // 화면과 명령은 같은 규칙으로 막고, 둘이 겹쳐도 작업은 하나다.
  const web = (body: object = {}, expected = 200) => hub.api('POST', `/projects/${a}/issues/${issue}/start`, { instructions: '화면에서', ...body }, expected);
  assert.match((await web({}, 409)).error, /이미 작업했습니다: #/);
  await web({ again: true, folder: '없는 폴더' }, 400);
  await web({ again: true, instructions: ' ' }, 400);
  for (const status of ['deferred', 'resolved', 'closed']) { await op('issue update', { project: a, issue, status }); await web({ again: true }, 409); }
  await op('issue update', { project: a, issue, status: 'open' });
  await hub.api('PUT', '/task-queue', { paused: true });
  const mixed = await Promise.all([hub.request('POST', `/projects/${a}/issues/${issue}/start`, { instructions: '화면에서', again: true }), hub.request('POST', '/control', { op: 'issue start', params: { project: a, issue, again: true } }), hub.request('POST', `/projects/${a}/issues/${issue}/start`, { instructions: '화면에서', again: true })]);
  assert.deepEqual(mixed.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal((await tasks(a)).length, count + 1);

  // 이미 있는 작업을 잇고 풀어도 작업과 이슈의 상태는 그대로다.
  const { status } = await show();
  assert.ok((await op('issue link', { project: a, issue, task: before })).tasks.length === 4);
  assert.ok((await op('issue unlink', { project: a, issue, task: before })).tasks.length === 3);
  await op('issue link', { project: a, issue, task: foreign }, 400);
  assert.deepEqual([(await show()).status, (await op('task show', { task: before })).status], [status, 'done']);
});

test('총괄은 자기 프로젝트의 이슈만 다루고, 이슈의 글은 찾을 때만 문맥에 들어온다', { timeout: 60_000 }, async (t) => {
  const { make, op, say, seen, tasks } = await setup(t), a = await make('가'), b = await make('나');
  await op('issue create', { project: b, title: '남의 이슈' });
  await say(a, JSON.stringify({ do: 'aoz', run: 'issue create', args: { title: '총괄이 적은 이슈', type: 'idea' } }));
  const [mine] = (await op('issue list', { project: a })).issues;
  assert.deepEqual([mine.title, mine.type], ['총괄이 적은 이슈', 'idea']);
  assert.deepEqual(await tasks(a), [], '등록만 했다');
  await op('issue update', { project: a, issue: mine.id, title: `${SECRET} 제목`, body: `${SECRET} 본문` });

  const from = seen('lead').length;
  await say(a, '안녕');
  await op('session fresh', { project: a });
  await say(a, '새 세션');
  const quiet = seen('lead').slice(from);
  assert.ok(quiet.length >= 2);
  assert.ok(quiet.every((l) => !JSON.stringify(l).includes(SECRET)), '이어 가는 세션과 새 세션 어디에도 이슈의 글이 없다');
  assert.ok(quiet.some((l) => JSON.stringify(l).includes('issue list')), '찾는 방법은 안내한다');

  await say(a, JSON.stringify({ do: 'aoz', run: 'issue list', args: { query: SECRET } }));
  const found = seen('lead').at(-1)!;
  assert.ok(found.prompt.includes(`${SECRET} 제목`) && !found.prompt.includes(`${SECRET} 본문`), '목록을 찾으면 제목만 온다');

  const run = found.run;
  assert.ok(run);
  assert.equal((await op('issue show', { issue: mine.id }, 200, run)).body, `${SECRET} 본문`);
  for (const name of ['issue list', 'issue show', 'issue create', 'issue update', 'issue link', 'issue unlink', 'issue start']) await op(name, { project: '나', issue: 1, task: 1, title: '탈취' }, 403, run);
  await say(a, JSON.stringify({ do: 'aoz', run: 'issue start', args: { issue: mine.id, folder: 'repo' } }));
  const task = await eventually(async () => (await tasks(a)).find((x) => x.status === 'done'), '총괄이 맡긴 이슈 작업');
  assert.equal(task.title, `${SECRET} 제목`);

  const worker = seen('worker').at(-1)!.run;
  assert.equal((await op('issue show', { issue: mine.id }, 200, worker)).tasks[0].id, task.id, '작업자는 찾아볼 수 있다');
  await op('issue list', { project: '나' }, 403, worker);
  for (const name of ['issue create', 'issue update', 'issue link', 'issue unlink', 'issue start']) await op(name, { issue: mine.id, task: task.id, title: '바꿈' }, 403, worker);
  assert.match(await op('help', {}, 200, run), /- issue start \{issue, /);
  assert.doesNotMatch(await op('help', {}, 200, worker), /- issue (?:create|update|link|unlink|start)/);
  assert.match(WORKER_PREFACE, /tasks, issues and memory/);
  assert.match(guide('aoz'), /issue start는 사용자가/);
});
