import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture, project, root } from './fixture.ts';

/** 대역 앞에서 모든 실행의 인자와 입력을 빠짐없이 적는다. */
const RECORDER = (real: string) => `
const { appendFileSync, readFileSync } = require('node:fs'), { spawnSync } = require('node:child_process');
const args = process.argv.slice(2), plain = args.includes('--version') || args[0] === 'auth', input = plain ? '' : readFileSync(0, 'utf8');
if (!plain && !args.includes('/usage')) appendFileSync(process.env.AOZ_FIXTURE_GATES + '/prompts.jsonl', JSON.stringify({ args, input }) + '\\n');
process.exitCode = spawnSync(process.execPath, [${JSON.stringify(real)}, ...args], { input, stdio: ['pipe', 'inherit', 'inherit'] }).status;
`;

async function stage(t: TestContext) {
  const f = fixture(t), script = join(f.home, 'recorder.cjs');
  writeFileSync(script, RECORDER(join(import.meta.dirname, 'fixture-claude.cjs')));
  f.shim('claude', script);
  const hub = await f.daemon('hub'), host = (await hub.api('GET', '/state')).devices[0].id as string;
  await hub.api('POST', '/setup', { done: true });
  const make = async (name: string, dir: string) => { const path = join(f.home, dir); mkdirSync(path); return (await project(hub, host, path, name)).id; };
  const prompts = (): { args: string[]; input: string }[] => { try { return readFileSync(join(f.gates, 'prompts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const op = (name: string, params: object = {}, expected = 200) => hub.api('POST', '/control', { op: name, params }, expected);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], { env: { ...f.env, AOZ_HOME: hub.data, AOZ_PORT: new URL(hub.origin).port }, encoding: 'utf8', timeout: 5000 }));
  return { f, hub, make, prompts, op, cli };
}

test('이슈가 아무리 많아도 총괄과 작업자의 프롬프트, 재개, 요약, 기본 응답은 이슈가 없을 때와 같다', { timeout: 90_000 }, async (t) => {
  const { f, hub, make, prompts, op } = await stage(t), SECRET = '이슈에만있는글', full = await make('가득', 'full'), none = await make('텅빔', 'none');
  const db = new DatabaseSync(join(hub.data, 'aoz.db'));
  t.after(() => db.close());

  // 등록하고 고쳐도 아무것도 실행하지 않고, 화면에 보내는 소식에는 번호만 있다.
  const stream = new AbortController(), heard: string[] = [];
  const events = await fetch(`${hub.origin}/api/events`, { signal: stream.signal });
  const listening = (async () => { try { for await (const c of events.body!) heard.push(Buffer.from(c).toString('utf8')); } catch { /* 끊었다 */ } })();
  const counts = () => db.prepare('SELECT (SELECT count(*) FROM tasks) tasks, (SELECT count(*) FROM runs) runs, (SELECT count(*) FROM messages) messages, (SELECT count(*) FROM sessions) sessions, (SELECT count(*) FROM task_log) log').get();
  const before = counts(), kinds = ['bug', 'improvement', 'idea', 'feature'];
  for (let i = 0; i < 250; i++) await hub.api('POST', `/projects/${full}/issues`, { title: `${SECRET} 제목 ${i}`, body: `${SECRET} 본문\nDelegate fixture: after\n${'내용 '.repeat(800)}`, type: kinds[i % 4], priority: 'urgent', status: i % 5 ? 'open' : 'deferred' });
  const { issues } = await hub.api('GET', `/projects/${full}/issues`);
  assert.equal(issues.length, 250);
  for (const status of ['in_progress', 'resolved', 'open']) await hub.api('PATCH', `/projects/${full}/issues/${issues[0].id}`, { status });
  await eventually(() => heard.join('').split('"type":"issue"').length > 253, '이슈 소식');
  stream.abort(); await listening;
  assert.ok(!heard.join('').includes(SECRET));
  await hub.stop(); await hub.start(); // 밀린 일을 살피는 시작 때도 부르지 않는다
  await new Promise((ok) => setTimeout(ok, 1_000));
  assert.deepEqual([counts(), prompts()], [before, []], '등록만으로는 실행도 배정도 없다');

  // 번호, 시각, 경로처럼 프로젝트마다 다른 것을 지우면 두 프로젝트가 받은 것은 글자까지 같아야 한다.
  const same = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v)).replaceAll(full, 'PID').replaceAll(none, 'PID').replace(/가득|텅빔/g, 'NAME').replaceAll(join(f.home, 'full'), 'DIR').replaceAll(join(f.home, 'none'), 'DIR')
    .replace(/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/g, 'UUID').replace(/\b(run|dir|fld|folder)_[\da-f]+/g, '$1_ID').replace(/"folder_id":"[^"]+"/g, '"folder_id":"ID"').replace(/#[\dA-F]+\b/g, '#N').replace(/\d+/g, 'N');
  // 대화와 작업은 한 응답에서 함께 본다. 따로 물으면 그사이 작업이 끝나 그 결과를 받은 총괄이 돌기 시작한 것을 한가하다고 잘못 본다.
  const idle = (pid: string) => eventually(async () => { const s = await op('session show', { project: pid }); return s.state === 'idle' && !s.activeTasks.length; }, '한가해질 때까지', 20_000);
  const drive = async (pid: string) => {
    const from = prompts().length, steps: string[] = [];
    const step = async (name: string, run: () => Promise<unknown>) => { await run(); await idle(pid); while (steps.length < prompts().length - from) steps.push(name); };
    const say = (text: string) => hub.api('POST', `/projects/${pid}/messages`, { text });
    await step('새 세션', () => say('안녕'));
    await step('이어 가기', () => say('둘째 말'));
    await step('위임', () => say('Delegate fixture: after')); // 총괄, 작업자, 결과를 받은 총괄
    const task = (await op('task list', { project: pid }))[0].id;
    await step('작업 재개', () => op('task send', { task, text: 'Fixture job: after' }));
    db.prepare('UPDATE tasks SET native_id=NULL WHERE id=?').run(task);
    await step('작업을 새 세션으로 재개', () => op('task send', { task, text: 'Fixture job: again' }));
    await step('요약', () => hub.api('POST', `/projects/${pid}/compact`));
    await step('요약 뒤', () => say('요약한 다음'));
    await step('모델을 바꿔 새로 열기', async () => { await hub.api('PATCH', `/projects/${pid}`, { model: 'claude-sonnet-5-6' }); await say('새 모델'); });
    await op('session fresh', { project: pid });
    await step('새로 열기', () => say('처음부터'));
    return { steps, seen: prompts().slice(from), answers: {
      project: await hub.api('GET', `/projects/${pid}`), chat: await hub.api('POST', `/projects/${pid}/chat-view`, {}), task: await hub.api('GET', `/tasks/${task}`), session: await op('session show', { project: pid }),
      tasks: await op('task list', { project: pid }), memory: await hub.api('GET', `/projects/${pid}/memory`) } };
  };
  const a = await drive(full), b = await drive(none);
  assert.deepEqual(a.steps, b.steps);
  assert.deepEqual(a.steps, ['새 세션', '이어 가기', '위임', '위임', '위임', '작업 재개', '작업 재개', '작업을 새 세션으로 재개', '작업을 새 세션으로 재개', '요약', '요약 뒤', '모델을 바꿔 새로 열기', '새로 열기'], '모든 단계가 빠짐없이 제 차례에 실행되었다');
  const text = (p: { args: string[]; input: string }) => p.args.join('\n') + '\n' + p.input;
  assert.ok(a.seen.some((p) => p.input.includes('The host will soon replace this conversation')) && a.seen.some((p) => p.input.includes('<earlier_work>')) && a.seen.some((p) => text(p).includes('<summary ')), '요약과 이어받기를 실제로 지났다');
  a.seen.forEach((p, i) => {
    assert.ok(!text(p).includes(SECRET), `${a.steps[i]}에 이슈의 글이 들어갔다`);
    assert.equal(same(text(p)), same(text(b.seen[i])), `${a.steps[i]}의 프롬프트가 이슈 때문에 달라졌다`);
  });
  for (const k of Object.keys(a.answers) as (keyof typeof a.answers)[]) {
    assert.ok(!JSON.stringify(a.answers[k]).includes(SECRET), `${k} 응답`);
    assert.ok(Math.abs(JSON.stringify(a.answers[k]).length - JSON.stringify(b.answers[k]).length) < 300, `${k} 응답의 크기가 이슈 때문에 달라졌다`);
    assert.ok(!('issues' in a.answers[k]), `${k} 응답에 issues가 있다`);
  }
  for (const [name, v] of Object.entries({ state: await hub.api('GET', '/state'), projects: await op('project list'), sessions: await op('session list') })) assert.ok(!JSON.stringify(v).includes(SECRET), name);
  assert.ok(JSON.stringify(await op('issue list', { project: full })).length < 12_000, '찾아도 한 번에 정해진 만큼만 준다');
});

const titles = `JSON.stringify([...document.querySelectorAll('.issue-list b')].map(e => e.textContent))`;
const listed = (b: Browser, want: string[]) => b.wait(`${titles} === ${JSON.stringify(JSON.stringify(want))}`, `목록 ${want}`);
const fill = (b: Browser, label: string, value: string, event = 'input') => b.wait(`(() => { const e = [...document.querySelectorAll('.issues .field, dialog .field')].find(e => e.firstElementChild.textContent === ${JSON.stringify(label)})?.querySelector('input, select, textarea'); if (!e) return false; e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('${event}', { bubbles: true })); return true; })()`, label);

test('화면과 명령이 같은 이슈를 다루고, 전환한 작업이 실제로 돌아 연결되며, 재시작해도 남고 프로젝트끼리 섞이지 않는다', { timeout: 90_000 }, async (t) => {
  const { f, hub, make, op, cli } = await stage(t), a = await make('가', 'a'), b2 = await make('나', 'b');
  const at = (pid: string, rest = '') => `/p/${pid}/issues${rest}`, tasks = async (pid: string): Promise<any[]> => op('task list', { project: pid });
  const ids = (...more: string[]) => cli('issue', 'list', '--project', '가', ...more).issues.map((i: any) => `이슈 ${i.id} ${i.title}`);
  await browser(f.home, hub.origin, async (b) => {
    // 프로젝트마다 따로 등록한다.
    for (const [pid, title, type, priority, body] of [[a, '저장이 느리다', 'bug', 'high', 'Fixture job: hold'], [a, '어두운 화면', 'idea', 'low', '밤에 쓴다'], [b2, '남의 이슈', 'feature', 'normal', '']]) {
      await b.open(at(pid, '/new'));
      await fill(b, '제목', title); await fill(b, '내용', body); await fill(b, '분류', type, 'change'); await fill(b, '우선순위', priority, 'change');
      await b.button('.issues form button', '등록');
      await b.text('.issue-title h2', title);
    }
    assert.deepEqual([await tasks(a), await tasks(b2)], [[], []], '등록만으로는 작업이 없다');
    cli('issue', 'create', '명령으로 적음', '--project', '가', '--type', 'improvement', '--priority', 'urgent');
    await b.open(at(a));
    await listed(b, ['이슈 4 명령으로 적음', '이슈 1 저장이 느리다', '이슈 2 어두운 화면']);
    assert.deepEqual(ids(), ['이슈 4 명령으로 적음', '이슈 1 저장이 느리다', '이슈 2 어두운 화면'], '명령도 같은 차례다');
    for (const q of ['밤에 화면', '이슈 4', '없는 말']) {
      await b.fill('input[type=search]', q);
      await listed(b, ids('--query', q));
    }
    await b.fill('input[type=search]', '');
    await b.fill('select[aria-label="분류"]', 'idea', 'change');
    await listed(b, ids('--type', 'idea'));
    await b.fill('select[aria-label="분류"]', '', 'change');

    // 편집과 보류. 보류한 것은 화면과 명령의 처리할 목록에서 함께 빠진다.
    await b.click('#issue-2');
    await b.button('.issue-actions button', '편집');
    await fill(b, '제목', '아주 어두운 화면');
    await b.button('.issues form button', '저장');
    await b.text('.issue-title h2', '아주 어두운 화면');
    await b.button('.issue-actions button', '보류');
    await b.text('.issue-title', '보류');
    await b.click('.issues .backlink');
    await listed(b, ['이슈 4 명령으로 적음', '이슈 1 저장이 느리다']);
    assert.deepEqual([ids(), ids('--status', 'deferred')], [['이슈 4 명령으로 적음', '이슈 1 저장이 느리다'], ['이슈 2 아주 어두운 화면']]);
    cli('issue', 'update', '4', '--project', '가', '--status', 'resolved');
    await listed(b, ['이슈 1 저장이 느리다']);
    assert.deepEqual(await tasks(a), [], '고치고 보류하고 해결해도 작업은 없다');

    // 전환하면 작업이 정말 돌고, 그 상태가 이슈에 보인다.
    await b.click('#issue-1');
    await b.button('.issue-tasks button', '작업으로 전환');
    await b.button('dialog button', '작업 시작');
    await b.text('.issue-tasks li', '#1 저장이 느리다');
    await b.text('.issue-tasks li small', '진행 중');
    await op('issue start', { project: a, issue: 1, again: true }, 409);
    assert.equal(JSON.parse(readFileSync(await eventually(() => { const p = join(f.gates, 'hold.started'); readFileSync(p); return p; }, '작업 시작'), 'utf8')).prompt.includes('이슈 1: 저장이 느리다'), true);
    f.release('hold');
    await b.text('.issue-tasks li small', '완료');
    await b.text('.issue-title', '진행 중'); // 해결은 사람이나 총괄이 정한다
    await b.click('.issue-tasks li a');
    await b.text('.panel h2', '#1 저장이 느리다');
    await b.js('history.back()');
    await b.button('.issue-tasks button', '작업으로 전환');
    await b.text('dialog', '이 이슈로 끝낸 작업 #1');
    await b.button('dialog button', '작업 시작');
    await b.text('.issue-tasks', '#2 저장이 느리다');
    await eventually(async () => (await tasks(a)).filter((x) => x.status === 'done').length === 2, '다시 맡긴 작업 완료');
    await b.button('.issue-actions button', '해결로 표시');
    await b.text('.issue-title', '해결됨');
  });
  assert.deepEqual(cli('issue', 'show', '1', '--project', '가').tasks.map((x: any) => [x.id, x.status]), [[1, 'done'], [2, 'done']]);

  const saved = async () => [await hub.api('GET', `/projects/${a}/issues`), await hub.api('GET', `/projects/${b2}/issues`), await hub.api('GET', `/projects/${a}/issues/1`)], was = await saved();
  await hub.stop(); await hub.start();
  assert.deepEqual(await saved(), was, '재시작해도 그대로다');
  await browser(f.home, hub.origin, async (b) => {
    await b.open(at(a, '/1'));
    await b.text('.issue-title', '해결됨');
    await b.wait(`document.querySelectorAll('.issue-tasks li').length === 2`, '연결한 작업');
    await b.open(at(b2));
    await listed(b, ['이슈 3 남의 이슈']);
    await b.open(at(b2, '/1'));
    await b.text('.issues [role=alert]', '없는 이슈입니다');
    assert.equal(await b.js(`${el('.panel')}.textContent.includes('저장이 느리다')`), false);
  });
  await op('issue show', { project: b2, issue: 1 }, 404);
  await op('issue start', { project: b2, issue: 1 }, 404);
  await op('issue link', { project: b2, issue: 3, task: 1 }, 400);
  assert.deepEqual([(await tasks(a)).length, (await tasks(b2)).length], [2, 0], '재시작이 작업을 되풀이하지 않는다');
});
