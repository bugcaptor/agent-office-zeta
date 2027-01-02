import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture } from './fixture.ts';

const G = 2 ** 30, LONG = '아주-긴-기기-이름-MacBook-Pro-16-연구실-창가-두번째-책상'.repeat(2);
const folder = (id: string, access = 'work') => ({ id, name: `저장소-${id}`, path: `/Users/someone/dev/${id}/${'깊은폴더/'.repeat(6)}`, access });
const claude = { id: 'claude', label: 'Claude Code', kind: 'cli', ready: true, detail: '9.9.9' }, router = { id: 'openrouter', label: 'OpenRouter API', kind: 'api', ready: false, detail: null };
const health = (problem?: string) => ({ on: true, hours: 24, autoUpdate: false, at: 1, next: null, busy: false, clis: { claude: { at: 1, ...(problem ? { problem, since: 1, blocked: true } : {}) } } });
const LIST = [
  { id: 'hub', name: '허브', self: true, platform: 'darwin', folders: [folder('a'), folder('b', 'full')], backends: [claude, router], claudeFolderPermissions: true, runningTasks: 2, queuedTasks: 3, health: health() },
  { id: 'far', name: LONG, platform: 'win32', folders: [folder('c')], backends: [claude, router], runningTasks: 0, queuedTasks: 12, version: '0.0.1', health: health('로그인되어 있지 않습니다') },
  { id: 'calm', name: '거실', platform: 'linux', folders: [], backends: [claude, router], health: health() },
  { id: 'busy', name: '서재', platform: 'linux', folders: [], backends: [], holding: 1 },
  { id: 'off', name: '꺼진 기기', platform: 'linux', folders: [folder('d')], backends: [claude], online: false, runningTasks: 1, queuedTasks: 4 },
];
const LOADS = { hub: { cpu: 12, used: 8 * G, total: 32 * G, disks: [{ label: '/', total: 500e9, available: 300e9 }] }, far: { cpu: 95, used: 10 * G, total: 32 * G }, calm: null };

/** 서버와 화면은 진짜이고 기기 목록과 지표, 기기에 보내는 요청만 대역이다. 화면 그림도 여기서 만든다. */
const control = `(() => {
  const real = window.fetch, Source = window.EventSource;
  window.__devices = ${JSON.stringify(LIST)}; window.__calls = []; window.__shots = 0; window.__urls = new Set();
  const make = URL.createObjectURL, drop = URL.revokeObjectURL;
  URL.createObjectURL = (b) => { const u = make.call(URL, b); window.__urls.add(u); return u; };
  URL.revokeObjectURL = (u) => { window.__urls.delete(u); drop.call(URL, u); };
  window.fetch = async (url, init) => {
    const path = new URL(url, location.href).pathname, m = /^\\/api\\/devices\\/([^/]+)\\/(call|screenshot)$/.exec(path);
    if (path === '/api/limits') return Response.json([{ device: 'hub', backend: 'claude', at: 1, windows: [{ name: '5시간', usedPercent: 42 }] }]);
    if (m?.[2] === 'call') { window.__calls.push([m[1], JSON.parse(init.body)]); return Response.json(window.__answer ?? {}, { status: window.__answer?.error ? 503 : 200 }); }
    if (m) {
      window.__shots++;
      if (window.__slow) await new Promise((ok, no) => init.signal.addEventListener('abort', () => { window.__aborted = true; no(new DOMException('', 'AbortError')); }));
      const c = new OffscreenCanvas(320, 200); c.getContext('2d').fillRect(0, 0, 320, 200);
      return new Response(await c.convertToBlob({ type: 'image/png' }));
    }
    const res = await real(url, init);
    if (path !== '/api/state' || !res.ok) return res;
    const state = await res.json();
    return Response.json({ ...state, setup: true, devices: window.__devices.map((d) => ({ online: true, self: false, lastSeen: 1, version: state.version, runningTasks: 0, queuedTasks: 0, ...d })) });
  };
  window.EventSource = class extends Source {
    set onmessage(f) {
      super.onmessage = (m) => { if (JSON.parse(m.data).type !== 'load') f(m); };
      window.__emit = (e) => f({ data: JSON.stringify(e) });
    }
  };
})()`;

interface Page extends Browser {
  patch: (id: string, more: object) => Promise<void>;
  size: (width: number, height?: number) => Promise<void>;
  key: (name: string, code: number) => Promise<void>;
}
async function cards(t: TestContext, run: (page: Page) => Promise<void>) {
  const f = fixture(t), hub = await f.daemon('hub');
  await browser(f.home, hub.origin, async (b) => {
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: control });
    await b.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await b.open('/devices');
    await b.wait(`document.querySelectorAll('.device').length === ${LIST.length}`, '기기 카드');
    // 화면이 그려진 뒤에 구독하므로 첫 load가 닿을 때까지 보낸다.
    await b.wait(`(window.__emit(${JSON.stringify({ type: 'load', loads: LOADS })}), document.querySelector('[data-opens=load] .device-alert'))`, '첫 load');
    await run({ ...b,
      patch: async (id, more) => { await b.js(`(window.__devices = window.__devices.map((d) => d.id === ${JSON.stringify(id)} ? { ...d, ...${JSON.stringify(more)} } : d), window.__emit({ type: 'devices' }))`); },
      size: async (width, height = 800) => { await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 720 }); await b.wait(`innerWidth === ${width}`, `${width}px 화면`); },
      key: async (name, code) => { for (const type of ['rawKeyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, ...(name === 'Enter' && type === 'rawKeyDown' ? { type: 'keyDown', text: '\r' } : {}) }); },
    });
  });
}
const toggle = (id: string, what: string) => `.device:nth-of-type(${LIST.findIndex((d) => d.id === id) + 1}) [data-opens=${what}]`, panel = (id: string, what: string) => `#device-${id}-${what}`;
const opened = `[...document.querySelectorAll('.device-panel')].map(e => e.id)`;
const marks = `Object.fromEntries([...document.querySelectorAll('.device')].map((d, i) => [window.__devices[i].id, [...d.querySelectorAll('header .device-mark')].map(m => m.getAttribute('aria-label').replace(/마지막 연결 .*/, '마지막 연결'))]))`;
const MARKS = { hub: ['온라인', '진행 중인 작업 2개', '대기 중인 작업 3개'], far: ['온라인', '대기 중인 작업 12개'], calm: ['온라인', '유휴, 진행 중이거나 대기 중인 작업 없음'],
  busy: ['온라인', '데몬을 업데이트하려고 새 작업을 받지 않음', '유휴, 진행 중이거나 대기 중인 작업 없음'], off: ['오프라인, 마지막 연결', '진행 중이던 작업 1개, 꺼져 있어 지금 상태를 알 수 없음', '대기 중인 작업 4개'] };

test('기기마다 이름과 상태를 아이콘으로 한 줄에 보이고, 기능은 접힌 채 단추마다 따로 펼친다', { timeout: 60_000 }, (t) => cards(t, async (b) => {
  assert.deepEqual(await b.js(marks), MARKS);
  assert.deepEqual(await b.js(opened), [], '모두 접혀 있다');
  assert.equal(await b.js(`[...document.querySelectorAll('.device-mark')].every(m => m.getAttribute('role') === 'img' && m.title === m.getAttribute('aria-label') && m.querySelector('svg[aria-hidden=true]'))`), true);
  // 색을 빼도 구분된다. 상태마다 그림이 다르다.
  const shapes = await b.js<string[][]>(`[...new Map([...document.querySelectorAll('.device-mark')].map(m => [m.className, m.querySelector('path').getAttribute('d')]))]`);
  assert.equal(shapes.length, 7);
  assert.equal(new Set(shapes.map(([, d]) => d)).size, 7);
  const labels = (i: number) => b.js<string[]>(`[...document.querySelectorAll('.device')[${i}].querySelectorAll('.device-actions > button')].map(x => x.getAttribute('aria-label'))`);
  assert.deepEqual(await labels(0), ['허브 폴더 설정, 2개', '허브 시스템 리소스', '허브 현재 화면 보기', '허브 AI 도구', '허브 기기 관리']);
  const far = await labels(1);
  assert.match(far[1], /시스템 리소스, CPU 95% \(위험\)$/);
  assert.match(far[3], /AI 도구, 확인 필요 1개$/);
  assert.match(far[4], /버전이 다름$/);
  assert.equal(await b.js(`document.querySelectorAll('.device-alert').length`), 3);

  // 하나씩 펼치고 닫는다. 다른 칸과 다른 기기는 그대로다.
  await b.click(toggle('hub', 'folders')); await b.click(toggle('hub', 'load')); await b.click(toggle('far', 'ai')); await b.click(toggle('off', 'manage'));
  await b.wait(`document.querySelectorAll('.device-panel').length === 4`, '펼친 칸');
  assert.deepEqual(await b.js(opened), ['device-hub-folders', 'device-hub-load', 'device-far-ai', 'device-off-manage']);
  assert.equal(await b.js(`[...document.querySelectorAll('[aria-expanded=true]')].every(x => document.getElementById(x.getAttribute('aria-controls')))`), true);
  await b.text(panel('hub', 'load'), 'CPU 12%'); await b.text(panel('hub', 'load'), '메모리 25%, 8.0 / 32.0GB'); await b.text(panel('hub', 'load'), '300GB 남음');
  await b.text(panel('far', 'ai'), '로그인되어 있지 않습니다');
  await b.text(panel('off', 'manage'), '오프라인');
  await b.click(toggle('hub', 'folders'));
  await b.wait(`!${el(panel('hub', 'folders'))}`, '닫은 칸');
  assert.deepEqual(await b.js(opened), ['device-hub-load', 'device-far-ai', 'device-off-manage']);

  // 예전 카드의 기능이 모두 있다.
  await b.click(toggle('hub', 'folders')); await b.click(toggle('hub', 'ai')); await b.click(toggle('hub', 'manage')); await b.click(toggle('far', 'manage')); await b.click(toggle('calm', 'load')); await b.click(toggle('off', 'folders'));
  await b.wait(`document.querySelectorAll('.device-panel').length === 9`, '펼친 칸');
  const inside = (id: string, what: string) => b.js<string[]>(`[...${el(panel(id, what))}.querySelectorAll('button, select, input, a')].map(x => (x.getAttribute('aria-label') ?? (x.matches('input') ? x.value : x.textContent)).trim())`);
  assert.deepEqual(await inside('hub', 'folders'), ['저장소-a 권한', '빼기', '저장소-b 권한', '저장소-b Claude 권한 모드', '빼기', '폴더 등록']);
  assert.deepEqual(await inside('hub', 'ai'), ['키 넣기', '지금 점검', '점검 설정', '설치된 도구 다시 찾기']);
  await b.text(panel('hub', 'ai'), '5시간42%');
  assert.deepEqual(await inside('hub', 'manage'), ['허브', '설정에서 데몬 업데이트 보기']);
  await b.text(panel('hub', 'manage'), 'macOS');
  assert.deepEqual(await inside('far', 'manage'), [LONG, '기기 빼기']);
  await b.text(panel('far', 'manage'), '버전이 다릅니다');
  await b.text(panel('calm', 'load'), '값이 없습니다');
  assert.deepEqual(await b.js(`[...${el(panel('off', 'folders'))}.querySelectorAll('select')].map(x => x.disabled)`), [true]);
  await b.button(`${panel('hub', 'ai')} button`, '설치된 도구 다시 찾기');
  await b.wait(`window.__calls.some(([id, c]) => id === 'hub' && c.method === 'device.refresh')`, '다시 찾기');
  await b.button(`${panel('hub', 'ai')} button`, '지금 점검');
  await b.wait(`window.__calls.some(([id, c]) => id === 'hub' && c.method === 'health.check')`, '점검');
  await b.js(`[...document.querySelectorAll(${JSON.stringify(`${panel('hub', 'ai')} button`)})].find((x) => x.textContent === '키 넣기').focus()`);
  await b.button(`${panel('hub', 'ai')} button`, '키 넣기');
  await b.wait(`!!${el('dialog[open] input[type=password]')}`, '키 창');
  await b.click('dialog[open] [aria-label="닫기"]');
  await b.wait(`document.activeElement?.textContent === '키 넣기'`, '키 창을 연 단추의 초점');
  assert.equal(await b.js('window.__shots'), 0, '현재 화면을 누르지 않으면 요청하지 않는다');
}));

test('상태가 바뀌어도 펼침, 쓰던 이름, 초점을 지키고, 기기가 꺼지면 보던 칸의 단추로 초점을 옮긴다', { timeout: 60_000 }, (t) => cards(t, async (b) => {
  const input = `${panel('calm', 'manage')} input`, state = `[${el(input)}.value, document.activeElement === ${el(input)}, ${el(input)}.selectionStart]`, mark = (i: number, label: string) => b.wait(`document.querySelectorAll('.device')[${i}].querySelector('header').innerHTML.includes(${JSON.stringify(label)})`, label);
  await b.click(toggle('calm', 'manage')); await b.click(toggle('calm', 'load')); await b.click(toggle('calm', 'ai'));
  await b.wait(`!!${el(input)}`, '이름 입력창');
  await b.js(`void (window.__node = ${el(input)}, __node.focus(), __node.select())`);
  await b.send('Input.insertText', { text: '안방 컴퓨터' });
  await b.js(`void ${el(input)}.setSelectionRange(2, 2)`);
  await b.patch('calm', { runningTasks: 1, queuedTasks: 1 });
  await mark(2, '진행 중인 작업 1개');
  await b.js(`window.__emit({ type: 'load', loads: { calm: { cpu: 91, used: 1, total: 10 } } })`);
  await b.text(panel('calm', 'load'), 'CPU 91% (위험)');
  assert.deepEqual(await b.js(state), ['안방 컴퓨터', true, 2]);
  await b.patch('calm', { online: false });
  await mark(2, '오프라인');
  assert.deepEqual(await b.js(state), ['안방 컴퓨터', true, 2], '꺼져도 쓰던 이름이 남는다');
  await b.js(`void ${el(input)}.blur()`);
  assert.deepEqual(await b.js('window.__calls'), []);
  await b.patch('calm', { online: true });
  await mark(2, '온라인');
  assert.equal(await b.js(`${el(input)}.value`), '안방 컴퓨터');

  // 저장하지 못하면 쓰던 이름을 남기고, 저장하면 새 이름이 된다.
  await b.js(`void (window.__answer = { error: '기기가 응답하지 않습니다' }, ${el(input)}.focus(), ${el(input)}.blur())`);
  await b.text('.toasts', '기기가 응답하지 않습니다');
  assert.equal(await b.js(`${el(input)}.value`), '안방 컴퓨터');
  await b.js(`void (window.__answer = null, ${el(input)}.focus())`);
  await b.key('Enter', 13);
  await b.wait(`window.__calls.length === 2`, '이름 저장');
  assert.deepEqual(await b.js('window.__calls.at(-1)'), ['calm', { method: 'device.rename', params: { name: '안방 컴퓨터' } }]);
  await b.patch('calm', { name: '안방 컴퓨터' });
  await b.wait(`document.querySelectorAll('.device h2')[2].textContent === '안방 컴퓨터'`, '바뀐 이름');
  assert.equal(await b.js(`window.__node === ${el(input)} && ${opened}.length === 3`), true, '같은 입력창이고 펼침도 그대로다');

  // 꺼져서 사라지거나 막힌 것에 있던 초점은 그 칸을 펼친 단추로 간다.
  for (const [id, what, target] of [['calm', 'ai', '.quiet'], ['hub', 'folders', 'select']] as const) {
    if (id === 'hub') await b.click(toggle(id, what));
    await b.wait(`(${el(`${panel(id, what)} ${target}`)}?.focus(), document.activeElement.matches(${JSON.stringify(`${panel(id, what)} ${target}`)}))`, '칸 안의 초점');
    await b.patch(id, { online: false });
    await b.wait(`document.activeElement === ${el(toggle(id, what))}`, `${id}의 단추로 옮긴 초점`);
    assert.equal(await b.js(`!!${el(panel(id, what))}`), true);
  }
  // 키보드로 펼치고 닫아도 초점은 단추에 있다.
  await b.key('Enter', 13);
  await b.wait(`!${el(panel('hub', 'folders'))} && document.activeElement === ${el(toggle('hub', 'folders'))}`, '키보드로 닫기');
}));

test('현재 화면은 누를 때만 요청하고, 닫으면 요청과 그림을 버리고 펼친 칸은 그대로 둔다', { timeout: 60_000 }, (t) => cards(t, async (b) => {
  const open = '[aria-label="거실 현재 화면 보기"]';
  await b.click(toggle('calm', 'load'));
  await b.patch('calm', { runningTasks: 1 });
  await b.js(`window.__emit(${JSON.stringify({ type: 'load', loads: LOADS })})`);
  assert.equal(await b.js('window.__shots'), 0);
  for (let i = 1; i <= 2; i++) {
    await b.click(open);
    await b.wait(`${el('.screen-dialog img')}?.naturalWidth === 320`, '받은 화면');
    await b.patch('calm', { queuedTasks: i });
    await b.wait(`document.querySelectorAll('.device')[2].innerHTML.includes('대기 중인 작업 ${i}개')`, '상태 갱신');
    assert.deepEqual(await b.js(`[window.__shots, window.__urls.size, !!${el('.screen-dialog[open]')}]`), [i, 1, true], '상태가 바뀌어도 다시 찍지 않는다');
    await b.button('.screen-dialog button', '닫기');
    await b.wait(`!${el('.screen-dialog')} && document.activeElement === ${el(open)}`, '닫은 창');
    assert.equal(await b.js('window.__urls.size'), 0);
  }
  await b.js('void (window.__slow = true)');
  await b.click(open);
  await b.wait('window.__shots === 3', '기다리는 요청');
  await b.button('.screen-dialog button', '닫기');
  await b.wait(`window.__aborted === true && !${el('.screen-dialog')}`, '취소한 요청');
  assert.deepEqual(await b.js(opened), ['device-calm-load']);
  await b.click('[aria-label="꺼진 기기 현재 화면 보기"]');
  await b.js('new Promise((ok) => setTimeout(ok, 100))');
  assert.deepEqual(await b.js(`[window.__shots, !!${el('.screen-dialog')}]`), [3, false]);
}));

test('넓은 화면과 휴대전화에서 긴 이름, 상태, 단추, 펼친 칸이 겹치거나 넘치지 않는다', { timeout: 60_000 }, (t) => cards(t, async (b) => {
  const check = `(() => {
    const bad = [], box = (e) => e.getBoundingClientRect(), hit = (a, b) => a.left < b.right - .5 && b.left < a.right - .5 && a.top < b.bottom - .5 && b.top < a.bottom - .5;
    if (document.documentElement.scrollWidth > innerWidth || document.querySelector('.page > .scroll').scrollWidth > document.querySelector('.page > .scroll').clientWidth) bad.push('가로로 넘침');
    for (const d of document.querySelectorAll('.device')) {
      const name = d.querySelector('h2').textContent.slice(0, 8), head = [...d.querySelector('header').children].map(box), c = box(d), rows = [...d.querySelectorAll('.device-actions > button')].map(box);
      if (box(d.querySelector('header')).height > 32) bad.push(name + ': 한 줄이 아님');
      for (const list of [head, rows]) list.forEach((a, i) => { if (a.left < c.left || a.right > c.right + .5) bad.push(name + ': 카드 밖'); if (list.slice(i + 1).some((x) => hit(a, x))) bad.push(name + ': 겹침'); });
      if (rows.some((r) => head.some((h) => hit(r, h)))) bad.push(name + ': 이름과 단추가 겹침');
      if (innerWidth < 720 && rows.some((r) => r.height < 44)) bad.push(name + ': 작은 단추');
      if (innerWidth < 720 && new Set(rows.map((r) => r.top)).size > 1) bad.push(name + ': 단추가 한 줄이 아님');
      for (const x of d.querySelectorAll('.device-actions > button')) if (x.scrollWidth > x.clientWidth) bad.push(name + ': 단추 글자가 넘침 ' + x.textContent);
      for (const p of d.querySelectorAll('.device-panel *')) if (box(p).width && (box(p).right > c.right + .5 || box(p).left < c.left - .5)) bad.push(name + ': 펼친 칸이 넘침 ' + p.className);
    }
    return bad;
  })()`;
  const shot = async (name: string) => { if (process.env.AOZ_TEST_SHOTS) writeFileSync(join(process.env.AOZ_TEST_SHOTS, `${name}.png`), Buffer.from((await b.send('Page.captureScreenshot')).data, 'base64')); };
  const widths = [1440, 768, 390, 320];
  for (const width of widths) { await b.size(width); await shot(`closed-${width}`); assert.deepEqual(await b.js(check), [], `${width}px, 접힘`); }
  assert.deepEqual(await b.js(`(() => { const e = document.querySelectorAll('.device h2')[1]; return [e.scrollWidth > e.clientWidth, e.title === e.textContent]; })()`), [true, true], '긴 이름은 줄이고 툴팁으로 보인다');
  await b.js(`document.querySelectorAll('.device [data-opens]').forEach((x) => x.click())`);
  await b.wait(`document.querySelectorAll('.device-panel').length === ${LIST.length * 4}`, '모두 펼침');
  for (const width of widths) { await b.size(width, 1600); await shot(`open-${width}`); assert.deepEqual(await b.js(check), [], `${width}px, 펼침`); }
}));

test('실제로 연결한 기기에서 폴더를 등록하고 권한과 이름을 바꾸고 기기를 뺀다', { timeout: 90_000 }, async (t) => {
  const f = fixture(t), [hub, device] = await Promise.all([f.daemon('hub'), f.daemon('device')]);
  await hub.api('POST', '/setup', { done: true });
  const remote = (await device.api('GET', '/state')).devices[0].id as string, path = join(f.home, '새 폴더');
  mkdirSync(path);
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const info = async () => (await hub.api('GET', '/state')).devices.find((d: any) => d.id === remote);
  await eventually(async () => (await info())?.online, '기기 연결');
  await hub.api('POST', `/devices/${remote}/call`, { method: 'device.rename', params: { name: '거실' } });
  await browser(f.home, hub.origin, async (b) => {
    const card = (name: string) => `.device[aria-label=${JSON.stringify(name)}]`, folders = `${panel(remote, 'folders')}`;
    await b.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await b.open('/devices');
    await b.click(`${card('거실')} [data-opens=folders]`);
    await b.button(`${folders} button`, '폴더 등록');
    await b.wait(`${el('dialog[open] [role=combobox]')}?.value`, '폴더 창');
    await b.fill('dialog[open] [role=combobox]', path);
    await b.button('dialog[open] button', '새 폴더 등록');
    await b.text(`${folders} .folders`, '새 폴더');
    assert.equal((await info()).folders[0].access, 'work');
    await b.fill(`${folders} select`, 'read', 'change');
    await eventually(async () => (await info()).folders[0].access === 'read', '바꾼 권한');
    await b.button(`${folders} li button`, '빼기'); await b.button(`${folders} li button`, '정말 빼기');
    await b.text(folders, '등록한 폴더가 없습니다');

    await b.click(`${card('거실')} [data-opens=manage]`);
    await b.wait(`(${el(`${panel(remote, 'manage')} input`)}?.focus(), document.activeElement.matches('.title'))`, '이름 입력창');
    await b.fill(`${panel(remote, 'manage')} input`, '안방');
    await b.js(`void document.activeElement.blur()`);
    await b.wait(`!!${el(`${card('안방')} .device-panel`)}`, '바뀐 이름과 펼친 칸');
    await b.button(`${panel(remote, 'manage')} button`, '기기 빼기'); await b.button(`${panel(remote, 'manage')} button`, '정말 빼기');
    await b.wait(`document.querySelectorAll('.device').length === 1`, '뺀 기기');
  });
});
