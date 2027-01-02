import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { fixture } from './fixture.ts';

type Info = { current: string; latest?: string; method: string; status: string; detail?: string };
const LABELS = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi', agy: 'Antigravity' };
const backends = Object.entries(LABELS).map(([id, label]) => ({ id, label, kind: 'cli', ready: true, detail: '0.0.0' }));
const info = (status: string, more: Partial<Info> = {}): { at: number; pending: boolean; versionInfo: Info } => ({ at: 1, pending: false, versionInfo: { current: '1.0.0', latest: status === 'current' ? '1.0.0' : '1.1.0', method: 'npm', status, ...more } });
const health = (clis: object, more = {}) => ({ on: true, hours: 24, autoUpdate: false, autoInstall: false, at: 1, next: null, busy: false, clis, ...more });
const LIST = [
  { id: 'hub', name: '허브', self: true, platform: 'darwin', health: health({ claude: info('available', { method: 'native' }), codex: info('available', { method: 'npm:latest' }), pi: info('manual', { method: 'homebrew:claude-code@latest', detail: 'brew upgrade로 업데이트하세요' }), agy: info('unknown', { latest: undefined, method: 'unknown', detail: '응답이 없습니다' }) }) },
  { id: 'far', name: '아주-긴-이름의-연구실-기기'.repeat(4), platform: 'win32', health: health({ codex: info('available', { current: '1.0.0-beta.20270101.abcdef0123456789', latest: '1.1.0-beta.20270102.abcdef0123456789', method: 'homebrew:codex' }), claude: info('current', { method: 'native:stable' }), pi: info('manual', { method: 'winget' }), agy: info('manual', { method: 'system' }) }) },
  { id: 'old', name: '예전 기기', platform: 'linux', version: '0.7.0', health: { on: true, hours: 24, autoUpdate: false, at: 1, next: null, busy: false, clis: { claude: { at: 1, problem: '이 버전을 더 쓸 수 없습니다', since: 1, update: 'available-here' }, codex: { at: 1 } } } },
  { id: 'ancient', name: '점검 없는 기기', platform: 'linux', version: '0.3.0' },
  { id: 'off', name: '꺼진 기기', platform: 'linux', online: false, health: health({ codex: info('available') }) },
];

/** 서버와 화면은 진짜이고 기기 목록과 기기에 보내는 요청만 대역이다. 실제 CLI는 부르지 않는다. */
const control = `(() => {
  const real = window.fetch, Source = window.EventSource;
  window.__devices = ${JSON.stringify(LIST)}; window.__calls = []; window.__refuse = {};
  window.fetch = async (url, init) => {
    const path = new URL(url, location.href).pathname, m = /^\\/api\\/devices\\/([^/]+)\\/call$/.exec(path);
    if (path === '/api/limits') return Response.json([]);
    if (m) {
      const body = JSON.parse(init.body), no = window.__refuse[m[1] + ' ' + body.params?.backend];
      window.__calls.push([m[1], body.method, body.params]);
      return Response.json(no ? { error: no } : {}, { status: no ? 409 : 200 });
    }
    const res = await real(url, init);
    if (path !== '/api/state' || !res.ok) return res;
    const state = await res.json();
    return Response.json({ ...state, setup: true, devices: window.__devices.map((d) => ({ online: true, self: false, lastSeen: 1, version: state.version, runningTasks: 0, queuedTasks: 0, folders: [], backends: ${JSON.stringify(backends)}, ...d })) });
  };
  window.EventSource = class extends Source { set onmessage(f) { super.onmessage = f; window.__emit = (e) => f({ data: JSON.stringify(e) }); } };
  window.__set = (id, cli, more, top) => {
    window.__devices = window.__devices.map((d) => d.id !== id ? d : { ...d, health: { ...d.health, ...top, clis: { ...d.health.clis, ...(cli && { [cli]: { ...d.health.clis[cli], ...more } }) } } });
    window.__emit({ type: 'devices' });
  };
})()`;

interface Page extends Browser {
  /** 기기가 알려 온 CLI 상태 */
  set: (id: string, cli: string | null, more?: object, top?: object) => Promise<void>;
  calls: () => Promise<[string, string, any][]>;
  called: (n: number) => Promise<void>;
  finish: (id: string, cli: string, error?: string) => Promise<void>;
}
async function page(t: TestContext, run: (b: Page) => Promise<void>) {
  const f = fixture(t), hub = await f.daemon('hub');
  await browser(f.home, hub.origin, async (b) => {
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: control });
    await b.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await b.open('/devices');
    await b.wait(`document.querySelectorAll('.device').length === ${LIST.length}`, '기기 카드');
    let at = 1;
    const set: Page['set'] = (id, cli, more = {}, top = {}) => b.js(`void window.__set(${[id, cli, more, top].map((x) => JSON.stringify(x)).join(', ')})`);
    await run({ ...b, set,
      calls: () => b.js('window.__calls'),
      called: (n) => b.wait(`window.__calls.length === ${n}`, `요청 ${n}개`),
      finish: (id, cli, error) => b.js(`void window.__set(${JSON.stringify(id)}, ${JSON.stringify(cli)}, ${JSON.stringify({ at: ++at, pending: false, ...(error ? { updateError: error } : { versionInfo: info('current', { current: '1.1.0', latest: '1.1.0' }).versionInfo }) })}, { updating: undefined })`),
    });
  });
}
const panel = (id: string) => `#device-${id}-ai`, cli = (id: string, n: number) => `${panel(id)} .backends > div:nth-child(${n})`, all = '.cli-all';
const unfold = (b: Browser, id: string) => b.click(`.device:nth-of-type(${LIST.findIndex((d) => d.id === id) + 2}) [data-opens=ai]`);
const names = (b: Browser, selector: string) => b.js<string[]>(`[...document.querySelectorAll(${JSON.stringify(`${selector} button`)})].map((x) => x.getAttribute('aria-label') ?? x.textContent)`);
const pause = (b: Browser) => b.js('new Promise((ok) => setTimeout(ok, 500))');

test('CLI마다 현재·최신 버전, 설치 방식, 상태를 보이고 예전 기기와 꺼진 기기를 구분한다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  const labels = await b.js<string[]>(`[...document.querySelectorAll('[data-opens=ai]')].map((x) => x.getAttribute('aria-label'))`);
  assert.match(labels[0], /^허브 AI 도구, 업데이트 가능 2개$/);
  assert.match(labels[2], /확인 필요 1개, 업데이트 가능 1개$/);
  assert.match(labels[4], /AI 도구$/, '꺼진 기기는 업데이트할 수 없다');
  assert.equal(await b.js(`document.querySelectorAll('.device-panel').length`), 0, '접혀 있다');
  for (const { id } of LIST) await unfold(b, id);
  for (const [n, parts] of [[1, ['1.0.0 → 1.1.0', '업데이트 가능 · 공식 설치 프로그램']], [2, ['업데이트 가능 · npm']], [3, ['1.0.0 → 1.1.0', '수동 업데이트 · Homebrew (claude-code@latest)', 'brew upgrade로']], [4, ['1.0.0', '최신 버전 조회 실패 · 설치 방식 모름', '응답이 없습니다']]] as const) for (const x of parts) await b.text(cli('hub', n), x);
  assert.deepEqual(await names(b, `${panel('hub')} .backends`), ['Claude Code 업데이트', 'Codex 업데이트']);
  for (const [n, x] of [[1, '최신 · 공식 설치 프로그램 (stable)'], [2, '업데이트 가능 · Homebrew (codex)'], [3, '수동 업데이트 · WinGet'], [4, '수동 업데이트 · 운영체제 패키지']] as const) await b.text(cli('far', n), x);
  await b.text(panel('old'), '이 버전을 더 쓸 수 없습니다'); await b.text(panel('old'), '데몬을 업데이트하면');
  assert.deepEqual(await names(b, `${panel('old')} .backends`), ['Claude Code 업데이트'], '예전 기기의 필수 업데이트는 그대로다');
  await b.text(panel('ancient'), '예전 버전이라'); assert.deepEqual(await names(b, panel('ancient')), ['설치된 도구 다시 찾기']);
  await b.text(panel('off'), '1.0.0 → 1.1.0'); await b.text(panel('off'), '마지막으로 받은 결과'); assert.deepEqual(await names(b, panel('off')), []);
  await b.text(all, 'AI CLI 4개, 기기 3대');
}));

test('하나씩 업데이트하고, 예약과 취소, 진행, 실패를 그 자리에서 알린다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  const button = `${cli('hub', 2)} button`;
  await unfold(b, 'hub');
  await b.wait(`!!${el(button)}`, '업데이트 단추');
  await b.js(`void (window.__button = ${el(button)}, __button.focus(), __button.click(), __button.click())`);
  await b.called(1);
  await b.set('hub', 'codex', { pending: true });
  await b.text(cli('hub', 2), '업데이트 예약됨');
  await pause(b);
  assert.deepEqual(await b.calls(), [['hub', 'health.update', { backend: 'codex' }]], '두 번 눌러도 한 번 보낸다');
  assert.equal(await b.js(`document.activeElement === ${el(button)} && window.__button === ${el(button)}`), true, '초점이 남는다');
  assert.equal(await b.js(`${el(button)}.getAttribute('aria-label')`), 'Codex 업데이트 예약 취소');
  await b.click(button); await b.called(2);
  assert.deepEqual((await b.calls())[1], ['hub', 'health.cancel', { backend: 'codex' }]);
  await b.set('hub', 'codex', { pending: false }, { updating: 'codex' });
  await b.text(`${cli('hub', 2)} [role=status]`, '업데이트하는 중');
  await pause(b); await b.click(button); await pause(b);
  assert.equal((await b.calls()).length, 2, '업데이트하는 동안에는 보내지 않는다');
  await b.finish('hub', 'codex', '설치 권한이 없습니다');
  await b.text(cli('hub', 2), '업데이트 실패: 설치 권한이 없습니다');
  await b.button(button, '다시 시도'); await b.called(3);
  await b.finish('hub', 'codex');
  await b.text(cli('hub', 2), '최신 · npm');
  assert.equal(await b.js(`!!${el(button)}`), false);
  await b.js(`void (window.__refuse['hub claude'] = '지금은 업데이트할 수 없습니다')`);
  await b.click(`${cli('hub', 1)} button`); await b.text('.toasts', '지금은 업데이트할 수 없습니다');
  await b.button(`${panel('hub')} button`, '지금 점검'); await b.called(5);
  assert.deepEqual((await b.calls())[4].slice(0, 2), ['hub', 'health.check']);
}));

test('모두 업데이트는 기기마다 차례로, 기기끼리는 함께 하고, 실패를 그 CLI에만 두고 요약한다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  await b.js(`void (window.__refuse['old claude'] = '하던 일이 있습니다')`);
  await b.button(`${all} button`, '모두 업데이트');
  assert.equal((await b.calls()).length, 0, '한 번 더 눌러야 시작한다');
  await b.button(`${all} button`, '4개 업데이트 시작');
  await b.called(3);
  const sent = async () => (await b.calls()).map(([id, , p]) => `${id} ${p.backend}`).sort();
  assert.deepEqual(await sent(), ['far codex', 'hub claude', 'old claude'], '기기마다 하나, 꺼진 기기는 빼고');
  await b.text(all, 'Claude Code 실패 (하던 일이 있습니다)'); await b.text(all, '대기 1');
  await b.set('hub', null, {}, { updating: 'claude' }); await b.set('far', null, {}, { updating: 'codex' });
  await pause(b);
  // 다른 화면에 있어도 이어진다.
  await b.click('.side a[href="/usage"]'); await b.wait(`!${el('.devices')}`, '다른 화면');
  await b.finish('hub', 'claude', '내려받지 못했습니다');
  await b.called(4);
  assert.equal((await sent()).at(-2), 'hub codex', '실패해도 다음 CLI로 간다');
  await b.click('.side a[href="/devices"]');
  await b.text(all, '내려받지 못했습니다');
  await b.finish('far', 'codex'); await b.text(all, 'Codex 완료 (1.1.0)');
  await b.set('hub', null, {}, { updating: 'codex' }); await pause(b); await b.finish('hub', 'codex');
  await b.text(`${all} [role=status]`, '일괄 업데이트 끝: 완료 2, 실패 2');
  await b.button(`${all} button`, '결과 닫기');
  await b.text(all, 'AI CLI 2개, 기기 2대');
}));

test('일괄 업데이트는 예약된 것을 두고 나아가고, 남은 것을 취소한다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  const start = async (n: number) => { await b.button(`${all} button`, '모두 업데이트'); await b.button(`${all} button`, `${n}개 업데이트 시작`); };
  await start(4); await b.called(3);
  await b.set('hub', 'claude', { pending: true }); await b.called(4);
  await b.text(all, 'Claude Code 예약됨');
  await b.set('hub', null, {}, { updating: 'codex' }); await b.text(all, 'Codex 업데이트하는 중');
  await b.button(`${all} button`, '남은 업데이트 취소'); await b.called(5);
  assert.deepEqual((await b.calls())[4], ['hub', 'health.cancel', { backend: 'claude' }]);
  await b.text(all, 'Claude Code 취소');
  await b.set('hub', 'claude', { pending: false });
  await b.finish('hub', 'codex'); await b.finish('far', 'codex'); await b.finish('old', 'claude');
  await b.text(`${all} [role=status]`, '일괄 업데이트 끝');

  // 아직 보내지 않은 것은 취소하면 보내지 않는다.
  await b.set('hub', 'codex', info('available'));
  await b.text(all, 'AI CLI 3개, 기기 2대');
  await start(3); await b.called(7);
  await b.button(`${all} button`, '남은 업데이트 취소'); await b.text(all, 'Codex 취소 (시작하지 않았습니다)');
  await b.finish('hub', 'claude'); await pause(b);
  assert.equal((await b.calls()).length, 7);
}));

test('일괄 업데이트 중에 페이지를 닫으면 보내지 않은 것이 있을 때만 묻고, 다시 열면 남은 것을 이어 할 수 있다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  const asks = () => b.js<boolean>(`!dispatchEvent(new Event('beforeunload', { cancelable: true }))`);
  assert.equal(await asks(), false);
  await b.button(`${all} button`, '모두 업데이트'); await b.button(`${all} button`, '4개 업데이트 시작'); await b.called(3);
  await b.text(all, '이미 시작했거나 예약된 것은 기기에서 이어집니다');
  assert.equal(await asks(), true, 'hub의 codex가 남았다');
  await b.finish('hub', 'claude'); await b.called(4);
  assert.equal(await asks(), false, '모두 보냈으면 기기가 이어서 한다');
  await b.open('/devices');
  await b.text(all, 'AI CLI 4개, 기기 3대');
  assert.deepEqual(await b.calls(), [], '다시 열어도 저절로 보내지 않는다');
}));

test('일괄 업데이트 중에 끊긴 기기와 따로 취소한 예약도 끝맺고, 잠깐 끊긴 것은 기다린다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  const online = (id: string, on: boolean) => b.js(`void (window.__devices = window.__devices.map((d) => d.id === ${JSON.stringify(id)} ? { ...d, online: ${on} } : d), window.__emit({ type: 'devices' }))`);
  const later = (ms: number) => b.js(`void (window.__now ??= Date.now, window.__skew = (window.__skew ?? 0) + ${ms}, Date.now = () => window.__now.call(Date) + window.__skew)`);
  await b.button(`${all} button`, '모두 업데이트'); await b.button(`${all} button`, '4개 업데이트 시작'); await b.called(3);
  await b.set('far', 'codex', { pending: true }); await b.text(all, 'Codex 예약됨');
  await b.set('far', 'codex', { pending: false });
  await online('hub', false); await b.wait(`document.querySelector('.device').classList.contains('off')`, '꺼짐'); await pause(b);
  await online('hub', true); await b.wait(`!document.querySelector('.device').classList.contains('off')`, '켜짐'); await pause(b);
  assert.equal(await b.js(`${el(all)}.textContent.includes('실패')`), false, '잠깐 끊긴 것은 실패가 아니다');
  await b.finish('old', 'claude');
  await online('hub', false); await b.wait(`document.querySelector('.device').classList.contains('off')`, '꺼짐'); await pause(b);
  await later(31_000);
  await b.text(all, '결과를 확인하지 못했습니다'); await b.text(all, '기기가 꺼져 있어 시작하지 못했습니다'); await b.text(all, '예약이 취소되었습니다');
  await b.text(`${all} [role=status]`, '일괄 업데이트 끝');
  assert.equal((await b.calls()).length, 3);
}));

test('자동 설치는 기기마다 고르고 기본은 꺼져 있으며, 필수 업데이트 설정과 따로 저장한다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  const dialog = 'dialog[open]', boxes = `[...document.querySelectorAll('${dialog} input[type=checkbox]')].map((x) => [x.parentElement.textContent, x.checked])`;
  await unfold(b, 'hub'); await unfold(b, 'old');
  await b.button(`${panel('hub')} button`, '점검 설정');
  await b.text(dialog, '새 버전이 나오면 자동으로 설치');
  assert.deepEqual((await b.js<[string, boolean][]>(boxes)).map((x) => x[1]), [true, false, false]);
  await b.click(`${dialog} label.check:nth-of-type(4) input`);
  await b.button(`${dialog} button`, '저장'); await b.called(1);
  assert.deepEqual((await b.calls())[0], ['hub', 'health.set', { on: true, hours: 24, autoUpdate: false, autoInstall: true }]);
  await b.wait(`!${el(dialog)}`, '닫힌 창');
  await b.button(`${panel('old')} button`, '점검 설정');
  await b.text(dialog, 'Claude Code가 더 쓸 수 없는');
  assert.equal((await b.js<unknown[]>(boxes)).length, 2, '예전 기기에는 보이지 않는다');
  await b.button(`${dialog} button`, '저장'); await b.called(2);
  assert.deepEqual((await b.calls())[1][2], { on: true, hours: 24, autoUpdate: false });
}));

test('좁은 화면에서도 넘치지 않고 단추를 누르기 쉬우며 이름이 있다', { timeout: 60_000 }, (t) => page(t, async (b) => {
  for (const { id } of LIST) await unfold(b, id);
  await b.set('hub', 'claude', { pending: true }); await b.set('far', 'codex', { updateError: '긴오류'.repeat(60) });
  await b.text(panel('far'), '업데이트 실패');
  await b.js(`void (window.__refuse['far codex'] = '긴오류'.repeat(60))`);
  await b.button(`${all} button`, '모두 업데이트'); await b.button(`${all} button`, '3개 업데이트 시작'); await b.text(all, '실패 1');
  for (const width of [1440, 768, 390, 320]) {
    await b.send('Emulation.setDeviceMetricsOverride', { width, height: 1800, deviceScaleFactor: 1, mobile: width < 720 });
    await b.wait(`innerWidth === ${width}`, `${width}px`);
    if (process.env.AOZ_TEST_SHOTS) writeFileSync(join(process.env.AOZ_TEST_SHOTS, `cli-${width}.png`), Buffer.from((await b.send('Page.captureScreenshot')).data, 'base64'));
    assert.deepEqual(await b.js(`(() => {
      const bad = [], box = (e) => e.getBoundingClientRect();
      if (document.documentElement.scrollWidth > innerWidth) bad.push('가로로 넘침');
      for (const host of document.querySelectorAll('.device, .cli-all')) for (const e of host.querySelectorAll('.device-panel *, .cli-all *')) if (box(e).width && (box(e).right > box(host).right + .5 || box(e).left < box(host).left - .5)) bad.push('칸 밖: ' + e.className + e.textContent.slice(0, 20));
      for (const e of document.querySelectorAll('.device-panel button, .cli-all button')) { if (innerWidth <= 720 && box(e).height < 44) bad.push('작은 단추: ' + e.textContent); if (!(e.getAttribute('aria-label') ?? e.textContent).trim()) bad.push('이름 없는 단추'); }
      return bad;
    })()`), [], `${width}px`);
  }
}));
