import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { FakeDevice, home, until } from './helpers.ts';
import { saveConfig } from '../src/config.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { chromeSession, eventually } from './chat-chrome.ts';
import { baselineWeb, benchmark } from './chat-benchmark.ts';

const pid = 'prj_000000000001', other = 'prj_000000000002', total = 1200;
const key = 'a'.repeat(32), file = (name: string) => `/api/projects/${pid}/media/${key}/${name}`;
const chrome = process.env.AOZ_TEST_CHROME, baseline = process.env.AOZ_CHAT_BASE_REF;
const prose = '**Markdown**: 합성 대화의 긴 단락입니다. *강조*와 `inline code`, [링크](https://example.invalid/page)를 포함합니다. '.repeat(8);
const md = (n: number) => `### 합성 메시지 ${n}\n\n${prose}\n\n- 목록 하나\n- 목록 둘\n\n\`\`\`js\n${'const payload = { hello: "world", fixture: true };\n'.repeat(8)}\`\`\`\n\n| 키 | 값 |\n| --- | --- |\n| 합성 | ${n} |`;

async function fixture(t: TestContext) {
  const store = new Store(':memory:'), dev = new FakeDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  dev.onEvent = (id, seq, event) => devices.onEvent(dev.id, id, seq, event);
  const call = dev.call.bind(dev);
  dev.call = (method, params) => method === 'models.list' ? Promise.resolve([]) : call(method, params);
  saveConfig({ setup: true });
  const now = Date.now();
  const project = { device_id: dev.id, backend: 'claude', work_backend: 'claude', created_at: now };
  store.insert('projects', { ...project, id: pid, name: '긴 합성 대화' });
  store.insert('projects', { ...project, id: other, name: '두 번째 프로젝트' });
  const task = store.insert('tasks', { project_id: pid, device_id: dev.id, folder_id: 'f1', label: 'repo', title: '합성 작업 0', backend: 'claude', status: 'running', created_at: now, updated_at: now });
  const ids: number[] = [];
  const put = (n: number) => {
    const taskEvent = n % 14 === 0, user = n % 9 === 0 && !taskEvent;
    const media = n === 1121 ? `\n\n![과거 사진](${file('old.jpg')})` : n === 1199 ? `\n\n![최근 사진](${file('new.jpg')})\n\n[합성 무음](${file('silence.wav')})` : '';
    const id = store.addMessage({ project_id: pid, role: taskEvent ? 'event' : user ? 'user' : 'assistant', body: taskEvent ? `작업 "합성 ${n}" (repo)\n${md(n)}` : md(n) + media,
      state: n === 1089 ? 2 : 1, meta: taskEvent ? { kind: 'task', taskId: task, status: 'done' } : { actions: n % 10 === 0 && !user ? ['log.read 1-5'] : [] } });
    ids.push(id);
    if (n % 17 === 0) store.addMessage({ project_id: other, role: 'assistant', body: `별도 ${n}` });
    return id;
  };
  store.tx(() => { for (let i = 1; i <= total; i++) put(i); });
  let revision = 0;
  const taskChange = () => {
    store.update('tasks', { id: task }, { title: `합성 작업 ${++revision}` });
    engine.bus.emit('event', { type: 'task', id: task, projectId: pid });
    return revision;
  };
  const changed = () => engine.bus.emit('event', { type: 'project', id: pid });
  const hub = new HttpHub({ store, devices, engine, device: dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => { hub.close(); store.close(); });
  const dir = join(home, 'projects', pid, 'media');
  mkdirSync(dir, { recursive: true });
  for (const name of ['old.jpg', 'new.jpg']) writeFileSync(join(dir, `${key}--${name}`), readFileSync(new URL('../web/default-avatar.jpg', import.meta.url)));
  // 30 seconds of silence for a real playback-state check (no external media).
  const wav = Buffer.alloc(44 + 8000 * 2 * 30);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  writeFileSync(join(dir, `${key}--silence.wav`), wav);
  await hub.listen(true);
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const chat = (path: string, body?: object) => fetch(`${origin}/api/projects/${pid}/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (r) => { assert.equal(r.status, 200); return r.json() as Promise<any>; });
  const start = async (queued = false) => {
    const n = dev.specs.length;
    if (queued) engine.tick(pid); else engine.say(pid, '합성 스트리밍 시작');
    await until(() => dev.specs.length > n);
    dev.send(dev.last.runId, { t: 'session', id: 'synthetic-session', model: 'claude-haiku-5-5' });
    return dev.last.runId;
  };
  return { chat, hub, engine, store, dev, ids, origin, port, put, taskChange, changed, start };
}

const rowIds = (p: { messages: { id: number }[] }) => p.messages.map((m) => m.id);

test('대화 HTTP 커서: 50개, 앞뒤 탐색, 변경 상태만 전송, 오래된 기록 불변', async (t) => {
  const f = await fixture(t);
  const first = await f.chat('chat-view', {});
  assert.deepEqual(rowIds(first.history), f.ids.slice(-50)); assert.equal(first.history.more, true);
  const expected = f.ids.slice();
  let more = first.history, seen = rowIds(more);
  while (more.more) { more = await f.chat(`messages?page=1&before=${seen[0]}`); seen = rowIds(more).concat(seen); }
  assert.deepEqual(seen, expected);
  assert.equal((await f.chat(`messages?page=1&before=${expected[50]}`)).more, false, '정확히 50개 남은 경우 더 보기 없음');
  const old = expected[1088], foreign = expected[16] + 1;
  f.store.update('messages', { id: old }, { state: 1 });
  const same = await f.chat('chat-view', { after: expected.at(-1), watch: [old, foreign] });
  assert.deepEqual(same.history, { messages: [], more: false });
  assert.deepEqual(same.states, [{ id: old, state: 1 }]);
  for (let i = 1; i <= 72; i++) f.put(total + i);
  const tail = await f.chat('chat-view', { after: expected.at(-1) });
  assert.equal(tail.history.more, true); assert.deepEqual(rowIds(tail.history), f.ids.slice(-50));
  const forward = await f.chat(`messages?page=1&after=${expected.at(-1)}`);
  assert.equal(forward.more, true); assert.deepEqual(rowIds(forward), f.ids.slice(total, total + 50));
  assert.equal((await f.chat(`messages?before=${expected[60]}`)).length, 60, '기존 클라이언트 API 유지');
  assert.equal(f.store.one<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE project_id=?', pid)?.n, total + 72);
});

test('대화 모델은 작업 설정과 별개로 실행 요청, 실제 보고, 현재 세션을 구분한다', async (t) => {
  const f = await fixture(t);
  const model = async () => (await f.chat('chat-view', { after: f.ids.at(-1) })).status.orchestrator;
  f.store.update('projects', { id: pid }, { backend: 'pi', model: 'provider/configured', effort: 'medium', work_backend: 'codex', work_model: 'worker-only', work_effort: 'xhigh' });
  assert.equal(await model(), null);
  const events: object[] = [];
  f.engine.bus.on('event', (e) => { if (e.type === 'chat-model') events.push(e); });
  f.engine.say(pid, '모델 확인');
  const run = f.dev.last.runId;
  assert.deepEqual(await model(), { backend: 'pi', model: 'provider/configured', effort: 'medium', runId: run });
  f.dev.send(run, { t: 'session', id: 'model-session' });
  f.dev.send(run, { t: 'model', model: 'provider/actual-high' });
  f.dev.send(run, { t: 'model', model: 'provider/actual-high' });
  assert.deepEqual(events, [{ type: 'chat-model', projectId: pid, runId: run, reported: { id: 'provider/actual-high', seq: 2 } }]);
  f.store.update('projects', { id: pid }, { effort: 'high' });
  assert.deepEqual(await model(), { backend: 'pi', model: 'provider/configured', effort: 'medium', runId: run, reported: { id: 'provider/actual-high', seq: 2 } });
  f.dev.end(run, '완료');
  assert.deepEqual(await model(), { backend: 'pi', model: 'provider/configured', effort: 'medium', reported: { id: 'provider/actual-high', seq: 2 } });
  f.engine.compact(pid);
  const compact = f.dev.last.runId;
  f.dev.send(compact, { t: 'model', model: 'provider/compact-high' });
  assert.equal((await model())?.reported.id, 'provider/compact-high');
  f.dev.end(compact, '```summary\n요약\n```');
  assert.equal((await model())?.reported.id, 'provider/compact-high');
  f.store.update('projects', { id: pid }, { backend: 'codex', model: null, effort: null });
  assert.equal(await model(), null, '새 백엔드에서는 이전 세션 모델을 표시하지 않는다');
  f.engine.say(pid, '새 모델 확인');
  f.dev.send(f.dev.last.runId, { t: 'session', id: 'codex-session' });
  f.dev.end(f.dev.last.runId, '새 세션');
  assert.deepEqual(await model(), { backend: 'codex', model: null, effort: null }, '보고되지 않은 CLI 기본값을 실제로 단정하지 않는다');
  await f.chat('fresh', {});
  assert.equal(await model(), null, '새 세션으로 열면 설정만 남는다');
});

test('Chrome 입력창: 모델 출처와 설정 차이, 모바일 다크 모드, 실시간 갱신', { skip: !chrome, timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  f.store.update('projects', { id: pid }, { backend: 'pi', model: 'openai/alias', effort: 'high', work_backend: 'codex', work_model: 'worker-only' });
  f.store.update('projects', { id: other }, { backend: 'openrouter', model: 'google/separate' });
  await chromeSession(chrome!, join(home, 'chat-model'), async ({ send, js, errors }) => {
    const summary = `document.querySelector('.chat-model summary')`;
    const has = (text: string) => `${summary}?.textContent.includes(${JSON.stringify(text)})`;
    const views = `performance.getEntriesByType('resource').filter(x => /\\/chat-view$/.test(x.name)).length`;
    const wait = (condition: string, label: string) => eventually(() => js(condition), label);
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${f.origin}/p/${pid}` });
    await wait(`${has('Pi · alias')} && ${has('설정')} && !!document.querySelector('.task-summary')`, '작업과 구분된 설정 표시');
    const badge = `${summary}.querySelector('.backend-badge')`;
    assert.deepEqual(await js(`[${badge}.title, ${badge}.dataset.mark, ${badge}.getAttribute('aria-hidden')]`), ['Pi', 'Pi', 'true']);
    assert.equal(await js(has('worker-only')), false);
    f.engine.say(pid, '모델 확인');
    const run = f.dev.last.runId;
    f.dev.send(run, { t: 'session', id: 'browser-model-session' });
    await wait(has('실행 요청'), '모델 보고 전에는 실행 요청으로 표시');
    await sleep(250);
    await js(`window.originalRow = document.querySelector('[data-message-id]'); window.originalInput = document.querySelector('.composer textarea'); originalInput.value = '입력 중'; originalInput.dispatchEvent(new Event('input', { bubbles: true }));`);
    const requests = await js(views);
    f.dev.send(run, { t: 'model', model: 'openai/gpt-6.2-sol:high' });
    await wait(`${has('Pi · gpt-6.2-sol:high')} && ${has('실행 보고 · 설정과 다름')}`, '실제 모델을 우선 표시');
    assert.equal(await js(`${badge}.title`), 'Pi', 'OpenAI 모델을 보고해도 실행 CLI는 Pi');
    assert.equal(await js(`${summary}.textContent.includes('· high')`), false, '이름에 포함된 강도는 중복 표시하지 않음');
    f.dev.send(run, { t: 'model', model: 'openai/another-sol:high' });
    await wait(has('Pi · another-sol:high'), '같은 실행의 모델 전환');
    await sleep(200);
    assert.equal(await js(views), requests, '모델 이벤트만으로는 대화 뷰를 다시 요청하지 않음');
    assert.equal(await js(`originalRow === document.querySelector('[data-message-id]') && originalInput === document.querySelector('.composer textarea') && originalInput.value === '입력 중'`), true);
    await js(`${summary}.click()`);
    f.store.update('projects', { id: pid }, { backend: 'agy', model: 'gemini-fixture', effort: null });
    f.changed();
    const detailBadges = `[...document.querySelectorAll('.chat-model[open] .chat-model-details .backend-badge')].map(b => b.title)`;
    await wait(`${detailBadges}.join(',') === 'Pi,Pi,Antigravity'`, '실행 중인 CLI와 바뀐 설정의 CLI 구분');
    assert.equal(await js(`${badge}.title`), 'Pi');
    f.store.update('projects', { id: pid }, { backend: 'pi', model: 'openai/alias', effort: 'high' });
    f.changed();
    await wait(`${detailBadges}.join(',') === 'Pi,Pi,Pi'`, '설정 복구');
    await js(`${summary}.click()`);
    f.dev.end(run, '모델 테스트 완료');
    await wait(has('최근 보고'), '실행 후에는 세션의 최근 모델 표시');
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await js(`${summary}.click()`);
    assert.equal(await js(`matchMedia('(prefers-color-scheme: dark)').matches && ${summary}.scrollWidth <= ${summary}.clientWidth && !!document.querySelector('.inputbox').getBoundingClientRect().height`), true);
    assert.match(await js(`document.querySelector('.chat-model[open] .chat-model-details').innerText`), /최근 보고: Pi · openai\/another-sol:high[\s\S]*설정: Pi · openai\/alias · high/);
    await f.chat('fresh', {});
    await wait(`${has('Pi · alias')} && !${has('최근 보고')}`, '세션 초기화 후 설정 표시');
    assert.equal(await js(`${badge}.title`), 'Pi');
    await js(`document.querySelector('.chat button.only-small').click(); document.querySelector('a[href="/p/${other}"]').click();`);
    await wait(has('OpenRouter API · separate'), '다른 프로젝트의 모델 표시');
    assert.deepEqual(await js(`[${badge}.title, ${badge}.dataset.mark]`), ['OpenRouter API', 'OR']);
    assert.deepEqual(errors, []);
  });
});

const rows = `[...document.querySelectorAll('.thread > [data-message-id]')]`;
const scroller = `document.querySelector('.chat > .scroll')`;
const offset = `(${scroller}.scrollHeight - ${scroller}.scrollTop - ${scroller}.clientHeight)`;

for (const [width, height] of [[1440, 900], [390, 844]]) test(`Chrome 대화 ${width}px: 탐색, 앵커, 상태, 미디어, 스트림`, { skip: !chrome, timeout: 55_000 }, async (t) => {
  const f = await fixture(t);
  await chromeSession(chrome!, join(home, `chat-${width}`), async ({ send, js, errors }) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await send('Page.navigate', { url: `${f.origin}/p/${pid}` });
    const wait = (condition: string, label: string) => eventually(() => js(condition), label).catch(async (e) => {
      throw new Error(`${e.message}; ${JSON.stringify(await js(`({text:document.body.innerText.slice(0,330), sample:document.querySelector('.thread')?.innerHTML.slice(0,420), rows:${rows}.length, bottom: ${scroller} ? ${offset} : null})`))}; ${errors.join('; ')}`);
    });
    const check = async (condition: string, label: string) => assert.ok(await js(condition), label);
    await wait(`${rows}.length === 50 && ${offset} < 2`, '최근 50개와 첫 바닥');
    await check(`${rows}[0].dataset.messageId === '${f.ids[1150]}' && !document.querySelector('img[alt="과거 사진"]') && !performance.getEntriesByType('resource').some(x => x.name.endsWith('/old.jpg'))`, '과거 DOM/미디어 없음');
    await js(`${scroller}.scrollTop = 0`); await sleep(200);
    await check(`${rows}.length === 50`, '스크롤만으로 페이지를 읽지 않음');
    const anchor = await js(`(window.held = ${rows}[0]).getBoundingClientRect().top`);
    await js(`document.querySelector('.history-older').click()`);
    await wait(`${rows}.length === 100`, '이전 50개');
    await check(`${rows}[50] === held && Math.abs(held.getBoundingClientRect().top - ${anchor}) <= 1`, '같은 노드, 같은 읽기 좌표');
    await check(`document.querySelector('img[alt="과거 사진"]') && ${rows}.some(r => r.querySelector('pre code, .md a[href="https://example.invalid/page"]'))`, '요청한 기록과 코드·링크');
    await js(`document.querySelector('.history-older').click()`);
    await wait(`${rows}.length === 150`, '이전 50개 한 번 더');
    const old = f.ids[1088];
    await check(`document.querySelector('[data-message-id="${old}"] footer').textContent.includes('답을 받지 못함')`, '이전 페이지 입력 상태');
    await js(`window.details = document.querySelector('.thread details'); details.open = true;
      const range = document.createRange(); range.selectNodeContents(details.querySelector('.md p')); getSelection().removeAllRanges(); getSelection().addRange(range);
      window.selectionText = getSelection().toString();`);
    f.store.update('messages', { id: old }, { state: 1 }); const rev = f.taskChange();
    await wait(`document.querySelector('.task-summary').textContent.includes('합성 작업 ${rev}') && !document.querySelector('[data-message-id="${old}"] footer').textContent.includes('답을 받지 못함')`, '작업 요약과 이전 입력 상태 갱신');
    await check(`details.open && details.isConnected && selectionText.length > 10 && getSelection().toString() === selectionText`, '접힘과 선택 보존');
    await js(`getSelection().removeAllRanges(); details.open = false; ${scroller}.scrollTop = ${scroller}.scrollHeight`);
    await wait(`${offset} < 2`, '바닥 이동');
    await js(`window.player = document.querySelector('.thread audio'); player.play()`);
    const revision = f.taskChange();
    await wait(`!player.paused && player.currentTime > 0 && document.querySelector('.task-summary').textContent.includes('합성 작업 ${revision}')`, '작업 갱신 후 재생 중');
    await check(`player === document.querySelector('.thread audio')`, '재생 노드 동일');
    await js(`document.querySelector('button[aria-label="new.jpg: 자세히 보기"]').click()`);
    await wait(`document.querySelector('.media-dialog[open]')?.innerText.includes('new.jpg')`, '미디어 상세 뷰어');
    await js(`document.querySelector('.media-dialog header button').click()`);
    await check(`!document.querySelector('.media-dialog[open]') && player.paused`, '기존 뷰어 재생 정지와 닫기');
    const run = await f.start();
    await wait(`!!document.querySelector('.live-reply')`, '진행 답변 시작');
    for (const delta of ['안녕 😀', ' **굵게**', '\n```aoz\n', '{"do":"unknown"}\n', '```\n', '\n마지막']) f.dev.send(run, { t: 'text', delta });
    await wait(`document.querySelector('.live-reply')?.textContent.includes('마지막')`, '스트림 꼬리');
    await check(`document.querySelector('.live-reply strong').textContent === '굵게' && !document.querySelector('.live-reply').textContent.includes('unknown') && ${offset} < 2`, '스트림 마크다운·명령 숨김 및 바닥 따라가기');
    const broadcast = f.hub.broadcast.bind(f.hub);
    f.hub.broadcast = (event) => { if (event.type !== 'delta' || event.text !== ' 누락-복구') broadcast(event); };
    f.dev.send(run, { t: 'text', delta: ' 누락-복구' });
    const at = f.engine.liveText(run).length;
    f.dev.send(run, { t: 'text', delta: ' 이어짐' });
    await wait(`document.querySelector('.live-reply')?.textContent.includes('누락-복구 이어짐')`, '누락된 SSE 조각을 스냅숏으로 복구');
    broadcast({ type: 'delta', projectId: pid, runId: run, at, text: ' 이어짐' });
    f.dev.send(run, { t: 'text', delta: ' 정확한 끝' });
    await wait(`document.querySelector('.live-reply')?.textContent.includes('누락-복구 이어짐 정확한 끝')`, '겹친 SSE 재전송을 중복 표시하지 않음');
    f.dev.end(run, '완료된 답변 😀\n\n```js\nconst done = true;\n```');
    await wait(`!document.querySelector('.live-reply') && ${rows}.at(-1).textContent.includes('완료된 답변') && ${offset} < 2`, '최종 메시지 한 번 및 바닥');
    await js(`${scroller}.scrollTop = 1000`); await sleep(60);
    const scrollTop = await js(`${scroller}.scrollTop`);
    for (let i = 1; i <= 70; i++) f.put(total + i);
    f.changed();
    await wait(`!!document.querySelector('.thread nav[aria-label="새 대화"]')`, '실시간 커서 범위를 넘긴 갱신');
    await check(`${rows}.length <= 200 && Math.abs(${scroller}.scrollTop - ${scrollTop}) <= 1`, '새 글이 많아도 과거 위치 유지');
    await js(`document.querySelector('.thread nav[aria-label="새 대화"] button').click()`);
    await wait(`${rows}.at(-1).dataset.messageId === '${f.ids[total + 49]}'`, '누락 구간을 처음부터 50개 로드');
    await check(`new Set(${rows}.map(r => r.dataset.messageId)).size === ${rows}.length`, '중복 없이 병합');
    await js(`document.querySelector('.thread nav[aria-label="새 대화"] button:last-child').click()`);
    await wait(`${rows}.length === 50 && ${rows}.at(-1).dataset.messageId === '${f.ids.at(-1)}' && ${offset} < 2`, '최신 위치에 남은 50개');
    const next = f.put(total + 71); f.changed();
    await wait(`${rows}.length === 50 && ${rows}.at(-1).dataset.messageId === '${next}' && ${offset} < 2`, '일반 새 글에도 50개 창 유지');
    await js(`${scroller}.scrollTop = 800`); await sleep(50);
    const reading = await js(`${scroller}.scrollTop`);
    for (let batch = 0; batch < 3; batch++) {
      for (let i = 1; i <= 25; i++) f.put(total + 71 + batch * 25 + i);
      const tick = f.taskChange();
      await wait(`document.querySelector('.task-summary').textContent.includes('합성 작업 ${tick}') && ${batch < 2 ? `${rows}.length === ${75 + batch * 25}` : `!!document.querySelector('.thread nav[aria-label="새 대화"]')`}`, '연속 실시간 갱신과 유한 버퍼');
    }
    await check(`${rows}.length === 100 && Math.abs(${scroller}.scrollTop - ${reading}) <= 1`, '읽는 동안 50개 버퍼 이후 추가 DOM 없이 위치 유지');
    if (width < 500) await js(`document.querySelector('.chat [aria-label="프로젝트 목록"]').click()`);
    await js(`document.querySelector('a[href="/p/${other}"]').click()`);
    await wait(`document.querySelector('.chat h1')?.textContent === '두 번째 프로젝트' && ${rows}.at(-1)?.textContent.includes('별도')`, '프로젝트 전환');
    await js(`history.back()`);
    if (width < 500) {
      await wait(`location.pathname === '/'`, '모바일 프로젝트 목록으로 뒤로 가기');
      await js(`document.querySelector('a[href="/p/${pid}"]').click()`);
    }
    await wait(`document.querySelector('.chat h1')?.textContent === '긴 합성 대화' && ${rows}.length === 50`, '다시 들어와도 독립된 최신 기록');
    assert.deepEqual(errors, []);
  });
});

test('Chrome 모바일 입력: 16px, 키보드 높이 복구, 한글 조합과 화면 회전', { skip: !chrome, timeout: 45_000 }, async (t) => {
  const f = await fixture(t);
  await chromeSession(chrome!, join(home, 'mobile-input'), async ({ send, js, errors }) => {
    const metrics = (width: number, height: number, mobile = true) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await metrics(320, 680);
    await send('Page.navigate', { url: `${f.origin}/p/${pid}` });
    const wait = (condition: string, label: string) => eventually(() => js(condition), label).catch(async (e) => {
      throw new Error(`${e.message}; ${JSON.stringify(await js(`({value:window.box?.value, height:window.box?.offsetHeight, bottom:${scroller} ? ${offset} : null, focused:document.activeElement === window.box})`))}; ${errors.join('; ')}`);
    });
    await wait(`${rows}.length === 50 && ${offset} < 2`, '최근 대화 바닥');
    const check = async (condition: string, label: string) => assert.ok(await js(condition), label);
    await js(`window.box = document.querySelector('.composer textarea');
      window.wideOK = () => !scrollX && document.documentElement.scrollWidth === document.documentElement.clientWidth;
      window.font = el => parseFloat(getComputedStyle(el).fontSize);
      window.keyboard = (height, top = 0, scale = 1) => {
        for (const [k, value] of Object.entries({ height, offsetTop: top, scale })) Object.defineProperty(visualViewport, k, { configurable: true, value });
        visualViewport.dispatchEvent(new Event('resize')); visualViewport.dispatchEvent(new Event('scroll'));
      };
      window.restore = () => { for (const k of ['height', 'offsetTop', 'scale']) delete visualViewport[k]; visualViewport.dispatchEvent(new Event('resize')); };`);
    await check(`font(box) >= 16 && wideOK() && !/maximum-scale|user-scalable/i.test(document.querySelector('meta[name=viewport]').content)`, '채팅 입력과 핀치 줌');
    const firstHeight = await js(`box.offsetHeight`);
    for (let i = 1; i <= 2; i++) {
      await js(`box.focus(); keyboard(360, 22);`);
      await wait(`document.querySelector('.app').offsetHeight === 360 && document.querySelector('.app').getBoundingClientRect().top === 22`, '레이아웃보다 작은 시각적 뷰포트');
      await send('Input.imeSetComposition', { text: '한', selectionStart: 1, selectionEnd: 1 });
      await js(`box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }))`);
      await send('Input.insertText', { text: '한글' });
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await send('Input.insertText', { text: '두 번째 줄' });
      await wait(`box.value.includes('한글\\n두 번째 줄') && box.offsetHeight > ${firstHeight} && ${offset} < 2`, '조합과 멀티라인 자동 높이');
      await check(`wideOK() && box.getBoundingClientRect().bottom <= 382 && ${rows}.length === 50`, '입력창이 키보드 위에 있고 전송되지 않음');
      await js(`box.blur(); restore();`);
      await wait(`document.querySelector('.app').offsetHeight === 680 && !document.documentElement.style.getPropertyValue('--visible-top')`, '키보드 닫힘 복구');
      await check(`box.value === ${JSON.stringify('한글\n두 번째 줄'.repeat(i))} && wideOK()`, '재포커스와 초안 보존');
      await js(`box.setSelectionRange(box.value.length, box.value.length)`);
    }
    await js(`keyboard(340, 30, 2)`);
    await wait(`document.querySelector('.app').offsetHeight === 680 && !document.documentElement.style.getPropertyValue('--visible-height')`, '확대 중에는 화면을 강제 맞춤하지 않음');
    await js(`restore(); box.focus(); box.select()`);
    await send('Input.insertText', { text: '한글 입력창 줄바꿈과 가로 화면에서 입력 높이가 바뀝니다. '.repeat(3) });
    const portrait = await js(`box.offsetHeight`);
    await metrics(844, 390);
    await wait(`innerWidth === 844 && font(box) >= 16 && box.offsetHeight < ${portrait} && wideOK()`, '가로 회전 후 동일한 텍스트 높이 재측정');
    await js(`keyboard(176, 0)`);
    await wait(`document.querySelector('.app').offsetHeight === 176 && box.getBoundingClientRect().bottom <= 176 && ${scroller}.clientHeight > 0 && ${offset} < 2`, '가로 키보드 위에 입력창과 대화 스크롤 영역 표시');
    await js(`restore()`);
    await metrics(320, 680);
    await wait(`innerWidth === 320 && box.offsetHeight === ${portrait}`, '세로 복귀 시 높이 복구');
    await js(`box.blur(); document.querySelectorAll('.chat .only-medium')[0].click();`);
    await wait(`!!document.querySelector('.project.open .tabs')`, '작업 패널');
    await js(`[...document.querySelectorAll('.tabs [role=tab]')].find(e => e.textContent === '설정').click()`);
    await wait(`!!document.querySelector('.settings textarea')`, '설정 패널');
    await js(`window.panel = document.querySelector('.panel');
      const field = panel.querySelector('textarea'), pane = panel.querySelector('.scroll');
      field.focus({preventScroll:true}); pane.scrollTop = 0; keyboard(260, 16);
      panel.querySelector('.settings').insertAdjacentHTML('beforeend', '<input type="search"><div contenteditable="plaintext-only">편집</div><div class="lead"><select class="bare"><option>선택</option></select></div>');`);
    await wait(`panel.offsetHeight === 260 && panel.getBoundingClientRect().top === 16 && panel.querySelector('textarea').getBoundingClientRect().bottom <= 276`, '설정 패널과 포커스된 필드가 키보드 위에 표시');
    await check(`wideOK() && panel.querySelector('.scroll').scrollWidth === panel.querySelector('.scroll').clientWidth &&
      [...panel.querySelectorAll('input, textarea, select, [contenteditable]')].every(e => font(e) >= 16)`, '설정, 검색 유형과 편집 영역 16px 및 가로 넘침 없음');
    await js(`document.activeElement.blur(); restore()`);
    await wait(`panel.offsetHeight === 680`, '설정 패널 높이 복구');
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await metrics(1440, 900, false);
    await wait(`innerWidth === 1440 && font(box) === 15 && Math.abs(font(panel.querySelector('.lead select.bare')) - 13.2) < .01`, '데스크톱 입력 글자 디자인 유지');
    assert.deepEqual(errors, []);
  });
});

for (const old of [true, false]) test(`대화 갱신 벤치마크 ${old ? '기준' : '수정'}`, { skip: !chrome || !baseline, timeout: 60_000 }, async (t) => {
  const f = await fixture(t), origin = old ? await baselineWeb(t, baseline!, f.port) : f.origin;
  // Start an already queued turn without inserting a 601st visible row into the old window.
  f.store.addMessage({ project_id: pid, role: 'user', body: '합성 스트리밍 시작', state: 0 });
  const result = await benchmark({ exe: chrome!, profile: join(home, `bench-${old}`), url: `${origin}/p/${pid}`, old, start: () => f.start(true),
    push: (run, delta) => f.dev.send(run, { t: 'text', delta }), task: f.taskChange, finish: (run) => f.dev.end(run, '측정 완료') });
  t.diagnostic(JSON.stringify(result));
});
