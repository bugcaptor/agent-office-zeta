import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, request, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { browser, el, type Browser, type Tab } from './browser.ts';
import { fixture } from './fixture.ts';
import { chrome } from './fixture-unread.ts';

const timeout = 120_000;
type Page = Pick<Browser, 'js' | 'wait' | 'send'>;

/** 데몬 앞에 서서 순서 저장과 그 순서로 내려오는 상태만 흉내 낸다. 나머지는 임시 폴더의 진짜 데몬이 답한다. */
async function front(origin: string) {
  const to = new URL(origin), streams = new Set<ServerResponse>(), puts: { type: string; ids: string[] }[] = [];
  let order: string[] = [], refuse: { status: number; error: string } | null = null, gate: Promise<void> | null = null;
  const emit = () => { for (const s of streams) s.write(`data: ${JSON.stringify({ type: 'project', id: 'order' })}\n\n`); };
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const server = createServer(async (req, res) => {
    const headers = { ...req.headers, host: to.host, ...(req.headers.origin && { origin }) };
    if (req.method === 'PUT' && req.url === '/api/projects/order') {
      let body = '';
      for await (const chunk of req) body += chunk;
      puts.push({ type: req.headers['content-type']!, ...JSON.parse(body) });
      await gate;
      res.writeHead(refuse?.status ?? 200, { 'content-type': 'application/json' });
      if (refuse) { res.end(JSON.stringify({ error: refuse.error })); return; }
      order = puts.at(-1)!.ids;
      res.end('{"ok":true}');
      emit();
      return;
    }
    req.pipe(request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers }, async (r) => {
      if (req.url === '/api/events') { streams.add(res); res.on('close', () => { streams.delete(res); r.destroy(); }); }
      if (req.url !== '/api/state' || r.statusCode !== 200) { res.writeHead(r.statusCode!, r.headers); r.pipe(res); return; }
      let body = '';
      for await (const chunk of r.setEncoding('utf8')) body += chunk;
      const state = JSON.parse(body);
      state.projects = state.projects.map((p: object, i: number) => [p, i]).sort(([a, i]: any, [b, j]: any) => rank(a.id) - rank(b.id) || i - j).map(([p]: any) => p);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state));
    }).on('error', () => res.destroy()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, puts,
    /** 다른 화면에서 순서를 바꾼 것처럼 한다. */
    reorder: (ids: string[]) => { order = ids; emit(); },
    emit, refuse: (r: typeof refuse) => { refuse = r; },
    hold: () => { let go!: () => void; gate = new Promise((ok) => { go = ok; }); return () => { gate = null; go(); }; },
    close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
}

async function scene(t: TestContext, count: number, run: (s: { page: Browser; web: Awaited<ReturnType<typeof front>>; hub: any; ids: Record<string, string>; home: string }) => Promise<void>) {
  const f = fixture(t), hub = await f.daemon('hub'), web = await front(hub.origin), ids: Record<string, string> = {};
  try {
    await hub.api('POST', '/setup', { done: true });
    for (let i = 1; i <= count; i++) ids[`P${i}`] = (await hub.api('POST', '/projects', { name: `P${i}` })).id;
    await browser(f.home, web.origin, (page) => run({ page, web, hub, ids, home: f.home }));
  } finally { await web.close(); }
}

const ENTRY = '[aria-label="프로젝트 순서 편집"]';
const cards = `[...document.querySelector('.side .projects').querySelectorAll('a > div > b')].map((b) => b.textContent).join()`;
const rows = `[...document.querySelectorAll('.order-list li > b')].map((b) => b.textContent).join()`;
const shows = (page: Page, code: string, value: string, why = value) => page.wait(`${code} === ${JSON.stringify(value)}`, why);
const act = (name: string, what: string) => `.order-list li:has(> b[title="${name}"]) [data-act=${what}]`;
const enter = async (page: Browser) => { await page.click(ENTRY); await page.wait(`!!${el('.order-list')}`, '편집 화면'); };
const save = (page: Browser) => page.button('.order-bar button', '저장');
const closed = (page: Page) => page.wait(`!${el('.order-list')} && !!${el('.side .projects')}`, '편집 끝');
const middle = (page: Page, selector: string) => page.js<{ x: number; y: number; h: number }>(`(() => { const r = ${el(selector)}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, h: r.height }; })()`);
const key = async (page: Page, name: string) => { for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: ({ ArrowUp: 38, ArrowDown: 40, Home: 36, End: 35, Escape: 27, Enter: 13 } as Record<string, number>)[name], ...(name === 'Enter' && { text: '\r' }) }); };
const mouse = (page: Page, type: string, x: number, y: number) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
const touch = (page: Page, type: string, x?: number, y?: number) => page.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }] });
async function pull(page: Page, name: string, onto: string, drop = true) {
  const a = await middle(page, act(name, 'grip')), b = await middle(page, act(onto, 'grip'));
  await mouse(page, 'mousePressed', a.x, a.y);
  for (let i = 1; i <= 6; i++) await mouse(page, 'mouseMoved', a.x, a.y + (b.y - a.y) * i / 6);
  await page.wait(`!!${el('.order-list .dragged')}`, '끄는 중');
  if (drop) await mouse(page, 'mouseReleased', a.x, b.y);
  return { x: a.x, y: b.y };
}
/** 가로로 넘치거나 겹치지 않고 누를 자리가 충분한가 */
const fits = (min: number) => `(() => {
  const side = ${el('.side')}.getBoundingClientRect();
  const inside = [...document.querySelectorAll('.order-bar button, .order-list li > *')].every((e) => { const r = e.getBoundingClientRect(); return r.left >= side.left && r.right <= side.right + .5 && r.width > 0; });
  const big = [...document.querySelectorAll('.order-bar button, .order-list button')].every((e) => { const r = e.getBoundingClientRect(); return r.width >= ${min} && r.height >= ${min}; });
  const apart = [...document.querySelectorAll('.order-list li')].every((li) => [...li.children].every((e, i, all) => !i || all[i - 1].getBoundingClientRect().right <= e.getBoundingClientRect().left + .5));
  return inside && big && apart && ${el('.side .scroll')}.scrollWidth <= ${el('.side .scroll')}.clientWidth && document.documentElement.scrollWidth <= innerWidth;
})()`;
const shot = async (page: Page, name: string) => {
  const dir = process.env.AOZ_TEST_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.png`), Buffer.from((await page.send('Page.captureScreenshot')).data, 'base64'));
};

test('마우스로 끌어 바꾼 순서를 저장하면 다른 브라우저에도 나오고, 대화와 보관함은 빠진다', { timeout }, async (t) => {
  await scene(t, 4, async ({ page, web, hub, ids, home }) => {
    const { id: character } = await hub.api('POST', '/characters', { name: '말벗', persona: '친구' });
    const { id: solo } = await hub.api('POST', '/chats', { character_id: character });
    const { id: stored } = await hub.api('POST', '/projects', { name: '옛일' });
    await hub.api('PATCH', `/projects/${stored}`, { archived: true });
    await page.open();
    await shows(page, cards, 'P1,P2,P3,P4');
    await page.wait(`document.querySelectorAll('.side .projects').length === 3`, '대화와 보관함');
    let other: Tab | undefined;
    const all = await chrome(home);
    try {
      other = await all.open(`${web.origin}/`, true);
      await shows(other, cards, 'P1,P2,P3,P4');
      await enter(page);
      assert.equal(await page.js(`document.activeElement.textContent`), '순서 편집', '초점이 편집 화면으로 간다');
      await shot(page, 'desktop');
      const at = await pull(page, 'P1', 'P3', false);
      await page.wait(`getComputedStyle(${el(act('P2', 'grip'))}.closest('li')).transform !== 'none'`, '비켜 주는 줄');
      await shot(page, 'desktop-drag');
      await mouse(page, 'mouseReleased', at.x, at.y);
      await shows(page, rows, 'P2,P3,P1,P4');
      await page.text('.order-said', 'P1: 4개 중 3번째');
      await pull(page, 'P4', 'P2');
      await shows(page, rows, 'P4,P2,P3,P1');
      await pull(page, 'P4', 'P1', false);
      await key(page, 'Escape');
      await page.wait(`!${el('.order-list .dragged')}`, 'Esc로 끌기 취소');
      await mouse(page, 'mouseReleased', at.x, at.y);
      assert.equal(await page.js(rows), 'P4,P2,P3,P1');
      assert.equal(web.puts.length, 0, '저장하기 전에는 보내지 않는다');

      const go = web.hold();
      await save(page);
      await page.wait(`[...document.querySelectorAll('.order-bar button, .order-list button')].every((b) => b.disabled)`, '저장 중에는 모두 잠김');
      go();
      await closed(page);
      assert.equal(await page.js(cards), 'P4,P2,P3,P1', '닫힐 때 이미 새 순서다');
      assert.equal(await page.js(`document.activeElement === ${el(ENTRY)}`), true, '초점이 들어온 단추로 돌아간다');
      await shows(other, cards, 'P4,P2,P3,P1', '다른 브라우저');
      assert.deepEqual(web.puts, [{ type: 'application/json', ids: ['P4', 'P2', 'P3', 'P1'].map((n) => ids[n]) }]);
      assert.ok(![solo, stored].some((id) => web.puts[0].ids.includes(id)));

      await enter(page);
      await save(page);
      await closed(page);
      assert.equal(web.puts.length, 1, '바꾼 것이 없으면 보내지 않는다');
      await page.click(`.side a[href="/p/${ids.P2}"]`);
      await page.wait(`!!document.querySelector('.project[data-project="${ids.P2}"]') && ${el(`.side a[href="/p/${ids.P2}"]`)}.getAttribute('aria-current') === 'page'`, '카드를 누르면 프로젝트가 열림');
    } finally { other?.close(); all.close(); }
  });
});

test('키보드와 위아래 단추로 옮기고 초점을 잃지 않으며, 취소하면 저장된 순서로 돌아간다', { timeout }, async (t) => {
  await scene(t, 3, async ({ page, web }) => {
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await page.open();
    await shows(page, cards, 'P1,P2,P3');
    await enter(page);
    const focused = (name: string, what: string) => page.wait(`document.activeElement === ${el(act(name, what))}`, `${name} ${what} 초점`);
    assert.deepEqual(await page.js(`[${el(act('P1', 'up'))}.disabled, ${el(act('P3', 'down'))}.disabled, ${el(act('P2', 'up'))}.getAttribute('aria-label')]`), [true, true, 'P2 위로']);
    await page.js(`${el(act('P1', 'down'))}.focus()`);
    await key(page, 'Enter');
    await shows(page, rows, 'P2,P1,P3');
    await focused('P1', 'down');
    await key(page, 'Enter');
    await shows(page, rows, 'P2,P3,P1');
    await focused('P1', 'up'); // 아래로 단추가 꺼졌다
    await page.js(`${el(act('P1', 'grip'))}.focus()`);
    for (const [name, value] of [['ArrowUp', 'P2,P1,P3'], ['Home', 'P1,P2,P3'], ['End', 'P2,P3,P1'], ['ArrowDown', 'P2,P3,P1']] as const) {
      await key(page, name);
      await shows(page, rows, value, `${name}: ${value}`);
      await focused('P1', 'grip');
    }
    await page.button('.order-bar button', '취소');
    await closed(page);
    assert.equal(await page.js(cards), 'P1,P2,P3');
    assert.equal(web.puts.length, 0);
  });
});

test('편집 중에 상태가 갱신되거나 목록이 바뀌거나 저장이 실패해도 고친 순서가 남고 까닭을 알린다', { timeout }, async (t) => {
  await scene(t, 4, async ({ page, web, hub, ids }) => {
    await page.open();
    await shows(page, cards, 'P1,P2,P3,P4');
    await enter(page);
    await page.click(act('P1', 'down'));
    await shows(page, rows, 'P2,P1,P3,P4');
    await hub.api('PATCH', `/projects/${ids.P1}`, { name: '새이름' });
    await shows(page, rows, 'P2,새이름,P3,P4', '이름 갱신만 반영');
    await hub.api('PATCH', `/projects/${ids.P1}`, { name: 'P1' });
    await shows(page, rows, 'P2,P1,P3,P4');
    assert.equal(await page.js(`document.querySelectorAll('.order-note').length`), 0);

    // 끄는 동안 목록이 바뀌어도 잡은 줄을 놓치지 않는다.
    const at = await pull(page, 'P4', 'P2', false);
    ids.P5 = (await hub.api('POST', '/projects', { name: 'P5' })).id;
    await hub.api('PATCH', `/projects/${ids.P3}`, { archived: true });
    await page.text('.order-bar', '새로 생겨 맨 아래에 둔 프로젝트: P5');
    await page.text('.order-bar', '목록에서 빠진 프로젝트: P3');
    assert.ok(await page.js(`!!${el('.order-list .dragged')}`));
    await mouse(page, 'mouseReleased', at.x, (await middle(page, act('P2', 'grip'))).y - 30);
    await shows(page, rows, 'P4,P2,P1,P5');

    web.reorder(['P5', 'P2', 'P1', 'P4'].map((n) => ids[n]));
    await page.text('.order-bar', '다른 화면에서 순서를 바꿨습니다');
    assert.equal(await page.js(rows), 'P4,P2,P1,P5');
    await shot(page, 'desktop-notes');

    web.refuse({ status: 409, error: '프로젝트 목록이 바뀌었습니다.' });
    await save(page);
    await page.text('.order-bar [role=alert]', '저장하지 못했습니다. 프로젝트 목록이 바뀌었습니다. 고친 순서는 그대로');
    assert.equal(await page.js(rows), 'P4,P2,P1,P5');
    web.refuse(null);
    await save(page);
    await closed(page);
    await shows(page, cards, 'P4,P2,P1,P5');
    assert.deepEqual(web.puts.map((p) => p.ids), Array(2).fill(['P4', 'P2', 'P1', 'P5'].map((n) => ids[n])));
  });
});

test('모바일에서 손가락으로 끌고, 긴 목록은 끝에서 저절로 스크롤되며 좁은 폭에 맞는다', { timeout }, async (t) => {
  await scene(t, 30, async ({ page, web, hub, ids }) => {
    const long = '아주 긴 프로젝트 이름이 두 줄을 넘어도 단추를 밀어내지 않는다'.repeat(2);
    await hub.api('PATCH', `/projects/${ids.P2}`, { name: long });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const size = (width: number, height: number) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
    await size(375, 700);
    await page.open();
    await page.wait(`document.querySelectorAll('.side .projects a').length === 30`, '긴 목록');
    await enter(page);
    for (const [w, h] of [[320, 568], [375, 700], [640, 360], [820, 1100]]) {
      await size(w, h);
      await page.wait(fits(44), `${w}x${h} 배치`);
      assert.ok(await page.js(`${el('.side .scroll')}.clientHeight >= 180`), `${w}x${h} 목록의 자리`);
      await shot(page, `mobile-${w}`);
    }
    await size(375, 700);

    // 손잡이가 아닌 곳을 밀면 목록이 스크롤된다.
    const name = await middle(page, '.order-list li:nth-child(6) > b'), pane = el('.side .scroll');
    await touch(page, 'touchStart', name.x, name.y);
    for (let i = 1; i <= 8; i++) { await touch(page, 'touchMove', name.x, name.y - i * 20); await sleep(16); }
    await touch(page, 'touchEnd');
    await page.wait(`${pane}.scrollTop > 50`, '손가락 스크롤');
    assert.ok(await page.js(`!${el('.order-list .dragged')}`));
    for (let was = -1, now = 0; was !== now; await sleep(250)) { was = now; now = await page.js(`${pane}.scrollTop`); } // 관성이 멎은 뒤
    await page.js(`${pane}.scrollTop = 0`);

    const first = await middle(page, act('P1', 'grip'));
    await touch(page, 'touchStart', first.x, first.y);
    await touch(page, 'touchMove', first.x, first.y + first.h * 1.5);
    await sleep(100);
    assert.equal(await page.js(`${pane}.scrollTop`), 0, '손잡이를 끌 때는 목록이 밀리지 않는다');
    await shot(page, 'mobile-drag');
    const bottom = await page.js<number>(`${pane}.getBoundingClientRect().bottom`);
    await touch(page, 'touchMove', first.x, bottom - 5);
    await page.wait(`(() => { const s = ${pane}, l = ${el('.order-list')}; return s.scrollTop > 500 && Math.abs(l.getBoundingClientRect().bottom - s.getBoundingClientRect().bottom) < 2; })()`, '목록 끝까지 자동 스크롤하고 멈춤');
    await touch(page, 'touchEnd');
    await page.wait(`${rows}.endsWith('P30,P1')`, '맨 아래로 옮김');
    assert.ok(await page.js(`(() => { const r = ${el('.order-bar')}.getBoundingClientRect(); return r.top >= 0 && r.bottom < innerHeight; })()`), '저장과 취소는 늘 보인다');

    const last = await middle(page, act('P30', 'grip')), top = await page.js<number>(`${pane}.getBoundingClientRect().top`);
    await touch(page, 'touchStart', last.x, last.y);
    await touch(page, 'touchMove', last.x, top + 5);
    await page.wait(`${pane}.scrollTop === 0`, '위로 자동 스크롤');
    await touch(page, 'touchEnd');
    await page.wait(`${rows}.startsWith('P30,')`, '맨 위로 옮김');
    const up = await middle(page, act('P3', 'up'));
    await touch(page, 'touchStart', up.x, up.y);
    await touch(page, 'touchEnd');
    await page.wait(`${rows}.startsWith('P30,P3,')`, '위로 단추를 누름');
    await save(page);
    await closed(page);
    assert.deepEqual(web.puts.at(-1)!.ids, ['P30', 'P3', 'P2', ...Array.from({ length: 26 }, (_, i) => `P${i + 4}`), 'P1'].map((n) => ids[n]));
  });
});

test('읽지 않은 표시와 모두 읽음이 순서 단추와 함께 좁은 목록에 들어간다', { timeout }, async (t) => {
  await scene(t, 2, async ({ page, ids }) => {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const real = window.fetch;
      window.fetch = async (url, init) => url === '/api/unread' ? Response.json({ m: 5, t: 0, projects: { ${JSON.stringify(ids.P2)}: { count: 3, first: 3, tasks: [] } } }) : real(url, init);
    }` });
    await page.open();
    await page.text(`.side a[href="/p/${ids.P2}"] .news-messages`, '3');
    await page.button('.side header button', '모두 읽음');
    const ok = `(() => { const h = ${el('.side .scroll > header')}, r = h.getBoundingClientRect(), t = h.querySelector('h2'); return [...h.children].every((e) => e.getBoundingClientRect().right <= r.right + .5) && t.getBoundingClientRect().height < 30; })()`;
    await page.wait(`${el('.side header .danger')}?.textContent === '모두 읽음으로 둘까요?'`, '확인 단추');
    await shot(page, 'desktop-unread');
    assert.ok(await page.js(ok), '제목이 꺾이거나 단추가 넘치지 않는다');
    await enter(page);
    await page.button('.order-bar button', '취소');
    await page.text(`.side a[href="/p/${ids.P2}"] .news-messages`, '3');
  });
});
