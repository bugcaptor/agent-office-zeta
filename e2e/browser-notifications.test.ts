import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer, request, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture, project } from './fixture.ts';

/**
 * 실제 권한 창과 운영체제 알림은 띄우지 않는다. 권한, 표시, 초점만 대역이고 설정, 탭 사이의 잠금, 서비스 워커 등록과 메시지는 진짜다.
 * 대역 권한(test.permission)과 물었을 때의 대답(test.answer)은 같은 프로필의 탭이 함께 쓴다.
 */
const FAKE = `
  window.asked = 0;
  class FakeNotification {
    constructor(title, options) { if (localStorage['test.illegal']) throw new TypeError('Illegal constructor'); this.title = title; shown.push({ title, ...options, direct: true }); (window.notes ??= []).push(this); }
    static get permission() { return localStorage['test.permission'] ?? 'default'; }
    static async requestPermission() {
      asked++;
      const answer = localStorage['test.answer'];
      if (answer === 'error') throw new Error('권한 창 오류');
      if (answer !== 'default') localStorage['test.permission'] = answer;
      return answer;
    }
    close() {}
  }
  if (!localStorage['test.missing']) window.Notification = FakeNotification; else delete window.Notification;
  if (localStorage['test.insecure']) Object.defineProperty(window, 'isSecureContext', { value: false });
  if (localStorage['test.noworker']) ServiceWorkerContainer.prototype.register = async () => { throw new DOMException('SSL', 'SecurityError'); };
`;
/** 표시와 초점의 대역. 화면이 표시를 부탁한 것만 적고 운영체제로는 넘기지 않는다. */
const SHOW = `
  window.shown = []; window.focused = false;
  ServiceWorkerRegistration.prototype.showNotification = async function (title, options) { if (!this.active) throw new TypeError('no active'); shown.push({ title, ...options }); };
  document.hasFocus = () => focused;
  Object.defineProperty(document, 'visibilityState', { get: () => focused ? 'visible' : 'hidden' });
  window.look = (value) => { focused = value; dispatchEvent(new Event(value ? 'focus' : 'blur')); };
`;
const section = `[...document.querySelectorAll('section')].find(s => s.querySelector('h2')?.textContent === '브라우저 알림')`;
const main = `${section}?.querySelector('input')`;

type Tab = Pick<Browser, 'js' | 'wait' | 'send'> & { close: () => void };

/** 데몬 앞에 서서 이벤트 흐름만 대신 보낸다. 데몬과 다른 포트지만 화면은 모두 이 주소로 연다. */
async function front(origin: string) {
  const to = new URL(origin), streams = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    if (req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('retry: 100\n\n'); streams.add(res); res.on('close', () => streams.delete(res));
      return;
    }
    const headers = { ...req.headers, host: to.host, ...(req.headers.origin && { origin }) };
    req.pipe(request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }).on('error', () => res.destroy()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    emit: (e: object) => { for (const s of streams) s.write(`data: ${JSON.stringify({ type: 'notification', ...e })}\n\n`); },
    drop: () => { for (const s of streams) s.destroy(); },
    streams: (n: number) => eventually(() => { if (streams.size !== n) throw new Error(`지금 ${streams.size}개`); return true; }, `이벤트 연결 ${n}개`),
    close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
}

/** 같은 프로필의 다른 탭이나 서비스 워커에 붙는다. */
async function attach(url: string): Promise<Tab> {
  const ws = new WebSocket(url);
  await eventually(() => ws.readyState === WebSocket.OPEN, '탭 CDP 연결');
  let serial = 0;
  const send: Browser['send'] = (method, params = {}) => new Promise((ok, no) => {
    const id = ++serial, timer = setTimeout(() => no(new Error(`CDP 시간 초과: ${method}`)), 5000);
    const answer = (event: MessageEvent) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== id) return;
      clearTimeout(timer); ws.removeEventListener('message', answer);
      if (msg.error) no(new Error(JSON.stringify(msg.error))); else ok(msg.result);
    };
    ws.addEventListener('message', answer);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const js: Browser['js'] = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return { js, send, wait: async (code, label) => { await eventually(() => js(code), label); }, close: () => ws.close() };
}

type Scene = { page: Browser; tab: (path: string) => Promise<Tab>; click: (path: unknown) => Promise<{ focused: string[]; opened: string[]; closed: number }> };

/** 대역 source를 넣은 Chrome과 같은 프로필의 다른 탭, 알림 누르기를 준비한다. */
async function windows(home: string, origin: string, source: string, run: (s: Scene) => Promise<void>) {
  await browser(home, origin, async (page) => {
    const [port, root] = readFileSync(join(home, 'chrome', 'DevToolsActivePort'), 'utf8').split('\n');
    const targets = async () => await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { id: string; type: string; webSocketDebuggerUrl: string }[];
    const chrome = await attach(`ws://127.0.0.1:${port}${root}`), open: Tab[] = [chrome];
    const tab = async (path: string) => {
      // 창을 따로 연다. 한 창에 겹치면 가려진 탭의 프로세스 우선순위가 낮아져 바쁜 컴퓨터에서 멈춘다.
      const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank', newWindow: true });
      const x = await attach(await eventually(async () => (await targets()).find((v) => v.id === targetId)?.webSocketDebuggerUrl, '새 탭'));
      open.push(x);
      await x.send('Page.enable');
      await x.send('Page.addScriptToEvaluateOnNewDocument', { source });
      await x.send('Page.navigate', { url: origin + path });
      await x.wait(`!!document.querySelector('.app')`, `${path} 탭`);
      return x;
    };
    // 사람이 누른 것이 아니면 초점 이동과 새 창이 막히므로 그 둘만 대신하고, 누른 뒤의 실제 처리를 그대로 부른다.
    const click = async (path: unknown) => {
      const url = await eventually(async () => (await targets()).find((x) => x.type === 'service_worker')?.webSocketDebuggerUrl, '서비스 워커');
      const worker = await attach(url);
      try {
        return await worker.js(`(async () => {
          const out = { focused: [], opened: [], closed: 0 }; let done;
          WindowClient.prototype.focus = async function () { out.focused.push(this.id); return this; };
          clients.openWindow = async (url) => { out.opened.push(url); return null; };
          const e = new Event('notificationclick');
          Object.defineProperties(e, { notification: { value: { data: { path: ${JSON.stringify(path)} }, close() { out.closed++; } } }, waitUntil: { value: (p) => { done = p; } } });
          dispatchEvent(e); await done; return out;
        })()`);
      } finally { worker.close(); }
    };
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source });
    try { await run({ page, tab, click }); } finally { for (const x of open) x.close(); }
  });
}
async function scene(t: Parameters<typeof fixture>[0], run: (s: Awaited<ReturnType<typeof prepare>> & Scene) => Promise<void>) {
  const s = await prepare(t);
  try { await windows(s.home, s.web.origin, FAKE + SHOW, (x) => run({ ...s, ...x })); } finally { await s.web.close(); }
}
async function prepare(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t), hub = await f.daemon('hub'), host = (await hub.api('GET', '/state')).devices[0].id, path = join(f.home, 'repo');
  mkdirSync(path);
  await hub.api('POST', '/setup', { done: true });
  await hub.api('PUT', '/task-queue', { paused: true });
  const folder = (await hub.api('POST', `/devices/${host}/call`, { method: 'folders.add', params: { path, access: 'work' } })).id;
  const make = async (name: string) => (await hub.api('POST', '/projects', { name, backend: 'claude', folders: [{ device_id: host, folder_id: folder, label: 'repo' }] })).id as string;
  const a = await make('가 프로젝트'), b = await make('나 프로젝트');
  const task = (await hub.api('POST', `/projects/${a}/tasks`, { folder: 'repo', instructions: 'Fixture job: wait' })).id as number;
  return { home: f.home, web: await front(hub.origin), a, b, task };
}

const set = (values: Record<string, string>) => `Object.assign(localStorage, ${JSON.stringify(values)}); true`;
const toggle = (tab: Pick<Browser, 'wait'>, label: string) => tab.wait(`(() => { const e = [...(${section})?.querySelectorAll('label') ?? []].find(l => l.textContent === ${JSON.stringify(label)})?.querySelector('input'); if (!e || e.disabled) return false; e.click(); return true; })()`, label);
const says = (tab: Pick<Browser, 'wait'>, text: string) => tab.wait(`${section}?.textContent.includes(${JSON.stringify(text)})`, text);
const count = (tab: Pick<Browser, 'js'>) => tab.js<number>('shown.length');
const ON = '이 브라우저에서 알림 받기';
/** 이벤트를 받지 않는 같은 출처의 문서. 저장 값을 미리 넣는 데 쓴다. 화면에서 하면 떠난 뒤에도 그 연결이 뒤로 가기 캐시에 남는다. */
const STILL = '/app.webmanifest';
/** 설정 화면을 거치지 않고 켠 상태 */
const granted = { 'test.permission': 'granted', 'aoz.notifications': JSON.stringify({ on: true }) };

test('설정이 나타나는 순간의 권한 변경과 첫 등록 중 알림 끄기를 놓치지 않는다', { timeout: 60_000 }, (t) => scene(t, async ({ page, web, a }) => {
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const permission = {};
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (d) => d.name === 'notifications' ? Promise.resolve(permission) : query(d);
    new MutationObserver((_, observer) => {
      if (!(${main})) return;
      observer.disconnect();
      localStorage['test.permission'] = 'denied';
      permission.onchange();
    }).observe(document, { childList: true, subtree: true });
  ` });
  await page.open('/settings');
  await says(page, '알림을 막고 있습니다');
  await web.streams(1);
  // 첫 등록을 멈춰 둔 채 새 답변을 받은 다음 사용자가 끈 뒤에만 등록을 마친다.
  await page.js(`(() => {
    localStorage['test.answer'] = 'granted';
    const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    const gate = new Promise(resolve => { window.resumeRegistration = resolve; });
    navigator.serviceWorker.register = async (...args) => {
      window.registering = true;
      await gate;
      const reg = await register(...args);
      window.registered = true;
      return reg;
    };
  })()`);
  await toggle(page, ON);
  await page.wait('window.registering', '첫 등록 시작');
  web.emit({ id: 'during-registration', projectId: a, kind: 'reply' });
  await page.wait(`localStorage['aoz.notifications.seen']?.includes('during-registration')`, '등록 중 답변 수신');
  await toggle(page, ON);
  await page.wait(`JSON.parse(localStorage['aoz.notifications']).on === false`, '등록 중 알림 끄기');
  await page.js('resumeRegistration()');
  await page.wait(`window.registered && !${main}.disabled && !${main}.checked`, '등록 뒤 해제 완료');
  assert.equal(await page.js('navigator.serviceWorker.getRegistrations().then(r => r.length)'), 0);
  assert.equal(await count(page), 0);
}));

test('알림은 꺼진 채 시작하고 직접 켤 때만 권한을 묻는다', { timeout: 60_000 }, (t) => scene(t, async ({ page, web, a, tab }) => {
  await page.open('/settings');
  await page.wait(`${main} && !${main}.checked && !${main}.disabled`, '꺼진 기본값');
  await says(page, 'Zeta 탭이 열려 있고 데몬과 연결된 동안만');
  await web.streams(1);
  web.emit({ id: 'off', projectId: a, kind: 'reply' });
  await sleep(300);
  assert.deepEqual(await page.js(`(async () => [asked, shown.length, (await navigator.serviceWorker.getRegistrations()).length, localStorage.length])()`), [0, 0, 0, 0], '켜기 전에는 묻거나 등록하거나 저장하지 않는다');

  const refused = async (answer: string, text: string) => {
    await page.js(set({ 'test.answer': answer }));
    await toggle(page, ON);
    await page.wait(`document.body.textContent.includes(${JSON.stringify(text)}) && !${main}.checked && !${main}.disabled`, text);
    assert.equal(await page.js(`localStorage['aoz.notifications'] ?? null`), null, `${answer}: 켜진 것으로 저장하지 않는다`);
  };
  await refused('default', '권한을 고르지 않아');
  await refused('error', '권한 창 오류');
  await refused('denied', '알림을 막고 있습니다');

  await page.js(set({ 'test.answer': 'granted' }));
  const other = await tab('/settings');
  await toggle(page, ON);
  await page.wait(`${main}.checked`, '켜짐');
  await other.wait(`${main}.checked`, '다른 탭도 켜짐');
  assert.equal(await other.js('asked'), 0);
  await page.wait(`navigator.serviceWorker.getRegistration().then(r => new URL(r?.active?.scriptURL).pathname === '/notification-worker.js')`, '알림 전용 서비스 워커');
  await page.button('section button', '테스트 알림 보내기');
  await page.wait('shown.length === 1', '테스트 알림');
  assert.deepEqual(await page.js('[shown[0].title, shown[0].body, shown[0].data.path]'), ['Agent Office Zeta', '테스트 알림', '/settings']);

  await toggle(other, '작업 완료');
  await page.wait(`JSON.parse(localStorage['aoz.notifications']).done === false && ![...(${section}).querySelectorAll('label')].find(l => l.textContent === '작업 완료').querySelector('input').checked`, '종류 선택도 다른 탭에 맞춘다');
  web.emit({ id: 'muted', projectId: a, kind: 'task-done', taskId: 3 });
  web.emit({ id: 'heard', projectId: a, kind: 'task-failed', taskId: 3 });
  await eventually(async () => await count(page) + await count(other) === 2, '고른 종류만 알림');

  await page.js(`${set({ 'test.permission': 'default' })}; dispatchEvent(new Event('focus'))`);
  await says(page, '권한이 초기화되어');
  assert.equal(await page.js(`${main}.checked`), false);
  await page.js(`${set({ 'test.permission': 'granted' })}; dispatchEvent(new Event('focus'))`);
  await page.wait(`${main}.checked`, '권한이 돌아오면 이어서 켜짐');

  await toggle(page, ON);
  await other.wait(`!${main}.checked`, '다른 탭도 꺼짐');
  await page.wait('navigator.serviceWorker.getRegistrations().then(r => r.length === 0)', '끄면 서비스 워커도 해제');
  web.emit({ id: 'after', projectId: a, kind: 'reply' });
  await sleep(300);
  assert.equal(await count(page) + await count(other), 2);
  await toggle(page, ON);
  await page.wait(`${main}.checked`, '다시 켜짐');
  web.emit({ id: 'again', projectId: a, kind: 'reply' });
  await eventually(async () => await count(page) + await count(other) === 3, '다시 켠 뒤 알림');
}));

test('이벤트마다 한 탭만 한 번 알리고 보고 있는 화면은 건너뛴다', { timeout: 60_000 }, (t) => scene(t, async ({ page, web, a, b, task, tab }) => {
  await page.open(STILL);
  await page.js(set(granted));
  await page.open(`/p/${b}`);
  await page.text('.chat h1', '나 프로젝트');
  const tabs: Pick<Browser, 'js' | 'wait'>[] = [page, await tab(`/p/${a}`), await tab('/usage')];
  await tabs[1].wait(`document.querySelector('.chat h1')?.textContent === '가 프로젝트'`, '가 프로젝트 화면');
  await web.streams(3);
  const all = async () => (await Promise.all(tabs.map((x) => x.js<any[]>('shown')))).flat();
  const expect = async (n: number, label: string) => {
    await eventually(async () => (await all()).length >= n, label);
    await sleep(200);
    assert.equal((await all()).length, n, label);
  };
  web.emit({ id: '1', projectId: a, kind: 'reply', body: '비밀 본문', error: '/비밀/경로' });
  await expect(1, '답변은 한 번');
  web.emit({ id: '2', projectId: a, kind: 'task-done', taskId: 7 });
  await expect(2, '완료');
  web.emit({ id: '3', projectId: b, kind: 'task-failed', taskId: 8 });
  await expect(3, '실패');
  web.emit({ id: '4', projectId: b, kind: 'task-review', taskId: 9 });
  await expect(4, '확인 필요');
  const list = await all();
  assert.deepEqual(list.map((n) => [n.title, n.body, n.data.path]).sort(), [
    ['가 프로젝트', '새 답변', `/p/${a}`], ['가 프로젝트', '작업 #7 완료', `/p/${a}/tasks/7`],
    ['나 프로젝트', '작업 #8 실패', `/p/${b}/tasks/8`], ['나 프로젝트', '작업 #9 확인 필요', `/p/${b}/tasks/9`],
  ].sort());
  assert.doesNotMatch(JSON.stringify(list), /비밀/);

  for (const bad of [{ id: '', projectId: a, kind: 'reply' }, { projectId: a, kind: 'reply' }, { id: 'x1', projectId: '../x', kind: 'reply' }, { id: 'x2', projectId: a, kind: 'toString' }, { id: 'x3', kind: 'reply' }]) web.emit(bad);
  // 재접속과 새로 연 탭에 같은 id가 다시 와도 알리지 않는다.
  web.drop();
  await sleep(50);
  await web.streams(3);
  await page.open(`/p/${b}`);
  await page.text('.chat h1', '나 프로젝트');
  await web.streams(3);
  const base = (await all()).length;
  for (const id of ['1', '2', '3', '4']) web.emit({ id, projectId: a, kind: 'reply' });
  await expect(base, '다시 온 이벤트와 형식이 틀린 이벤트는 알리지 않는다');

  await tabs[1].js('look(true)');
  await tabs[1].wait(`navigator.locks.query().then(q => q.held.some(l => l.name === 'aoz.view /p/${a}'))`, '보고 있음을 다른 탭에 알림');
  web.emit({ id: '5', projectId: a, kind: 'reply' });
  await expect(base, '다른 탭이 보고 있는 대화는 생략');
  await tabs[1].js('look(false)');
  web.emit({ id: '5', projectId: a, kind: 'reply' });
  await expect(base, '보면서 지나간 일은 나중에도 생략');
  web.emit({ id: '6', projectId: a, kind: 'reply' });
  await expect(base + 1, '초점을 잃으면 알림');

  await tabs[1].js(`look(true); document.querySelector('a[href="/p/${a}/tasks/${task}"]').click()`);
  await tabs[1].wait(`navigator.locks.query().then(q => q.held.some(l => l.name.endsWith('/tasks/${task}')))`, '작업 화면');
  web.emit({ id: '7', projectId: a, kind: 'task-done', taskId: task });
  web.emit({ id: '8', projectId: a, kind: 'reply' });
  await expect(base + 1, '넓은 화면에서는 대화와 작업을 함께 본다');
  web.emit({ id: '9', projectId: a, kind: 'task-done', taskId: task + 1 });
  await expect(base + 2, '다른 작업은 알림');
  await (tabs[1] as Tab).send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
  await tabs[1].wait(`navigator.locks.query().then(q => q.held.some(l => l.name === 'aoz.view /p/${a}/tasks/${task}'))`, '좁은 화면은 작업만 보인다');
  web.emit({ id: '10', projectId: a, kind: 'reply' });
  await expect(base + 3, '좁은 화면에서 가려진 대화는 알림');
}));

test('알림을 누르면 있는 탭에서 그 화면으로 가고 작성 중인 글은 지킨다', { timeout: 60_000 }, (t) => scene(t, async ({ page, a, b, task, tab, click }) => {
  await page.open(STILL);
  await page.js(set(granted));
  await page.open('/settings');
  await page.wait(`navigator.serviceWorker.getRegistration().then(r => !!r?.active)`, '서비스 워커');
  const at = (tab: Pick<Browser, 'wait'>, path: string) => tab.wait(`location.pathname === ${JSON.stringify(path)}`, path);
  const draft = '아직 보내지 않은 말';
  await page.open(`/p/${b}`);
  await page.fill('.composer textarea', draft);
  await page.js('window.same = true');
  let out = await click(`/p/${a}/tasks/${task}`);
  assert.deepEqual([out.focused.length, out.opened, out.closed], [1, [], 1]);
  await at(page, `/p/${a}/tasks/${task}`);
  await page.wait(`!!${el('[data-row=reply] textarea')}`, '작업 화면');
  assert.equal(await page.js('window.same'), true, '새로 읽지 않고 옮긴다');

  // 저장되지 않는 입력이 있으면 그 탭은 두고 새 탭을 연다.
  await page.js(`${el('[data-row=reply] textarea')}.focus()`);
  await page.fill('[data-row=reply] textarea', '쓰던 지시');
  out = await click(`/p/${b}`);
  assert.deepEqual([out.focused, out.opened], [[], [`/p/${b}`]]);
  assert.equal(await page.js(`${el('[data-row=reply] textarea')}.value`), '쓰던 지시');
  out = await click(`/p/${a}/tasks/${task}`);
  assert.deepEqual([out.focused.length, out.opened], [1, []], '이미 그 화면이면 초점만 옮긴다');
  assert.equal(await page.js(`${el('[data-row=reply] textarea')}.value`), '쓰던 지시');

  const other = await tab('/usage');
  out = await click(`/p/${b}`);
  assert.deepEqual([out.focused.length, out.opened], [1, []], '쓰고 있지 않은 탭을 고른다');
  await at(other, `/p/${b}`);
  await other.wait(`${el('.composer textarea')}?.value === ${JSON.stringify(draft)}`, '대화의 초안은 그대로');
  assert.equal(await page.js('location.pathname'), `/p/${a}/tasks/${task}`);

  for (const bad of ['https://example.com/', '//example.com', '/p/../api/state', '/api/state', undefined, null]) {
    out = await click(bad);
    assert.deepEqual([out.focused, out.opened, out.closed], [[], [], 1], `열지 않는 주소 ${bad}`);
  }
  await page.fill('[data-row=reply] textarea', '');
  await other.send('Page.close');
  await eventually(async () => { const r = await click(`/p/${b}`); return r.focused.length === 1; }, '입력을 비우면 다시 옮긴다');
  await at(page, `/p/${b}`);
}));

test('지원하지 않거나 안전하지 않은 주소를 알리고 서비스 워커 없이도 동작한다', { timeout: 60_000 }, (t) => scene(t, async ({ page, web, a }) => {
  await page.open(STILL);
  await page.js(set({ 'test.insecure': '1' }));
  await page.open('/settings');
  await says(page, 'https 주소로 열거나');
  assert.equal(await page.js(`${main}.disabled`), true);
  await page.js(`localStorage.clear(); ${set({ 'test.missing': '1' })}`);
  await page.open('/settings');
  await says(page, '알림을 지원하지 않습니다');
  assert.equal(await page.js(`${main}.disabled`), true);

  await page.js(`localStorage.clear(); ${set({ 'test.noworker': '1', 'test.answer': 'granted' })}`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
  await page.open('/settings');
  await toggle(page, ON);
  await says(page, '탭이 직접 알림을 띄웁니다');
  const box = `(${section})`;
  assert.ok(await page.js(`${box}.scrollWidth <= ${box}.clientWidth && ${box}.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth`), '좁은 화면 안에 들어간다');
  await web.streams(1);
  web.emit({ id: 'direct', projectId: a, kind: 'reply' });
  await page.wait('shown.length === 1 && shown[0].direct', '탭이 직접 띄운 알림');
  await page.js('notes[0].onclick()');
  await page.text('.chat h1', '가 프로젝트');
  await page.js(set({ 'test.illegal': '1' }));
  web.emit({ id: 'broken', projectId: a, kind: 'task-done', taskId: 1 });
  await page.text('.toasts', '알림을 띄우지 못했습니다');
}));

test('실제 데몬의 답변과 작업 결과가 실제 권한과 SSE를 거쳐 알림과 클릭 이동까지 이어진다', { timeout: 90_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), device = (await hub.api('GET', '/state')).devices[0].id, path = join(f.home, 'repo');
  mkdirSync(path);
  await hub.api('POST', '/setup', { done: true });
  const { id } = await project(hub, device, path, '통합 프로젝트'), chat = `/p/${id}`;
  const say = (text: string) => hub.api('POST', `/projects/${id}/messages`, { text });
  const start = async (job: string, title = job) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title, instructions: `Fixture job: ${job}` })).id as number;
  const idle = () => eventually(async () => {
    for (let i = 0; i < 4; i++) { if ((await hub.api('GET', '/state')).projects.some((p: any) => p.busy || p.runningTasks || p.queuedTasks)) return false; await sleep(60); }
    return true;
  }, '모든 일이 끝남', 20_000);
  // 알림을 켜기 전에 끝난 일
  await say('예전 질문'); await start('after', '예전 작업'); await idle();

  // 권한과 EventSource는 Chrome의 것이다. 받은 알림 이벤트는 옆에 적어만 둔다.
  const record = `window.events = []; window.opens = 0; { const Source = EventSource; window.EventSource = class extends Source { constructor(...a) { super(...a); this.addEventListener('open', () => opens++); this.addEventListener('message', (m) => { const e = JSON.parse(m.data); if (e.type === 'notification') events.push(e); }); } }; }`;
  await windows(f.home, hub.origin, SHOW + record, async ({ page, tab, click }) => {
    const permit = (setting: string) => page.send('Browser.setPermission', { permission: { name: 'notifications' }, setting, origin: hub.origin });
    /** 화면의 좌표를 마우스로 누른다. 사람이 누른 것으로 쳐 준다. 위쪽 항목이 늦게 채워져 자리가 밀리므로 멈춘 뒤에 누른다. */
    const press = async (target: string) => {
      const [x, y] = await eventually(() => page.js(`(async () => {
        const at = () => { const e = ${target}; if (!e || e.disabled) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(), p = [r.x + r.width / 2, r.y + r.height / 2]; return document.elementFromPoint(...p) === e ? p : null; };
        const first = at();
        for (let i = 0; i < 6; i++) { await new Promise((ok) => setTimeout(ok, 50)); if (!first || String(at()) !== String(first)) return null; }
        return first;
      })()`), target);
      for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    };
    await permit('prompt');
    await page.open('/settings');
    await page.wait(`${main} && !${main}.checked && Notification.permission === 'default'`, '꺼진 기본값');
    // 화면이 그려진 직후 수십 ms는 아직 권한 변화를 듣지 않는다. 그 틈에 걸리면 한 번 더 바꾼다.
    await eventually(async () => { await permit('prompt'); await permit('denied'); await sleep(100); return await page.js(`${section}.textContent.includes('알림을 막고 있습니다')`); }, '거부 안내');
    await press(main);
    await page.wait(`!${main}.checked && !${main}.disabled && !localStorage['aoz.notifications']`, '거부된 채로는 켜지지 않음');
    await permit('granted');
    await page.wait(`!${section}.textContent.includes('알림을 막고 있습니다')`, '권한 변경을 바로 반영');
    assert.equal(await page.js(`${main}.checked`), false, '권한만으로는 켜지지 않는다');
    await press(main);
    await page.wait(`${main}.checked && navigator.serviceWorker.getRegistration().then(r => !!r?.active)`, '마우스로 켬');
    for (const width of [360, 320]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 740, deviceScaleFactor: 1, mobile: true });
      await page.wait(`innerWidth === ${width}`, `${width}px 화면`);
      assert.ok(await page.js(`(() => { const s = ${section}; return document.documentElement.scrollWidth <= innerWidth && [s, ...s.querySelectorAll('*')].every(e => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }); })()`), `${width}px 안에 모두 들어간다`);
    }
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const other = await tab('/usage'), tabs: Pick<Browser, 'js' | 'wait'>[] = [page, other];
    const all = async () => (await Promise.all(tabs.map((x) => x.js<any[]>('shown')))).flat();
    const events = async () => await Promise.all(tabs.map((x) => x.js<any[]>('events')));
    const brief = (n: any) => [n.title, n.body, n.data.path];
    let at = 0;
    /** 두 탭이 같은 이벤트를 모두 받고, 그 가운데 want만 한 번씩 알린다. */
    const expect = async (received: string[], want: string[][], label: string) => {
      await idle();
      await eventually(async () => { const [x, y] = await events(); assert.deepEqual(x, y); assert.deepEqual(x.slice(at).map((e) => e.kind).sort(), [...received].sort()); return true; }, `${label}: 이벤트`);
      await sleep(200);
      assert.deepEqual((await all()).map(brief).sort(), [...want].sort(), label);
      at = (await events())[0].length;
      for (const x of tabs) await x.js('shown.length = 0');
    };
    await expect([], [], '켜기 전의 일은 알리지 않는다');
    const reply = ['통합 프로젝트', '새 답변', chat], result = (n: number, text: string) => ['통합 프로젝트', `작업 #${n} ${text}`, `${chat}/tasks/${n}`];

    await say('새 질문');
    await expect(['reply'], [reply], '답변');
    const ids: number[] = [];
    for (const [job, title, kind, text] of [['after', '성공', 'task-done', '완료'], ['fail-release', '실패', 'task-failed', '실패'], ['partial-release', '일부', 'task-review', '확인 필요']]) {
      ids.push(await start(job, title));
      await expect([kind, 'reply'], [result(ids.at(-1)!, text), reply], title);
    }

    // 알림에 실린 주소로 실제 작업 화면과 대화가 열린다.
    await other.js(`document.body.append(Object.assign(document.createElement('dialog'), { open: true })); true`);
    for (const to of [chat, `${chat}/tasks/${ids[1]}`]) {
      const out = await click(to);
      assert.deepEqual([out.focused.length, out.opened, out.closed], [1, [], 1], '쓰던 것이 있는 탭은 피한다');
      await page.wait(`location.pathname === ${JSON.stringify(to)}`, to);
      await page.text('body', to === chat ? '이어서: 새 질문' : '테스트 실패로 릴리스하지 못했습니다.');
    }
    assert.equal(await other.js('location.pathname'), '/usage');
    await other.js(`document.querySelector('body > dialog').remove()`);

    // 대화를 보고 있으면 답변만 빼고, 보지 않는 작업은 다른 탭이 있어도 한 번 알린다.
    await page.js('look(true)');
    await other.wait(`navigator.locks.query().then(q => q.held.some(l => l.name === 'aoz.view ${chat} ${chat}/tasks/${ids[1]}'))`, '대화와 작업을 보고 있음');
    await say('보면서 묻기');
    await expect(['reply'], [], '보고 있는 대화');
    const seen = await start('after', '보는 중');
    await expect(['task-done', 'reply'], [result(seen, '완료')], '보지 않는 작업');
    await page.js('look(false)');

    // 데몬이 꺼진 동안 화면은 기다리고, 다시 붙거나 새로 열어도 지난 일은 오지 않는다.
    const opens = await Promise.all(tabs.map((x) => x.js<number>('opens')));
    await hub.stop(); await hub.start();
    for (const [i, x] of tabs.entries()) await x.wait(`opens > ${opens[i]}`, '다시 연결');
    await expect([], [], '다시 연결');
    await page.open(chat); await page.wait('opens === 1', '새로 읽은 화면');
    await sleep(300);
    assert.deepEqual([await page.js('events'), await all()], [[], []], '새로 읽어도 지난 일은 알리지 않는다');
    await other.js('events.length = 0'); at = 0;
    await say('다시 연결한 뒤');
    await expect(['reply'], [reply], '다시 연결한 뒤의 답변');

    await page.open('/settings');
    await page.wait('opens === 1', '설정 화면'); await other.js('events.length = 0'); at = 0;
    await press(main);
    await page.wait(`!${main}.checked && navigator.serviceWorker.getRegistrations().then(r => r.length === 0)`, '마우스로 끔');
    await say('끈 뒤');
    await expect(['reply'], [], '끈 뒤에는 이벤트가 와도 알리지 않는다');
  });
});
