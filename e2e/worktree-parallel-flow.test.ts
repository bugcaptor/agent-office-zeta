import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { taskNumber } from '../web/task-number.js';
import { eventually, fixture, project, root } from './fixture.ts';

const run = promisify(execFile);

// 허브와 기기가 다른 데몬일 때, 기기가 알린 능력부터 승인한 통합까지를 실제 연결과 Git, CLI로 잇는다.
test('페어링한 기기의 미커밋 원본에서 원본 작업과 Worktree를 함께 돌리고, CLI로 승인한 통합은 재시작을 지나 한 번만 한다', { timeout: 120_000 }, async (t) => {
  const f = fixture(t), [hub, remote] = await Promise.all([f.daemon('hub'), f.daemon('remote')]), repo = join(f.home, 'repo');
  await hub.api('POST', '/setup', { done: true });
  await remote.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const away = (await remote.api('GET', '/state')).devices[0].id;
  const online = () => eventually(async () => (await hub.api('GET', '/state')).devices.find((d: any) => d.id === away && d.online), '기기 연결');
  assert.equal((await online()).worktreeParallel, 1, '연결한 기기의 능력이 허브까지 온다');

  mkdirSync(repo); f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const name of ['left', 'right', 'mixed', 'gone']) writeFileSync(join(repo, `${name}.txt`), `before ${name}\n`);
  f.git(repo, 'add', '.'); f.git(repo, 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'mixed.txt'), 'staged\n'); f.git(repo, 'add', '.');
  writeFileSync(join(repo, 'mixed.txt'), 'staged\nworking\n'); writeFileSync(join(repo, 'new.txt'), 'untracked\n'); rmSync(join(repo, 'gone.txt'));
  const state = () => [f.git(repo, '--no-optional-locks', 'status', '--porcelain=v2', '--untracked-files=all'), f.git(repo, '--no-optional-locks', 'diff'), f.git(repo, '--no-optional-locks', 'diff', '--cached'), f.git(repo, 'rev-parse', 'HEAD')];
  const dirty = state();

  const { id, folder } = await project(hub, away, repo, '원격 병렬');
  // 원본 작업은 Worktree를 켜지 않은 프로젝트에서 한다.
  const plain = (await hub.api('POST', '/projects', { name: '원본', backend: 'claude', folders: [{ device_id: away, folder_id: folder, label: 'repo' }] })).id;
  await hub.api('PUT', `/projects/${id}/worktree`, { enabled: true, max: 2 });
  const aoz = async (...args: string[]) => JSON.parse((await run(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], { env: { ...f.env, AOZ_HOME: hub.data }, timeout: 15_000 })).stdout);
  const until = (task: number, check: (x: any) => unknown, label: string) => eventually(async () => { const x = (await hub.api('GET', `/tasks/${task}`)).task; if (!check(x)) throw new Error(JSON.stringify(x)); return x; }, label, 20_000);
  const add = async (job: string, project = plain, more: object = {}): Promise<number> => (await hub.api('POST', `/projects/${project}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}`, ...more })).id;
  const tree = (name: string) => add(`edit-${name}`, id, { paths: [`${name}.txt`] });
  const started = (job: string) => eventually(() => JSON.parse(readFileSync(join(f.gates, `${job}.started`), 'utf8')).cwd as string, `${job} 시작`);

  // Worktree가 먼저 돌 때 원본 작업을, 원본 작업이 돌 때 Worktree를 시작한다.
  const left = await tree('left');
  assert.match(await started('edit-left'), /[\\/]\.worktrees[\\/]/);
  const hold = await add('hold');
  assert.equal(await started('hold'), repo);
  f.release('edit-left');
  const { head } = (await until(left, (x) => x.goal?.outcome === 'integration', '통합 준비')).worktree;
  const right = await tree('right');
  await started('edit-right');
  assert.deepEqual(state(), dirty, '함께 돌아도 미커밋 원본은 그대로다');

  const waiting = await aoz('task', 'integrate', String(left), '--head', head);
  assert.deepEqual([waiting.worktree.status, waiting.worktree.integration.state, waiting.worktree.integration.head, waiting.worktree.integration.approvedBy, waiting.worktree.canIntegrate], ['waiting', 'waiting', head, 'cli', false]);
  for (const task of [hold, right]) assert.ok(waiting.worktree.integration.reason.includes(taskNumber(task)), waiting.worktree.integration.reason);
  assert.equal((await aoz('task', 'integrate', String(left), '--cancel')).worktree.status, 'ready');
  const first = (await aoz('task', 'integrate', String(left))).worktree.integration;
  assert.equal((await aoz('task', 'integrate', String(left))).worktree.integration.approvedAt, first.approvedAt, '다시 승인해도 처음 승인 그대로다');

  await hub.stop(); await hub.start();
  assert.equal((await online()).worktreeParallel, 1, '다시 연결한 뒤에도');
  assert.equal((await aoz('task', 'show', String(left))).worktree.integration.head, head);
  f.git(repo, 'add', '-A'); f.git(repo, 'commit', '-qm', 'direct work'); // 원본 작업이 자기 변경을 커밋한 것과 같다.
  const direct = f.git(repo, 'rev-parse', 'HEAD');
  f.release('hold'); await until(hold, (x) => x.status === 'done', '원본 작업의 끝');
  await until(left, (x) => !x.worktree.reason.includes('원본 작업') && x.worktree.reason.includes(taskNumber(right)), '남은 Worktree만 기다림');
  assert.equal(f.git(repo, 'rev-parse', 'HEAD'), direct);
  f.release('edit-right');
  const done = await until(left, (x) => x.status === 'done', '자동 통합');
  const ready = await until(right, (x) => x.goal?.outcome === 'integration', '승인하지 않은 작업');

  assert.deepEqual([done.worktree.status, done.worktree.integration, ready.worktree.status], ['integrated', undefined, 'ready']);
  assert.equal(f.git(repo, 'log', '-1', '--format=%H %P'), `${done.worktree.integratedHead} ${direct} ${head}`, '원본의 커밋 위에 승인한 커밋만 한 번 합쳤다');
  assert.deepEqual(['left', 'right', 'mixed', 'new'].map((name) => readFileSync(join(repo, `${name}.txt`), 'utf8')), ['after left\n', 'before right\n', 'staged\nworking\n', 'untracked\n']);
  assert.ok(!existsSync(join(repo, 'gone.txt')) && existsSync(ready.worktree.path));
  assert.equal(f.git(repo, 'status', '--porcelain'), '');
});
