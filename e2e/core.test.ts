import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture, project, root, type Daemon } from './fixture.ts';

const timeout = 55_000;
const sendChat = async (b: Browser, message: string) => {
  await b.fill('textarea[aria-label="메시지"]', message);
  await b.click('button[aria-label="보내기"]');
};
const row = (id: number) => `.tasks li[data-row="${id}"]`;
const detail = async (hub: Daemon, id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
const waitTask = (hub: Daemon, id: number, check: (task: any) => boolean, label: string) => eventually(async () => {
  const task = await detail(hub, id);
  if (!check(task)) throw new Error(JSON.stringify(task));
  return task;
}, `작업 ${id}: ${label}`);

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
  const { id, folder } = await project(hub, remote, repo, '원격 대기열');
  await hub.api('POST', `/devices/${remote}/call`, { method: 'run.start', params: {} }, 400);
  await hub.api('POST', `/devices/${remote}/call`, { method: 'folders.update', params: { id: folder, claudePermissionMode: 'bypassPermissions' } }, 400);
  await hub.api('POST', '/pair-code', undefined, 403, { origin: 'http://outside.invalid' });
  await device.stop();
  await online(false);

  await browser(f.home, hub.origin, async (b) => {
    const path = `/p/${id}/tasks`;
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
    await b.click(`${row(held)} a`);
    const hostMessage = (text: string) => hub.api('POST', '/control', { op: 'message send', params: { to: `task ${held}`, text } });
    await hostMessage('실행 중 참고 메시지');
    await b.button('.panel button', '작업 중단');
    await b.text('.panel .lead .task-meta', '중단');
    await hostMessage('중단 후 참고 메시지');
    assert.equal((await detail(hub, held)).status, 'stopped');
    assert.equal((await detail(hub, held)).next_prompt, null);
    await hub.api('PUT', '/task-queue', { paused: true });
    await b.fill('.panel textarea[aria-label="이 작업에 이어서 지시"]', 'Fixture job: resumed');
    await b.button('.panel button', '명시적으로 재개');
    await b.click('.panel .backlink');
    await b.text(row(held), '대기열 1번');
    await b.text(row(queued), '대기열 2번');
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
    assert.deepEqual([done.status, done.result, done.executionDevice.id, done.permissionMode], ['done', '완료 응답: queued', remote, 'auto']);
    assert.equal(JSON.parse(readFileSync(join(f.gates, 'queued.started'), 'utf8')).cwd, repo);

    const start = async (job: string, dependsOn?: number[]) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, dependsOn })).id as number;
    const release = await start('fail-release'), child = await start('after-release', [release]);
    const failure = await waitTask(hub, release, (x) => x.goal?.outcome === 'failed', '테스트 실패 보고');
    assert.match(failure.result, /릴리스하지 못했습니다/);
    assert.equal(failure.lastExecution.status, 'done', '실행 종료는 목표 성공과 다르다');
    await b.text(row(child), `#${release}`);
    assert.equal((await detail(hub, child)).dependencies[0].ok, false);
    assert.ok(!existsSync(join(f.gates, 'after-release.started')));
    await b.click(`${row(child)} a`);
    await b.click(`.panel a[href="/p/${id}/tasks/${release}"]`);
    await b.fill('.panel textarea[aria-label="이 작업에 이어서 지시"]', 'Fixture job: release-fixed');
    await b.button('.panel button', '명시적으로 재개');
    await waitTask(hub, child, (x) => x.goal?.outcome === 'success', '선행 재실행 성공 후 같은 후속 작업 해제');

    const cancelled = await start('worker-stop');
    await waitTask(hub, cancelled, (x) => x.status === 'running' && existsSync(join(f.gates, 'worker-stop.started')), '작업자 중단 보고 준비');
    await hub.api('POST', '/control', { op: 'message send', params: { to: `task ${cancelled}`, text: '종료 직전 참고 메시지' } });
    f.release('worker-stop');
    const stopped = await waitTask(hub, cancelled, (x) => x.goal?.outcome === 'stopped', '작업자가 중단을 보고하여 재배정 없음');
    assert.equal(stopped.next_prompt, null);
    assert.equal(stopped.lastExecution.status, 'done');
  });
});

test('같은 Git 저장소의 병렬 Worktree 작업·승인 통합·중단한 변경 보존', { timeout }, async (t) => {
  const f = fixture(t, true), hub = await f.daemon('hub');
  const repo = join(f.home, 'fixture repo [한글]'), jobs = ['left', 'right', 'cancel'];
  mkdirSync(repo);
  f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const job of jobs) writeFileSync(join(repo, `${job}.txt`), `before ${job}\n`);
  f.git(repo, 'add', '.');
  f.git(repo, 'commit', '-qm', 'Fixture base');
  const head = (cwd = repo) => f.git(cwd, 'rev-parse', 'HEAD');
  const base = head(), device = (await hub.api('GET', '/state')).devices[0].id;
  const { id } = await project(hub, device, repo, '격리 작업');
  await hub.api('POST', '/setup', { done: true });
  await hub.api('PUT', `/projects/${id}/worktree`, { enabled: true, max: jobs.length });
  const tasks = await Promise.all(jobs.map(async (job) => {
    const { id: task } = await hub.api('POST', `/projects/${id}/tasks`, {
      folder: 'repo', title: job, instructions: `Fixture job: edit-${job}`, worktree: true, paths: [`${job}.txt`], completion: { changedPaths: [`${job}.txt`] },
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
    await b.click(`${row(cancel.task)} a`);
    await b.button('.panel button', '작업 중단');
    await b.text(`${worktree} h3`, '중단');
    assert.equal(readFileSync(join(cancel.cwd, 'cancel.txt'), 'utf8'), 'after cancel\n');
    assert.equal(head(cancel.cwd), base);
    await hub.api('POST', `/tasks/${cancel.task}/integrate`, { head: base }, 409);
    const { id: follow } = await hub.api('POST', `/projects/${id}/tasks`, {
      folder: 'repo', title: '통합 후 실행', instructions: 'Fixture job: follow', dependsOn: [left.task, right.task],
    });

    for (const w of [left, right]) f.release(`edit-${w.job}`);
    await b.click('.panel .backlink');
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
      const delta = calls.length === 1 ? { tool_calls: toolCalls.map(([name, args], index) => ({ index, id: `fixture-${index}`, function: { name, arguments: JSON.stringify(args) } })) }
        : { content: '읽기 전용 조사 완료\n\n```aoz\n{"do":"task.result","status":"success"}\n```' };
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: calls.length === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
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
  await hub.api('POST', `/projects/${id}/tasks`, spec, 409);
  const { id: task } = await hub.api('POST', `/projects/${id}/tasks`, { ...spec, confirmed: true });
  await browser(f.home, hub.origin, async (b) => {
    await b.open(`/p/${id}/tasks/${task}`);
    await b.text('.panel .lead', '읽기 전용 조사');
    await b.text('.panel .lead', '완료');
    await b.text('.panel', '읽기 전용 조사 완료');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].tools.map((tool: any) => tool.function.name), ['read_file', 'list_dir', 'search']);
    assert.equal(calls[0].provider.allow_fallbacks, false);
    const results = calls[1].messages.filter((message: any) => message.role === 'tool').map((message: any) => message.content);
    assert.equal(results.length, toolCalls.length);
    assert.match(results[0], /보존할 내용/);
    assert.doesNotMatch(results[1], /범위 밖 내용/);
    for (const denied of results.slice(2)) assert.match(denied, /읽기 전용 실행에서 허용하지 않는 도구/);
    assert.equal(readFileSync(join(repo, 'inside.txt'), 'utf8'), '보존할 내용');
    assert.ok(!existsSync(join(repo, 'unwanted.txt')));
  });
});
