import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { FakeDevice, home } from './helpers.ts';
import { API_IDS, CLI_IDS, type BackendId } from '../src/cli/types.ts';
import { saveConfig } from '../src/config.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { chromeSession, eventually } from './chat-chrome.ts';

const pid = 'prj_000000000001', other = 'prj_000000000002';
const chrome = process.env.AOZ_TEST_CHROME;

async function fixture(t: TestContext) {
  const store = new Store(':memory:'), dev = new FakeDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  const call = dev.call.bind(dev);
  dev.call = (method, params) => method === 'models.list' ? Promise.resolve([]) : call(method, params);
  saveConfig({ setup: true });
  const now = Date.now();
  const addTask = (project_id: string, title: string, status = 'done') => store.insert('tasks', { project_id, device_id: dev.id, folder_id: 'f1', label: 'repo', title, backend: 'claude', status, next_prompt: status === 'queued' ? title : null, created_at: now, updated_at: now });
  let line = 0;
  const log = (task_id: number, count: number) => store.tx(() => {
    for (let i = 0; i < count; i++) {
      const n = ++line, kind = n % 11 === 0 ? 'user' : n % 3 === 0 ? 'tool' : 'text';
      store.insert('task_log', { task_id, kind, body: kind === 'tool' ? `Read src/file-${n}.ts` : `합성 기록 ${n}\n\n${'좁은 화면에서 줄이 바뀌는 긴 문장입니다. '.repeat(n % 5 + 1)}`, created_at: now });
    }
  });
  const ids: Record<string, number[]> = { [pid]: [], [other]: [] };
  for (const id of [pid, other]) {
    store.insert('projects', { id, name: id === pid ? '첫 프로젝트' : '둘째 프로젝트', device_id: dev.id, backend: 'claude', work_backend: 'claude', created_at: now });
    for (let i = 1; i <= 45; i++) ids[id].push(addTask(id, `합성 작업 ${i} ${'긴 제목 '.repeat(i % 4)}`));
  }
  const [done, second, running, short] = [25, 24, 23, 22].map((i) => ids[pid][i]);
  store.update('tasks', { id: running }, { status: 'running' });
  log(done, 300); log(second, 200); log(running, 400); log(short, 1); log(ids[other][20], 200);
  const changed = (id: number) => engine.bus.emit('event', { type: 'task', id, projectId: pid });
  const hub = new HttpHub({ store, devices, engine, device: dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => { hub.close(); store.close(); });
  await hub.listen(true);
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port;
  return { store, ids, done, second, running, short, addTask, log, changed, origin: `http://127.0.0.1:${port}` };
}

test('Chrome 작업 배지: 실제 CLI/API, 이전 실행 분리, 기존 얼굴과 기기 표시', { skip: !chrome, timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const names = { claude: ['CC', 'Claude Code'], codex: ['CX', 'Codex'], agy: ['AG', 'Antigravity'], pi: ['Pi', 'Pi'], openrouter: ['OR', 'OpenRouter API'] } satisfies Record<BackendId, [string, string]>;
  const backends = [...CLI_IDS, ...API_IDS];
  const ids = backends.map((backend) => {
    const id = f.addTask(pid, `배지 ${backend}`, backend === 'agy' ? 'queued' : 'done');
    f.store.update('tasks', { id }, { backend, model: 'anthropic/claude-model' });
    return id;
  });
  const queued = ids[backends.indexOf('agy')], pi = ids[backends.indexOf('pi')];
  f.store.insert('runs', { id: 'previous', project_id: pid, task_id: queued, kind: 'task', backend: 'codex', status: 'done', device_id: 'dev_a', started_at: 2 });
  await chromeSession(chrome!, join(home, 'task-backend-badge'), async ({ send, js, errors }) => {
    const link = (id: number) => `.tasks a[href$="/tasks/${id}"]`;
    const data = `(s) => [...document.querySelectorAll(s + ' .backend-badge')].map(b => [b.dataset.mark, b.title, b.getAttribute('aria-hidden'), getComputedStyle(b, '::before').content])`;
    const badge = (b: BackendId) => [...names[b], 'true', JSON.stringify(names[b][0])];
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${f.origin}/p/${pid}/tasks` });
    await eventually(() => js(`!!document.querySelector('${link(pi)} .backend-badge')`), '작업 목록 배지');
    for (const [i, b] of backends.entries()) assert.deepEqual(await js(`(${data})('${link(ids[i])}')`), [badge(b)]);
    assert.equal(await js(`!!document.querySelector('${link(pi)} .portrait') && document.querySelector('${link(pi)} .task-machine').textContent === 'dev_a'`), true);
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: link(pi) });
    const { nodes } = await send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
    assert.equal(nodes[0].role.value, 'link');
    assert.equal(nodes[0].name.value.match(/\bPi\b/g)?.length, 1, '접근성 링크 이름에 CLI가 한 번만 들어간다');
    await js(`document.querySelector('${link(queued)}').click()`);
    await eventually(() => js(`document.querySelectorAll('.panel .lead .backend-badge').length === 2`), '다음 실행과 이전 실행의 배지');
    assert.deepEqual(await js(`(${data})('.panel .lead')`), [badge('agy'), badge('codex')]);
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    assert.ok(await js(`[...document.querySelectorAll('.panel .lead .backend-badge')].every(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth; })`));
    await js(`document.querySelector('.panel .backlink').click()`);
    await eventually(() => js(`!!document.querySelector('${link(pi)}')`), '모바일 목록');
    await js(`document.querySelector('${link(pi)}').click()`);
    await eventually(() => js(`document.querySelector('.panel .lead .backend-badge')?.title === 'Pi'`), '실행 이력이 없는 상세의 배지');
    assert.deepEqual(errors, []);
  });
});

test('Chrome 작업 목록: 완료·중단만 흐리고 hover와 키보드 초점에서 복원', { skip: !chrome, timeout: 35_000 }, async (t) => {
  const f = await fixture(t);
  const [done, stopped, failed, blocked, running, queued] = ['done', 'stopped', 'failed', 'blocked', 'running', 'queued'].map((s) => {
    const id = f.addTask(pid, `강조 확인 ${s}`, s);
    f.store.update('tasks', { id }, { model: 'opus', effort: 'high' });
    return id;
  });
  await chromeSession(chrome!, join(home, 'task-muted'), async ({ send, js, errors }) => {
    const row = (id: number) => `document.querySelector('.tasks [data-row="${id}"] > a')`;
    const appearance = `(a) => {
      const style = (s) => getComputedStyle(a.querySelector(s));
      const color = ['b', 'small', '.task-effort', '.backend-badge', '.task-machine', '.task-machine .icon'].map(s => style(s).color);
      const dot = style('.dot').backgroundColor, avatar = [style('.portrait').filter, style('.portrait').opacity];
      return { color, dot, avatar };
    }`;
    const look = (id: number) => js(`(${appearance})(${row(id)})`);
    const contrast = `(a) => {
      const ctx = document.createElement('canvas').getContext('2d');
      const luminance = (color) => {
        ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => v / 255)
          .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
          .reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0);
      };
      return ['b', 'small', '.task-effort', '.backend-badge', '.task-machine'].map(s => {
        const { color, backgroundColor } = getComputedStyle(a.querySelector(s));
        const fg = luminance(color), bg = luminance(backgroundColor === 'rgba(0, 0, 0, 0)' ? getComputedStyle(a.closest('.panel')).backgroundColor : backgroundColor);
        return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
      });
    }`;
    const mouse = (x: number, y: number) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const key = async (key: string, code: number) => {
      for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code });
    };
    for (const [width, scheme] of [[1440, 'light'], [320, 'dark']] as const) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 760, deviceScaleFactor: 1, mobile: width < 500 });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      if (scheme === 'light') await send('Page.navigate', { url: `${f.origin}/p/${pid}/tasks` });
      await eventually(() => js(`!!${row(done)}`), '작업 목록');
      await js(`document.activeElement.blur()`); await mouse(0, 0);
      const normal = await look(running), idle = await look(done);
      assert.deepEqual(idle.color, (await look(stopped)).color);
      assert.ok(idle.color.every((color: string, i: number) => color !== normal.color[i]), `${scheme}: 제목과 보조 정보·아이콘을 흐리게 표시`);
      assert.notDeepEqual(idle.avatar, normal.avatar);
      for (const id of [queued, failed, blocked]) {
        const style = await look(id);
        assert.deepEqual([style.color, style.avatar], [normal.color, normal.avatar]);
      }
      assert.equal((await look(failed)).dot, (await look(blocked)).dot);
      assert.notEqual((await look(failed)).dot, idle.dot);
      for (const id of [done, stopped]) {
        assert.ok((await js(`(${contrast})(${row(id)})`)).every((ratio: number) => ratio >= 4.5), `${scheme}: 작은 글자도 대비 4.5:1 이상`);
        assert.ok(await js(`${row(id)}.scrollWidth <= ${row(id)}.clientWidth`));
      }
      if (process.env.AOZ_TEST_SHOTS) writeFileSync(join(process.env.AOZ_TEST_SHOTS, `task-muted-${scheme}-${width}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
      if (scheme === 'light') {
        const [x, y] = await js(`(() => { const a = ${row(stopped)}; a.scrollIntoView({ block: 'nearest' }); const r = a.getBoundingClientRect(); return [r.x + 12, r.y + r.height / 2]; })()`);
        await mouse(x, y);
        assert.ok(await js(`${row(stopped)}.matches(':hover')`));
        const hovered = await look(stopped);
        assert.deepEqual([hovered.color, hovered.avatar], [normal.color, normal.avatar]);
        await mouse(0, 0);
      }
      await js(`${row(stopped)}.focus()`); await key('Tab', 9);
      assert.ok(await js(`document.activeElement === ${row(done)} && ${row(done)}.matches(':focus-visible') && getComputedStyle(${row(done)}).outlineStyle === 'solid'`));
      const focused = await look(done);
      assert.deepEqual([focused.color, focused.avatar], [normal.color, normal.avatar]);
      assert.notEqual(focused.dot, idle.dot);
    }
    await key('Enter', 13);
    await eventually(() => js(`document.querySelector('.panel .lead h2')?.textContent === '강조 확인 done'`), '키보드로 상세 열기');
    assert.equal(await js(`getComputedStyle(document.querySelector('.panel .lead .portrait')).filter`), 'none');
    assert.deepEqual(errors, []);
  });
});

const pane = `document.querySelector('.panel > .scroll')`;
const top = `${pane}.scrollTop`;
const bottom = `(${pane}.scrollHeight - ${pane}.clientHeight - ${top})`;

// 브라우저의 스크롤 앵커가 없을 때(Safari)도 같아야 하므로 좁은 화면은 끄고 시험한다.
for (const [width, height, native] of [[1440, 900, true], [390, 844, false]] as const) test(`Chrome 작업 스크롤 ${width}px: 목록과 상세의 자리는 서로 독립`, { skip: !chrome, timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  await chromeSession(chrome!, join(home, `task-scroll-${width}`), async ({ send, js, errors }) => {
    const metrics = (w: number, h: number) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: width < 500 });
    await metrics(width, height);
    // 상세 응답을 늦춰 DOM이 먼저 바뀌고 기록이 나중에 오는 경우를 늘 거친다.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `{ const real = fetch; window.fetch = async (...a) => { if (/\\/api\\/tasks\\/\\d+$/.test(a[0])) await new Promise(r => setTimeout(r, 80)); return real(...a); }; }
      window.rowAt = () => { const p = ${pane}, y = p.getBoundingClientRect().top; const r = [...p.querySelectorAll('.tasks > li, .log > li')].find(e => e.getBoundingClientRect().bottom > y + 1); return r && { text: r.textContent, y: r.getBoundingClientRect().top - y }; };` });
    await send('Page.navigate', { url: `${f.origin}/p/${pid}/tasks` });
    const wait = (condition: string, label: string) => eventually(() => js(condition), label).catch(async (e) => {
      throw new Error(`${e.message}; ${JSON.stringify(await js(`({ path: location.pathname, top: ${pane} && ${top}, bottom: ${pane} && ${bottom}, row: ${pane} && rowAt() })`))}; ${errors.join('; ')}`);
    });
    const settled = () => js(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30))))`);
    const near = async (expected: number, label: string) => { await settled(); const n = await js(top); assert.ok(Math.abs(n - expected) <= 1, `${label}: ${n}, 기대 ${expected}`); };
    const scrollTo = async (n: number | string) => { await js(`${top} = ${n}`); await settled(); return js(top) as Promise<number>; };
    const list = `location.pathname.endsWith('/tasks') && document.querySelectorAll('.tasks > li').length >= 45`;
    const detail = (id: number) => `location.pathname.endsWith('/tasks/${id}') && !!document.querySelector('.panel .log > li')`;
    const open = async (id: number) => { await js(`document.querySelector('.tasks a[href$="/tasks/${id}"]').click()`); await wait(detail(id), `작업 ${id}`); };
    const backlink = async () => { await js(`document.querySelector('.panel .backlink').click()`); await wait(list, '목록 버튼'); };
    const same = async (before: { text: string; y: number }, label: string) => {
      await settled(); const now = await js(`rowAt()`);
      assert.equal(now.text, before.text, label); assert.ok(Math.abs(now.y - before.y) <= 1, `${label}: ${now.y}, 기대 ${before.y}`);
    };

    await wait(list, '첫 목록');
    if (!native) await js(`document.head.insertAdjacentHTML('beforeend', '<style>.panel .scroll { overflow-anchor: none }</style>')`);
    await near(0, '첫 목록은 맨 위');
    const listTop = await scrollTo(737);
    assert.equal(listTop, 737);

    // 목록 중간 → 상세 하단 → 목록
    await open(f.done); await near(0, '처음 연 상세는 맨 위');
    const doneTop = await scrollTo(`${pane}.scrollHeight`);
    assert.ok(doneTop > 5000);
    await backlink(); await near(listTop, '목록 버튼으로 복귀');
    await open(f.done); await near(doneTop, '같은 상세의 하단');
    await js(`history.back()`); await wait(list, '뒤로 가기'); await near(listTop, '뒤로 가기로 복귀');
    await js(`history.forward()`); await wait(detail(f.done), '앞으로 가기'); await near(doneTop, '앞으로 가기로 복귀');
    await backlink();

    // 서로 다른 상세, 짧은 상세
    await open(f.second); await near(0, '다른 상세는 물려받지 않음');
    const secondTop = await scrollTo(1503);
    await backlink(); await open(f.short); await near(0, '짧은 상세'); await backlink(); await near(listTop, '짧은 상세에서 복귀');
    await open(f.done); await near(doneTop, '첫 상세 유지'); await backlink();
    await open(f.second); await near(secondTop, '둘째 상세 유지');
    // 불러오는 동안 화면을 눌러도 기억한 자리를 잃지 않는다.
    await js(`history.back()`); await wait(list, '목록'); await js(`document.querySelector('.tasks a[href$="/tasks/${f.second}"]').click()`);
    await wait(`${pane}.textContent === '불러오는 중'`, '불러오는 중');
    await js(`${pane}.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
    await wait(detail(f.second), '늦은 응답'); await near(secondTop, '늦은 응답 뒤 복원');

    // 스크롤 이벤트가 오기 전에 떠나도 마지막 자리를 적는다.
    await js(`${top} = 1207; document.querySelector('.panel .backlink').click()`); await wait(list, '목록'); await near(listTop, '바로 떠난 뒤 목록');
    await open(f.second); await near(1207, '바로 떠난 상세');

    // 탭 전환
    const tab = (name: string) => js(`[...document.querySelectorAll('.tabs [role=tab]')].find(e => e.textContent.startsWith('${name}')).click()`);
    await tab('설정'); await wait(`!!document.querySelector('.panel .settings')`, '설정 탭'); await near(0, '설정은 맨 위');
    await scrollTo(300); await tab('작업'); await wait(list, '작업 탭'); await near(listTop, '탭 전환 뒤 목록');

    // 상세를 보는 동안 목록이 바뀌어도 읽던 줄로 돌아온다.
    const row = await js(`rowAt()`);
    await open(f.running);
    const added = f.addTask(pid, '새로 맡긴 작업'); f.changed(added);
    await sleep(300);
    await backlink(); await wait(`!!document.querySelector('.tasks a[href$="/tasks/${added}"]')`, '새 작업'); await same(row, '새 작업이 위에 생긴 목록');
    const moved = f.addTask(pid, '목록을 보는 중 맡긴 작업'); f.changed(moved);
    await wait(`!!document.querySelector('.tasks a[href$="/tasks/${moved}"]')`, '새 작업 하나 더'); await same(row, '보고 있는 목록');
    const listNow = await js(top), listRow = await js(`rowAt()`);

    // 기록이 늘고(400줄 상한으로 위가 잘림) 상태가 바뀌어도 읽던 자리 유지
    await open(f.running); await scrollTo(4000);
    let reading = await js(`rowAt()`);
    for (let i = 0; i < 4; i++) {
      const last = await js(`document.querySelector('.log > li:nth-last-child(2)').textContent`);
      f.log(f.running, 6); f.changed(f.running);
      await wait(`document.querySelector('.log > li:nth-last-child(2)').textContent !== ${JSON.stringify(last)}`, '새 기록'); await same(reading, `스트리밍 ${i}`);
    }
    await backlink(); await near(listNow, '스트리밍 뒤 목록');
    f.log(f.running, 6); f.store.update('tasks', { id: f.running }, { status: 'done', result: '끝' }); f.changed(f.running);
    await open(f.running); await same(reading, '떠난 사이 기록이 늘고 끝난 작업');
    await wait(`!document.querySelector('.log .waiting')`, '완료 상태');
    // 완료된 행이 그룹을 옮겨 scrollTop이 달라져도 읽던 행은 그대로다.
    await backlink(); await same(listRow, '완료 상태 갱신 뒤 목록');
    const listAfterFinish = await js(top);
    await open(f.running); await same(reading, '목록 복귀 뒤 상세');
    // 사람이 다시 움직이면 새 자리를 따른다.
    await scrollTo(2500); f.changed(f.running); await sleep(350); await near(2500, '갱신 뒤 새 자리');
    await scrollTo(0); f.log(f.running, 3); f.changed(f.running); await sleep(350); await near(0, '맨 위는 맨 위에 머묾');
    await scrollTo(3000); reading = await js(`rowAt()`);

    // 폭 변화
    const text = reading.text;
    await metrics(width < 500 ? 330 : 900, height); await settled();
    assert.equal((await js(`(${pane}.clientHeight ? rowAt() : null)`))?.text, text, '폭이 바뀌어도 읽던 줄');
    await metrics(width, height); await settled(); assert.equal((await js(`rowAt()`)).text, text, '폭 복귀');

    if (width < 500) {
      // 패널을 닫으면 display: none이 되어 스크롤 위치가 사라진다.
      await backlink(); await near(listAfterFinish, '닫기 전 목록');
      await js(`document.querySelector('.tabs [aria-label="닫기"]').click()`); await wait(`!${pane}.clientHeight`, '패널 닫힘'); await settled();
      await js(`document.querySelector('.chat .top [aria-label="작업과 설정"]').click()`); await wait(`${pane}.clientHeight > 0`, '패널 다시 열기');
      await near(listAfterFinish, '다시 연 목록');
      await open(f.running); await wait(detail(f.running), '상세');
    }

    // 다른 프로젝트
    const go = (path: string) => js(`history.pushState(null, '', '${path}'); dispatchEvent(new PopStateEvent('popstate'))`);
    await go(`/p/${other}/tasks`); await wait(`document.querySelector('.chat h1')?.textContent === '둘째 프로젝트' && ${list}`, '둘째 프로젝트'); await near(0, '둘째 프로젝트 목록은 맨 위');
    const otherTop = await scrollTo(1211);
    await open(f.ids[other][20]); await near(0, '둘째 프로젝트 상세'); await scrollTo(900);
    await go(`/p/${pid}/tasks`); await wait(`document.querySelector('.chat h1')?.textContent === '첫 프로젝트' && ${list}`, '첫 프로젝트'); await near(listAfterFinish, '첫 프로젝트 목록');
    await go(`/p/${other}/tasks`); await wait(`document.querySelector('.chat h1')?.textContent === '둘째 프로젝트' && ${list}`, '둘째 프로젝트'); await near(otherTop, '둘째 프로젝트 목록');
    // CLI/API로 바뀐 대기 순서가 SSE로 목록에 반영돼도 읽던 이력의 자리는 유지한다.
    await go(`/p/${pid}/tasks`); await wait(`document.querySelector('.chat h1')?.textContent === '첫 프로젝트' && ${list}`, '대기열 있는 프로젝트'); await near(listAfterFinish, '대기 순서 확인 전 위치');
    const historyRow = await js(`rowAt()`);
    const q1 = f.addTask(pid, '먼저 맡긴 작업', 'queued'), q2 = f.addTask(pid, '나중 작업', 'queued');
    f.changed(q2);
    const firstRow = `document.querySelector('.tasks li:first-child')`;
    await wait(`${firstRow}?.dataset.row === '${q1}'`, '업데이트 전 대기 순서');
    await same(historyRow, '대기 작업이 늘어난 목록');
    const movedQueue = await fetch(`${f.origin}/api/control`, { method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: JSON.stringify({ op: 'task move', params: { task: q2, first: true } }) });
    assert.equal(movedQueue.status, 200);
    await wait(`${firstRow}?.dataset.row === '${q2}' && ${firstRow}.textContent.includes('대기열 1번')`, 'SSE로 변경된 대기 순서');
    await same(historyRow, '대기 순서가 바뀐 목록');
    assert.equal(await js(`document.querySelectorAll('.panel > .scroll').length`), 1, '보는 화면만 DOM에 있음');
    assert.deepEqual(errors, []);
  });
});
