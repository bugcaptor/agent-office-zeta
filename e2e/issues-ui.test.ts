import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { fixture, project } from './fixture.ts';

const timeout = 60_000;
interface Issue { id: number; projectId: string; title: string; body: string; type: string; priority: string; status: string; taskIds: number[]; createdAt: number; updatedAt: number }

/** 모두 진짜 허브의 것이다. 앞에 둔 중계는 요청을 적고, 고른 요청만 실패시키거나 답을 잃게 한다. 대기열을 멈춰 두어 등록한 작업은 실행되지 않는다. */
async function stage(t: TestContext) {
  const f = fixture(t), hub = await f.daemon('hub'), repo = join(f.home, 'repo'), host = (await hub.api('GET', '/state')).devices[0].id;
  mkdirSync(repo);
  await hub.api('POST', '/setup', { done: true });
  await hub.api('PUT', '/task-queue', { paused: true });
  const { id: pid, folder } = await project(hub, host, repo, '이슈 시험'), { id: bare } = await hub.api('POST', '/projects', { name: '폴더 없는 프로젝트' });
  const db = new DatabaseSync(join(hub.data, 'aoz.db'));
  db.exec(`INSERT INTO sqlite_sequence(name, seq) VALUES('issues', 9)`);
  const calls: { method: string; path: string; body: any }[] = [], fail = { match: '', error: '', lost: false };
  const insert = (table: string, row: Record<string, string | number>) => Number(db.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
  /** 시각과 번호까지 정해 바로 적는다. */
  const add = ({ taskIds = [], projectId = pid, updatedAt = Date.now(), ...more }: Partial<Issue> = {}) => {
    const id = insert('issues', { title: '제목', body: '', type: 'bug', priority: 'normal', status: 'open', ...more, project_id: projectId, created_at: updatedAt, updated_at: updatedAt });
    for (const task_id of taskIds) insert('issue_tasks', { issue_id: id, task_id });
    return id;
  };
  const oldTask = (id: number) => insert('tasks', { id, project_id: pid, device_id: host, folder_id: folder, label: 'repo', title: `지난 작업 ${id}`, backend: 'claude', status: 'done', created_at: 1, updated_at: 1 });
  const to = new URL(hub.origin);
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, hub.origin).pathname, failed = fail.match === `${req.method} ${path}`, chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), watched = /^\/api\/projects\/[^/]+\/(?:issues|tasks)/.test(path);
    if (watched) calls.push({ method: req.method!, path, body: body.length ? JSON.parse(String(body)) : undefined });
    if (failed && !fail.lost) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: fail.error })); return; }
    const headers = { ...req.headers, host: to.host, ...(req.headers.origin && { origin: hub.origin }) };
    request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers }, (r) => {
      if (failed) { r.resume(); r.on('end', () => res.destroy()); return; }
      res.writeHead(r.statusCode!, r.headers); r.pipe(res);
    }).on('error', () => res.destroy()).end(body);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { db.close(); server.close(); server.closeAllConnections(); });
  const tasks = async () => (await hub.api('GET', `/projects/${pid}`)).tasks as { id: number; title: string; label: string; status: string }[];
  return { hub, pid, bare, add, oldTask, calls, fail, tasks, read: (id: number): Promise<Issue> => hub.api('GET', `/projects/${pid}/issues/${id}`), set: (id: number, body: object) => hub.api('PATCH', `/projects/${pid}/issues/${id}`, body),
    writes: () => calls.filter((c) => c.method !== 'GET'), at: (id?: number) => `/p/${pid}/issues${id === undefined ? '' : `/${id}`}`,
    open: (run: (b: Browser) => Promise<void>) => browser(f.home, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, run) };
}

const titles = (b: Browser) => b.js<string[]>(`[...document.querySelectorAll('.issue-list b')].map(e => e.textContent)`);
const listed = (b: Browser, want: string[], label: string) => b.wait(`JSON.stringify([...document.querySelectorAll('.issue-list b')].map(e => e.textContent)) === ${JSON.stringify(JSON.stringify(want))}`, label);
const press = async (b: Browser, key: string) => {
  const windowsVirtualKeyCode = ({ Escape: 27, Tab: 9, Enter: 13 } as Record<string, number>)[key];
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) });
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode });
};
const field = (label: string) => `[...document.querySelectorAll('.issues .field, dialog .field')].find(e => e.firstElementChild.textContent === ${JSON.stringify(label)})?.querySelector('input, select, textarea')`;
const fill = (b: Browser, label: string, value: string, event = 'input') => b.wait(`(() => { const e = ${field(label)}; if (!e) return false; e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('${event}', { bubbles: true })); return true; })()`, label);

test('이슈 탭을 열 때만 이슈를 읽고, 중요한 차례로 늘어놓아 검색과 분류·우선순위·상태로 거르며 조건을 기억한다', { timeout }, async (t) => {
  const s = await stage(t), now = Date.now();
  s.oldTask(137);
  s.add({ title: '로그인 오류', body: '쿠키가 사라진다', type: 'bug', priority: 'urgent', updatedAt: now - 5000 });
  s.add({ title: '목록 정렬', type: 'improvement', priority: 'high', status: 'in_progress', taskIds: [137] });
  s.add({ title: '어두운 화면', type: 'idea', priority: 'low' });
  s.add({ title: '내보내기', type: 'feature', priority: 'urgent', status: 'deferred' });
  s.add({ title: '끝난 일', type: 'bug', priority: 'urgent', status: 'resolved' });
  await s.open(async (b) => {
    await b.open(`/p/${s.pid}`);
    await b.button('.tabs button', '시안');
    await b.text('.panel', '아직 시안이 없습니다');
    assert.equal(s.calls.length, 0, '이슈 탭을 열기 전에는 읽지 않는다');
    await b.button('.tabs button', '이슈');
    await listed(b, ['이슈 10 로그인 오류', '이슈 11 목록 정렬', '이슈 12 어두운 화면'], '처리할 이슈만 우선순위대로');
    assert.deepEqual([...new Set(s.calls.map((c) => `${c.method} ${c.path}`))], [`GET /api/projects/${s.pid}/issues`]);
    await b.text('.issue-head small', '이슈 5개 가운데 3개');
    await b.text('.issue-list li:nth-child(1) .issue-tags', '열림버그우선순위 긴급');
    await b.text('.issue-list li:nth-child(2)', '연결된 작업 1개');

    await b.fill('select[aria-label="상태"]', '', 'change');
    await listed(b, ['이슈 13 내보내기', '이슈 10 로그인 오류', '이슈 11 목록 정렬', '이슈 12 어두운 화면', '이슈 14 끝난 일'], '끝난 이슈는 뒤로');
    await b.fill('select[aria-label="분류"]', 'bug', 'change');
    await listed(b, ['이슈 10 로그인 오류', '이슈 14 끝난 일'], '분류');
    await b.fill('select[aria-label="분류"]', '', 'change');
    await b.fill('select[aria-label="우선순위"]', 'low', 'change');
    await listed(b, ['이슈 12 어두운 화면'], '우선순위');
    await b.fill('select[aria-label="우선순위"]', '', 'change');
    for (const [q, want] of [['사라진다 로그인', '이슈 10 로그인 오류'], ['이슈 11', '이슈 11 목록 정렬'], ['내보'.normalize('NFD'), '이슈 13 내보내기']]) {
      await b.fill('input[type=search]', q);
      await listed(b, [want], `검색 ${q}`);
    }
    await b.fill('input[type=search]', '없는 말');
    await b.text('.issue-head', '조건에 맞는 이슈가 없습니다');
    await b.button('.issue-head button', '조건 지우기');
    await b.wait(`document.querySelectorAll('.issue-list li').length === 5`, '조건을 지우면 모두');

    // 키보드로 열고, 돌아오면 조건과 초점이 그대로다.
    await b.fill('select[aria-label="상태"]', 'deferred', 'change');
    await listed(b, ['이슈 13 내보내기'], '상태');
    await b.js(`${el('#issue-13')}.focus()`);
    await press(b, 'Enter');
    await b.wait(`document.activeElement === ${el('.issue-title h2')} && location.pathname === '${s.at(13)}'`, '상세의 제목에 초점');
    await b.click('.issues .backlink');
    await b.wait(`document.activeElement?.id === 'issue-13'`, '보던 이슈에 초점');
    assert.deepEqual(await titles(b), ['이슈 13 내보내기']);

    // 이슈 소식에만 다시 읽는다. 대화와 프로젝트의 소식에는 읽지 않는다.
    const reads = s.calls.length;
    await s.hub.api('PATCH', `/projects/${s.pid}`, { instructions: '바뀐 지침' });
    await new Promise((ok) => setTimeout(ok, 900));
    assert.equal(s.calls.length, reads);
    await s.set(13, { title: '다른 곳에서 고침' });
    await listed(b, ['이슈 13 다른 곳에서 고침'], '다른 곳에서 고친 것이 보인다');
    assert.deepEqual(s.writes(), []);
  });
});

test('이슈를 등록하고 고치고 보류하고 해결해도 작업은 만들지 않으며, 실패와 빈 상태를 알리고 쓰던 글을 지킨다', { timeout }, async (t) => {
  const s = await stage(t), list = `/api/projects/${s.pid}/issues`;
  await s.open(async (b) => {
    s.fail.match = `GET ${list}`; s.fail.error = '디스크를 읽지 못했습니다';
    await b.open(s.at());
    await b.text('.issues [role=alert]', '디스크를 읽지 못했습니다');
    s.fail.match = '';
    await b.button('.issues button', '다시 읽기');
    await b.text('.issues', '아직 이슈가 없습니다');
    await b.button('.issues button', '이슈 등록');
    await b.wait(`document.activeElement === ${field('제목')}`, '제목에 초점');
    assert.equal(await b.js(`${el('.issues form .primary')}.disabled`), true, '제목 없이는 등록하지 않는다');
    await fill(b, '제목', '  저장이 느리다  ');
    await fill(b, '내용', '**큰 파일**에서 느리다\n\n<img src=x onerror="window.hacked=1">');
    await fill(b, '분류', 'improvement', 'change');
    await fill(b, '우선순위', 'high', 'change');
    await b.button('.tabs button', '기억');
    await b.text('.panel', '기억 추가');
    await b.js('history.back()');
    await b.wait(`${field('제목')}?.value === '  저장이 느리다  '`, '탭을 옮겨도 쓰던 글이 남는다');
    s.fail.match = `POST ${list}`; s.fail.error = '저장하지 못했습니다';
    await b.button('.issues form button', '등록');
    await b.text('.issues form [role=alert]', '저장하지 못했습니다');
    assert.equal(await b.js(`${field('내용')}.value.startsWith('**큰 파일**')`), true);
    s.fail.match = '';
    await b.button('.issues form button', '등록');
    await b.text('.issue-title h2', '이슈 10 저장이 느리다');
    assert.deepEqual(s.calls.findLast((c) => c.method === 'POST')!.body, { title: '저장이 느리다', body: '**큰 파일**에서 느리다\n\n<img src=x onerror="window.hacked=1">', type: 'improvement', priority: 'high' });
    await b.text('.issue-body strong', '큰 파일');
    assert.equal(await b.js(`window.hacked === undefined && !document.querySelector('.issue-body img')`), true, '본문의 HTML은 글로 보인다');

    // 고친 칸만 보낸다.
    await b.button('.issue-actions button', '편집');
    await fill(b, '제목', '저장이 아주 느리다');
    await s.set(10, { priority: 'urgent' });
    await b.button('.issues form button', '저장');
    await b.text('.issue-title h2', '저장이 아주 느리다');
    assert.deepEqual(s.writes().at(-1)!.body, { title: '저장이 아주 느리다' });
    await b.text('.issue-title', '우선순위 긴급');
    await b.button('.issue-actions button', '편집');
    await fill(b, '제목', '버릴 제목');
    await b.button('.issues form button', '취소');
    await b.text('.issue-title h2', '저장이 아주 느리다');

    for (const [label, status, shown] of [['보류', 'deferred', '보류'], ['다시 열기', 'open', '열림'], ['해결로 표시', 'resolved', '해결됨'], ['이슈 닫기', 'closed', '닫힘']]) {
      await b.button('.issue-actions button', label);
      await b.text(`.issue-title .status-${status}`, shown);
      assert.deepEqual(s.writes().at(-1)!.body, { status });
    }
    await b.wait(`document.activeElement === ${el('.issue-title h2')}`, '누른 단추가 사라지면 제목에 초점');
    assert.equal(await b.js(`[...document.querySelectorAll('.issue-tasks button')].some(e => e.textContent.includes('작업으로 전환'))`), false, '끝난 이슈는 전환하지 않는다');
    s.fail.match = `PATCH ${list}/10`; s.fail.error = '잠시 저장할 수 없습니다';
    await b.button('.issue-actions button', '다시 열기');
    await b.text('.toast.bad', '잠시 저장할 수 없습니다');
    await b.text('.issue-title', '닫힘');
    await b.open(s.at(999));
    await b.text('.issues [role=alert]', '없는 이슈입니다');
    await b.open(`${s.at()}/abc`);
    await b.text('.issues [role=alert]', '없는 이슈입니다');
  });
  assert.equal(s.calls.some((c) => /\/(?:tasks|start)/.test(c.path)), false);
  assert.deepEqual(await s.tasks(), []);
});

test('명시적으로 눌러야 작업을 만들어 연결하고, 겹치거나 답을 잃어도 작업은 하나다', { timeout }, async (t) => {
  const s = await stage(t), issue = s.add({ title: '저장이 느리다', body: '큰 파일에서' }), second = s.add({ title: '둘째', status: 'deferred' });
  const start = (id: number) => `/api/projects/${s.pid}/issues/${id}/start`, posts = () => s.calls.filter((c) => c.path.endsWith('/start')).length;
  const startable = `[...document.querySelectorAll('.issue-tasks button')].find(e => e.textContent === '작업으로 전환')`;
  for (let i = 0; i < 10; i++) await s.hub.api('POST', `/projects/${s.pid}/tasks`, { title: `앞선 작업 ${i + 1}`, instructions: '기다림' });
  await s.open(async (b) => {
    await b.open(s.at(issue));
    await b.wait(`(${el('.issue-tasks .primary')}?.focus(), document.activeElement.textContent === '작업으로 전환')`, '전환 단추');
    await press(b, 'Enter');
    await b.wait(`${field('지시')}?.value === '이슈 10: 저장이 느리다\\n\\n큰 파일에서'`, '이슈를 지시로 옮긴다');
    await press(b, 'Escape');
    await b.wait(`!${el('dialog')} && document.activeElement.textContent.includes('작업으로 전환')`, '닫으면 단추로 초점');
    assert.equal(posts(), 0, '창을 여닫는 것만으로는 만들지 않는다');

    await b.button('.issue-tasks button', '작업으로 전환');
    Object.assign(s.fail, { match: `POST ${start(issue)}`, error: '등록할 수 없습니다' });
    await b.button('dialog button', '작업 시작');
    await b.text('dialog [role=alert]', '등록할 수 없습니다');
    assert.deepEqual([(await s.read(issue)).taskIds, (await s.tasks()).length], [[], 10]);
    s.fail.match = '';
    await fill(b, '작업 제목', '저장 빠르게');
    await fill(b, '폴더', 'repo', 'change');
    await b.js(`(() => { const e = [...document.querySelectorAll('dialog button')].find(e => e.textContent === '작업 시작'); e.click(); e.click(); })()`);
    await b.text('.issue-tasks li', '#B 저장 빠르게');
    await b.text('.issue-title', '진행 중');
    const now = await s.read(issue), made = (await s.tasks()).find((x) => x.id === 11)!;
    assert.deepEqual([now.taskIds, now.status, posts()], [[11], 'in_progress', 2], '두 번 눌러도 작업은 하나다 (앞의 하나는 실패)');
    assert.deepEqual([made.title, made.label, made.status], ['저장 빠르게', 'repo', 'queued']);
    await b.text('.issue-tasks', '끝맺지 않은 작업 #B');
    assert.equal(await b.js(`${startable}.disabled`), true, '끝맺지 않은 작업이 있으면 명령처럼 막는다');

    // 연결된 작업으로 가고 돌아온다.
    await b.click('.issue-tasks li a');
    await b.wait(`location.pathname === '/p/${s.pid}/tasks/11'`, '작업으로 이동');
    await b.text('.panel h2', '#B 저장 빠르게');
    await b.js('history.back()');
    await b.text('.issue-title h2', '이슈 10');

    // 이미 있는 작업을 잇고 푼다. 그사이 다른 곳에서 더한 연결은 지우지 않는다.
    await b.fill('select[aria-label="연결할 기존 작업"]', '10', 'change');
    await s.hub.api('PUT', `/projects/${s.pid}/issues/${issue}/tasks/3`);
    await b.button('.issue-link button', '연결');
    await b.wait(`document.querySelectorAll('.issue-tasks li').length === 3`, '셋째 연결');
    assert.deepEqual((await s.read(issue)).taskIds, [3, 10, 11]);
    await b.click('button[aria-label="작업 #3 연결 풀기"]');
    await b.wait(`document.querySelectorAll('.issue-tasks li').length === 2`, '연결 풀기');
    assert.deepEqual((await s.read(issue)).taskIds, [10, 11]);
    assert.equal((await s.tasks()).find((x) => x.id === 3)!.status, 'queued', '연결만 풀린다');

    // 보류한 이슈는 다시 연 뒤에만 맡긴다.
    await b.open(s.at(second));
    await b.text('.issue-tasks', '보류한 이슈입니다');
    assert.equal(await b.js(`${startable}.disabled`), true);
    await b.button('.issue-actions button', '다시 열기');
    // 작업은 만들었지만 답을 받지 못했다.
    await b.button('.issue-tasks button', '작업으로 전환');
    Object.assign(s.fail, { match: `POST ${start(second)}`, lost: true });
    await b.button('dialog button', '작업 시작');
    await b.text('dialog [role=alert]', '이미 등록되었을 수 있으니');
    await b.text('.issue-tasks li', '#C 둘째');
    Object.assign(s.fail, { match: '', lost: false });
    await b.button('dialog button', '작업 시작');
    await b.text('dialog [role=alert]', '끝맺지 않은 작업이 있습니다: #C');
    await press(b, 'Escape');
    const after = await s.read(second);
    assert.deepEqual([after.taskIds, after.status, (await s.tasks()).length], [[12], 'in_progress', 12]);

    const bare = s.add({ projectId: s.bare, title: '폴더 없음' });
    await b.open(`/p/${s.bare}/issues/${bare}`);
    await b.text('.issue-tasks', '폴더를 연결하면');
    assert.equal(await b.js(`${el('.issue-tasks .primary')}.disabled`), true);
  });
});

test('좁은 화면에서도 이슈 목록과 등록, 상세, 전환 창이 넘치지 않고 누를 자리가 넉넉하다', { timeout }, async (t) => {
  const s = await stage(t), long = '아주긴제목'.repeat(30);
  await s.hub.api('POST', `/projects/${s.pid}/tasks`, { title: long, instructions: '기다림' });
  s.oldTask(137);
  s.add({ title: long, body: `${'x'.repeat(300)}\n\n| a | b |\n|-|-|\n| 1 | 2 |`, priority: 'urgent', taskIds: [137] });
  await s.open(async (b) => {
    await b.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    for (const width of [320, 375]) {
      await b.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 2, mobile: true });
      const fits = async (label: string) => assert.deepEqual(await b.js(`[...document.querySelectorAll('.panel :not(.md *), dialog *')].filter(e => e.checkVisibility() && (e.getBoundingClientRect().right > ${width} + 1 || e.getBoundingClientRect().left < -1)).map(e => e.outerHTML.slice(0, 100))`), [], `${label} ${width}`);
      const roomy = async (label: string) => assert.deepEqual(await b.js(`[...document.querySelectorAll('.issues :is(button, select, input), .issue-convert :is(button, select, input), .issue-list a')].filter(e => e.checkVisibility() && e.getBoundingClientRect().height < 43.5).map(e => e.outerHTML.slice(0, 100))`), [], `${label} ${width}`);
      await b.open(s.at());
      await b.text('.issue-list', long);
      await fits('목록'); await roomy('목록');
      await b.click('.issue-list a');
      await b.text('.issue-tasks', '#89');
      await fits('상세'); await roomy('상세');
      await b.button('.issue-tasks button', '작업으로 전환');
      await b.text('dialog', '작업 시작');
      await fits('전환'); await roomy('전환');
      await press(b, 'Escape');
      await b.button('.issue-actions button', '보류');
      await b.text('.issue-tasks', '보류한 이슈입니다');
      await fits('막힌 전환'); await roomy('막힌 전환');
      await b.button('.issue-actions button', '다시 열기');
      await b.text('.issue-title', '열림');
      await b.open(`${s.at()}/new`);
      await b.text('.issues', '기록만 남깁니다');
      await fits('등록'); await roomy('등록');
    }
  });
  assert.ok(s.writes().every((c) => c.method === 'PATCH'), '작업은 만들지 않는다');
});
