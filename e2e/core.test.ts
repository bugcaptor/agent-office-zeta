import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture, project, root, type Daemon } from './fixture.ts';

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
    await b.text('.panel h2 .task-number', `#${queued}`);
    await b.text(`${source} .task-number`, `#${running}`);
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
    for (const task of [running, queued, ended]) assert.equal(await b.js(`${el(`${row(task)} .task-number`)}.textContent`), `#${task}`);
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
    await b.text('.panel h2 .task-number', `#${running}`); // 목록 행은 계속 상세 링크로 동작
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

test('기기 페어링·대기열 보존/보류/재개·중단과 메시지 경합·목표 의존성', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), device = await f.daemon('device'), pin = 'e2e-ordinary-not-user-review';
  await hub.api('POST', '/setup', { done: true });
  await hub.api('PUT', '/fallback/pin', { pin });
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
    await b.text(row(child), `#${release}`);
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
      folder: 'repo', title: job, instructions: `Fixture job: edit-${job}`, worktree: true, paths: [`${job}.txt`],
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
    for (const w of [left, right]) await b.text(row(w.task), '통합 준비됨');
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
    assert.equal(JSON.parse(readFileSync(join(f.gates, 'follow.started'), 'utf8')).cwd, repo);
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

test('Worktree 없이 검증된 파일만 병렬 수정하고 공유 Git·중단·재연결의 변경을 보존', { timeout }, async (t) => {
  const f = fixture(t), gates = new Map<string, () => void>(), replies = new Map<string, string[]>();
  const targets: Record<string, string> = { left: 'left.txt', right: 'src/right.txt', recover: 'left.txt', later: 'spare.txt', recheck: 'spare.txt' };
  const model = createServer(async (req, res) => {
    try {
      if (req.url === '/models') { res.end('{"data":[{"id":"fixture/editor","supported_parameters":["tools"]}]}'); return; }
      if (req.url === '/key') { res.end('{"data":{}}'); return; }
      assert.equal(req.url, '/chat/completions');
      let input = ''; for await (const chunk of req) input += chunk;
      const { messages, tools } = JSON.parse(input);
      assert.deepEqual(tools.map((tool: any) => tool.function.name), ['read_file', 'list_dir', 'search', 'write_file', 'edit_file']);
      const user = messages.findLastIndex((m: any) => m.role === 'user'), job = /Fixture scope ([a-z-]+)/.exec(messages[user].content)?.[1] ?? '';
      assert.ok(targets[job], `예기치 않은 모델 실행: ${job}`);
      assert.match(messages[0].content, /share the original checkout/);
      const answers = messages.slice(user).filter((m: any) => m.role === 'tool').map((m: any) => m.content);
      const list = [['write_file', { path: targets[job], content: `scoped ${job}\n` }], ['write_file', { path: 'user.txt', content: 'must not overwrite' }],
        ['write_file', { path: '.git/index', content: 'must not touch the index' }], ['run_command', { command: 'git add -A' }]];
      const requested = job === 'recheck' ? [['read_file', { path: targets[job] }]] : list;
      const delta = answers.length ? { content: job === 'later' ? '' : '지정 파일 수정 완료\n\n```aoz\n{"do":"task.result","status":"success"}\n```' } : {
        tool_calls: requested.map(([name, args], index) => ({ index, id: `${job}-${index}`, function: { name, arguments: JSON.stringify(args) } })),
      };
      if (answers.length) {
        replies.set(job, answers);
        if (!['later', 'recheck'].includes(job)) await new Promise<void>((resolve) => { gates.set(job, resolve); res.once('close', resolve); });
      }
      if (!res.destroyed) res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: answers.length ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  t.after(() => { model.close(); model.closeAllConnections(); });
  await new Promise<void>((ok, no) => model.once('error', no).listen(0, '127.0.0.1', ok));
  const address = model.address();
  assert(address && typeof address !== 'string');
  const hub = await f.daemon('hub'), device = await f.daemon('device', { url: `http://127.0.0.1:${address.port}`, key: 'scoped-edit-fixture' });
  await hub.api('POST', '/setup', { done: true });
  const local = (await hub.api('GET', '/state')).devices[0].id, remote = (await device.api('GET', '/state')).devices[0].id;
  const pair = await hub.api('POST', '/pair-code');
  await device.api('POST', '/link', { url: hub.origin, code: pair.code });
  const connect = () => eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online), '범위 실행 기기 연결');
  await connect();

  const repo = join(f.home, 'original'), src = join(repo, 'src'), other = join(f.home, 'independent');
  mkdirSync(src, { recursive: true }); mkdirSync(other);
  for (const file of ['left.txt', 'src/right.txt', 'spare.txt', 'staged.txt', 'user.txt', 'hard.txt']) writeFileSync(join(repo, file), `before ${file}\n`);
  for (const folder of [repo, other]) {
    f.git(folder, 'init', '--quiet', '--initial-branch=main', '--template=');
    f.git(folder, 'add', '.'); f.git(folder, 'commit', '-qm', 'base', '--allow-empty');
  }
  writeFileSync(join(repo, 'staged.txt'), 'already staged\n'); f.git(repo, 'add', '--', 'staged.txt');
  writeFileSync(join(repo, 'user.txt'), 'keep local change\n');
  const hard = join(repo, 'hard.txt'), outside = join(f.home, 'outside.txt');
  writeFileSync(outside, 'outside\n'); unlinkSync(hard); linkSync(outside, hard);
  const index = join(repo, '.git', 'index'), savedIndex = readFileSync(index), base = f.git(repo, 'rev-parse', 'HEAD');
  const { id } = await project(hub, remote, repo, '원본 병렬'), nested = await project(hub, remote, src, '같은 Git 하위 폴더'),
    peer = await project(hub, local, repo, '별도 기기 같은 저장소'), independent = await project(hub, remote, other, '별도 저장소');
  const policy = await hub.api('GET', `/projects/${id}/worktree`);
  assert.equal(policy.effective.enabled, false);
  const edit = async (job: string, paths: string[], worktree?: boolean) => (await hub.api('POST', `/projects/${id}/tasks`, {
    folder: 'repo', title: job, instructions: `Fixture scope ${job}`, backend: 'openrouter', model: 'fixture/editor', paths, worktree,
  })).id as number;
  const cli = async (pid: string, job: string, paths?: string[], dependsOn?: number[]) => (await hub.api('POST', `/projects/${pid}/tasks`, {
    folder: 'repo', title: job, instructions: `Fixture job: ${job}`, paths, dependsOn,
  })).id as number;
  const stop = (task: number) => hub.api('POST', `/tasks/${task}/stop`);
  const queued = (task: number) => waitTask(hub, task, (x) => x.status === 'queued' && /작업 완료 대기/.test(x.queueWait), '충돌한 작업은 대기');
  const done = (task: number) => waitTask(hub, task, (x) => x.goal?.outcome === 'success', '목표 성공');
  const left = await edit('left', ['left.txt']), right = await edit('right', ['src/right.txt']);
  for (const [task, job] of [[left, 'left'], [right, 'right']] as const) {
    const running = await waitTask(hub, task, (x) => x.status === 'running' && x.scopedEdit && gates.has(job) && x.checkout, '두 원본 파일의 동시 수정');
    assert.deepEqual(running.checkout, { path: repo, branch: 'main' });
    const [write, other, metadata, shell] = replies.get(job)!;
    assert.match(write, /저장/); assert.match(other, /수정 파일 밖/); assert.match(metadata, /수정 파일 밖/); assert.match(shell, /쓸 수 없는 도구/);
  }
  assert.equal(readFileSync(join(repo, 'left.txt'), 'utf8'), 'scoped left\n');
  assert.equal(readFileSync(join(repo, 'src/right.txt'), 'utf8'), 'scoped right\n');
  assert.deepEqual(readFileSync(index), savedIndex);
  assert.ok(!existsSync(join(repo, '.worktrees')));
  await done(await cli(independent.id, 'independent'));
  assert.equal(JSON.parse(readFileSync(join(f.gates, 'independent.started'), 'utf8')).cwd, other);
  const isolation = await edit('isolated', ['spare.txt'], true);
  await waitTask(hub, isolation, (x) => x.status === 'queued' && /정책이 꺼져/.test(x.queueWait), '별도 격리 요청은 원본에서 시작하지 않음');
  const overlap = await edit('overlap', ['left.txt']); await queued(overlap);
  const directory = await edit('directory', ['src']); await queued(directory);
  const alias = await edit('alias', ['hard.txt']); await queued(alias);
  const serial = await cli(id, 'hold', ['spare.txt']); await queued(serial);
  const later = await edit('later', ['spare.txt']); await queued(later);
  const sub = await cli(nested.id, 'subfolder'), sameGit = await cli(peer.id, 'peer');
  await queued(sub); await queued(sameGit);
  const sharedIndex = join(other, '.git', 'index');
  if (existsSync(sharedIndex)) unlinkSync(sharedIndex);
  linkSync(index, sharedIndex);
  const indexWait = await cli(independent.id, 'shared-index');
  await queued(indexWait); // A distinct common directory alone is not proof of a distinct index.
  await stop(indexWait);
  unlinkSync(sharedIndex);
  for (const job of ['hold', 'subfolder', 'peer', 'shared-index']) assert.ok(!existsSync(join(f.gates, `${job}.started`)));
  assert.ok(!replies.has('later'));

  await browser(f.home, hub.origin, async (b) => {
    const taskPath = `/p/${id}/tasks/${left}`;
    await b.open(taskPath);
    await b.text('.panel .lead', '범위 제한 파일 수정');
    await stop(overlap);
    await b.button('.panel button', '작업 중단');
    await b.text('.panel .lead', '중단');
    for (const task of [isolation, directory, alias, serial, sub, sameGit]) await stop(task);
    await done(later);
    assert.match(replies.get('recheck')?.[0] ?? '', /scoped later/, '빈 종료 보고 뒤 같은 범위에서 기존 결과를 읽어 확인');
    assert.equal(readFileSync(join(repo, 'left.txt'), 'utf8'), 'scoped left\n');
    assert.equal(readFileSync(join(repo, 'src/right.txt'), 'utf8'), 'scoped right\n');
    assert.equal((await detail(hub, right)).status, 'running');

    await hub.stop(); await b.text('.offline', '연결이 끊겼습니다');
    await hub.start(); await connect(); await b.wait(`!${el('.offline')}`, '원본 병렬 작업의 대기열 재연결');
    assert.equal((await detail(hub, right)).status, 'running');
    await b.fill('.panel textarea[aria-label="이 작업에 이어서 지시"]', 'Fixture scope recover');
    await b.button('.panel button', '이어서 지시');
    await waitTask(hub, left, (x) => x.status === 'running' && x.scopedEdit && gates.has('recover'), '중단된 파일만 다시 수정');
    const commit = await cli(id, 'serial-commit', undefined, [left, right]);
    gates.get('recover')!(); await done(left);
    assert.equal((await detail(hub, commit)).status, 'queued');
    assert.ok(!existsSync(join(f.gates, 'serial-commit.started')));
    assert.deepEqual(readFileSync(index), savedIndex, '파일 작업은 인덱스를 바꾸지 않음');
    assert.equal(f.git(repo, 'rev-parse', 'HEAD'), base, '파일 작업은 커밋하지 않음');
    gates.get('right')!(); await done(right); await done(commit);
    assert.deepEqual(f.git(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').split(/\r?\n/), ['left.txt', 'src/right.txt']);
    assert.equal(f.git(repo, 'diff', '--cached', '--name-only'), 'staged.txt');
    assert.equal(readFileSync(join(repo, 'user.txt'), 'utf8'), 'keep local change\n');
    assert.equal(readFileSync(join(repo, 'spare.txt'), 'utf8'), 'scoped later\n');
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
    assert.deepEqual(await hub.api('GET', `/projects/${id}/worktree`), policy);
  });
});

test('읽기 전용 조사는 full 폴더에서도 읽기만 허용하고 쓰기와 명령 실행을 거부', { timeout }, async (t) => {
  const f = fixture(t), key = 'fixture-key-not-a-secret', calls: any[] = [];
  const toolCalls = [
    ['read_file', { path: 'inside.txt' }], ['read_file', { path: '../outside.txt' }],
    ['write_file', { path: 'unwanted.txt', content: 'must not be written' }],
    ['run_command', { command: 'echo must-not-run > inside.txt' }],
  ] as const;
  const model = createServer(async (req, res) => {
    try {
      if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'fixture/reader', supported_parameters: ['tools'] }] })); return; }
      assert.equal(req.headers.authorization, `Bearer ${key}`);
      if (req.url === '/key') { res.end('{"data":{}}'); return; }
      assert.equal(req.url, '/chat/completions');
      let input = ''; for await (const chunk of req) input += chunk;
      const body = JSON.parse(input);
      calls.push(body);
      const user = body.messages.findLastIndex((m: any) => m.role === 'user');
      const follow = body.messages[user].content.includes('Fixture read follow-up');
      const observed = body.messages.slice(user).some((m: any) => m.role === 'tool');
      const delta = !observed ? { tool_calls: toolCalls.map(([name, args], index) => ({ index, id: `fixture-${follow ? 'verify-' : ''}${index}`, function: { name, arguments: JSON.stringify(args) } })) }
        : { content: follow ? '읽기 전용 조사 완료\n\n```aoz\n{"do":"task.result","status":"success"}\n```' : '재검증이 필요한 부분 조사\n\n```aoz\n{"do":"task.result","status":"partial"}\n```' };
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: observed ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  t.after(() => { model.close(); model.closeAllConnections(); });
  await new Promise<void>((ok, no) => model.once('error', no).listen(0, '127.0.0.1', ok));
  const address = model.address();
  assert(address && typeof address !== 'string');
  const hub = await f.daemon('hub', { url: `http://127.0.0.1:${address.port}`, key });
  const state = await hub.api('GET', '/state');
  assert.ok(!JSON.stringify(state).includes(key));
  await hub.api('POST', '/setup', { done: true });
  const repo = join(f.home, 'full folder');
  mkdirSync(repo);
  writeFileSync(join(repo, 'inside.txt'), '보존할 내용');
  writeFileSync(join(f.home, 'outside.txt'), '범위 밖 내용');
  const { id } = await project(hub, state.devices[0].id, repo, '읽기 경계', 'full');
  const spec = { title: '안전한 조사', folder: 'repo', instructions: '폴더 내용을 조사', readOnly: true, backend: 'openrouter', model: 'fixture/reader' };
  const { id: task } = await hub.api('POST', `/projects/${id}/tasks`, spec);
  await browser(f.home, hub.origin, async (b) => {
    await b.open(`/p/${id}/tasks/${task}`);
    await b.text('.panel .lead', '읽기 전용 조사');
    await b.text('.panel .lead', '완료');
    await b.text('.panel', '읽기 전용 조사 완료');
    assert.equal(calls.length, 4, '부분 결과 뒤에 총괄이 한 번 더 조사시킴');
    for (const call of calls) {
      assert.deepEqual(call.tools.map((tool: any) => tool.function.name), ['read_file', 'list_dir', 'search']);
      assert.equal(call.provider.allow_fallbacks, false);
    }
    const results = calls[1].messages.filter((message: any) => message.role === 'tool').map((message: any) => message.content);
    assert.equal(results.length, toolCalls.length);
    assert.match(results[0], /보존할 내용/);
    assert.doesNotMatch(results[1], /범위 밖 내용/);
    for (const denied of results.slice(2)) assert.match(denied, /읽기 전용 실행에서 허용하지 않는 도구/);
    assert.equal(readFileSync(join(repo, 'inside.txt'), 'utf8'), '보존할 내용');
    assert.ok(!existsSync(join(repo, 'unwanted.txt')));
  });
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
    await b.button('.row.health button', '지금 점검');
    await b.text('.backends', problem);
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
    await b.button('.row.health button', '지금 점검');
    await b.wait(`!${el('.backends')}.textContent.includes(${JSON.stringify(problem)})`, '회복 표시');
    await waitTask(hub, task, (x) => x.status === 'running', '고친 뒤 시작');
    await hub.api('POST', `/tasks/${task}/stop`);
  });
});
