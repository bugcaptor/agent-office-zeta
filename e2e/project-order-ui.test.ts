import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { browser, el, type Browser, type Tab } from './browser.ts';
import { eventually, fixture, type Daemon } from './fixture.ts';
import { chrome } from './fixture-unread.ts';

const timeout = 120_000;
type Page = Pick<Browser, 'js' | 'wait' | 'send'>;

/** 데몬 앞에 서서 순서 저장을 적고 잠시 붙잡는다. 저장과 상태는 모두 임시 폴더의 진짜 데몬이 답한다. */
async function front(origin: string) {
  const to = new URL(origin), puts: { type: string; ids: string[]; status?: number }[] = [];
  let gate: Promise<void> | null = null;
  const server = createServer(async (req, res) => {
    const headers = { ...req.headers, host: to.host, ...(req.headers.origin && { origin }) };
    const saving = req.method === 'PUT' && req.url === '/api/projects/order', chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks), put: (typeof puts)[number] | null = saving ? { type: req.headers['content-type']!, ...JSON.parse(String(body)) } : null;
    if (put) { puts.push(put); await gate; }
    const up = request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers }, (r) => {
      if (put) put.status = r.statusCode;
      res.writeHead(r.statusCode!, r.headers);
      r.on('error', () => res.destroy()).pipe(res);
    }).on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    up.end(body);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, puts,
    hold: () => { let go!: () => void; gate = new Promise((ok) => { go = ok; }); return () => { gate = null; go(); }; },
    close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
}

async function scene(t: TestContext, count: number, run: (s: { page: Browser; web: Awaited<ReturnType<typeof front>>; hub: Daemon; ids: Record<string, string>; home: string }) => Promise<void>) {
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
const key = async (page: Page, name: string) => { for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: ({ ArrowUp: 38, ArrowDown: 40, Home: 36, End: 35, Escape: 27, Enter: 13, Tab: 9 } as Record<string, number>)[name], ...(name === 'Enter' && { text: '\r' }) }); };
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
      assert.deepEqual(web.puts, [{ type: 'application/json', ids: ['P4', 'P2', 'P3', 'P1'].map((n) => ids[n]), status: 200 }]);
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

    await hub.api('PUT', '/projects/order', { ids: ['P5', 'P2', 'P1', 'P4'].map((n) => ids[n]) });
    await page.text('.order-bar', '다른 화면에서 순서를 바꿨습니다');
    assert.equal(await page.js(rows), 'P4,P2,P1,P5');
    await shot(page, 'desktop-notes');

    // 저장을 보낸 뒤 허브에 닿기 전에 다른 화면이 프로젝트를 만들었다.
    const go = web.hold();
    await save(page);
    await eventually(() => web.puts.length === 1, '저장 요청');
    ids.P6 = (await hub.api('POST', '/projects', { name: 'P6' })).id;
    go();
    await page.text('.order-bar [role=alert]', '저장하지 못했습니다. 프로젝트 목록이 바뀌었습니다. 고친 순서는 그대로 있으니');
    await shows(page, rows, 'P4,P2,P1,P5,P6');
    await page.text('.order-bar', '새로 생겨 맨 아래에 둔 프로젝트: P5, P6');

    // 끌던 프로젝트를 다른 화면이 지웠다.
    const last = await pull(page, 'P6', 'P4', false);
    await hub.api('DELETE', `/projects/${ids.P6}`);
    await page.wait(`!${el('.order-bar')}.textContent.includes('P6')`, 'P6이 지워진 것을 앎');
    await mouse(page, 'mouseReleased', last.x, last.y);
    await shows(page, rows, 'P4,P2,P1,P5');
    await page.text('.order-said', '손잡이를 끌거나');

    await hub.stop();
    await save(page);
    await page.text('.order-bar [role=alert]', '저장하지 못했습니다. 데몬에 연결하지 못했습니다. 켜져 있는지 확인하세요. 고친 순서는');
    await hub.start();
    await page.wait(`!${el('.offline')}`, '다시 연결');
    assert.equal(await page.js(rows), 'P4,P2,P1,P5', '허브가 다시 떠도 고친 순서가 남는다');
    await save(page);
    await closed(page);
    await shows(page, cards, 'P4,P2,P1,P5');
    // 답 없이 끊긴 요청은 브라우저가 스스로 몇 번 더 보낸다. 통째로 바꾸는 저장이라 여러 번 닿아도 같다.
    assert.deepEqual([...new Set(web.puts.map((p) => p.status))], [409, undefined, 200]);
    assert.deepEqual(web.puts.at(-1)!.ids, ['P4', 'P2', 'P1', 'P5'].map((n) => ids[n]));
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

test('화면에서 만들고 보관하고 꺼내고 지워도 순서가 이어지고, 새로고침과 허브 재시작 뒤 다른 브라우저에도 같다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const talk = async (name: string) => (await hub.api('POST', '/chats', { character_id: (await hub.api('POST', '/characters', { name })).id })).id as string;
  await talk('첫말'); const second = await talk('둘째말');
  for (const name of ['옛일', '가', '나', '다']) await hub.api('POST', '/projects', { name });
  const named = async (name: string) => (await hub.api('GET', '/state')).projects.find((p: any) => p.name === name).id as string;
  await hub.api('PATCH', `/projects/${await named('옛일')}`, { archived: true });
  await hub.api('POST', `/projects/${second}/messages`, { text: '안녕' }); // 대화는 마지막 말이 새것부터 나온다
  const part = (at: string) => `[...(${at}?.querySelectorAll('a > div > b') ?? [])].map((b) => b.textContent).join()`;
  const chats = part(`document.querySelectorAll('.side .scroll > ul.projects')[1]`), stored = part(el('.side .stored'));
  const other = join(f.home, 'other');
  mkdirSync(other);
  // 프로필이 다른 브라우저 둘
  await browser(f.home, hub.origin, (page) => browser(other, hub.origin, async (far) => {
    const both = async (active: string, kept = '옛일') => {
      for (const at of [page, far]) { await shows(at, cards, active); await shows(at, stored, kept, `보관함 ${kept}`); await shows(at, chats, '둘째말,첫말', '대화 목록'); }
    };
    const manage = async (name: string) => {
      const id = await named(name);
      await page.click(`.side a[href="/p/${id}"]`);
      await page.wait(`!!${el(`.project[data-project="${id}"]`)}`, `${name} 열림`);
      await page.button('.tabs button', '설정');
    };
    await page.open(); await far.open();
    await both('가,나,다');
    await enter(page);
    await pull(page, '다', '가');
    await shows(page, rows, '다,가,나');
    await page.click(act('나', 'up'));
    await shows(page, rows, '다,나,가');
    await shows(far, cards, '가,나,다', '저장하기 전에는 그대로');
    await save(page);
    await closed(page);
    await both('다,나,가');

    await page.click('.side [aria-label="새 프로젝트"]');
    await page.fill('dialog input[required]', '라');
    await page.button('dialog button', '만들기');
    await both('다,나,가,라');
    await manage('나');
    await page.button('.settings button', '보관하기');
    await both('다,가,라', '옛일,나');
    await enter(page);
    await page.click(act('라', 'up'));
    await save(page);
    await closed(page);
    await both('다,라,가', '옛일,나');

    await page.open(); await far.open();
    await both('다,라,가', '옛일,나');
    await hub.stop(); await hub.start();
    await both('다,라,가', '옛일,나');
    await page.open(); await far.open();
    await both('다,라,가', '옛일,나');

    await manage('나'); // 보관함에서 연다
    await page.button('.settings button', '보관 풀기');
    await both('다,나,라,가');
    await manage('라');
    await page.button('.settings button', '프로젝트 지우기');
    await page.button('.settings button', '대화와 기억까지 모두 지우기');
    await both('다,나,가');
  }));
});

test('키보드만으로 편집에 들어가 옮기고 저장하며, 단추마다 이름이 있고 초점이 보인다', { timeout }, async (t) => {
  await scene(t, 3, async ({ page, web }) => {
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 700, deviceScaleFactor: 1, mobile: true });
    await page.open();
    await shows(page, cards, 'P1,P2,P3');
    const label = `(document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent)`;
    const tab = async (until: string) => {
      for (let i = 0; i < 30; i++) { await key(page, 'Tab'); if (await page.js(label) === until) return; }
      assert.fail(`Tab으로 닿지 않음: ${until}`);
    };
    await tab('프로젝트 순서 편집');
    assert.ok(await page.js(`document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle !== 'none'`), '초점 표시');
    await key(page, 'Enter');
    await page.wait(`document.activeElement.textContent === '순서 편집'`, '제목 초점');
    const seen: string[] = [];
    for (let i = 0; i < 9; i++) {
      await key(page, 'Tab');
      seen.push(await page.js(label));
      assert.ok(await page.js(`getComputedStyle(document.activeElement).outlineStyle !== 'none'`), `초점 표시: ${seen.at(-1)}`);
    }
    const grip = (n: string) => `${n} 끌어서 옮기기, 위아래 화살표 키로도 옮김`;
    assert.deepEqual(seen, ['취소', '저장', grip('P1'), 'P1 아래로', grip('P2'), 'P2 위로', 'P2 아래로', grip('P3'), 'P3 위로']);
    await key(page, 'Enter');
    await shows(page, rows, 'P1,P3,P2');
    await page.wait(`${el('.order-said')}.textContent === 'P3: 3개 중 2번째' && ${el('.order-said')}.getAttribute('role') === 'status'`, '옮긴 자리를 읽어 줌');
    await page.js(`${el('.order-bar .primary')}.focus()`);
    await key(page, 'Enter');
    await closed(page);
    await shows(page, cards, 'P1,P3,P2');
    await page.wait(`document.activeElement === ${el(ENTRY)}`, '초점이 돌아옴');
    assert.equal(web.puts.length, 1);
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
