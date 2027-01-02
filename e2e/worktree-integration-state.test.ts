import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { taskNumber } from '../web/task-number.js';
import { Store } from '../src/hub/store.ts';
import { TaskGoals } from '../src/hub/task-goals.ts';
import { browser, el } from './browser.ts';
import { eventually } from './fixture.ts';
import { bench, HEAD, REPO } from './fixture-worktree.ts';

// 통합 승인 대기, 자동 통합 대기, 통합 중은 정상 진행이고 충돌과 실패만 손댈 일이다. 그 구분이 API, CLI, 총괄의 소식, 알림, 화면에서 같은지 본다.

const quiet = () => sleep(400);
type Bench = Awaited<ReturnType<typeof bench>>;
const control = (b: Bench, op: string, params: object, expected?: number) => b.hub.api('POST', '/control', { op, params }, expected);
/** 지금까지를 읽은 브라우저에게 새로 보이는 작업 결과 */
const reader = async (b: Bench) => {
  const { m, t } = await b.hub.api('POST', '/unread', {});
  return async () => ((await b.hub.api('POST', '/unread', { base: { m, t, r: [], s: {} } })).projects[b.pid]?.tasks ?? []).map((x: any) => [x.id, x.kind]);
};
const view = ({ status, goal, worktree: w }: any) => [status, goal.outcome, w.phase, w.canIntegrate];

test('0.11.0까지 저장한 기록도 고치지 않고 정상 대기와 실제 문제로 가른다', () => {
  const store = new Store(':memory:'), goals = new TaskGoals(store), now = Date.now();
  const spec = { key: 'wt-1', repo: REPO, paths: [] }, result = { key: 'wt-1', repo: REPO, status: 'ready', head: HEAD('a') }, approval = { head: HEAD('a'), actor: 'browser', at: now, order: 1, from: 'ready' };
  const add = (status: string, outcome: string | undefined, record?: object) => {
    const id = store.insert('tasks', { project_id: 'p', device_id: 'd', folder_id: 'f', label: 'repo', title: 't', backend: 'claude', status, created_at: now, updated_at: now });
    for (const [kind, body] of [['goal', outcome && { outcome, reason: '저장한 까닭' }], ['worktree', record && { requested: true, paths: [], dependsOn: [], spec, result, ...record }]] as const)
      if (body) store.insert('task_log', { task_id: id, kind, body: JSON.stringify(body), created_at: now });
    const t = store.task(id)!;
    return [goals.phase(t), goals.status(t), goals.goal(t)?.outcome];
  };
  const normal = (phase: string) => [phase, 'integration', 'integration'];
  assert.deepEqual(add('blocked', 'integration', { status: 'ready' }), normal('approval'));
  assert.deepEqual(add('blocked', 'integration', { status: 'waiting', approval }), normal('queued'));
  assert.deepEqual(add('blocked', 'integration', { status: 'integrating', approval }), normal('integrating'));
  assert.deepEqual(add('failed', 'failed', { status: 'waiting', approval }), normal('queued'), '실패를 보고했어도 총괄이 승인했으면 정상 진행이다');
  assert.deepEqual(add('blocked', 'review', { status: 'waiting', approval: { ...approval, from: 'conflict' }, retryIntegration: true }), normal('queued'), '충돌을 풀고 다시 승인함');
  for (const record of [{ status: 'conflict', retryIntegration: true }, { status: 'failed', retryIntegration: true }, { status: 'dirty' }, { status: 'integrating' }])
    assert.deepEqual(add('blocked', 'integration', record), ['attention', 'blocked', 'review'], JSON.stringify(record));
  assert.deepEqual(add('done', 'success', { status: 'integrated' }), ['integrated', 'done', 'success']);
  // 통합과 관계없는 끝은 전과 같다.
  assert.deepEqual(add('blocked', 'partial', { status: 'ready' }), [undefined, 'blocked', 'partial'], '커밋이 있어도 부분 완료는 총괄이 정한다');
  assert.deepEqual(add('blocked', 'review', { status: 'dirty' }), [undefined, 'blocked', 'review']);
  assert.deepEqual(add('failed', 'failed', { status: 'failed' }), [undefined, 'failed', 'failed']);
  assert.deepEqual(add('stopped', 'stopped', { status: 'stopped' }), [undefined, 'stopped', 'stopped']);
  assert.deepEqual(add('queued', 'integration', { status: 'waiting' }), [undefined, 'queued', undefined]);
  assert.deepEqual(add('blocked', 'review'), [undefined, 'blocked', 'review']);
  store.close();
});

test('정상 통합 대기는 승인부터 자동 완료까지 막힘이나 확인 필요로 나오지 않고, 통합한 뒤에만 의존 작업을 시작한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), fresh = await reader(b), one = await b.ready('one', HEAD('a'));
  assert.deepEqual(view(await b.show(one)), ['integration', 'integration', 'approval', true]);
  const after = await b.tree('after', 'after', { dependsOn: [one] });
  assert.equal((await b.until(after, (x) => x.queueWait, '선행 작업 대기')).queueWait, `선행 작업 완료 대기: ${taskNumber(one)} (통합 승인 대기)`);
  const lead = await eventually(() => { const { prompt } = JSON.parse(readFileSync(join(b.f.gates, 'lead.started'), 'utf8')); return prompt.includes(`task ${one} `) && prompt as string; }, '총괄에게 간 소식');
  assert.match(lead, /normal next step, not a problem/);
  assert.match(lead, new RegExp(`- task ${one} \\[ready to integrate\\]`));

  const nudge = await eventually(async () => (await b.hub.api('GET', `/projects/${b.pid}/messages`)).find((m: any) => m.body.startsWith('Nothing is wrong.')), '승인을 기다리는 의존 작업 알림');
  assert.deepEqual([nudge.meta.status, nudge.body.includes(`task ${after} `)], ['integration', true]);
  const main = await b.add('main'); await b.running(main);
  const approved = await control(b, 'task integrate', { task: one });
  assert.deepEqual([...view(approved), approved.worktree.integration.head], ['integration', 'integration', 'queued', false, HEAD('a')]);
  assert.match(approved.goal.reason, /완료 대기.*저절로 통합합니다/);
  assert.deepEqual((await control(b, 'task list', {})).filter((x: any) => x.id === one).map((x: any) => x.status), ['integration']);

  await b.hub.stop(); await b.hub.start();
  const kept = await b.show(one);
  assert.deepEqual([...view(kept), kept.worktree.integration.head], ['integration', 'integration', 'queued', false, HEAD('a')], '다시 켜도 승인한 커밋을 기억한다');
  await b.connect();
  await control(b, 'task integrate', { task: one });
  const waited = control(b, 'task show', { task: one, wait: true, timeout: 30 });
  let reply = () => {};
  b.onMerge((p, n) => { reply = () => b.reply(n, { value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }); return null; });
  await b.end(main);
  await b.until(one, (x) => x.worktree.phase === 'integrating', '통합 시작');
  assert.deepEqual(view(await b.show(one)), ['integration', 'integration', 'integrating', false]);
  assert.equal((await b.approve(one, HEAD('a'))).worktree.phase, 'integrating', '통합하는 중에 다시 승인해도 오류가 아니다');
  assert.match((await b.show(after)).queueWait, /\(통합 중\)/);
  await quiet();
  assert.deepEqual([b.runs(after), b.merges.length], [0, 1], '통합하기 전에는 시작하지 않는다');
  assert.deepEqual((await fresh()).filter(([id]: [number]) => id === one), [], '정상 대기는 새 결과가 아니다');
  reply();
  const done = await waited;
  assert.deepEqual([...view(done), done.done, done.ok], ['done', 'success', 'integrated', false, true, true], '기다리던 명령도 통합이 끝나야 돌아온다');
  await b.running(after, '통합 뒤의 의존 작업');
  assert.deepEqual((await fresh()).filter(([id]: [number]) => id === one), [[one, 'task-done']]);
  const told = (await b.told() as string[]).filter((m) => m.includes(`task ${one} `));
  assert.equal(told.filter((m) => m.includes('needs your decision') || m.includes('will not start until you settle') || m.includes('not integrated') || m.includes('blocked')).length, 0, told.join('\n---\n'));
  assert.equal(told.filter((m) => m.includes(') integrated (')).length, 1);
});

test('실제 충돌과 실패만 손댈 일로 알리고, 원인을 풀어 다시 승인하면 정상 대기로 돌아가 완료된다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), one = await b.ready('one', HEAD('a')), fresh = await reader(b), mine = async () => (await fresh()).filter(([id]: [number]) => id === one);
  const after = await b.tree('after', 'after', { dependsOn: [one] }), main = await b.add('main');
  await b.running(main);
  await b.approve(one);
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'conflict', reason: 'overlapping paths' } }));
  await b.end(main);
  const clash = await b.until(one, (x) => x.worktree.phase === 'attention', '충돌');
  assert.deepEqual([...view(clash), clash.worktree.status], ['blocked', 'review', 'attention', true, 'conflict']);
  assert.match(clash.goal.reason, /통합하지 못했습니다: overlapping paths/);
  assert.match((await b.show(after)).queueWait, /\(통합 조치 필요\)/);
  await eventually(async () => (await b.told() as string[]).some((m) => m.includes('needs your decision: overlapping paths')), '총괄에게 알림');
  await quiet();
  assert.deepEqual([b.merges.length, b.runs(after)], [1, 0], '저절로 되풀이하지도, 의존 작업을 시작하지도 않는다');
  assert.deepEqual(await mine(), [[one, 'task-review']]);

  // 다시 승인해 기다리는 동안은 앞선 충돌을 지금의 상태로 보이지 않는다.
  const again = await b.add('again'); await b.running(again);
  const back = await b.approve(one);
  assert.deepEqual(view(back), ['integration', 'integration', 'queued', false]);
  assert.doesNotMatch(back.goal.reason, /overlapping/);
  assert.deepEqual(await mine(), [], '풀고 있는 문제는 확인할 것이 아니다');
  await control(b, 'task integrate', { task: one, cancel: true });
  assert.deepEqual(view(await b.show(one)), ['blocked', 'review', 'attention', true], '승인을 거두면 충돌한 상태 그대로다');
  await b.approve(one);
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }));
  await b.end(again);
  await b.until(one, (x) => x.status === 'done' && x.worktree.phase === 'integrated', '다시 승인한 통합');
  await b.running(after, '통합 뒤의 의존 작업');
  await b.end(after); // 저장소를 비워야 승인하자마자 통합한다

  // 바로 시작한 통합의 실패와, 기기가 결과를 정하지 못한 통합도 숨기지 않는다.
  for (const [title, answer, status] of [['denied', { error: '읽기 전용 폴더', status: 403 }, 'failed'], ['dirty', { status: 'dirty', reason: 'uncommitted' }, 'dirty'], ['unknown', { status: 'interrupted', reason: 'manual recovery' }, 'integrating']] as const) {
    const id = await b.ready(title, HEAD('b'));
    b.onMerge((p) => 'error' in answer ? answer : { value: { key: p.worktree.key, repo: REPO, ...answer } });
    await b.hub.request('POST', `/tasks/${id}/integrate`, {});
    const x = await b.show(id);
    assert.deepEqual([x.status, x.goal.outcome, x.worktree.phase, x.worktree.status], ['blocked', 'review', 'attention', status], title);
    assert.ok((await fresh()).some(([n, kind]: [number, string]) => n === id && kind === 'task-review'), title);
    if (title === 'unknown') { b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } })); await b.approve(id); assert.equal((await b.show(id)).status, 'done'); }
  }
});

test('부분 완료한 작업의 커밋은 총괄이 정할 일로 두고, 승인하면 정상 통합으로 진행한다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), part = await b.tree('part'); await b.running(part);
  assert.deepEqual(view(await b.end(part, HEAD('a'), 'partial')), ['blocked', 'partial', undefined, true]);
  const bad = await b.tree('bad'); await b.running(bad);
  assert.deepEqual(view(await b.end(bad, HEAD('b'), 'failed')), ['failed', 'failed', undefined, true]);
  const main = await b.add('main'); await b.running(main);
  for (const id of [part, bad]) assert.deepEqual(view(await b.approve(id)), ['integration', 'integration', 'queued', false]);
  await control(b, 'task integrate', { task: bad, cancel: true });
  assert.deepEqual(view(await b.show(bad)), ['failed', 'failed', undefined, true], '승인을 거두면 보고한 결과 그대로다');
  await b.approve(bad);
  await b.end(main);
  for (const id of [part, bad]) await b.until(id, (x) => x.status === 'done', '자동 통합');
});

test('저장한 기록으로 다시 켜면 기다리던 승인은 저절로 끝나고, 예전에 통합 대기로 적힌 충돌과 승인한 뒤 바뀐 커밋은 드러난다', { timeout: 60_000 }, async (t) => {
  const b = await bench(t), fresh = await reader(b), one = await b.ready('one', HEAD('a')), two = await b.ready('two', HEAD('b')), three = await b.ready('three', HEAD('c')), main = await b.add('main');
  await b.running(main);
  for (const id of [one, three]) await b.approve(id);
  await b.hub.stop();
  const db = new DatabaseSync(join(b.hub.data, 'aoz.db'));
  assert.deepEqual(db.prepare('SELECT status FROM tasks WHERE id IN (?,?)').all(one, two).map((r: any) => r.status), ['blocked', 'blocked'], '이전 데몬도 읽는 상태로 저장한다');
    const edit = (id: number, change: (r: any) => object) => {
    const row = db.prepare(`SELECT id,body FROM task_log WHERE task_id=? AND kind='worktree' ORDER BY id DESC LIMIT 1`).get(id) as { id: number; body: string };
    db.prepare('UPDATE task_log SET body=? WHERE id=?').run(JSON.stringify(change(JSON.parse(row.body))), row.id);
  };
  edit(two, (r) => ({ ...r, status: 'conflict', reason: 'overlapping paths', retryIntegration: true }));
  edit(three, (r) => ({ ...r, result: { ...r.result, head: HEAD('d') } }));
  db.close();
  await b.hub.start();
  const clash = await b.show(two);
  assert.deepEqual([...view(clash), clash.goal.reason], ['blocked', 'review', 'attention', true, 'overlapping paths']);
  const moved = await b.until(three, (x) => !x.worktree.integration, '바뀐 커밋의 승인을 거둠');
  assert.deepEqual([moved.status, moved.goal.outcome, moved.worktree.canIntegrate], ['blocked', 'review', true]);
  assert.match(moved.goal.reason, /승인한 뒤 작업이나 커밋이 바뀌어/);
  assert.deepEqual((await fresh()).sort(), [[two, 'task-review'], [three, 'task-review']]);
  await eventually(async () => (await b.told() as string[]).some((m) => m.startsWith(`task ${three} `) && m.includes('needs your decision')), '총괄에게 알림');
  await b.connect();
  await b.end(main);
  const done = await b.until(one, (x) => x.status === 'done', '이어진 자동 통합');
  assert.deepEqual([done.worktree.phase, b.merges.map((m) => m.head)], ['integrated', [HEAD('a')]]);
});

test('화면의 목록, 상세, 이슈, 대화는 정상 대기를 실패와 다른 이름과 색으로 보이고 실제 충돌만 붉게 보인다', { timeout: 90_000 }, async (t) => {
  const b = await bench(t), ids: Record<string, number> = {};
  for (const [i, name] of ['approval', 'queued', 'attention'].entries()) ids[name] = await b.ready(name, HEAD('abc'[i]));
  b.onMerge((p) => ({ value: { key: p.worktree.key, repo: REPO, status: 'conflict', reason: 'overlapping paths' } }));
  await b.approve(ids.attention);
  const after = await b.tree('after', 'after', { dependsOn: [ids.approval] });
  const issue = (await b.hub.api('POST', `/projects/${b.pid}/issues`, { title: '통합 이슈' })).id;
  for (const id of [ids.queued, ids.attention]) await b.hub.api('PUT', `/projects/${b.pid}/issues/${issue}/tasks/${id}`);
  const main = await b.add('main'); await b.running(main);
  await b.approve(ids.queued);
  const shots = process.env.AOZ_TEST_SHOTS;
  await browser(b.f.home, b.hub.origin, async (page) => {
    const shot = async (name: string) => { if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from((await page.send('Page.captureScreenshot')).data, 'base64')); };
    const row = (id: number) => `.tasks li[data-row="${id}"]`, section = '[data-row="worktree"]', color = (css: string) => page.js<string>(`(() => { const e = document.createElement('i'); e.style.color = ${JSON.stringify(css)}; document.body.append(e); const c = getComputedStyle(e).color; e.remove(); return c; })()`);
    /** 점의 모양과, 채운 색이나 테두리 색 */
    const dot = async (at: string) => page.js<[string, boolean]>(`(() => { const e = ${el(`${at} .dot`)}, c = getComputedStyle(e); return [e.className, (c.backgroundColor + c.boxShadow).includes(${JSON.stringify(await color('var(--bad)'))})]; })()`);
    await page.open(`/p/${b.pid}/tasks`);
    await page.text(row(ids.approval), '통합 승인 대기');
    await page.text(row(ids.queued), '승인됨, 자동 통합 대기');
    await page.text(row(ids.attention), '통합 충돌');
    await page.text(row(ids.attention), 'overlapping paths');
    await page.text(row(after), `${taskNumber(ids.approval)} (통합 승인 대기)`);
    for (const scheme of ['light', 'dark']) {
      await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      assert.deepEqual([await dot(row(ids.approval)), await dot(row(ids.queued)), await dot(row(ids.attention))], [['dot integration', false], ['dot integration', false], ['dot blocked', true]], scheme);
      for (const width of [1440, 390]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
        await page.wait('document.documentElement.scrollWidth <= innerWidth', `${width}px에서 넘치지 않음`);
        await shot(`list-${scheme}-${width}`);
      }
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    }
    assert.equal(await page.js(`['확인 필요', '막힘', '실패'].some((x) => ${el(row(ids.queued))}.textContent.includes(x))`), false);

    // 대화에 온 보고도 통합할 차례일 뿐이면 붉지 않다.
    const event = (id: number) => `.event:has(a[href$="/tasks/${id}"])`;
    await page.text(`${event(ids.approval)} summary`, '통합 대기');
    assert.deepEqual(await dot(`${event(ids.approval)} summary`), ['dot integration', false]);

    assert.equal(await page.js(`document.querySelectorAll('.event .dot.blocked').length`), 0, '승인만 기다리는 의존 작업을 확인 필요로 보이지 않는다');

    await page.click(`${row(ids.attention)} a`);
    await page.text(`${section} h3`, '통합 충돌');
    assert.equal(await page.js(`${el(`${section} .bad-text`)}.textContent`), 'overlapping paths');
    await page.button(`${section} button`, '다시 통합');
    await shot('detail-attention');
    await page.click('.panel .backlink');
    await page.click(`${row(ids.queued)} a`);
    await page.text(`${section} h3`, '승인됨, 자동 통합 대기');
    assert.equal(await page.js(`!!${el(`${section} .bad-text`)}`), false);
    assert.deepEqual(await page.js(`[...document.querySelectorAll('${section} button')].map((x) => x.textContent)`), ['통합 승인 거두기'], '다시 승인하게 하지 않는다');
    await shot('detail-queued');

    await page.open(`/p/${b.pid}/issues/${issue}`);
    await page.text('.issue-tasks', '승인됨, 자동 통합 대기');
    await page.text('.issue-tasks', '통합 충돌');
    await shot('issue');

    await page.open(`/p/${b.pid}/tasks/${ids.queued}`);
    await page.text(`${section} h3`, '승인됨, 자동 통합 대기');
    let reply = () => {};
    b.onMerge((p, n) => { reply = () => b.reply(n, { value: { key: p.worktree.key, repo: REPO, status: 'integrated', head: HEAD('f') } }); return null; });
    await b.end(main);
    await page.text(`${section} h3`, '통합 중');
    assert.deepEqual(await dot('.panel .task-meta'), ['dot integrating', false]);
    reply();
    await page.text(`${section} h3`, '통합됨');
    assert.deepEqual(await dot('.panel .task-meta'), ['dot done', false]);
  });
});
