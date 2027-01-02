import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { guide } from '../src/hub/control.ts';
import { systemPrompt, WORKER_PREFACE } from '../src/hub/prompt.ts';
import { actionText, hostText, taskNumber, taskRef } from '../web/task-number.js';
import { browser, el } from './browser.ts';
import { eventually, fixture, project } from './fixture.ts';

const timeout = 100_000;

test('작업 번호는 앞자리 0 없는 대문자 16진수로 보인다', () => {
  for (const [id, shown] of [[1, '#1'], [9, '#9'], [10, '#A'], [15, '#F'], [16, '#10'], [137, '#89'], [255, '#FF'], [256, '#100'], [1000, '#3E8'], [4095, '#FFF'], [4096, '#1000'], [Number.MAX_SAFE_INTEGER, '#1FFFFFFFFFFFFF']] as const) {
    assert.equal(taskNumber(id), shown);
    assert.equal(taskNumber(String(id)), shown, '주소에서 온 글자도 같다');
    assert.equal(Number(`0x${shown.slice(1)}`), id);
  }
  for (const bad of [0, -1, 1.5, NaN, undefined, null, '', 'x', Number.MAX_SAFE_INTEGER + 1]) assert.equal(taskNumber(bad), '');
  assert.equal(taskRef(137), 'task 137 (#89)');
});

test('기록에 10진수로 남은 작업 번호만 보일 때 바꾸고, 다른 번호와 글은 둔다', () => {
  for (const [line, shown] of [
    ['task.send 137', 'task.send #89'], ['task.read 255', 'task.read #FF'], ['task.start repo: 일 (task 1000)', 'task.start repo: 일 (#3E8)'],
    ['aoz task show 137', 'aoz task show #89'], ['aoz aoz task move 137', 'aoz aoz task move #89'], ['aoz message send task 137', 'aoz message send #89'],
  ]) assert.equal(actionText(line), shown);
  for (const same of ['log.read 137', 'log.read 137-255', 'task.start repo: 137', 'task.send first', 'aoz task queue 137', 'aoz task start 137', 'aoz project show 137', 'aoz message send 137', 'memory.read 137', 'Bash aoz task show 137'])
    assert.equal(actionText(same), same);
  assert.equal(hostText('task 137 "일" of project "가"'), '#89 "일" of project "가"');
  assert.equal(hostText('message from task 137 "task 9" of project "가" (answer with message send to "task 137")\ntask 255를 봐 줘. #255'),
    'message from #89 "task 9" of project "가" (answer with message send to "#89")\ntask 255를 봐 줘. #255');
  for (const mark of ['', ' (#89)']) assert.equal(hostText(`- task 137${mark} "일": it depends on task 255 (failed, run_1), task 10 (missing, never ran)`), '- #89 "일": it depends on #FF (failed, run_1), #A (missing, never ran)');
  assert.equal(hostText('(host: message sent to task 137, 가, task 255)\n\n본문\n… [cut; task.read 137 for the full report]'), '(host: message sent to #89, 가, #FF)\n\n본문\n… [cut; #89 for the full report]');
  assert.equal(hostText('task.read 137 →\n[done] log.read 137\n\naoz task show 255 failed: 오류'), 'task.read #89 →\n[done] log.read 137\n\naoz task show #FF failed: 오류');
  const said = '이슈 #137과 task 137, 메시지 #255는 사람이 쓴 그대로다';
  assert.equal(hostText(said), said);
});

test('에이전트의 안내는 명령의 10진수와 사람이 보는 16진수를 가른다', () => {
  const memory = { snapshot: () => '' } as any, row = { solo: 0, name: '가', instructions: '', work_backend: 'claude' } as any;
  for (const text of [systemPrompt(row, [], memory), systemPrompt({ ...row, solo: 1 }, [], memory)]) {
    assert.match(text, /decimal one \(task 137\)[^\n]*uppercase hexadecimal \(#89\)/);
    assert.match(text, /Message numbers [^\n]* always decimal/);
  }
  assert.match(WORKER_PREFACE, /task 137 is #89/);
  assert.match(guide('aoz'), /137은 #89/);
});

test('화면, 대기 사유, 총괄의 입력은 16진수를 보이고 주소, API, 명령은 10진수를 지킨다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), repo = join(f.home, 'repo');
  mkdirSync(repo);
  await hub.api('POST', '/setup', { done: true });
  const { id: pid } = await project(hub, (await hub.api('GET', '/state')).devices[0].id, repo, '번호');
  // 임시 DB의 다음 번호만 옮긴다.
  const next = async (id: number) => {
    await hub.stop();
    const db = new DatabaseSync(join(f.home, 'hub', 'aoz.db'));
    try { if (!db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='tasks'").run(id - 1).changes) db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('tasks',?)").run(id - 1); } finally { db.close(); }
    await hub.start();
  };
  const old = [['assistant', '예전 답', { actions: ['task.send 137', 'log.read 137', 'task.start repo: 예전 일 (task 255)'] }],
    ['event', 'message from task 255 "예전 일" of project "번호" (answer with message send to "task 255")\n이슈 #137', { kind: 'message', from: 'task 255 "예전 일" of project "번호"' }],
    ['event', 'These queued tasks will not start until you settle what they wait for:\n- task 1000 "예전 대기": it depends on task 255 (failed, run_1)', { kind: 'task' }]] as const;
  const stored = () => { const db = new DatabaseSync(join(f.home, 'hub', 'aoz.db'), { readOnly: true }); try { return db.prepare('SELECT role, body, meta FROM messages ORDER BY id LIMIT 3').all().map((m) => [m.role, m.body, JSON.parse(String(m.meta))]); } finally { db.close(); } };
  const start = async (job: string, more: object = {}) => (await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, ...more })).id as number;
  const task = async (id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
  const run = (op: string, params: object, expected = 200) => hub.api('POST', '/control', { op, params }, expected);
  await hub.stop();
  const db = new DatabaseSync(join(f.home, 'hub', 'aoz.db'));
  try { for (const [role, body, meta] of old) db.prepare('INSERT INTO messages(project_id,role,body,meta,state,created_at) VALUES (?,?,?,?,1,?)').run(pid, role, body, JSON.stringify(meta), Date.now()); } finally { db.close(); }
  await next(137);
  assert.equal(await start('plain'), 137);
  await eventually(async () => (await task(137)).status === 'done', '137 완료');
  await hub.api('PUT', '/task-queue', { paused: true }); // 번호를 옮기느라 다시 켜는 동안 끊길 실행이 없게 한다
  await next(255);
  assert.equal(await start('hold'), 255);
  await next(1000);
  assert.equal(await start('after', { dependsOn: [255] }), 1000);
  assert.equal(await start('after-two', { dependsOn: [255] }), 1001);
  await hub.api('PUT', '/task-queue', { paused: false });
  await eventually(async () => (await task(255)).status === 'running', '255 실행');

  await browser(f.home, hub.origin, async (b) => {
    const row = (id: number) => `.tasks li[data-row="${id}"]`, text = (selector: string) => b.js<string>(`${el(selector)}.textContent`);
    await b.open(`/p/${pid}/tasks`);
    for (const [id, shown] of [[137, '#89'], [255, '#FF'], [1000, '#3E8'], [1001, '#3E9']] as const) {
      await b.text(`${row(id)} .task-number`, shown);
      assert.equal(await text(`${row(id)} .task-number`), shown);
      assert.equal(await b.js(`${el(`${row(id)} a`)}.getAttribute('href')`), `/p/${pid}/tasks/${id}`);
    }
    await b.wait(`[...document.querySelectorAll('.event summary')].some((e) => e.textContent.includes('작업 #89 '))`, '대화의 작업 보고');
    assert.deepEqual(await b.js(`[...document.querySelectorAll('.did li')].slice(0, 3).map((e) => e.textContent)`), ['작업에 이어서 지시: #89', '지난 대화 읽기: 137', '작업 시작: repo: 예전 일 (#FF)']);
    await b.js(`document.querySelectorAll('.event').forEach((e) => { e.open = true; })`);
    await b.wait(`document.querySelector('.chat').innerText.includes('온 메시지: #FF "예전 일"') && document.querySelector('.chat').innerText.includes('이슈 #137')`, '예전 메시지는 보낸 작업만 바꿔 보인다');
    await b.wait(`document.querySelector('.chat').innerText.includes('#3E8 "예전 대기": it depends on #FF (failed')`, '예전 대기 알림');
    assert.ok(await b.js(`!/task (?:137|255|1000)|#255|#1000/.test(document.body.innerText)`), '10진수 번호가 남지 않는다');
    await b.click(`${row(1000)} a`);
    await b.text('.panel h2 .task-number', '#3E8');
    assert.equal(await b.js('location.pathname'), `/p/${pid}/tasks/1000`);
    await b.text(`.panel a[href="/p/${pid}/tasks/255"]`, '#FF');
    await b.text('.panel [data-row=worktree] .facts', '#FF');
    await b.text('.panel [aria-label="작업 대기열 정보"]', '선행 작업 완료 대기: #FF');
    await b.fill('.panel select[aria-label="대기열 이동 위치"]', 'after', 'change');
    await b.text('.panel select[aria-label="대기열 이동 기준 작업"]', '#3E9 after-two');
    await b.fill('.panel select[aria-label="대기열 이동 기준 작업"]', '1001', 'change');
    await b.button('.panel button', '대기열 이동');
    await eventually(async () => (await run('task queue', { project: pid })).map((q: any) => q.id).join() === '1001,1000', '화면에서 고른 작업의 뒤로 이동');
    await b.open(`/p/${pid}/tasks/137`);
    await b.text('.panel h2 .task-number', '#89');
  });

  assert.deepEqual(stored(), old.map((m) => [...m]), '기록은 다시 쓰지 않는다');
  const shown = await run('task show', { task: 137 });
  assert.deepEqual([shown.id, shown.displayId], [137, '#89']);
  const queue = await run('task queue', { project: pid });
  assert.deepEqual(queue.map((q: any) => [q.id, q.displayId, q.dependencies.map((d: any) => d.id)]), [[1001, '#3E9', [255]], [1000, '#3E8', [255]]]);
  assert.equal((await run('task move', { task: 1000, before: 1001 })).queuePosition, 1);
  await run('task show', { task: '#89' }, 404);
  await run('message send', { to: 'task 137', text: '참고' });
  await run('message send', { to: 'task #137', text: '예전 표기' });
  assert.equal((await hub.api('GET', '/tasks/137')).log.filter((l: any) => l.kind === 'host').length, 2, '메시지 대상의 번호는 전처럼 10진수다');
  f.release('hold');
  await eventually(async () => (await task(1001)).status === 'done' && (await task(1000)).status === 'done', '선행 작업 뒤 실행');
  const { messages } = await hub.api('GET', `/projects/${pid}`), report = messages.find((m: any) => m.meta.taskId === 1000);
  assert.match(report.body, /^task 1000 "after" \(repo\) success \(run run_\w+\) .*\(the person sees this task as #3E8/);
});
