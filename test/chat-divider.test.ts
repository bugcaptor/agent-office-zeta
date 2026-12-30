import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { FakeDevice, home, until } from './helpers.ts';
import { saveConfig } from '../src/config.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store, type Role } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { chromeSession, eventually } from './chat-chrome.ts';

const minute = 60_000;

test('대화 구분선: 브라우저 현지 자정·요일, 실제 1시간 경계, DST, 잘못된 시각, 다국어', () => {
  const helper = new URL('../web/chat-divider.js', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { chatDivider } from ${JSON.stringify(helper)};
    const ko = chatDivider('ko-KR'), en = chatDivider('en-US');
    const a = Date.parse('2026-12-31T05:00:00Z'), minute = ${minute}; // New York midnight
    assert.equal(ko(a - 1, a).label, '2026년 12월 31일 목요일');
    assert.equal(ko(a - 4 * 60 * minute, a).label, '2026년 12월 31일 목요일');
    assert.equal(en(a - 1, a).label, 'Thursday, December 31, 2026');
    assert.equal(ko(a, a + 60 * minute - 1), null);
    assert.equal(ko(a, a + 60 * minute).label, '1시간 후');
    assert.equal(ko(a, a + 61 * minute - 1).label, '1시간 후');
    assert.equal(ko(a, a + 155 * minute).label, '2시간 35분 후');
    assert.equal(en(a, a + 155 * minute).label, '2 hours 35 minutes later');
    assert.match(chatDivider('de-DE')(a, a + 155 * minute).label, /^\\+2 Stunden.*35 Minuten$/);
    assert.equal(ko(a, a), null);
    assert.equal(ko(a + minute, a), null); // reversed within the same day
    for (const bad of [undefined, null, NaN, Infinity, 1e16, String(a)]) {
      assert.equal(ko(bad, a), null);
      assert.equal(ko(a, bad), null);
    }
    const between = (from, to) => ko(Date.parse(from), Date.parse(to));
    assert.equal(between('2026-03-08T06:30Z', '2026-03-08T07:00Z'), null); // 01:30 -> 03:00, only 30 minutes
    assert.equal(between('2026-11-01T05:30Z', '2026-11-01T06:30Z').label, '1시간 후'); // repeated 01:30
  `], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

const chrome = process.env.AOZ_TEST_CHROME;
const pid = 'prj_000000000001', other = 'prj_000000000002';

test('Chrome 대화 구분선: 이전 이력과 스크롤 앵커, 스트림과 재접속, 프로젝트 전환, 모바일 다크 모드', { skip: !chrome, timeout: 45_000 }, async (t) => {
  const store = new Store(':memory:'), dev = new FakeDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  dev.onEvent = (id, seq, event) => devices.onEvent(dev.id, id, seq, event);
  saveConfig({ setup: true });
  const midnight = Date.parse('2026-12-30T15:00:00Z'); // Dec 31 00:00 in Seoul, the previous UTC date
  const project = { device_id: dev.id, backend: 'claude', work_backend: 'claude', created_at: midnight };
  store.insert('projects', { ...project, id: pid, name: '구분선 대화' });
  store.insert('projects', { ...project, id: other, name: '별도 대화' });
  const put = (created_at: number, body: string, role: Role = 'assistant', project_id = pid) =>
    store.insert('messages', { created_at, body, role, project_id, state: 1, meta: role === 'event' ? { kind: 'message', from: '테스트' } : {} });
  const old = put(midnight - 1, '앞 날짜 마지막 글');
  const first = put(midnight, '새 날짜 첫 글');
  const almost = put(midnight + 60 * minute - 1, '한 시간 미만');
  const lastAt = midnight + 120 * minute - 1;
  const exact = put(lastAt, '보이는 이벤트도 대화 항목', 'event');
  for (let i = 0; i < 47; i++) put(lastAt, `채우기 ${i}`);
  put(lastAt, '다른 프로젝트 첫 글', 'assistant', other);
  const hub = new HttpHub({ store, devices, engine, device: dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => { hub.close(); store.close(); });
  await hub.listen(true);
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port;
  await chromeSession(chrome!, join(home, 'chat-divider'), async ({ send, js, errors }) => {
    const row = (id: number) => `document.querySelector('[data-message-id="${id}"]')`;
    const before = (el: string) => `${el}?.previousElementSibling?.matches('.chat-time-divider') ? ${el}.previousElementSibling.textContent : null`;
    const labels = `[...document.querySelectorAll('.thread > .chat-time-divider')].map(e => e.textContent)`;
    const bottom = `s.scrollHeight - s.clientHeight - s.scrollTop < 2`;
    const wait = (condition: string, label: string) => eventually(() => js(condition), label).catch(async (err) => {
      throw new Error(`${err.message}; ${JSON.stringify(await js(`({ labels: ${labels}, tail: document.querySelector('.thread')?.lastElementChild?.textContent, scrolled: window.s && (${bottom}) })`))}; ${errors.join('; ')}`);
    });
    await send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Seoul' });
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 680, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/p/${pid}` });
    await wait(`!!${row(first)} && document.querySelector('.history-older')`, '최신 페이지와 이전 기록 버튼');
    assert.deepEqual(await js(labels), ['1시간 후']);
    assert.equal(await js(before(row(first))), null, '앞 기록을 모르면 첫 줄에는 표시하지 않음');
    assert.equal(await js(before(row(almost))), null);
    assert.equal(await js(before(row(exact))), '1시간 후');
    const top = await js(`window.s = document.querySelector('.chat > .scroll'); s.scrollTop = 0; (window.held = ${row(first)}).getBoundingClientRect().top`);
    await js(`document.querySelector('.history-older').click()`);
    await wait(`!!${row(old)} && ${row(first)}.previousElementSibling?.querySelector('time')`, '앞 이력과 함께 현지 날짜 경계 표시');
    assert.deepEqual(await js(labels), ['2026년 12월 31일 목요일', '1시간 후']);
    assert.equal(await js(`held === ${row(first)} && Math.abs(held.getBoundingClientRect().top - ${top}) <= 1`), true);
    assert.equal(await js(`(${before(row(first))}) === '2026년 12월 31일 목요일' && s.scrollWidth === s.clientWidth && matchMedia('(prefers-color-scheme: dark)').matches && ['::before', '::after'].every(p => getComputedStyle(held.previousElementSibling, p).borderBlockStartWidth === '1px')`), true);
    await js(`new Promise(resolve => { s.addEventListener('scroll', () => resolve(true), { once: true }); s.scrollTop = s.scrollHeight; })`);
    await wait(bottom, '최신 글로 스크롤');
    await until(() => hub['streams'].size > 0);

    const user = engine.say(pid, '실시간 입력'), userAt = lastAt + minute, liveAt = userAt + 155 * minute;
    store.update('messages', { id: user }, { created_at: userAt });
    await until(() => dev.specs.length);
    const run = dev.last.runId;
    store.update('runs', { id: run }, { started_at: liveAt });
    dev.send(run, { t: 'session', id: 'divider-session' });
    const live = `document.querySelector('.live-reply')`;
    await wait(`!!${live} && !!${row(user)} && ${bottom}`, '실시간 입력, 답변 시작, 바닥 따라가기');
    assert.equal(await js(before(row(user))), null);
    assert.equal(await js(before(live)), '2시간 35분 후');
    await js(`window.liveMark = ${live}.previousElementSibling`);
    dev.send(run, { t: 'text', delta: '합성 스트림' });
    await wait(`${live}?.textContent.includes('합성 스트림')`, '스트리밍 갱신');
    assert.equal(await js(`liveMark === ${live}.previousElementSibling`), true);
    dev.end(run, '최종 답변');
    const done = store.one<{ id: number }>('SELECT id FROM messages WHERE project_id=? AND body=?', pid, '최종 답변')!.id;
    store.update('messages', { id: done }, { created_at: liveAt + minute - 1 });
    await wait(`!!${row(done)} && !${live} && ${bottom}`, '최종 답변으로 교체');
    assert.equal(await js(before(row(done))), '2시간 35분 후');
    assert.equal(await js(`${labels}.filter(x => x === '2시간 35분 후').length`), 1);

    engine.compact(pid);
    await until(() => dev.specs.length === 2);
    const compact = dev.last.runId;
    store.update('runs', { id: compact }, { started_at: midnight + 24 * 60 * minute });
    await wait(`document.querySelector('.gauge')?.textContent.includes('대화를 정리하는 중')`, '숨겨진 내부 정리 실행');
    assert.equal(await js(`!${live} && !${labels}.some(x => x.includes('2027년'))`), true, '숨겨진 실행에는 날짜 구분선도 없음');
    dev.end(compact, '```summary\n합성 요약\n```');
    await wait(`!document.querySelector('.gauge')?.textContent.includes('대화를 정리하는 중')`, '내부 정리 종료');

    await until(() => hub['streams'].size > 0);
    for (const stream of hub['streams'].keys()) stream.destroy();
    const missed = put(midnight + 28 * 60 * minute, '연결이 끊긴 동안 받은 글');
    await wait(`!!${row(missed)} && ${bottom}`, 'SSE 재접속 시 누락 글 갱신');
    assert.equal(await js(before(row(missed))), '2027년 1월 1일 금요일', '날짜와 휴식이 겹치면 날짜만 표시');
    await js(`document.querySelector('.chat button.only-small').click(); document.querySelector('a[href="/p/${other}"]').click();`);
    await wait(`document.querySelector('.chat h1')?.textContent === '별도 대화' && document.querySelector('.thread article')?.textContent.includes('다른 프로젝트 첫 글')`, '다른 프로젝트');
    assert.deepEqual(await js(labels), []);
    assert.deepEqual(errors, []);
  });
});
