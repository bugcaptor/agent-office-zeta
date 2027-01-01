import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture } from './fixture.ts';

const G = 2 ** 30;
type Load = Record<string, unknown> | null;
const load = (cpu: unknown, ram: unknown = 10, disks?: unknown): Load => ({ cpu, used: ram, total: 100, ...(disks === undefined ? {} : { disks }) });
/** 여유 공간은 넉넉하고 사용률만 다른 디스크 */
const disk = (label: string, percent: number) => ({ label, total: 1000 * G, available: (100 - percent) * 10 * G });

/** 실제 화면과 서버를 쓰되 기기 목록, 한도, load만 시험이 정한다. 데몬이 잰 진짜 load는 버린다. */
const control = `(() => {
  const real = window.fetch, Source = window.EventSource;
  window.__limits = []; window.__devices = [];
  window.fetch = async (url, init) => {
    const path = new URL(url, location.href).pathname;
    if (path === '/api/limits') return Response.json(window.__limits);
    const res = await real(url, init);
    if (path !== '/api/state' || !res.ok) return res;
    const state = await res.json(), base = state.devices[0];
    return Response.json({ ...state, setup: true, devices: window.__devices.map((d) => ({ ...base, id: d.name, online: true, version: state.version, ...d })) });
  };
  window.EventSource = class extends Source {
    set onmessage(f) {
      super.onmessage = (m) => { if (JSON.parse(m.data).type !== 'load') f(m); };
      window.__emit = (e) => f({ data: JSON.stringify(e) });
    }
  };
})()`;

interface Bar extends Browser {
  devices: (...list: (string | object)[]) => Promise<void>;
  load: (loads: Record<string, Load>) => Promise<void>;
  /** 보이는 차례대로 [기기 이름, 지표 …] */
  shows: (...rows: string[][]) => Promise<void>;
}
const count = (n: number) => `진행 중인 작업 ${n}개`;
async function bar(t: TestContext, limits: object[], run: (page: Bar) => Promise<void>) {
  const f = fixture(t), hub = await f.daemon('hub');
  await browser(f.home, hub.origin, async (page) => {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `${control};window.__limits=${JSON.stringify(limits)};window.__devices=[{name:'가'}]` });
    await page.open();
    await page.text('.machines .run', '재는 중');
    // 화면이 그려진 뒤에 구독하므로 첫 load가 닿을 때까지 보낸다.
    await page.wait(`(window.__emit({ type: 'load', loads: { 가: null } }), ${el('.machines .run')}.textContent.includes('값 없음'))`, '첫 load');
    await run({ ...page,
      devices: async (...list) => { await page.js(`(window.__devices = ${JSON.stringify(list.map((d) => (typeof d === 'string' ? { name: d } : d)))}, window.__emit({ type: 'devices' }))`); },
      load: async (loads) => { await page.js(`window.__emit(${JSON.stringify({ type: 'load', loads })})`); },
      shows: async (...rows) => {
        await eventually(async () => {
          assert.deepEqual(await page.js(`[...document.querySelectorAll('.machines .run > a')].map(a => [...a.children].filter(e => !e.matches('.dot')).map(e => (e.getAttribute('aria-label') ?? e.textContent).replace(/\\s+/g, ' ').trim()))`), rows);
          return true;
        }, '상단 바 내용', 4_000);
      },
    });
  });
}

test('상단 바는 경계값대로 숨기고 급한 지표와 기기를 왼쪽에 둔다', { timeout: 50_000 }, (t) => bar(t, [], async (page) => {
  // 사용률 경계. 표시는 내림하므로 글자와 판정이 어긋나지 않는다.
  for (const [value, text] of [[0, null], [49.9, null], [50, '50%'], [74.9, '74%'], [75, '75% 주의'], [89.9, '89% 주의'], [90, '90% 위험'], [100, '100% 위험']] as const) {
    await page.load({ 가: load(value) });
    await page.shows(['가', ...(text ? [`CPU ${text}`] : [])]);
    await page.load({ 가: load(1, value) });
    await page.shows(['가', ...(text ? [`RAM ${text}`] : [])]);
  }
  for (const [value, text] of [[49, null], [50, '50% 500GB 남음'], [74, '74% 260GB 남음'], [75, '75% 250GB 남음 주의'], [89, '89% 110GB 남음 주의'], [90, '90% 100GB 남음 위험']] as const) {
    await page.load({ 가: load(1, 1, [disk('data', value)]) });
    await page.shows(['가', ...(text ? [`디스크 data ${text}`] : [])]);
  }
  // 여유 공간 경계. 사용률이 낮아도 드러난다.
  for (const [total, available, text] of [[16 * G, 10 * G, null], [16 * G, 10 * G - 1, '37% 9.9GB 남음 주의'], [5 * G, 3 * G, '40% 3.0GB 남음 주의'], [5 * G, 3 * G - 1, '40% 2.9GB 남음 위험'],
    [G, 0.9 * G, '9% 921MB 남음 위험'], [100 * G, 0, '100% 0MB 남음 위험'], [4096 * G, 2048 * G, '50% 2.0TB 남음']] as const) {
    await page.load({ 가: load(1, 1, [{ label: 'small', total, available }]) });
    await page.shows(['가', ...(text ? [`디스크 small ${text}`] : [])]);
  }

  // 지표의 차례: 위험, 주의, 일반. 같은 위험도는 CPU, RAM, 받은 순서의 디스크이고 값의 크기로 바꾸지 않는다.
  const disks = [disk('/', 60), disk('/Volumes/ssd4tb/', 95), disk('C:\\', 80), disk('low', 20)];
  await page.load({ 가: load(55, 80, disks) });
  await page.shows(['가', '디스크 ssd4tb 95% 50GB 남음 위험', 'RAM 80% 주의', '디스크 C: 80% 200GB 남음 주의', 'CPU 55%', '디스크 / 60% 400GB 남음']);
  const tip = await page.js<string>(`${el('.machines .run > a')}.title`);
  for (const text of ['CPU 55%', '메모리 80%', '디스크 /Volumes/ssd4tb/ 95%, 50GB 남음 (위험)', '디스크 low 20%, 800GB 남음']) assert.ok(tip.includes(text), `${text}: ${tip}`);

  // 기기의 차례는 가장 급한 지표로 정하고, 같은 위험도에서는 목록 순서를 지킨다.
  await page.devices('가', '나', '다', '라');
  await page.load({ 가: load(1), 나: load(76), 다: load(1, 1, [disk('d', 91)]), 라: load(88) });
  const order = [['다', '디스크 d 91% 90GB 남음 위험'], ['나', 'CPU 76% 주의'], ['라', 'CPU 88% 주의'], ['가']];
  await page.shows(...order);
  await page.load({ 가: load(1), 나: load(89), 다: load(1, 1, [disk('d', 99)]), 라: load(75) });
  await page.shows(['다', '디스크 d 99% 10GB 남음 위험'], ['나', 'CPU 89% 주의'], ['라', 'CPU 75% 주의'], ['가']);
  await page.load({ 가: load(95), 나: load(1), 다: load(60), 라: load(1) });
  await page.shows(['가', 'CPU 95% 위험'], ['다', 'CPU 60%'], ['나'], ['라']);
  await page.load({ 가: load(3), 나: load(1), 다: load(4), 라: load(49, 49, [disk('d', 49)]) });
  await page.shows(['가'], ['나'], ['다'], ['라']);
  assert.equal(await page.js(`document.querySelectorAll('.machines .run > a[href="/devices"] .dot.done').length`), 4, '모두 안전해도 이름과 연결점, 링크는 남는다');
}));

test('상단 바는 꺼짐·값 없음·옛 버전과 잘못된 값을 견디고 좁은 화면과 키보드에서도 쓸 수 있다', { timeout: 50_000 }, (t) => bar(t,
  [{ device: '가', backend: 'claude', at: 1, windows: [{ name: '5시간', usedPercent: 12 }, { name: '주간', usedPercent: 92 }] }], async (page) => {
    const quota = `${el('.quota')}.innerHTML`, style = `JSON.stringify([...document.querySelectorAll('.quota .mini, .quota .mini i')].map(e => [getComputedStyle(e).display, e.getBoundingClientRect().width, e.getBoundingClientRect().height]))`;
    await page.wait(`document.querySelectorAll('.quota .mini').length === 2`, '하단 바 한도');
    const before = await page.js(quota), sizes = await page.js(style);
    assert.deepEqual(await page.js(`[...document.querySelectorAll('.quota .mini')].map(e => [e.className.trim(), e.textContent])`), [['mini', '5시간12%'], ['mini bad', '주간92%']], '하단 바는 안전한 값도 보이고 순서를 바꾸지 않는다');

    const old = { name: '옛', version: '0.0.1' };
    await page.devices('가', { name: '나', online: false }, '다', '라', old);
    await page.load({ 가: load(5), 나: load(99), 다: null, 옛: load(80) });
    await page.shows(['옛', '0.0.1', 'CPU 80% 주의'], ['가'], ['나', '꺼짐'], ['다', '값 없음'], ['라', '재는 중']);
    assert.match(await page.js(`document.querySelector('.machines .run > a').title`), /버전이 다릅니다/);
    await page.devices('가', '나', '다', '라', old);
    await page.shows(['나', 'CPU 99% 위험'], ['옛', '0.0.1', 'CPU 80% 주의'], ['가'], ['다', '값 없음'], ['라', '재는 중']);

    // disks를 모르는 옛 데몬, 빈 배열, 깨진 값
    await page.devices('가', '나', '다', '라');
    await page.load({ 가: load(60), 나: load(60, 10, []), 다: load(60, 10, 'x'), 라: {} });
    await page.shows(['가', 'CPU 60%'], ['나', 'CPU 60%'], ['다', 'CPU 60%'], ['라', '값 없음']);
    await page.load({
      가: load(null, 60), 나: { cpu: -1, used: 5, total: 0, disks: [disk('ok', 80)] }, 다: load(140, 'x'),
      라: load(1, 1, [null, 7, {}, { label: 'a', total: 0, available: 0 }, { label: 'b', total: 10, available: 20 }, { label: 'c', total: 10, available: -1 }, { label: 'd', total: '9', available: 1 }, { total: 1000 * G, available: 200 * G }]),
    });
    await page.shows(['다', 'CPU 100% 위험', 'RAM 값 없음'], ['나', '디스크 ok 80% 200GB 남음 주의', 'CPU 값 없음', 'RAM 값 없음'], ['라', '디스크 80% 200GB 남음 주의'], ['가', 'RAM 60%', 'CPU 값 없음']);

    // 키보드로 보던 기기는 자리가 바뀌어도 초점과 초점 표시를 지킨다.
    const key = async (name: string, code: number) => { for (const type of ['rawKeyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code }); };
    const focused = `document.activeElement.querySelector('b')?.textContent + document.activeElement.matches(':focus-visible')`;
    const calm = { 가: load(1), 나: load(1), 다: load(1), 라: load(1) };
    await page.load(calm);
    await page.shows(['가'], ['나'], ['다'], ['라']);
    for (const name of ['Agent Office Zeta', '가', '나', '다', '라']) { await key('Tab', 9); assert.equal(await page.js(focused), `${name}true`); }
    for (const native of [true, false]) {
      // Preact는 moveBefore가 있으면 초점을 지키며 옮긴다. 없는 브라우저도 같아야 한다.
      if (!native) await page.js(`void (Element.prototype.moveBefore = undefined)`);
      for (const name of ['라', '다', '나', '가', '라']) {
        await page.load({ ...calm, [name]: load(95) });
        await page.shows([name, 'CPU 95% 위험'], ...['가', '나', '다', '라'].filter((x) => x !== name).map((x) => [x]));
        assert.equal(await page.js(focused), '라true', `${name}이(가) 앞으로 올 때${native ? '' : ' (moveBefore 없음)'}`);
      }
    }

    // 읽기: 주의와 위험은 글자로 읽히고, 낱말이 붙지 않으며, 막대는 읽지 않는다.
    await page.load({ ...calm, 라: load(95, 10, [disk('아주긴볼륨이름'.repeat(6), 80)]) });
    await page.shows(['라', 'CPU 95% 위험', `디스크 ${'아주긴볼륨이름'.repeat(6)} 80% 200GB 남음 주의`], ['가'], ['나'], ['다']);
    const { nodes } = await page.send('Accessibility.getFullAXTree');
    const names: string[] = nodes.filter((n: any) => n.role?.value === 'link').map((n: any) => n.name.value.replace(/\s+/g, ' '));
    assert.ok(names.some((n) => /^라 CPU 95% 위험 디스크 \S+ 80% 200GB 남음 주의$/.test(n)), names.join('\n'));

    const fits = `(() => { const s = ${el('.machines')}.getBoundingClientRect(), a = document.querySelector('.machines .run > a'), m = a.querySelector('.mini.bad').getBoundingClientRect(), v = a.querySelector('.volume');
      return { page: document.documentElement.scrollWidth <= innerWidth, first: m.left >= 0 && m.right <= innerWidth, line: s.height < 48, cut: v.scrollWidth > v.clientWidth, em: getComputedStyle(a.querySelector('.bad em')).display !== 'none' }; })()`;
    for (const width of [1440, 360, 320]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 740, deviceScaleFactor: 1, mobile: width < 720 });
      await page.wait(`innerWidth === ${width}`, `${width}px 화면`);
      assert.deepEqual(await page.js(fits), { page: true, first: true, line: true, cut: true, em: true }, `${width}px`);
      // 좁아서 밀려난 기기도 키보드로 닿으면 보이는 곳으로 온다.
      assert.equal(await page.js(`(() => { const a = document.querySelector('.machines .run > a:last-child'); document.activeElement.blur(); a.focus(); const r = a.getBoundingClientRect(), ok = r.left >= 0 && r.right <= innerWidth + 1; document.querySelector('.machines .run').scrollLeft = 0; return ok; })()`), true, `${width}px 마지막 기기`);
    }
    assert.equal(await page.js(quota), before, '하단 바는 그대로다');
    assert.equal(await page.js(style), sizes);

    await page.click('.machines .run > a');
    await page.wait(`location.pathname === '/devices'`, '기기 화면');
    await page.load({ ...calm, 가: load(77) });
    await page.shows(['가', 'CPU 77% 주의'], ['나'], ['다'], ['라']);
  }));

test('상단 바는 온라인 기기 이름 옆에 진행 중인 작업 수를 보이고 순서에는 넣지 않는다', { timeout: 50_000 }, (t) => bar(t, [], async (page) => {
  // 재는 중에도, 지표를 모두 숨겨도, 값이 없어도 보인다. 0과 없는 값, 잘못된 값은 숨긴다.
  const devices = (a: object, b: object = {}) => page.devices({ name: '가', ...a }, { name: '나', ...b }, { name: '다', runningTasks: 0 }, { name: '라', runningTasks: '3' }, { name: '마', runningTasks: -1 });
  await page.load({});
  await devices({}, { runningTasks: 2 });
  await page.shows(['가', '재는 중'], ['나', count(2), '재는 중'], ['다', '재는 중'], ['라', '재는 중'], ['마', '재는 중']);
  const calm = { 가: load(1), 나: load(1), 다: load(1), 라: load(1), 마: load(1) };
  await page.load(calm);
  await page.shows(['가'], ['나', count(2)], ['다'], ['라'], ['마']);
  await page.load({ ...calm, 나: null });
  await page.shows(['가'], ['나', count(2), '값 없음'], ['다'], ['라'], ['마']);

  // 작업이 많아도 앞으로 오지 않고, 급한 지표가 앞선다.
  await page.load({ ...calm, 다: load(80) });
  await devices({ runningTasks: 1 }, { runningTasks: 120, version: '0.0.1' });
  await page.shows(['다', 'CPU 80% 주의'], ['가', count(1)], ['나', count(120), '0.0.1'], ['라'], ['마']);

  // 꺼지면 세지 않고, 다시 켜지면 보이고, 끝나면 사라진다.
  const second = `[...document.querySelectorAll('.machines .run > a')].find(a => a.querySelector('b').textContent === '나')`;
  await devices({ runningTasks: 1 }, { runningTasks: 2, online: false });
  await page.shows(['다', 'CPU 80% 주의'], ['가', count(1)], ['나', '꺼짐'], ['라'], ['마']);
  assert.doesNotMatch(await page.js(`${second}.title`), /진행 중/);
  await devices({ runningTasks: 0 }, { runningTasks: 2 });
  await page.shows(['다', 'CPU 80% 주의'], ['가'], ['나', count(2)], ['라'], ['마']);

  // 보이는 것은 아이콘과 숫자이고, 읽는 이름과 설명은 온라인 점과 따로 있다.
  assert.deepEqual(await page.js(`(() => { const a = ${second}, n = a.querySelector('.project-count'); return [n.textContent, n.querySelectorAll('svg[aria-hidden="true"] path').length, n.previousElementSibling.textContent, a.querySelectorAll('.dot.done').length]; })()`), ['2', 1, '나', 1]);
  assert.match(await page.js(`${second}.title`), /\n진행 중인 작업 2개\nCPU 1%/);
  const { nodes } = await page.send('Accessibility.getFullAXTree');
  const link = nodes.find((n: any) => n.role?.value === 'link' && /^나 /.test(n.name.value));
  assert.equal(link?.name.value.replace(/\s+/g, ' ').trim(), '나 진행 중인 작업 2개');
  assert.match(link.description.value, /진행 중인 작업 2개/);

  await devices({}, { runningTasks: 12 });
  await page.load({ ...calm, 나: load(95) });
  await page.shows(['나', count(12), 'CPU 95% 위험'], ['가'], ['다'], ['라'], ['마']);
  for (const width of [360, 320]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 740, deviceScaleFactor: 1, mobile: true });
    await page.wait(`innerWidth === ${width}`, `${width}px 화면`);
    assert.deepEqual(await page.js(`(() => { const a = ${second}, box = (s) => a.querySelector(s).getBoundingClientRect(), n = box('.project-count'), i = box('.project-count .icon'), m = box('.mini.bad');
      return { page: document.documentElement.scrollWidth <= innerWidth, icon: i.width > 8 && i.left >= n.left, order: box('b').right <= n.left && n.right <= m.left, shown: m.right <= innerWidth, line: ${el('.machines')}.getBoundingClientRect().height < 48 }; })()`),
      { page: true, icon: true, order: true, shown: true, line: true }, `${width}px`);
  }
}));
