import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture, project, root, type Daemon } from './fixture.ts';
import { taskNumber } from '../web/task-number.js';

const timeout = 55_000;
const sendChat = async (b: Browser, message: string) => {
  await b.fill('textarea[aria-label="메시지"]', message);
  await b.click('button[aria-label="보내기"]');
  await b.wait(`${el('textarea[aria-label="메시지"]')}?.value === ''`, '보낸 메시지의 입력창 정리');
};
const row = (id: number) => `.tasks li[data-row="${id}"]`;
const projectCard = (id: string) => `.projects a[href="/p/${id}"]`;
function projectCounts(b: Browser, card: string, running: number, queued: number) {
  const expected = [running && [`진행 중 ${running}개`, String(running), true], queued && [`대기 ${queued}개`, String(queued), true]].filter(Boolean);
  return b.wait(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(`${card} .project-count`)})].map(e =>
    [e.getAttribute('aria-label'), e.checkVisibility() && e.textContent, !!e.querySelector('svg')])) === ${JSON.stringify(JSON.stringify(expected))}`,
  `프로젝트 목록 ${card}: 진행 ${running} / 대기 ${queued}`);
}
const detail = async (hub: Daemon, id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
const waitTask = (hub: Daemon, id: number, check: (task: any) => boolean, label: string) => eventually(async () => {
  const task = await detail(hub, id);
  if (!check(task)) throw new Error(JSON.stringify(task));
  return task;
}, `작업 ${id}: ${label}`);

function customizeClaude(f: ReturnType<typeof fixture>, transform: (source: string) => string): void {
  const script = join(f.home, 'test-claude.cjs');
  writeFileSync(script, transform(readFileSync(join(root, 'e2e', 'fixture-claude.cjs'), 'utf8')));
  const windows = process.platform === 'win32', shim = join(f.home, 'bin', windows ? 'claude.cmd' : 'claude');
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(shim, windows ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
}

test('첫 접속·프로젝트 생성·스트리밍·재접속 후 대화와 첨부 유지', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  const photo = join(f.home, '샘플.jpg');
  copyFileSync(join(root, 'web', 'default-avatar.jpg'), photo);
  await browser(f.home, hub.origin, async (b) => {
    await b.open();
    await b.text('main.setup h1', 'Agent Office Zeta에 오신 것을 환영합니다');
    await b.button('main.setup button', '건너뛰기');
    await b.click('button[aria-label="새 프로젝트"]');
    await b.fill('dialog input[required]', '대화 기록');
    await b.button('dialog button', '만들기');
    await b.text('.chat h1', '대화 기록');
    const pid = await b.js<string>('location.pathname.split("/")[2]');

    await sendChat(b, '브라우저 첫 메시지');
    await b.text('.live-reply', '스트리밍 중');
    // 도는 대화의 셸에서 부른 aoz는 그 프로젝트의 총괄이다. 되돌릴 수 없는 일만 확인을 요구한다.
    const { runId } = JSON.parse(readFileSync(join(f.gates, 'lead.started'), 'utf8')), control = (op: string, params: object, expected?: number) => hub.api('POST', '/control', { op, run: runId, params }, expected);
    assert.equal((await control('task queue-pause', {})).paused, true);
    assert.equal((await control('task queue-resume', {})).paused, false);
    assert.equal((await control('limits set', { reserve: 7 })).reserve, 7);
    await control('project delete', { project: pid }, 409);
    await b.text(`${projectCard(pid)} small`, '답하는 중');
    await projectCounts(b, projectCard(pid), 0, 0);
    await b.wait(`!!${el(`${projectCard(pid)} .dot.running`)}`, '작업 없는 답변 상태의 기존 점 표시');
    f.release('chat');
    await b.text('.chat .msg[data-message-id] .said', '처음: 브라우저 첫 메시지');

    const { root: { nodeId } } = await b.send('DOM.getDocument');
    const input = await b.send('DOM.querySelector', { nodeId, selector: '.composer input[type="file"]' });
    await b.send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [photo] });
    const img = '.chat img[alt="샘플.jpg"]';
    await b.wait(`${el(img)}?.naturalWidth > 0`, '대화에 보낸 이미지 표시');
    const src = await b.js<string>(`${el(img)}.getAttribute('src')`);
    assert.ok(src.startsWith(`/api/projects/${pid}/media/`));
    const { id: other } = await hub.api('POST', '/projects', { name: '별도 프로젝트' });
    assert.equal((await fetch(hub.origin + src.replace(`/projects/${pid}/`, `/projects/${other}/`))).status, 404);

    await hub.stop();
    await b.text('.offline', '데몬과 연결이 끊겼습니다');
    const state = await hub.start();
    assert.ok(state.setup && state.projects.some((p: { id: string }) => p.id === pid));
    await b.wait(`!${el('.offline')}`, '새로고침 없는 SSE 재접속');
    await sendChat(b, '재접속 뒤 메시지');
    await b.wait(`[...document.querySelectorAll('.chat .msg[data-message-id] .said')].some(e => e.textContent.includes('이어서: 재접속 뒤 메시지'))`, '기존 대화 세션으로 답변');
    await b.open(`/p/${pid}`);
    await b.text('.chat .msg[data-message-id] .said', '처음: 브라우저 첫 메시지');
    await b.wait(`${el(img)}?.naturalWidth > 0`, '재시작 뒤에도 첨부 원본 표시');
  });
});

test('Chrome 데스크톱·모바일에서 진행 작업 번호로 목록의 해당 작업에 이동', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const { devices } = await hub.api('GET', '/state'), repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id } = await project(hub, devices[0].id, repo, '작업 이동');
  const title = '제목이 같은 작업', start = (job: string) => hub.api<{ id: number }>('POST', `/projects/${id}/tasks`, {
    folder: 'repo', title, instructions: `Fixture job: ${job}`,
  });
  const { id: ended } = await start('finished');
  await waitTask(hub, ended, (task) => task.status === 'done', '종료 이력');
  assert.deepEqual((await detail(hub, ended)).checkout, { path: repo });
  const branch = 'feature/기본-실행-' + 'long'.repeat(24);
  f.git(repo, 'init', '--quiet', '--initial-branch=' + branch, '--template=');
  f.git(repo, 'commit', '--allow-empty', '-qm', 'base');
  f.git(repo, 'checkout', '--detach', '-q');
  const { id: detached } = await start('detached');
  const prior = await waitTask(hub, detached, (task) => task.status === 'done', 'detached HEAD 실행');
  assert.deepEqual(prior.checkout, { path: repo, detached: true });
  f.git(repo, 'checkout', '-q', branch);
  const { id: running } = await start('hold');
  await eventually(() => existsSync(join(f.gates, 'hold.started')), '진행 작업 시작');
  await hub.api('PUT', '/task-queue', { paused: true });
  const { id: queued } = await start('queued');
  for (let i = 0; i < 9; i++) await start('queued');

  await browser(f.home, hub.origin, async (b) => {
    const path = `/p/${id}/tasks`, source = `.task-summary a[href="${path}#task-${running}"]`;
    const target = `${row(running)} a`, pane = '.panel .scroll';
    const box = (selector: string) => `${el(selector)}.getBoundingClientRect()`;
    const visible = `${box(target)}.top >= ${box(pane)}.top - 1 && ${box(target)}.bottom <= ${box(pane)}.bottom + 1`;
    const focused = () => b.wait(`location.pathname === ${JSON.stringify(path)} && location.hash === '#task-${running}' &&
      ${el(target)} === document.activeElement && ${el(target)}.classList.contains('task-target') &&
      getComputedStyle(${el(target)}).outlineStyle === 'solid' && (${visible})`, '작업 목록의 정확한 행이 보이고 강조되며 초점을 받음');
    const scrollAway = async () => {
      await b.js(`${el(pane)}.scrollTop = ${el(pane)}.scrollHeight`);
      await b.wait(`${box(target)}.bottom < ${box(pane)}.top`, '목록을 끝까지 내려 진행 작업을 화면 밖으로 보냄');
    };
    const point = (selector = source) => b.js<{ x: number; y: number }>(`(() => {
      const { x, y, width, height } = ${box(selector)};
      return { x: x + width / 2, y: y + height / 2 };
    })()`);
    const enter = async () => {
      for (const type of ['keyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    };

    await b.open(`${path}/${queued}`);
    await b.text('.panel h2 .task-number', taskNumber(queued));
    await b.text(`${source} .task-number`, taskNumber(running));
    const trigger = `${source} + [data-checkout="default"] button`, popup = `#task-checkout-summary-${running}`;
    const shown = () => b.wait(`${el(popup)}.matches(':popover-open') && ${el(popup)}.innerText.includes('${branch}')`, '기본 실행 브랜치 표시');
    assert.ok(!await b.js(`${el('.task-summary')}.innerText.includes('${branch}')`));
    const { root: { nodeId } } = await b.send('DOM.getDocument');
    const button = await b.send('DOM.querySelector', { nodeId, selector: trigger });
    const { nodes } = await b.send('Accessibility.queryAXTree', { nodeId: button.nodeId });
    const ax = nodes.find((n: any) => n.role.value === 'button');
    assert.equal(ax.name.value, '기본 체크아웃 정보');
    assert.ok(ax.description.value.includes(branch) && ax.description.value.includes(repo));
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await point(trigger) });
    await shown();
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
    await b.wait(`!${el(popup)}.matches(':popover-open')`, '마우스가 떠나면 닫힘');
    await b.js(`${el(source)}.focus()`);
    for (const type of ['keyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await shown();
    await b.js(`${el(source)}.focus()`);
    await enter(); // 작업 상세를 열어 둔 상태에서 키보드로 목록으로 이동
    await focused();
    for (const task of [running, queued, ended]) assert.equal(await b.js(`${el(`${row(task)} .task-number`)}.textContent`), taskNumber(task));
    await b.text(row(queued), '기기·폴더 대기열 1번 (실행 검토)');
    assert.equal(await b.js(`${el(`${row(ended)} a`)}.classList.contains('task-muted')`), true);

    await b.text(`#task-checkout-list-${detached}`, 'detached HEAD');
    await b.text(`#task-checkout-list-${ended}`, '확인할 수 없음');
    await b.text(`#task-checkout-list-${queued}`, '확인할 수 없음');
    assert.ok(!await b.js(`${el('.tasks')}.innerText.includes('${branch}')`));
    await scrollAway();
    const mouse = { ...await point(), button: 'left', clickCount: 1 };
    await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse });
    await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse });
    await focused(); // 같은 링크를 다시 눌러도 목록을 원위치로 이동

    await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 720, deviceScaleFactor: 2, mobile: true });
    await b.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await b.wait(`matchMedia('(max-width: 640px)').matches`, '모바일 레이아웃');
    await scrollAway();
    await b.click('.panel button[aria-label="닫기"]');
    await b.wait(`getComputedStyle(${el('.panel')}).display === 'none'`, '모바일에서 작업 패널 닫힘');
    await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [await point(trigger)] });
    await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await shown();
    await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [await point()] });
    await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await focused();
    await b.click(target);
    await b.text('.panel h2 .task-number', taskNumber(running)); // 목록 행은 계속 상세 링크로 동작
  });
});

test('작업 목록의 완료 체크와 완료된 작업 구분선', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const { devices } = await hub.api('GET', '/state'), repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id, folder } = await project(hub, devices[0].id, repo, '완료 표시');
  const start = async (job: string) => (await hub.api<{ id: number }>('POST', `/projects/${id}/tasks`, {
    folder: 'repo', title: `${job} 작업`, instructions: `Fixture job: ${job}`,
  })).id;
  const done = [await start('finished'), await start('finished')];
  for (const task of done) await waitTask(hub, task, (x) => x.status === 'done', '완료');

  await browser(f.home, hub.origin, async (b) => {
    const dividers = () => b.js<number>(`document.querySelectorAll('.tasks .task-divider').length`);
    const style = (selector: string, pseudo = '') => b.js<Record<string, string>>(`(() => {
      const s = getComputedStyle(${el(selector)}, ${JSON.stringify(pseudo)});
      return Object.fromEntries(['content', 'textAlign', 'borderTopStyle', 'borderBottomStyle', 'borderLeftWidth', 'borderTopWidth', 'borderBottomWidth',
        'marginTop', 'marginBottom', 'backgroundColor', 'backgroundImage', 'width'].map((k) => [k, s[k]]));
    })()`);
    await b.open(`/p/${id}/tasks`);
    await b.wait(`document.querySelectorAll('.tasks .dot.done').length === 2`, '완료 작업만 있는 목록');
    assert.equal(await dividers(), 0, '종료 이력만 있으면 구분선이 없음');

    await hub.api('PUT', '/task-queue', { paused: true });
    const queued = await start('queued'), stopped = await start('queued');
    await hub.api('POST', `/tasks/${stopped}/stop`);
    await b.wait(`!!${el(`${row(queued)} .dot.queued`)} && !!${el(`${row(stopped)} .dot.stopped`)}`, '대기·중단 작업 표시');
    assert.equal(await dividers(), 1);
    assert.equal(await b.js(`${el('.tasks .task-divider')}.previousElementSibling.dataset.row`), String(queued), '마지막 미종료 작업 바로 뒤');

    for (const [theme, mobile] of [['light', false], ['dark', false], ['light', true], ['dark', true]] as const) {
      await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      await b.send('Emulation.setDeviceMetricsOverride', { width: mobile ? 390 : 1440, height: mobile ? 720 : 900, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await b.wait(`matchMedia('(prefers-color-scheme: ${theme})').matches && innerWidth === ${mobile ? 390 : 1440}`, `${theme} ${mobile ? '모바일' : '데스크톱'}`);
      const line = await style('.tasks .task-divider', '::before');
      assert.deepEqual([line.content, line.textAlign, line.borderTopStyle, line.borderBottomStyle, line.borderLeftWidth], ['"완료된 작업"', 'center', 'dashed', 'dashed', '0px']);
      assert.ok([line.borderTopWidth, line.borderBottomWidth].every((w) => parseFloat(w) >= 1) && [line.marginTop, line.marginBottom].every((m) => parseFloat(m) >= 20));
      for (const task of done) {
        const mark = await style(`${row(task)} .dot`);
        assert.equal(mark.backgroundColor, 'rgb(21, 128, 61)', '흐린 카드에서도 선명한 초록');
        assert.ok(mark.backgroundImage.startsWith('url("data:image/svg+xml') && parseFloat(mark.width) >= 15, '흰 체크');
        assert.equal(await b.js(`${el(`${row(task)} a`)}.classList.contains('task-muted')`), true);
      }
      for (const task of [queued, stopped]) {
        const mark = await style(`${row(task)} .dot`);
        assert.deepEqual([mark.backgroundImage, parseFloat(mark.width) < 9], ['none', true], '다른 상태의 점은 그대로');
      }
      assert.ok(await b.js(`${el('.panel .scroll')}.scrollWidth <= ${el('.panel .scroll')}.clientWidth`), '가로 넘침 없음');
    }

    const { id: other } = await hub.api('POST', '/projects', { name: '대기만', backend: 'claude', folders: [{ device_id: devices[0].id, folder_id: folder, label: 'repo' }] });
    await hub.api('POST', `/projects/${other}/tasks`, { folder: 'repo', title: '대기 작업', instructions: 'Fixture job: queued' });
    await b.open(`/p/${other}/tasks`);
    await b.wait(`!!${el('.tasks .dot.queued')}`, '대기 작업만 있는 목록');
    assert.equal(await dividers(), 0, '종료 이력이 없으면 구분선이 없음');
  });
});

test('프로젝트 목록 진행·대기 아이콘과 숫자, 접근성 및 좁은 화면', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const long = '제목이 아주 길어도 프로젝트 목록에서 작업 숫자를 가리지 않는 프로젝트 이름'.repeat(3);
  const cases: { id: string; name: string; running: number; queued: number }[] = [];
  for (const [name, running, queued] of [[long, 2, 3], ['대기만', 0, 4], ['진행만', 1, 0], ['유휴', 0, 0]] as const) {
    const { id } = await hub.api<{ id: string }>('POST', '/projects', { name });
    cases.push({ id, name, running, queued });
  }
  const card = projectCard(cases[0].id), tip = `${card} .project-count-tip`;
  await browser(f.home, hub.origin, async (b) => {
    // 표현 조합을 고정한다. 실제 집계 갱신은 아래 대기열 E2E에서 검증한다.
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const fetchState = window.fetch.bind(window), cases = ${JSON.stringify(cases)};
      window.fetch = async (...args) => {
        const response = await fetchState(...args);
        if (args[0] !== '/api/state' || !response.ok) return response;
        const state = await response.json();
        for (const p of state.projects) {
          const counts = cases.find(c => c.id === p.id);
          if (counts) Object.assign(p, { runningTasks: counts.running, queuedTasks: counts.queued });
        }
        return Response.json(state);
      };
    }` });
    for (const mobile of [false, true]) {
      const width = mobile ? 320 : 1440, height = mobile ? 640 : 900;
      await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
      await b.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
      for (const value of ['light', 'dark']) {
        await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
        await b.open();
        await b.wait(`${el(`${card} b`)}?.textContent === ${JSON.stringify(long)}`, '긴 프로젝트명 전체가 DOM에 유지됨');
        const { root: { nodeId } } = await b.send('DOM.getDocument');
        for (const { id, name, running, queued } of cases) {
          const selector = projectCard(id);
          await projectCounts(b, selector, running, queued);
          const target = await b.send('DOM.querySelector', { nodeId, selector });
          const { nodes } = await b.send('Accessibility.queryAXTree', { nodeId: target.nodeId });
          const labels = [running && `진행 중 ${running}개`, queued && `대기 ${queued}개`].filter(Boolean);
          assert.deepEqual(nodes.filter((n: any) => !n.ignored && n.role.value === 'image').map((n: any) => n.name.value), labels);
          assert.equal(nodes.find((n: any) => n.role.value === 'link')?.name.value,
            [name, ...(labels.length ? labels : ['아직 대화가 없습니다'])].join(' '));
        }
        await b.text(`${projectCard(cases[3].id)} small`, '아직 대화가 없습니다');
        assert.ok(await b.js(`!${el(`${projectCard(cases[3].id)} .dot`)}`), '유휴 프로젝트의 상태 점도 숨김');
        assert.ok(await b.js(`(() => {
          const title = ${el(`${card} b`)}, counts = ${el(`${card} .project-counts`)};
          const box = counts.getBoundingClientRect();
          return title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis' &&
            title.getBoundingClientRect().right <= box.left && box.right <= Math.min(${el(card)}.getBoundingClientRect().right, innerWidth);
        })()`), '긴 이름은 줄임표로 표시되고 건수는 링크 안에 남음');
        const point = await b.js<{ x: number; y: number }>(`(() => {
          const { x, y, width, height } = ${el(`${card} .project-count.running`)}.getBoundingClientRect();
          return { x: x + width / 2, y: y + height / 2 };
        })()`);
        await b.wait(`!${el(tip)}.checkVisibility()`, '기본 상태에서 상태 문구를 숨김');
        if (mobile) {
          await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await b.wait(`location.pathname === ${JSON.stringify(`/p/${cases[0].id}`)}`, '건수 영역을 터치해 프로젝트 선택');
        } else {
          await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
          await b.wait(`${el(tip)}.checkVisibility() && ${el(tip)}.textContent === '진행 중 2개 · 대기 3개'`, '마우스 툴팁');
          await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: width - 1, y: height - 1 });
          await b.wait(`!${el(tip)}.checkVisibility()`, '마우스를 떼면 툴팁 닫힘');
          await b.js(`${el('button[aria-label="새 프로젝트"]')}.focus()`);
          await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
          await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
          await b.wait(`document.activeElement === ${el(card)} && ${el(tip)}.checkVisibility()`, '프로젝트 링크 Tab 포커스 툴팁');
        }
      }
    }
  });
});

test('프로젝트 설정에서 같은 이름과 경로의 폴더를 기기별로 구분해 연결한다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), device = await f.daemon('device');
  await hub.api('POST', '/setup', { done: true });
  const local = (await hub.api('GET', '/state')).devices[0];
  const remote = (await device.api('GET', '/state')).devices[0].id;
  await device.api('POST', `/devices/${remote}/call`, { method: 'device.rename', params: { name: '작업 노트북' } });
  const { code } = await hub.api('POST', '/pair-code');
  await device.api('POST', '/link', { url: hub.origin, code });
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online), '노트북 연결');
  const path = join(f.home, 'demo');
  mkdirSync(path);
  const register = (id: string) => hub.api('POST', `/devices/${id}/call`, { method: 'folders.add', params: { path, access: 'work' } });
  const a = await register(local.id), b = await register(remote);
  const { id } = await hub.api('POST', '/projects', { name: '폴더 선택', backend: 'claude', folders: [] });
  await browser(f.home, hub.origin, async (page) => {
    await page.open(`/p/${id}/settings`);
    const select = 'select[aria-label="폴더 연결"]';
    const groups = `[...document.querySelectorAll('${select} optgroup')]`;
    await page.wait(`${groups}.length === 2`, '기기별 폴더 그룹');
    assert.deepEqual(await page.js(`Object.fromEntries(${groups}.map(g => [g.label, [...g.children].map(o => o.value)]))`),
      { [local.name]: [`${local.id} ${a.id}`], '작업 노트북': [`${remote} ${b.id}`] });
    await page.fill(select, `${remote} ${b.id}`, 'change');
    await page.text('.linked', '작업 노트북');
    assert.deepEqual(await page.js(`${groups}.map(g => g.label)`), [local.name]);
    await page.fill(select, `${local.id} ${a.id}`, 'change');
    await page.wait(`!${el(select)} && document.querySelectorAll('.linked li').length === 2`, '모두 연결하면 선택창 숨김');
  });
});

test('화면에서 바꾼 저장소 순위가 새로고침 뒤에도 남고 새 작업의 배정을 정한다', { timeout }, async (t) => {
  const f = fixture(t);
  const [hub, laptop, server] = await Promise.all(['hub', 'laptop', 'server'].map((name) => f.daemon(name)));
  await hub.api('POST', '/setup', { done: true });
  const self = async (d: Daemon) => (await d.api('GET', '/state')).devices[0];
  const local = await self(hub), ids = new Map<Daemon, string>([[hub, local.id]]);
  const online = (d: Daemon, value: boolean) => eventually(async () => (await hub.api('GET', '/state')).devices.some((x: any) => x.id === ids.get(d) && x.online === value), `기기 online=${value}`);
  for (const [d, name] of [[laptop, '작업 노트북'], [server, '빌드 서버']] as const) {
    const { id } = await self(d);
    ids.set(d, id);
    await d.api('POST', `/devices/${id}/call`, { method: 'device.rename', params: { name } });
    await d.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
    await online(d, true);
  }
  const register = async (d: Daemon, ...name: string[]) => {
    const path = join(f.home, ...name), device_id = ids.get(d)!;
    mkdirSync(path, { recursive: true });
    return { device_id, path, folder_id: (await hub.api('POST', `/devices/${device_id}/call`, { method: 'folders.add', params: { path, access: 'work' } })).id as string };
  };
  // 이름순, 만든 차례, 바꾼 순위가 서로 다르다. 긴 이름과 끊을 곳 없는 긴 경로로 좁은 화면도 함께 본다.
  const long = `d-${'longlabel'.repeat(6)}`;
  const at: Record<string, Awaited<ReturnType<typeof register>>> = {
    'b-desk': await register(hub, 'desk'), 'a-note': await register(laptop, 'x'.repeat(60), 'y'.repeat(60), 'note'),
    'c-build': await register(server, 'build'), [long]: await register(hub, 'spare'),
  };
  const late = await register(laptop, 'z'.repeat(60), 'late'), other = await register(server, 'other');
  const made = Object.keys(at), order = ['c-build', 'a-note', long, 'b-desk'];
  const links = made.map((label) => ({ label, note: `${label.slice(0, 7)} 메모`, device_id: at[label].device_id, folder_id: at[label].folder_id }));
  const { id } = await hub.api('POST', '/projects', { name: '저장소 순위', backend: 'claude', device_id: local.id, folders: links });
  const saved = async () => (await hub.api('GET', `/projects/${id}`)).folders.map(({ project_id, ...link }: any) => link);
  const start = async (job: string, more: object = {}) => (await hub.api('POST', `/projects/${id}/tasks`, { title: job, instructions: `Fixture job: ${job}`, ...more })).id as number;
  const ranAt = async (task: number, job: string, label: string) => {
    const { device_id, folder_id } = await waitTask(hub, task, (x) => x.status === 'done', `${job} 완료`);
    assert.deepEqual([device_id, folder_id, JSON.parse(readFileSync(join(f.gates, `${job}.started`), 'utf8')).cwd], [at[label].device_id, at[label].folder_id, at[label].path]);
  };

  await browser(f.home, hub.origin, async (b) => {
    const path = `/p/${id}/settings`, select = 'select[aria-label="폴더 연결"]';
    const button = (label: string, name: string) => `.linked button[aria-label="${label} ${name}"]`;
    const shown = (labels: string[]) => b.wait(`JSON.stringify([...document.querySelectorAll('.linked li')].map(e => [e.querySelector('.rank').textContent, e.dataset.label])) ===
      ${JSON.stringify(JSON.stringify(labels.map((label, i) => [`${i + 1}순위`, label])))}`, `화면의 순위: ${labels.join(', ')}`);
    const stored = (labels: string[]) => eventually(async () => JSON.stringify((await saved()).map((x: any) => x.label)) === JSON.stringify(labels), `저장된 순위: ${labels.join(', ')}`);
    const click = async (selector: string) => {
      const point = await b.js<{ x: number; y: number }>(`(() => { const e = ${el(selector)}; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await b.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    };
    const enter = async () => {
      await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    };
    const focused = (label: string, name: string) => b.wait(`document.activeElement === ${el(button(label, name))}`, `${label} ${name}에 초점 유지`);

    await b.open(path);
    await shown(made);
    // 3순위를 1순위로. 줄이 옮겨져도 초점이 같은 단추를 따라가 키보드로 이어서 옮긴다.
    await click(button('c-build', '위로'));
    await shown(['b-desk', 'c-build', 'a-note', long]);
    await focused('c-build', '위로');
    await enter();
    await shown(['c-build', 'b-desk', 'a-note', long]);
    await focused('c-build', '위로');
    await b.text('.linked-status', 'c-build: 4개 중 1순위로 옮김 · 저장함');
    await enter(); // 맨 위에서는 더 올라가지 않는다
    // 저장을 기다리지 않고 이어서 2·3·4순위를 바꾼다.
    await click(button('b-desk', '아래로'));
    await enter();
    await shown(order);
    await stored(order);
    await b.text('.linked-status', 'b-desk: 4개 중 4순위로 옮김 · 저장함');

    await b.open(path);
    await shown(order);
    assert.deepEqual(await saved(), order.map((label) => links.find((x) => x.label === label)), '순서만 바뀌고 기기, 폴더, 메모는 그대로다');
    assert.deepEqual(await b.js(`[...document.querySelectorAll('.linked li')].map(e => [e.querySelector('.task-machine').textContent, e.querySelector('input').value, e.querySelector(':scope > small').textContent.split(', ')[0]])`),
      order.map((label) => [{ [ids.get(laptop)!]: '작업 노트북', [ids.get(server)!]: '빌드 서버' }[at[label].device_id] ?? local.name, `${label.slice(0, 7)} 메모`, at[label].path]));

    for (const mobile of [false, true]) {
      const width = mobile ? 320 : 1440;
      await b.send('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 640 : 900, deviceScaleFactor: 1, mobile });
      await b.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
      await b.open(path);
      await shown(order);
      const { root: { nodeId } } = await b.send('DOM.getDocument');
      const list = await b.send('DOM.querySelector', { nodeId, selector: '.linked' });
      const { nodes } = await b.send('Accessibility.queryAXTree', { nodeId: list.nodeId });
      const named = (role: string) => nodes.filter((n: any) => !n.ignored && n.role.value === role).map((n: any) => n.name.value);
      assert.deepEqual(named('list'), ['연결된 폴더 순위']);
      assert.equal(named('listitem').length, order.length);
      assert.deepEqual(named('button'), order.flatMap((label) => ['위로', '아래로', '연결 풀기'].map((name) => `${label} ${name}`)));
      assert.deepEqual(named('textbox'), order.map((label) => `${label} 설명`));
      assert.deepEqual(nodes.filter((n: any) => n.role.value === 'button' && n.properties.some((p: any) => p.name === 'disabled' && p.value.value)).map((n: any) => n.name.value), ['c-build 위로', 'b-desk 아래로']);
      const layout = await b.js<{ page: number; select: number; out: string[]; small: string[] }>(`(() => {
        const rows = [...document.querySelectorAll('.linked li')], box = (e) => e.getBoundingClientRect();
        return {
          page: document.documentElement.scrollWidth,
          select: box(${el(select)}).right - box(document.querySelector('.linked')).right,
          out: rows.flatMap(row => [...row.querySelectorAll('*')].filter(e => box(e).left < box(row).left - 1 || box(e).right > Math.min(box(row).right, innerWidth) + 1 || (e.matches('b, small, .linked-name') && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline')).map(e => row.dataset.label + ' ' + e.tagName + '.' + e.className)),
          small: [...document.querySelectorAll('.linked-actions button')].filter(e => box(e).width < 44 || box(e).height < 44).map(e => e.ariaLabel),
        };
      })()`);
      assert.ok(layout.page <= width, `가로 넘침: ${layout.page} > ${width}`);
      assert.ok(layout.select <= 1, '긴 경로가 든 선택창도 목록 너비 안에 있다');
      assert.deepEqual(layout.out, [], '긴 이름과 경로가 줄 밖으로 나가지 않는다');
      if (mobile) assert.deepEqual(layout.small, [], '손가락으로 누를 단추 크기');
    }
    await b.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // 화면에서 정한 순위대로 실제 기기와 폴더에서 돌고, 위의 기기가 꺼지면 다음 순위로 간다.
    await ranAt(await start('top'), 'top', 'c-build');
    await server.stop(); await online(server, false);
    const named = await start('named', { folder: 'c-build' });
    await ranAt(await start('second'), 'second', 'a-note');
    await laptop.stop(); await online(laptop, false);
    await ranAt(await start('third'), 'third', long);
    await b.open(path);
    await shown(order);
    await b.text('.linked li[data-label="c-build"] .task-machine', '빌드 서버 (꺼짐)');
    assert.equal((await detail(hub, named)).status, 'queued', '폴더를 정한 작업은 꺼진 기기를 기다린다');
    await Promise.all([server.start(), laptop.start()]);
    await Promise.all([online(server, true), online(laptop, true)]);
    await ranAt(named, 'named', 'c-build');
    await ranAt(await start('again'), 'again', 'c-build');

    // 순위를 바꾼 뒤에도 남은 폴더를 기기별로 묶고, 새로 연결한 폴더는 맨 끝에 붙는다.
    const key = (x: typeof late) => `${x.device_id} ${x.folder_id}`;
    const groups = () => b.js(`Object.fromEntries([...document.querySelectorAll('${select} optgroup')].map(g => [g.label, [...g.children].map(o => o.value)]))`);
    await b.open(path);
    await shown(order);
    assert.deepEqual(await groups(), { '작업 노트북': [key(late)], '빌드 서버': [key(other)] });
    await b.fill(select, key(late), 'change');
    await shown([...order, 'late']);
    assert.deepEqual(await groups(), { '빌드 서버': [key(other)] });
    // 쓰던 메모를 저장하지 않은 채 옮겨도 둘 다 남는다.
    await b.js(`${el('.linked input[aria-label="late 설명"]')}.focus()`);
    await b.send('Input.insertText', { text: '쓰던 메모' });
    await click(button('late', '위로'));
    await shown([...order.slice(0, 3), 'late', 'b-desk']);
    await stored([...order.slice(0, 3), 'late', 'b-desk']);
    await b.open(path);
    await shown([...order.slice(0, 3), 'late', 'b-desk']);
    await b.text('.linked li[data-label="late"] .task-machine', '작업 노트북');
    const { path: _, ...link } = late, kept = (labels: string[]) => labels.map((label) => links.find((x) => x.label === label) ?? { ...link, label, note: '쓰던 메모' });
    assert.deepEqual(await saved(), kept([...order.slice(0, 3), 'late', 'b-desk']));

    // 저장하지 못한 순위는 화면에 남겨 두고 다시 저장한다.
    const last = ['a-note', 'c-build', long, 'late', 'b-desk'];
    await hub.stop();
    await click(button('a-note', '위로'));
    await shown(last);
    await b.text('.linked-status', '저장하지 못함');
    await hub.start();
    await b.wait(`!${el('.offline')}`, '설정 화면 재접속');
    assert.deepEqual(await saved(), kept([...order.slice(0, 3), 'late', 'b-desk']));
    await shown(last);
    await b.button('.linked ~ .buttons button', '폴더 변경 다시 저장');
    await stored(last);
    await b.text('.linked-status', '저장함');
    await b.open(path);
    await shown(last);
    assert.deepEqual(await saved(), kept(last));
  });
});

test('기기 페어링·대기열 보존/보류/재개·중단과 메시지 경합·목표 의존성', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), device = await f.daemon('device');
  await hub.api('POST', '/setup', { done: true });
  const remote = (await device.api('GET', '/state')).devices[0].id;
  await device.api('POST', `/devices/${remote}/call`, { method: 'device.rename', params: { name: '격리 실행 기기' } });
  const pair = await hub.api('POST', '/pair-code');
  await device.api('POST', '/link', { url: hub.origin, code: pair.code === '00000000' ? '1' : '00000000' }, 403);
  await device.api('POST', '/link', { url: hub.origin, code: pair.code });
  await device.api('POST', '/link', { url: hub.origin, code: pair.code }, 403);
  const online = (value: boolean) => eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online === value), `실행 기기 online=${value}`);
  await online(true);
  const repo = join(f.home, 'remote folder');
  mkdirSync(repo);
  f.git(repo, 'init', '--quiet', '--initial-branch=remote/topic', '--template=');
  const { id, folder } = await project(hub, remote, repo, '원격 대기열');
  await hub.api('POST', `/devices/${remote}/call`, { method: 'run.start', params: {} }, 400);
  await hub.api('POST', `/devices/${remote}/call`, { method: 'folders.update', params: { id: folder, claudePermissionMode: 'bypassPermissions' } }, 400);
  await hub.api('POST', '/pair-code', undefined, 403, { origin: 'http://outside.invalid' });
  await device.stop();
  await online(false);

  await browser(f.home, hub.origin, async (b) => {
    const path = `/p/${id}/tasks`, card = projectCard(id);
    await b.open(path);
    await sendChat(b, 'Delegate fixture: queued');
    await b.text('.tasks', '대화로 맡긴 작업');
    const queued = await b.js<number>(`Number(${el('.tasks li')}.dataset.row)`);
    await b.text(row(queued), '대기열 1번');
    const { id: held } = await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: '먼저 실행 후 중단', instructions: 'Fixture job: hold' });
    await b.text(row(held), '대기열 2번');
    await b.click(`${row(held)} a`);
    await b.button('.panel button', '대기열 이동');
    await b.click('.panel .backlink');
    await b.text(row(held), '대기열 1번');
    await b.text(row(queued), '대기열 2번');
    await b.button('.panel button', '전체 대기열 일시정지');
    await b.text('.panel', '일시정지 중');
    await b.click(`${row(queued)} a`);
    await b.button('.panel button', '작업 보류');
    await b.text('.panel .lead', '보류');
    await projectCounts(b, card, 0, 2);

    await hub.stop();
    await b.text('.offline', '연결이 끊겼습니다');
    await hub.start();
    await b.wait(`!${el('.offline')}`, '대기열 화면 재접속');
    await b.open(path);
    await b.text(row(held), '대기열 1번');
    await b.text(row(queued), '대기열 2번');
    await device.start();
    await online(true);
    assert.equal((await hub.api('GET', '/task-queue')).paused, true);
    assert.equal((await detail(hub, queued)).held.reason, '수동 보류');
    assert.ok(!existsSync(join(f.gates, 'hold.started')));
    await b.button('.panel button', '전체 대기열 재개');
    await eventually(() => existsSync(join(f.gates, 'hold.started')), '대기열 첫 작업의 실제 CLI 시작');
    assert.equal((await detail(hub, queued)).status, 'queued');
    assert.ok(!existsSync(join(f.gates, 'queued.started')));
    await b.text(row(held), '진행 중');
    await b.text(row(held), '격리 실행 기기');
    await projectCounts(b, card, 1, 1);
    await b.click(`${row(held)} a`);
    const hostMessage = (text: string) => hub.api('POST', '/control', { op: 'message send', params: { to: `task ${held}`, text } });
    await hostMessage('실행 중 참고 메시지');
    await b.button('.panel button', '작업 중단');
    await b.text('.panel .lead .task-meta', '중단');
    await hostMessage('중단 후 참고 메시지');
    assert.equal((await detail(hub, held)).status, 'stopped');
    assert.equal((await detail(hub, held)).next_prompt, null);
    assert.equal((await detail(hub, held)).checkout.branch, 'remote/topic');
    await hub.api('PUT', '/task-queue', { paused: true });
    await b.fill('.panel textarea[aria-label="이 작업에 이어서 지시"]', 'Fixture job: resumed');
    await b.button('.panel button', '이어서 지시');
    await b.click('.panel .backlink');
    await b.text(row(held), '대기열 1번');
    await b.text(row(queued), '대기열 2번');
    assert.equal((await detail(hub, held)).checkout, undefined, '이전 실행 브랜치를 다음 배정에 쓰지 않음');
    await b.button('.panel button', '전체 대기열 재개');
    await b.text(`${row(held)} small`, '완료');
    const resumed = JSON.parse(readFileSync(join(f.gates, 'resumed.started'), 'utf8'));
    assert.equal(resumed.resumed, JSON.parse(readFileSync(join(f.gates, 'hold.started'), 'utf8')).session);
    assert.match(resumed.prompt, /실행 중 참고 메시지[\s\S]*중단 후 참고 메시지/);
    await b.click(`${row(queued)} a`);
    await b.button('.panel button', '작업 보류 해제');
    await b.click('.panel .backlink');
    await b.text(`${row(queued)} small`, '완료');
    const done = await detail(hub, queued);
    f.git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/later');
    const snapshot = { path: repo, branch: 'remote/topic' };
    assert.deepEqual((await detail(hub, queued)).checkout, snapshot);
    const list = await hub.api('POST', '/control', { op: 'task list', params: {} });
    assert.deepEqual(list.find((task: any) => task.id === queued).checkout, snapshot);
    assert.deepEqual((await hub.api('POST', '/control', { op: 'task show', params: { task: queued } })).checkout, snapshot);
    assert.deepEqual([done.status, done.result, done.executionDevice.id, done.permissionMode], ['done', '완료 응답: queued', remote, 'auto']);
    assert.deepEqual([done.goal.outcome, done.goal.decision], ['success', undefined], '작업자가 성공을 보고하면 확인 절차 없이 끝난다');
    assert.equal(JSON.parse(readFileSync(join(f.gates, 'queued.started'), 'utf8')).cwd, repo);

    const start = async (job: string, dependsOn?: number[]) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, dependsOn })).id as number;
    const release = await start('fail-release'), child = await start('after-release', [release]);
    const failure = await waitTask(hub, release, (x) => x.goal?.outcome === 'failed', '테스트 실패 보고');
    assert.match(failure.result, /릴리스하지 못했습니다/);
    assert.equal(failure.lastExecution.status, 'done', '실행 종료는 목표 성공과 다르다');
    await b.text(row(child), taskNumber(release));
    assert.equal((await detail(hub, child)).dependencies[0].ok, false);
    assert.ok(!existsSync(join(f.gates, 'after-release.started')));
    const stuck = () => hub.api('GET', `/projects/${id}`).then(({ messages }) => messages.filter((m: any) => m.role === 'event' && m.body.includes('will not start until you settle') && m.body.includes(`task ${child} `)));
    await eventually(async () => (await stuck()).length, '저절로 풀리지 않는 대기를 총괄에게 알림');
    await b.click(`${row(child)} a`);
    await b.click(`.panel a[href="/p/${id}/tasks/${release}"]`);
    await b.fill('.panel textarea[aria-label="이 작업에 이어서 지시"]', 'Fixture job: release-fixed');
    await b.button('.panel button', '이어서 지시');
    await waitTask(hub, child, (x) => x.goal?.outcome === 'success', '선행 재실행 성공 후 같은 후속 작업 해제');

    const cancelled = await start('worker-stop');
    await waitTask(hub, cancelled, (x) => x.status === 'running' && existsSync(join(f.gates, 'worker-stop.started')), '작업자 중단 보고 준비');
    await hub.api('POST', '/control', { op: 'message send', params: { to: `task ${cancelled}`, text: '종료 직전 참고 메시지' } });
    f.release('worker-stop');
    const stopped = await waitTask(hub, cancelled, (x) => x.goal?.outcome === 'stopped', '작업자가 중단을 보고하여 재배정 없음');
    assert.equal(stopped.next_prompt, null);
    assert.equal(stopped.lastExecution.status, 'done');

    assert.equal((await stuck()).length, 1, '같은 까닭은 한 번만 알린다');

    const partial = await start('partial-release'), afterPartial = await start('after-partial', [partial]);
    const finished = await waitTask(hub, partial, (x) => x.goal?.outcome === 'success', '총괄이 부분 완료를 이어서 시켜 끝냄');
    assert.equal(finished.result, '완료 응답: release-finished');
    assert.ok(JSON.parse(readFileSync(join(f.gates, 'release-finished.started'), 'utf8')).resumed, '같은 세션에서 이어 한다');
    await waitTask(hub, afterPartial, (x) => x.status === 'done', '이어 한 작업이 끝난 뒤 후속 배정');

    const unclear = await start('unclear'), afterUnclear = await start('after-unclear', [unclear]);
    const settled = await waitTask(hub, unclear, (x) => x.status === 'done', '분명하지 않은 보고는 총괄이 직접 정함');
    assert.deepEqual([settled.goal.decision.actor, settled.goal.decision.reason], [`lead:${id}`, '실제 결과를 직접 확인함']);
    await waitTask(hub, afterUnclear, (x) => x.status === 'done', '총괄이 완료로 정하면 후속 배정');
    await b.open(`/p/${id}/tasks/${unclear}`);
    await b.text('.panel', '실제 결과를 직접 확인함');

    const holdMarker = join(f.gates, 'hold.started'), previousHold = readFileSync(holdMarker, 'utf8');
    const running = await start('hold');
    await waitTask(hub, running, (x) => x.status === 'running' && readFileSync(holdMarker, 'utf8') !== previousHold, '종료 전 보류할 실행');
    await hub.api('POST', `/tasks/${running}/hold`, { reason: '사용자 보류 유지' });
    await hub.api('POST', `/tasks/${running}/send`, { text: 'Fixture job: after-held' });
    f.release('hold');
    await waitTask(hub, running, (x) => x.status === 'queued' && x.held?.reason === '사용자 보류 유지', '실행 중에 받은 지시는 보류를 지킨다');
    assert.ok(!existsSync(join(f.gates, 'after-held.started')));
    await hub.api('POST', `/tasks/${running}/resume`, {});
    await waitTask(hub, running, (x) => x.status === 'done' && x.result === '완료 응답: after-held', '보류 해제 뒤 이어서 실행');
  });
});

test('총괄과 작업자는 같은 폴더와 인자로 실행하고, 예전에 잠긴 작업은 사용자 확인 없이 풀린다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const repo = join(f.home, 'legacy'); mkdirSync(repo);
  const local = (await hub.api('GET', '/state')).devices[0].id;
  const { id } = await project(hub, local, repo, '과거 결과');
  const start = async (job: string, dependsOn?: number[], more: object = {}) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, dependsOn, ...more })).id as number;
  // 예전 지시에 남은 완료 조건은 받되 따르지 않는다.
  const old = await start('legacy-done', undefined, { completion: { review: 'user' } }), blocked = await start('legacy-blocked');
  for (const task of [old, blocked]) await waitTask(hub, task, (x) => x.status === 'done', '기록 변환 전 실행 종료');

  await browser(f.home, hub.origin, async (b) => {
    await b.open(`/p/${id}/tasks`);
    await sendChat(b, '같은 환경인지 확인');
    await eventually(async () => (await hub.api('GET', `/projects/${id}`)).messages.some((m: any) => m.role === 'assistant' && m.body.includes('같은 환경인지 확인')), '총괄의 답');
    const lead = JSON.parse(readFileSync(join(f.gates, 'lead.started'), 'utf8')), worker = await detail(hub, old);
    assert.equal(lead.cwd, repo);
    assert.equal(lead.args[lead.args.indexOf('--permission-mode') + 1], worker.requestedPermissionMode);
    for (const flag of ['--tools', '--disallowedTools', '--disable-slash-commands', '--strict-mcp-config', '--system-prompt', '--system-prompt-file']) assert.ok(!lead.args.includes(flag), flag);

    // 임시 DB만 고친다. 0.4.12까지는 목표 기록이 없는 끝난 작업과 legacy 결과를 사용자 확인 전까지 잠갔다.
    await hub.stop();
    const db = new DatabaseSync(join(f.home, 'hub', 'aoz.db'));
    try {
      db.prepare("UPDATE runs SET meta=json_remove(meta,'$.checkout') WHERE task_id=?").run(blocked);
      db.prepare("DELETE FROM task_log WHERE kind='goal' AND task_id IN (?,?)").run(old, blocked);
      const last = db.prepare('SELECT id FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(blocked)!;
      db.prepare("INSERT INTO task_log(task_id,kind,body,created_at) VALUES (?,'goal',?,?)").run(blocked, JSON.stringify({ outcome: 'review', runId: last.id, review: 'user', legacy: true }), Date.now());
      db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(blocked);
      db.prepare("INSERT INTO messages(project_id,role,body,meta,state,created_at) VALUES (?,'event','예전 자동 검토',?,4,?)").run(id, JSON.stringify({ kind: 'review', automaticReview: true }), Date.now());
    } finally { db.close(); }
    await hub.start();
    await eventually(async () => (await hub.api('GET', `/projects/${id}`)).messages.find((m: any) => m.body === '예전 자동 검토').state === 1, '남은 자동 검토 메시지 정리');
    assert.equal((await detail(hub, old)).goal.outcome, 'success');
    await waitTask(hub, await start('after-legacy-done', [old]), (x) => x.status === 'done', '예전에 끝난 작업은 후속 작업을 막지 않음');
    const child = await start('after-legacy-blocked', [blocked]);
    await hub.api('POST', `/tasks/${blocked}/confirm`, {}, 404);
    await b.open(`/p/${id}/tasks/${blocked}`);
    await b.text('.panel .lead .task-meta', '총괄 판단 대기');
    await b.text(`#task-checkout-detail-${blocked}`, '확인할 수 없음');
    await b.text(`#task-checkout-detail-${blocked}`, repo);
    assert.equal(await b.js(`!!${el('.panel input[type="password"]')}`), false, '승인 암호를 묻지 않는다');
    await b.button('.panel button', '완료로 정하기');
    await waitTask(hub, child, (x) => x.status === 'done', '완료로 정하면 후속 배정');
  });
});

test('같은 Git 저장소의 병렬 Worktree 작업·승인 통합·중단한 변경 보존', { timeout }, async (t) => {
  const f = fixture(t, true);
  customizeClaude(f, (source) => source.replace('  const isolated =', String.raw`  const scenario = /^verify-([a-z]+)$/.exec(job)?.[1];
  if (scenario) {
    const { mkdirSync, rmSync } = require('node:fs');
    const file = 'verification.txt', artifact = 'node_modules/fixture-cache';
    if (scenario === 'cleanup') {
      assert.equal(readFileSync(artifact, 'utf8'), 'unknown data');
      rmSync('node_modules', { recursive: true });
      return report('Only removed artifacts.');
    }
    writeFileSync(file, 'verified content\n');
    if (scenario === 'outside') writeFileSync('outside.txt', 'outside the scope\n');
    git('add', '--', file, 'outside.txt');
    git('commit', '-qm', 'Verification fixture');
    if (scenario === 'dirty') { mkdirSync('node_modules'); writeFileSync(artifact, 'unknown data'); }
    return report('Verification fixture report.', scenario === 'partial' ? 'partial' : 'success');
  }
  const isolated =`));
  const hub = await f.daemon('hub');
  const repo = join(f.home, 'fixture repo [한글]'), jobs = ['left', 'right', 'cancel'];
  mkdirSync(repo);
  f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const job of [...jobs, 'auto', 'verification', 'outside']) writeFileSync(join(repo, `${job}.txt`), `before ${job}\n`);
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  f.git(repo, 'add', '.');
  f.git(repo, 'commit', '-qm', 'Fixture base');
  const head = (cwd = repo) => f.git(cwd, 'rev-parse', 'HEAD');
  const base = head(), device = (await hub.api('GET', '/state')).devices[0].id;
  const { id } = await project(hub, device, repo, '격리 작업');
  await hub.api('POST', '/setup', { done: true });
  await hub.api('PUT', `/projects/${id}/worktree`, { enabled: true, max: jobs.length });
  const tasks = await Promise.all(jobs.map(async (job) => {
    const { id: task } = await hub.api('POST', `/projects/${id}/tasks`, {
      folder: 'repo', title: job, instructions: `Fixture job: edit-${job}`, paths: [`${job}.txt`],
    });
    return { task: task as number, job };
  }));
  const workers = await Promise.all(tasks.map(async ({ task, job }) => {
    const marker = join(f.gates, `edit-${job}.started`);
    const view = await waitTask(hub, task, (x) => x.status === 'running' && x.worktree?.status === 'running' && existsSync(marker), '서로 겹치는 실제 작업');
    const info: { cwd: string; branch: string; runId: string } = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(dirname(info.cwd), join(repo, '.worktrees'));
    assert.equal(view.worktree.path, info.cwd);
    assert.equal(f.git(info.cwd, 'branch', '--show-current'), info.branch);
    assert.equal(head(info.cwd), base);
    return { task, job, ...info };
  }));
  assert.equal(new Set(workers.map((w) => w.cwd)).size, jobs.length);
  assert.equal(new Set(workers.map((w) => w.branch)).size, jobs.length);
  if (f.gitWatch) assert.equal(readFileSync(join(f.gates, 'git-adds'), 'utf8'), 'add\n'.repeat(jobs.length), '동시 요청의 Git 생성은 겹치면 안 된다');

  await browser(f.home, hub.origin, async (b) => {
    const [left, right, cancel] = workers;
    const path = `/p/${id}/tasks`, worktree = '[data-row="worktree"]';
    await b.open(path);
    for (const w of workers) await b.text(row(w.task), '작업 중');
    const visible = workers.toSorted((a, b) => b.task - a.task)[0];
    for (const surface of ['list', 'summary']) {
      const popup = `#task-checkout-${surface}-${visible.task}`;
      await b.text(popup, visible.branch);
      await b.text(popup, visible.cwd);
      assert.equal(await b.js(`${el(popup)}.parentElement.dataset.checkout`), 'worktree');
      assert.ok(!await b.js(`${el(popup)}.closest('.task-checkout-row').innerText.includes('${visible.branch}')`));
    }
    await b.click(`${row(cancel.task)} a`);
    await b.button('.panel button', '작업 중단');
    await b.text(`${worktree} h3`, '중단');
    assert.equal(readFileSync(join(cancel.cwd, 'cancel.txt'), 'utf8'), 'after cancel\n');
    assert.equal(head(cancel.cwd), base);
    await hub.api('POST', `/tasks/${cancel.task}/integrate`, { head: base }, 409);
    const { id: follow } = await hub.api('POST', `/projects/${id}/tasks`, {
      folder: 'repo', title: '통합 후 실행', instructions: 'Fixture job: follow', dependsOn: [left.task, right.task],
    });

    f.release('edit-left');
    await b.click('.panel .backlink');
    f.release('edit-right');
    for (const w of [left, right]) await waitTask(hub, w.task, (x) => x.goal?.outcome === 'integration', '커밋을 확인하면 통합 대기');
    for (const w of [left, right]) await b.text(row(w.task), '통합 승인 대기');
    await hub.api('POST', `/tasks/${left.task}/integrate`, { head: base }, 409);
    await hub.api('POST', `/tasks/${left.task}/integrate`, { head: head(left.cwd) }, 403, { 'x-aoz-run': left.runId });
    for (const w of [left, right]) {
      await b.click(`${row(w.task)} a`);
      await b.text(worktree, head(w.cwd));
      await b.text(worktree, `${w.job}.txt`);
      await b.button(`${worktree} button`, '원래 브랜치에 통합');
      assert.equal(readFileSync(join(repo, `${w.job}.txt`), 'utf8'), `before ${w.job}\n`, '확인 전에는 원본 미변경');
      await b.button(`${worktree} button`, '통합 확인');
      await b.text(`${worktree} h3`, '통합됨');
      assert.equal(readFileSync(join(repo, `${w.job}.txt`), 'utf8'), `after ${w.job}\n`);
      assert.ok(!existsSync(w.cwd), '통합한 Worktree만 정리');
      if (w === left) {
        assert.equal((await detail(hub, follow)).status, 'queued', '두 번째 의존 작업은 아직 미통합');
        assert.ok(!existsSync(join(f.gates, 'follow.started')));
      }
      await b.click('.panel .backlink');
    }
    await b.text(`${row(follow)} small`, '완료');
    const followed = JSON.parse(readFileSync(join(f.gates, 'follow.started'), 'utf8')).cwd;
    assert.equal(dirname(followed), join(repo, '.worktrees'), '요청하지 않은 뒤따르는 작업도 격리한다');
    await eventually(() => !existsSync(followed), '커밋하지 않은 작업의 Worktree를 치움');
    assert.equal(f.git(repo, 'branch', '--show-current'), 'main');
    assert.equal(f.git(repo, 'status', '--porcelain'), '');
    assert.equal(readFileSync(join(repo, 'cancel.txt'), 'utf8'), 'before cancel\n');
    assert.equal(readFileSync(join(cancel.cwd, 'cancel.txt'), 'utf8'), 'after cancel\n');
    const { id: auto } = await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: '자동 통합', instructions: 'Fixture job: edit-auto', worktree: true, paths: ['auto.txt'] });
    f.release('edit-auto');
    await waitTask(hub, auto, (x) => x.status === 'done' && x.worktree.status === 'integrated', '사용자 승인 없이 총괄이 통합');
    assert.equal(readFileSync(join(repo, 'auto.txt'), 'utf8'), 'after auto\n');

    const start = async (job: string) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', instructions: `Fixture job: verify-${job}`, worktree: true, paths: ['verification.txt'] })).id as number;
    const task = await start('dirty');
    const dirty = await waitTask(hub, task, (x) => x.worktree.status === 'dirty', '작업자가 성공을 보고해도 정리하지 않은 Worktree는 통합하지 않음');
    assert.equal(dirty.goal.outcome, 'review');
    assert.equal(readFileSync(join(dirty.worktree.path, 'node_modules', 'fixture-cache'), 'utf8'), 'unknown data');
    await hub.api('POST', `/tasks/${task}/integrate`, {}, 409);
    await hub.api('POST', `/tasks/${task}/send`, { text: 'Fixture job: verify-cleanup' });
    const clean = await waitTask(hub, task, (x) => x.goal?.outcome === 'integration', '같은 Worktree에서 정리하면 통합할 수 있음');
    assert.equal(clean.worktree.head, dirty.worktree.head);
    assert.equal(readFileSync(join(repo, 'verification.txt'), 'utf8'), 'before verification\n', '통합 전 원본 미변경');

    const outside = await waitTask(hub, await start('outside'), (x) => x.worktree.status === 'failed' && !!x.goal, '범위 밖의 커밋');
    assert.match(outside.worktree.reason, /outside the expected scope: outside.txt/);
    await hub.api('POST', `/tasks/${outside.id}/integrate`, {}, 409);
    const partial = await waitTask(hub, await start('partial'), (x) => x.goal?.outcome === 'partial', '부분 완료 보고');
    assert.equal(partial.worktree.canIntegrate, true, '커밋이 온전하면 총괄이 통합할지 정한다');
    await hub.api('POST', `/tasks/${partial.id}/done`, {}, 409);
    await hub.api('POST', `/tasks/${partial.id}/integrate`, {});
    assert.equal(readFileSync(join(repo, 'verification.txt'), 'utf8'), 'verified content\n');
  });
});

test('같은 Git 저장소에서 바로 하는 작업은 폴더나 기기 등록이 달라도 하나씩 돈다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const local = (await hub.api('GET', '/state')).devices[0].id, repo = join(f.home, 'original'), src = join(repo, 'src'), other = join(f.home, 'independent');
  mkdirSync(src, { recursive: true }); mkdirSync(other);
  writeFileSync(join(src, 'file.txt'), 'before\n');
  for (const folder of [repo, other]) {
    f.git(folder, 'init', '--quiet', '--initial-branch=main', '--template=');
    f.git(folder, 'add', '.'); f.git(folder, 'commit', '-qm', 'base', '--allow-empty');
  }
  const { id } = await project(hub, local, repo, '원본'), nested = await project(hub, local, src, '같은 Git 하위 폴더'), independent = await project(hub, local, other, '별도 저장소');
  const start = async (pid: string, job: string) => (await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}` })).id as number;
  const queued = (task: number) => waitTask(hub, task, (x) => x.status === 'queued' && /작업 완료 대기/.test(x.queueWait), '같은 저장소의 작업은 대기');
  const done = (task: number) => waitTask(hub, task, (x) => x.goal?.outcome === 'success', '목표 성공');
  const hold = await start(id, 'hold');
  await waitTask(hub, hold, (x) => x.status === 'running', '첫 작업 시작');
  const sub = await start(nested.id, 'subfolder'); await queued(sub);
  await done(await start(independent.id, 'independent'));
  // 저장소가 달라도 인덱스를 함께 쓰면 독립이라고 보지 않는다.
  const shared = join(other, '.git', 'index');
  if (existsSync(shared)) unlinkSync(shared);
  linkSync(join(repo, '.git', 'index'), shared);
  const linked = await start(independent.id, 'shared-index'); await queued(linked);
  assert.ok(!existsSync(join(f.gates, 'subfolder.started')) && !existsSync(join(f.gates, 'shared-index.started')));
  await hub.api('POST', `/tasks/${linked}/stop`);
  await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', instructions: 'Fixture job: x', readOnly: true }, 400);
  writeFileSync(join(f.gates, 'hold.release'), '');
  await done(hold); await done(sub);
});

test('OpenRouter 작업은 폴더 권한 안의 도구만 쓰고 이어서 할 때 앞 대화를 보낸다', { timeout }, async (t) => {
  const f = fixture(t), key = 'fixture-key-not-a-secret', calls: any[] = [];
  const tools = [['read_file', { path: 'inside.txt' }], ['read_file', { path: '../outside.txt' }], ['write_file', { path: 'made.txt', content: 'made' }], ['run_command', { command: 'echo no > made.txt' }]] as const;
  const model = createServer(async (req, res) => {
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'fixture/worker', supported_parameters: ['tools'] }] })); return; }
    if (req.url === '/key') { res.end('{"data":{}}'); return; }
    let input = ''; for await (const chunk of req) input += chunk;
    const { messages } = JSON.parse(input), first = !messages.some((m: any) => m.role === 'tool');
    calls.push(messages);
    const delta = first ? { tool_calls: tools.map(([name, args], index) => ({ index, id: `fixture-${index}`, function: { name, arguments: JSON.stringify(args) } })) }
      : { content: 'API 작업 완료\n\n```aoz\n{"do":"task.result","status":"success"}\n```' };
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  t.after(() => { model.close(); model.closeAllConnections(); });
  await new Promise<void>((ok, no) => model.once('error', no).listen(0, '127.0.0.1', ok));
  const address = model.address();
  assert(address && typeof address !== 'string');
  const hub = await f.daemon('hub', { url: `http://127.0.0.1:${address.port}`, key }), state = await hub.api('GET', '/state');
  assert.ok(!JSON.stringify(state).includes(key));
  await hub.api('POST', '/setup', { done: true });
  const repo = join(f.home, 'api folder');
  mkdirSync(repo); writeFileSync(join(repo, 'inside.txt'), '폴더 안'); writeFileSync(join(f.home, 'outside.txt'), '범위 밖');
  const { id } = await project(hub, state.devices[0].id, repo, 'API 작업');
  const { id: task } = await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', instructions: '첫 지시', backend: 'openrouter', model: 'fixture/worker' });
  await waitTask(hub, task, (x) => x.status === 'done', 'API 작업 완료');
  const [read, outside, write, shell] = calls[1].filter((m: any) => m.role === 'tool').map((m: any) => m.content);
  assert.match(read, /폴더 안/); assert.doesNotMatch(outside, /범위 밖/); assert.match(write, /저장/); assert.match(shell, /쓸 수 없는 도구/);
  assert.equal(readFileSync(join(repo, 'made.txt'), 'utf8'), 'made');
  await hub.api('POST', `/tasks/${task}/send`, { text: '다음 지시' });
  await waitTask(hub, task, (x) => x.status === 'done' && calls.length === 3, '이어서 한 API 작업 완료');
  const users = calls[2].filter((m: any) => m.role === 'user').map((m: any) => JSON.stringify(m.content));
  assert.equal(users.length, 2); assert.match(users[0], /첫 지시/); assert.match(users[1], /다음 지시/);
});

test('총괄은 대기 작업의 설정과 선행 작업을 바꾼다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const repo = join(f.home, 'configure repo');
  mkdirSync(repo);
  const { id } = await project(hub, (await hub.api('GET', '/state')).devices[0].id, repo, '대기 작업 설정');
  await hub.api('PUT', '/task-queue', { paused: true });
  const start = async (job: string, dependsOn?: number[]) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, dependsOn })).id as number;
  const first = await start('first'), second = await start('second', [first]);
  await hub.api('POST', '/control', { op: 'task configure', params: { task: first, dependsOn: [second] } }, 400);
  await hub.api('POST', '/control', { op: 'task configure', params: { task: second, depends_on: '' } });
  assert.deepEqual((await detail(hub, second)).dependencies, []);
  await hub.api('POST', '/control', { op: 'task configure', params: { task: first, dependsOn: [second] } });
  assert.deepEqual((await detail(hub, first)).dependencies.map((d: any) => d.id), [second]);
  await hub.api('POST', '/control', { op: 'task configure', params: { task: first } }, 400);
});

test('로그인이 풀린 AI CLI를 알리고, 새 작업을 세웠다가 고치면 잇는다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), mark = join(f.gates, 'signed-out');
  await hub.api('POST', '/setup', { done: true });
  const device = (await hub.api('GET', '/state')).devices[0].id, repo = join(f.home, 'health repo');
  mkdirSync(repo);
  const { id } = await project(hub, device, repo, '점검');
  writeFileSync(mark, '');
  await browser(f.home, hub.origin, async (b) => {
    const problem = '로그인되어 있지 않습니다';
    await b.open('/devices');
    await b.click('.device [data-opens=ai]');
    await b.button('.row.health button[aria-disabled=false]', '지금 점검');
    await b.text('.backends', problem);
    // 대역 CLI 몇 개는 버전 확인에도 실패하므로 수는 허브의 점검 결과와 견준다.
    const ill = async () => { const { health } = (await hub.api('GET', '/state')).devices[0], n = Object.values<any>(health.clis).filter((c) => c.problem).length; return (await b.js<string>(`${el('.device [data-opens=ai]')}.getAttribute('aria-label')`)).endsWith(`확인 필요 ${n}개`) && n; };
    const before = await eventually(ill, '접어도 보이는 표시');
    await b.text('.health-notice', problem);
    await b.text('.side footer', '1대 확인 필요');
    const { id: task } = await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: '로그인 대기', instructions: 'Fixture job: hold' });
    const waiting = await waitTask(hub, task, (x) => x.queueWait?.includes(problem), 'CLI 문제로 대기');
    assert.equal(waiting.status, 'queued');
    await b.click('.health-notice button[aria-label="알림 닫기"]');
    await b.wait(`!${el('.health-notice')}`, '닫은 알림');
    await b.button('.row.health button', '점검 설정');
    await b.fill('dialog select', '6', 'change');
    await b.button('dialog button', '저장');
    await eventually(async () => (await hub.api('GET', '/state')).devices[0].health.hours === 6, '점검 간격 저장');
    unlinkSync(mark);
    await b.button('.row.health button[aria-disabled=false]', '지금 점검');
    await b.wait(`!${el('.backends')}.textContent.includes(${JSON.stringify(problem)})`, '회복 표시');
    await eventually(async () => await ill() === Number(before) - 1, '줄어든 표시');
    await waitTask(hub, task, (x) => x.status === 'running', '고친 뒤 시작');
    await hub.api('POST', `/tasks/${task}/stop`);
  });
});

test('대화를 요약하면 기억을 남기고, 새 세션은 요약과 최근의 말을 이어받는다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const self = (await hub.api('GET', '/state')).devices[0].id, path = join(f.home, 'repo');
  mkdirSync(path);
  const { id } = await project(hub, self, path, '요약');
  const read = () => hub.api('GET', `/projects/${id}`);
  const say = async (text: string) => {
    await hub.api('POST', `/projects/${id}/messages`, { text });
    await eventually(async () => (await read()).messages.some((m: any) => m.role === 'assistant' && m.body.endsWith(`: ${text}`)), `답: ${text}`);
  };
  const row = (sql: string) => { const db = new DatabaseSync(join(hub.data, 'aoz.db'), { readOnly: true }); try { return db.prepare(sql).get(id) as any; } finally { db.close(); } };
  const summary = () => row('SELECT body, through_id FROM summaries WHERE project_id=?');
  let compacted = 0;
  const compact = async () => {
    await hub.api('POST', `/projects/${id}/compact`);
    compacted++;
    await eventually(() => row("SELECT count(*) n FROM runs WHERE project_id=? AND kind='compact' AND status<>'running'").n === compacted, '요약 끝');
    await read(); // DB에는 실행의 끝이 요약보다 먼저 적힌다. 데몬이 답하면 그 처리도 끝났다.
  };
  await say('초록 단추를 만들자');
  await compact();
  const first = summary();
  assert.equal(first.body, '요약: 초록 단추를 만들기로 했다');
  assert.match(JSON.stringify(await hub.api('GET', `/projects/${id}/memory`)), /사용자는 초록을 좋아한다/);

  // 요약이 빠진 답은 앞 요약을 지우지 않는다.
  await say('크기는 크게');
  writeFileSync(join(f.gates, 'no-summary'), '');
  await compact();
  assert.deepEqual(summary(), first);

  await hub.api('PATCH', `/projects/${id}`, { model: 'claude-sonnet-5-6' });
  await say('이제 시작하자');
  const { prompt, args } = JSON.parse(readFileSync(join(f.gates, 'lead.started'), 'utf8'));
  assert(!args.includes('--resume'), '모델이 바뀌면 새 세션을 연다');
  assert(prompt.includes(`<summary through="#${first.through_id}">\n${first.body}\n</summary>`), prompt);
  assert.match(prompt, /크기는 크게/);
});
