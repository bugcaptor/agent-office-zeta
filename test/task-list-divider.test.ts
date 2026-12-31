import { FakeDevice, home, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveConfig } from '../src/config.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store, type Task } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { chromeSession, eventually } from './chat-chrome.ts';

const chrome = process.env.AOZ_TEST_CHROME;

test('Chrome 작업 목록: 대기열 변경·재접속과 활성/종료 구분선', { skip: !chrome, timeout: 40_000 }, async (t) => {
  const pid = 'prj_000000000001', other = 'prj_000000000002', store = new Store(':memory:'), dev = new FakeDevice();
  const devices = new Devices(store, dev as any), engine = new Engine(store, devices), now = Date.now();
  engine.pause();
  saveConfig({ setup: true });
  for (const [id, name] of [[pid, '작업 목록'], [other, '다른 프로젝트']])
    store.insert('projects', { id, name, device_id: dev.id, backend: 'claude', work_backend: 'claude', created_at: now });
  // 만료는 이 버전의 엔진이 발행하지 않으므로 목록 입력으로만 시험한다.
  const add = (title: string, status: Task['status'] | 'expired', extra: Partial<Task> = {}) => store.insert('tasks', {
    project_id: pid, device_id: dev.id, folder_id: 'f1', label: 'repo', title, backend: 'claude', status,
    next_prompt: status === 'queued' ? title : null, created_at: now, updated_at: now, ...extra,
  });
  const changed = (id: number) => engine.bus.emit('event', { type: 'task', projectId: pid, id });
  const hub = new HttpHub({ store, devices, engine, device: dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => { hub.close(); store.close(); });
  await hub.listen(true);
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`, path = `/p/${pid}/tasks`;
  const post = (path: string, body: object) => fetch(`${origin}/api${path}`, {
    method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  await chromeSession(chrome!, join(home, 'task-list-divider'), async ({ send, js, errors }) => {
    const metrics = (width: number) => send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 500 });
    const theme = (value: string) => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    const query = (s: string) => `document.querySelector(${JSON.stringify(s)})`;
    const row = (id: number) => query(`.tasks > li[data-row="${id}"]`);
    const link = (id: number) => query(`.tasks > li[data-row="${id}"] > a`);
    const rows = `JSON.stringify([...document.querySelectorAll('.tasks > li')].map(li => Number(li.dataset.row)))`;
    const boundary = `[...document.querySelectorAll('.tasks > li.task-divider')].map(li => Number(li.dataset.row))`;
    const expectList = async (order: number[], divider?: number) => {
      await eventually(() => js(`${rows} === '${JSON.stringify(order)}'`), `표시 순서 ${order.join(', ')}`);
      assert.deepEqual(await js(boundary), divider === undefined ? [] : [divider]);
    };

    await metrics(1440); await theme('light');
    await send('Page.navigate', { url: `${origin}${path}` });
    await eventually(() => js(`${query('.panel > .scroll')}?.textContent.includes('아직 맡긴 작업이 없습니다')`), '빈 목록');
    await expectList([]);
    const done = add('완료', 'done'); changed(done);
    await expectList([done]);

    const resumed = add('재개 대기', 'queued', { native_id: 'existing-session' });
    const failed = add('실패', 'failed'), running = add('진행 중', 'running');
    const expired = add('만료된 작업', 'expired'), held = add('구독 회복과 전환 승인 대기', 'queued');
    t.mock.method(engine.quota, 'hold', (id: number) => id === held ? { projectId: pid, deviceId: dev.id, backend: 'claude', kind: 'exhausted',
      windows: [{ name: '5시간', left: 0, resetsAt: now + 60_000 }], reserve: 5, since: now, read: now, next: now + 60_000 } : null);
    t.mock.method(engine.fallback, 'brief', () => ({ waiting: false, ready: ['codex'] }));
    const blocked = add('권한 대기', 'blocked'), stopped = add('중단', 'stopped'), worktree = add('통합 대기', 'blocked');
    const dependent = add('선행 작업 대기', 'queued');
    const spec = { key: 'wt-test', repo: '/repo', paths: ['src'] };
    engine.worktrees.save(worktree, { requested: true, paths: spec.paths, dependsOn: [], status: 'ready', spec });
    engine.worktrees.save(dependent, { requested: false, paths: [], dependsOn: [worktree], status: 'waiting', reason: `선행 작업 완료·통합 대기: ${worktree}` });
    changed(dependent);
    const history = [stopped, expired, failed, done];
    await expectList([running, resumed, held, dependent, worktree, blocked, ...history], stopped);
    assert.match(await js(`${row(held)}.textContent`), /사용량 회복 대기.*확인 필요/);
    assert.match(await js(`${row(dependent)}.textContent`), /대기열 3번 \(실행 검토\).*선행 작업 완료·통합 대기/);
    assert.match(await js(`${row(worktree)}.textContent`), /통합 준비됨/);
    for (const id of [running, worktree, blocked]) assert.doesNotMatch(await js(`${row(id)}.textContent`), /대기열/);
    assert.equal(await js(`${row(expired)}.querySelector('small').textContent.startsWith('만료 ')`), true);
    assert.deepEqual(await js(`[...document.querySelectorAll('.tasks .task-muted')].map(a => Number(a.parentElement.dataset.row))`), [stopped, done]);

    const lineStyle = `(() => {
      const row = ${row(stopped)}, css = getComputedStyle(row, '::before'), list = row.parentElement;
      return [css.borderTopWidth, css.borderTopStyle, css.borderTopColor, getComputedStyle(row).borderTopWidth,
        parseFloat(css.marginInlineStart) > 0 && parseFloat(css.marginInlineEnd) > 0 && list.scrollWidth <= list.clientWidth];
    })()`;
    const light = await js(lineStyle);
    await metrics(320); await theme('dark');
    await eventually(() => js(`innerWidth === 320 && matchMedia('(prefers-color-scheme: dark)').matches`), '모바일 다크 테마');
    const dark = await js(lineStyle);
    for (const [width, style, , extraBorder, inside] of [light, dark]) assert.deepEqual([width, style, extraBorder, inside], ['1px', 'solid', '0px', true]);
    assert.notEqual(light[2], dark[2], '구분선은 테마 색을 따른다');
    await metrics(1440); await theme('light');

    // API가 정한 대기 순서와 행의 노드는 그대로 유지한다.
    await js(`window.heldLink = ${link(held)}`);
    assert.equal((await post('/control', { op: 'task move', params: { task: held, first: true } })).status, 200);
    await expectList([running, held, resumed, dependent, worktree, blocked, ...history], stopped);
    assert.ok(await js(`heldLink === ${link(held)} && heldLink.textContent.includes('대기열 1번')`));

    // Miss a task event: opening the SSE stream again must pick up the saved queue, without a page reload.
    await until(() => hub['streams'].size > 0);
    for (const stream of hub['streams'].keys()) stream.destroy();
    await until(() => hub['streams'].size === 0);
    engine.moveTask(pid, dependent, { first: true });
    const reordered = [running, dependent, held, resumed, worktree, blocked, ...history];
    await expectList(reordered, stopped);
    assert.ok(await js(`heldLink === ${link(held)} && heldLink.textContent.includes('대기열 2번')`));

    const otherFirst = add('다른 대기 1', 'queued', { project_id: other }), otherSecond = add('다른 대기 2', 'queued', { project_id: other });
    engine.moveTask(other, otherSecond, { first: true });
    await js(`${query(`.side a[href="/p/${other}"]`)}.click()`);
    await expectList([otherSecond, otherFirst]);
    await js(`${query(`.side a[href="/p/${pid}"]`)}.click()`);
    await expectList(reordered, stopped);

    // 첫 종료 행도 다른 행처럼 링크로 끌거나 열 수 있다.
    await eventually(() => js(`innerWidth === 1440`), '데스크톱 폭으로 복귀');
    const [x, y] = await js(`(() => {
      const a = ${link(stopped)}; a.scrollIntoView({ block: 'center' });
      const r = a.getBoundingClientRect();
      a.addEventListener('dragstart', e => { window.draggedTask = e.dataTransfer.getData('text/uri-list'); e.preventDefault(); }, { once: true });
      return [Math.round(r.left + 7), Math.round(r.top + r.height / 2)];
    })()`);
    const mouse = (type: string, x: number, y: number, buttons: number, clickCount = 0) =>
      send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount });
    assert.equal(await js(`document.elementFromPoint(${x}, ${y}) === ${link(stopped)}`), true);
    await mouse('mouseMoved', x, y, 0);
    await mouse('mousePressed', x, y, 1, 1);
    await mouse('mouseMoved', x + 2, y + 2, 1);
    await mouse('mouseMoved', x + 25, y + 12, 1);
    await mouse('mouseReleased', x - 30, y + 12, 0, 1);
    assert.equal(await js(`window.draggedTask`), `${origin}${path}/${stopped}`);
    await mouse('mousePressed', x, y, 1, 1);
    await mouse('mouseReleased', x, y, 0, 1);
    await eventually(() => js(`${query('.panel .lead h2')}?.textContent === '중단'`), '종료 행의 상세');
    await js(`${query('.panel .backlink')}.click()`);
    await expectList(reordered, stopped);

    // 통합 완료/재지시가 오면 새로고침 없이 경계가 옮겨진다.
    engine.worktrees.save(worktree, { requested: true, paths: spec.paths, dependsOn: [], status: 'integrated', spec });
    store.update('tasks', { id: worktree }, { status: 'done' }); changed(worktree);
    await expectList([running, dependent, held, resumed, blocked, worktree, ...history], worktree);
    assert.equal((await post(`/tasks/${stopped}/send`, { text: '이어서 작업' })).status, 200);
    await expectList([running, dependent, held, resumed, stopped, blocked, worktree, expired, failed, done], worktree);

    // 종료 이력이 남아 있어도 최근 50개 필터 밖이면 선을 그리지 않는다.
    const newer = Array.from({ length: 50 }, (_, i) => add(`최신 실행 ${i}`, 'running')).reverse();
    changed(newer[0]);
    await expectList([...newer, running, dependent, held, resumed, stopped]);
    assert.deepEqual(errors, []);
  });
});
