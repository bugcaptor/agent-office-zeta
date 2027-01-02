import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { BACKOFF, failed, LIMIT, restarted, setupWait } from '../src/hub/worktree-setup.ts';
import { browser, el } from './browser.ts';
import { bench, HEAD, REPO } from './fixture-worktree.ts';
import { eventually, fixture, project, root } from './fixture.ts';

// 배정한 뒤 Worktree를 만들지 못한 작업. 원본에서 대신 돌지 않고 대기로 돌아와, 풀릴 수 있는 것만 정해진 만큼 다시 시도한다.
const timeout = 90_000, run = promisify(execFile), SKIP = process.platform === 'win32' && 'Git 대역은 POSIX 셸을 쓴다';

test('일시 오류는 간격을 늘려 가며 정해진 횟수만, 영구 오류는 한 번도 저절로 되풀이하지 않는다', () => {
  const spec = { key: 'wt-x', repo: '/r/.git', paths: [] };
  let s = failed(undefined, spec, 'index.lock', true, 0);
  const waits = [s.next];
  while (!s.attention) { assert.match(setupWait(s), /저절로 다시 시도/); s = failed(s, spec, 'index.lock', true, 0); if (s.next) waits.push(s.next); }
  assert.deepEqual([waits, s.attempts, s.next], [BACKOFF, LIMIT, undefined]);
  assert.ok(BACKOFF.every((ms, i) => !i || ms > BACKOFF[i - 1]));
  assert.match(setupWait(s), /잠금 파일.*task run/);
  const p = failed(undefined, spec, 'Permission denied', false, 0);
  assert.deepEqual([p.attention, p.next, p.attempts], [true, undefined, 1]);
  assert.match(setupWait(p), /권한을 확인하세요/);
  assert.deepEqual(restarted(p), { spec, attempts: 0 });
});

/** 진짜 데몬과 저장소. `worktree add`만 정해 준 셸 조각이 먼저 가로챈다. */
async function stage(t: TestContext) {
  const f = fixture(t), repo = join(f.home, 'repo'), script = join(f.home, 'on-add'), adds = join(f.home, 'adds'), real = f.env.AOZ_FIXTURE_GIT!, q = (s: string) => `'${s}'`;
  writeFileSync(join(f.bin, 'git'), `#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=\nlast=\nfor arg do\n  if [ "$last:$arg" = worktree:add ]; then echo add >> ${q(adds)}; if [ -f ${q(script)} ]; then . ${q(script)}; fi; fi\n  last=$arg\ndone\nexec ${q(real)} "$@"\n`, { mode: 0o700 });
  const hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  mkdirSync(repo); f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const name of ['left', 'right']) writeFileSync(join(repo, `${name}.txt`), `before ${name}\n`);
  f.git(repo, 'add', '.'); f.git(repo, 'commit', '-qm', 'base');
  const device = (await hub.api('GET', '/state')).devices[0].id as string, { id } = await project(hub, device, repo, '생성 실패');
  await hub.api('PUT', `/projects/${id}/worktree`, { enabled: true });
  const show = async (task: number) => (await hub.api('GET', `/tasks/${task}`)).task;
  const until = (task: number, check: (x: any) => unknown, label: string, ms = 20_000) => eventually(async () => { const x = await show(task); if (!check(x)) throw new Error(JSON.stringify(x)); return x; }, label, ms);
  const add = async (job: string, more: object = {}): Promise<number> => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, ...more })).id;
  const db = <T>(use: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(join(hub.data, readdirSync(hub.data).find((x) => x.endsWith('.db'))!)); try { return use(d); } finally { d.close(); } };
  return { ...f, hub, repo, id, show, until, add, db, script, git1: `${q(real)} -C ${q(repo)}`,
    /** 앞으로의 생성에 끼어들 셸 조각. ''이면 그대로 둔다. */
    onAdd: (body: string) => body ? writeFileSync(script, `${body}\n`) : rmSync(script, { force: true }),
    adds: () => existsSync(adds) ? readFileSync(adds, 'utf8').trim().split('\n').length : 0,
    started: (job: string) => existsSync(join(f.gates, `${job}.started`)),
    left: () => ({ trees: existsSync(join(repo, '.worktrees')) ? readdirSync(join(repo, '.worktrees')) : [], branches: f.git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b.startsWith('aoz/')) }) };
}

test('생성이 일시 오류로 실패하면 원본을 건드리지 않고 기다렸다가, 만들다 만 브랜치를 이어 한 번만 실행하고 통합까지 마친다', { skip: SKIP, timeout }, async (t) => {
  const s = await stage(t), base = s.git(s.repo, 'rev-parse', 'HEAD');
  // 브랜치까지 만든 뒤 디스크가 찬 경우
  s.onAdd(`rm -f '${s.script}'; for b do case "$b" in aoz/*) ${s.git1} branch "$b" ${base};; esac; done; echo 'fatal: No space left on device' >&2; exit 128`);
  const task = await s.add('edit-left', { paths: ['left.txt'] }), x = await s.until(task, (x) => x.worktree?.setup, '생성 실패');
  assert.deepEqual([x.status, x.goal, x.worktree.phase, x.worktree.setup.state, x.worktree.setup.attempts, x.worktree.setup.limit], ['queued', null, undefined, 'retrying', 1, LIMIT]);
  assert.ok(x.worktree.setup.nextAt > Date.now());
  assert.match(x.queueWait, /원본에서 대신 실행하지 않습니다: .*No space left on device.*저절로 다시 시도/);
  const kept = s.left();
  assert.deepEqual([kept.trees, kept.branches.length, s.started('edit-left')], [[], 1, false]);
  assert.ok(!(await s.hub.api('GET', `/projects/${s.id}/messages`)).some((m: any) => m.meta.kind === 'task'), '저절로 풀릴 수 있는 동안은 총괄을 부르지 않는다');
  assert.equal(x.executionEdit.mode, 'first', '시작한 적 없는 작업이다');

  // 기다리는 작업은 다른 작업을 막지 않는다.
  const other = await s.add('edit-right', { paths: ['right.txt'] });
  await eventually(() => s.started('edit-right'), '다른 작업의 시작', 8_000);
  assert.equal((await s.show(task)).worktree.setup.attempts, 1);
  await eventually(() => s.started('edit-left'), '저절로 다시 시도', 20_000);
  const { cwd, prompt = '' } = JSON.parse(readFileSync(join(s.gates, 'edit-left.started'), 'utf8'));
  assert.equal(cwd, join(s.repo, '.worktrees', kept.branches[0].slice(4)), '만들다 만 브랜치를 잇는다');
  assert.ok(!prompt.includes('<earlier_work>'));
  s.release('edit-left'); s.release('edit-right');
  for (const id of [task, other]) {
    const done = await s.until(id, (x) => x.goal?.outcome === 'integration', '작업의 끝');
    assert.deepEqual([done.status, done.worktree.phase, done.worktree.setup], ['integration', 'approval', undefined], '통합 대기는 생성 오류로 보이지 않는다');
    await s.hub.api('POST', `/tasks/${id}/integrate`, {});
    await s.until(id, (x) => x.status === 'done', '통합');
  }
  assert.equal(s.adds(), 3);
  assert.deepEqual([s.left(), s.git(s.repo, 'status', '--porcelain')], [{ trees: [], branches: [] }, '']);
});

test('영구 오류는 되풀이하지 않고 조치가 필요하다고 화면, 명령, 총괄에 알리며, 고친 뒤 다시 만들기로 잇는다', { skip: SKIP, timeout }, async (t) => {
  const s = await stage(t);
  s.onAdd(`echo "fatal: could not create directory: Permission denied" >&2; exit 128`);
  const task = await s.add('edit-left', { paths: ['left.txt'] });
  const x = await s.until(task, (x) => x.worktree?.setup?.state === 'attention', '조치 필요');
  assert.deepEqual([x.status, x.worktree.setup.attempts, x.worktree.setup.nextAt], ['queued', 1, undefined]);
  assert.match(x.queueWait, /Permission denied.*권한을 확인하세요.*task run/);
  const told = async () => (await s.hub.api('GET', `/projects/${s.id}/messages`)).filter((m: any) => m.meta.kind === 'task' && m.body.includes('will not start')).length;
  await eventually(async () => await told() === 1, '총괄에게 알림');
  const cli = async (...args: string[]) => JSON.parse((await run(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], { env: { ...s.env, AOZ_HOME: s.hub.data }, timeout: 15_000 })).stdout);
  const waited = await cli('task', 'show', String(task), '--wait');
  assert.deepEqual([waited.ok, waited.worktree.setup.state], [false, 'attention'], '손대야 풀리는 대기는 끝까지 기다리지 않는다');
  await sleep(BACKOFF[0] + 2_000);
  assert.deepEqual([s.adds(), await told(), s.started('edit-left')], [1, 1, false]);

  await browser(s.home, s.hub.origin, async (b) => {
    const row = `[data-row="${task}"]`;
    await b.open(`/p/${s.id}/tasks`);
    await b.text(row, 'Worktree 생성 불가, 조치 필요');
    await b.wait(`!!${el(`${row} .dot.blocked`)}`, '붉은 표시');
    await b.open(`/p/${s.id}/tasks/${task}`);
    await b.text('[data-row="worktree"]', '권한을 확인하세요');
    await b.wait(`document.documentElement.scrollWidth <= innerWidth`, '넘치지 않음');
    s.onAdd('');
    await b.wait(`(() => { const x = [...document.querySelectorAll('[data-row="worktree"] button')].find((x) => x.textContent === 'Worktree 다시 만들기'); x?.click(); return !!x; })()`, '다시 만들기');
  });
  await eventually(() => s.started('edit-left'), '고친 뒤의 실행');
  s.release('edit-left');
  await s.until(task, (x) => x.goal?.outcome === 'integration', '작업의 끝');
  assert.deepEqual([s.adds(), s.left().trees.length, s.left().branches.length], [2, 1, 1]);
});

test('만드는 중에 데몬이 죽어도 한 번만 실행하고, 재시작해도 횟수를 이어 세어 상한에서 멈춘다', { skip: SKIP, timeout }, async (t) => {
  const s = await stage(t), hang = join(s.home, 'hang');
  s.onAdd(`: > '${hang}'; while [ -f '${hang}' ]; do sleep 0.1; done; exit 1`);
  const task = await s.add('edit-left', { paths: ['left.txt'] });
  await eventually(() => existsSync(hang), '만드는 중');
  await s.hub.signal('SIGKILL');
  s.onAdd(`echo 'fatal: No space left on device' >&2; exit 128`); rmSync(hang);
  await s.hub.start();
  const back = await s.until(task, (x) => x.worktree?.setup, '재시작 뒤의 대기');
  assert.deepEqual([back.status, back.worktree.setup.state, back.worktree.setup.attempts, s.started('edit-left')], ['queued', 'retrying', 1, false]);
  assert.match(back.queueWait, /데몬이 꺼졌습니다/);

  // 마지막 한 번을 남기고 때가 된 것으로 바꿔 다시 켠다.
  const rewind = () => s.db((d) => {
    const row = d.prepare(`SELECT id,body FROM task_log WHERE task_id=? AND kind='worktree'`).get(task) as { id: number; body: string }, body = JSON.parse(row.body);
    d.prepare('UPDATE task_log SET body=? WHERE id=?').run(JSON.stringify({ ...body, setup: { ...body.setup, attempts: LIMIT - 1, next: Date.now() - 1 } }), row.id);
  });
  await s.hub.stop(); rewind();
  const before = s.adds();
  await s.hub.start();
  const over = await s.until(task, (x) => x.worktree?.setup?.state === 'attention', '상한');
  assert.deepEqual([over.status, over.worktree.setup.attempts, s.adds()], ['queued', LIMIT, before + 1]);
  await s.hub.stop(); await s.hub.start();
  assert.equal((await s.until(task, (x) => x.queueWait?.includes('디스크 공간'), '다시 켠 뒤')).worktree.setup.state, 'attention');
  await sleep(1_500);
  assert.equal(s.adds(), before + 1, '재시작이 횟수를 되돌리지 않는다');

  s.onAdd('');
  await s.hub.api('POST', `/tasks/${task}/send`, { text: '덧붙인 지시' });
  await eventually(() => s.started('edit-left'), '지시를 더하면 다시 시도');
  s.release('edit-left');
  await s.until(task, (x) => x.goal?.outcome === 'integration', '작업의 끝');
  assert.deepEqual([s.left().trees.length, s.left().branches.length], [1, 1], '잔여 Worktree가 없다');
  assert.equal(s.db((d) => (d.prepare(`SELECT count(*) n FROM runs WHERE task_id=? AND json_extract(meta,'$.unopened') IS NULL`).get(task) as { n: number }).n), 1);
});

// ── 정해 준 답을 하는 기기로 허브의 판단만 본다.

const unopen = (b: Awaited<ReturnType<typeof bench>>) => async (id: number, reason: string, unopened?: string) => {
  const s = await b.spec(id);
  b.emit(s.runId, { t: 'worktree', worktree: { key: s.worktree.key, repo: REPO, status: 'error', reason, unopened } });
  b.emit(s.runId, { t: 'end', ok: false, text: '', error: reason });
  return s;
};

test('통합 대기와 생성 오류를 가르고, 작업자를 시작했을 수 있는 실행은 대기로 되돌리지 않는다', { timeout }, async (t) => {
  const b = await bench(t), refuse = unopen(b);
  const ready = await b.ready('ready', HEAD('a')), broken = await b.tree('broken'), old = await b.tree('old');
  await b.running(broken); await b.running(old);
  await b.hub.api('POST', `/tasks/${broken}/send`, { text: '도는 중에 더한 지시' });
  const first = await refuse(broken, 'Unsafe Git metadata file: index', 'permanent');
  await refuse(old, 'whatever'); // 까닭을 가르지 않는 이전 기기
  await b.until(broken, (x) => x.worktree?.setup?.state === 'attention', '조치 필요');
  await b.until(old, (x) => x.worktree?.setup?.state === 'retrying', '이전 기기');
  const list = await b.hub.api('POST', '/control', { op: 'task list', params: { project: b.pid } }), at = (id: number) => { const x = list.find((x: any) => x.id === id); return [x.status, x.worktree.phase, x.worktree.setup?.state]; };
  assert.deepEqual([at(ready), at(broken), at(old)], [['integration', 'approval', undefined], ['queued', undefined, 'attention'], ['queued', undefined, 'retrying']]);

  // 원격 기기의 데몬이 꺼졌고 열었는지 모르면, 이미 시작했을 수 있으므로 총괄이 정한다.
  const lost = await b.tree('lost'), begun = await b.tree('begun');
  await b.running(lost); await b.running(begun);
  b.emit((await b.spec(lost)).runId, { t: 'end', ok: false, text: '', failure: 'interrupted', error: '기기의 데몬이 재시작되어 실행이 끊겼습니다' });
  assert.equal((await b.until(lost, (x) => x.status !== 'running', '끊긴 실행')).status, 'blocked');
  const s = await b.spec(begun), opened = { key: s.worktree.key, repo: REPO, path: '/srv/repo/.worktrees/x', branch: 'aoz/x' };
  b.emit(s.runId, { t: 'worktree', worktree: { ...opened, status: 'running' } });
  b.emit(s.runId, { t: 'worktree', worktree: { ...opened, status: 'error', reason: 'No space left on device' } });
  b.emit(s.runId, { t: 'end', ok: false, text: '', error: 'No space left on device' });
  assert.equal((await b.until(begun, (x) => x.status !== 'running', '시작한 실행')).status, 'failed');

  await b.hub.api('POST', `/tasks/${broken}/run`, {});
  await eventually(() => b.runs(broken) === 2, '다시 만들기');
  const second = await b.spec(broken);
  assert.deepEqual([second.worktree.key, second.prompt.includes('broken'), second.prompt.includes('도는 중에 더한 지시'), second.prompt.includes('<earlier_work>')], [first.worktree.key, true, true, false]);
  await b.hub.api('POST', `/tasks/${old}/stop`, {});
  await sleep(BACKOFF[0] + 1_000);
  assert.deepEqual([(await b.show(old)).status, b.runs(old), b.runs(lost), b.runs(begun)], ['stopped', 1, 1, 1]);
  assert.ok(b.starts.filter((x) => x.delivery.pid === b.pid).every((x) => x.worktree), '원본에서 시작한 것이 없다');
});

test('배정하기 전에 알 수 있는 까닭으로 막히면 풀릴 때 저절로 시작하고, 열었던 Worktree를 못 열면 그 작업의 것으로 남긴다', { timeout }, async (t) => {
  const b = await bench(t), refuse = unopen(b), task = await b.tree('late');
  await b.running(task);
  const clean = b.inspect.value;
  b.inspect.value = { repo: REPO, reason: 'Unsupported Git configuration: filter.x.smudge' };
  const first = await refuse(task, 'Unsupported Git configuration: filter.x.smudge', 'permanent');
  const x = await b.until(task, (x) => x.queueWait?.includes('해결하면 저절로 시작합니다'), '미리 본 까닭');
  assert.equal(x.worktree.setup.state, 'attention');
  b.inspect.value = clean;
  await eventually(() => b.runs(task) === 2, '풀리면 저절로 시작', 45_000);
  assert.equal((await b.spec(task)).worktree.key, first.worktree.key);

  assert.equal((await b.end(task, HEAD('b'), 'partial')).status, 'blocked');
  await b.hub.api('POST', `/tasks/${task}/send`, { text: '이어서' });
  await eventually(() => b.runs(task) === 3, '이어서 한 일');
  await refuse(task, 'Owned worktree checkout is missing or replaced', 'permanent');
  const gone = await b.until(task, (x) => x.worktree?.setup?.attempts === 1, '사라진 체크아웃');
  assert.deepEqual([gone.status, gone.worktree.repo], ['queued', REPO]);
  assert.match(gone.queueWait, /원래 자리로 되돌리세요/);
  await b.hub.api('POST', `/tasks/${task}/run`, {});
  await eventually(() => b.runs(task) === 4, '되돌린 뒤');
  assert.deepEqual([(await b.spec(task)).worktree.key, (await b.spec(task)).prompt.includes('이어서')], [first.worktree.key, true]);
});
