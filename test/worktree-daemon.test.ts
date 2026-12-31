import { home, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { which } from '../src/cli/process.ts';
import { Device, type Folder } from '../src/device/device.ts';
import { HubLink } from '../src/device/link.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store, type Task } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';

const files = { left: '왼쪽 file.txt', right: 'right file.txt', cancel: 'cancel.txt', follow: 'follow.txt' } as const;
type Job = keyof typeof files;
type Worker = { cwd: string; branch: string; runId: string };
type TaskView = Pick<Task, 'status' | 'result'> & { worktree?: ReturnType<Engine['worktrees']['view']> };
const initial = (job: Job) => `before ${job}\n`;
const edited = (job: Job) => `after ${job}\n`;
const gitSettings = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'no-git-config'), GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

function installClaude(bin: string, gates: string, git: string): void {
  const script = join(bin, 'fixture.cjs');
  writeFileSync(script, `
    const assert = require('node:assert/strict');
    const { execFileSync } = require('node:child_process');
    const { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const { setTimeout } = require('node:timers/promises');
    const files = ${JSON.stringify(files)}, gates = ${JSON.stringify(gates)};
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))), ...${JSON.stringify(gitSettings)} };
    const git = (...args) => execFileSync(${JSON.stringify(git)}, args, { env, encoding: 'utf8', timeout: 5000 }).trim();
    const emit = (event) => console.log(JSON.stringify(event));
    const args = process.argv.slice(2);
    const session = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
    const finish = (result) => emit({ type: 'result', subtype: 'success', session_id: session, result });
    async function run() {
      const prompt = readFileSync(0, 'utf8');
      const cwd = realpathSync(process.cwd());
      emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-haiku-5-5', cwd });
      // A project report can trigger a chat turn; it must not act like a worker.
      if (!args.includes('--permission-mode')) return finish('Fixture received the report.');
      const job = /^Fixture job: (left|right|cancel|follow)$/m.exec(prompt)?.[1];
      assert.ok(job, 'missing fixture job in worker prompt');
      const file = files[job], content = 'after ' + job + '\\n';
      const branch = git('branch', '--show-current');
      writeFileSync(file, content);
      const started = join(gates, job + '.started');
      writeFileSync(started + '.tmp', JSON.stringify({ cwd, branch, runId: process.env.AOZ_RUN }));
      renameSync(started + '.tmp', started);
      const deadline = Date.now() + 20000;
      while (!existsSync(join(gates, job + '.release'))) {
        assert.ok(Date.now() < deadline, 'fixture gate timed out: ' + job);
        await setTimeout(10);
      }
      assert.equal(readFileSync(file, 'utf8'), content);
      git('add', '--', file);
      git('commit', '-qm', 'Fixture: ' + job);
      finish('Verified ' + file + ${JSON.stringify('\n\n```aoz\n{"do":"worktree.verify","passed":true}\n```')});
    }
    run().catch((error) => { console.error(error); process.exitCode = 1; });
  `);
  if (process.platform === 'win32') writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`);
  else {
    const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o700 });
  }
}

test('worktree daemon runs disjoint workers concurrently, integrates reviewed changes, and preserves a stopped checkout', { timeout: 30_000 }, async (t) => {
  const executable = which('git');
  assert.ok(executable, 'Git is required for the worktree fixture');
  const root = realpathSync(home);
  const repo = join(root, 'fixture repo [한글]'), bin = join(root, 'bin'), gates = join(root, 'gates');
  for (const dir of [repo, bin, gates]) mkdirSync(dir);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))), ...gitSettings };
  const git = (cwd: string, ...args: string[]) => execFileSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 5000 });
  const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD').trim();
  const contents = (job: Job, cwd = repo) => readFileSync(join(cwd, files[job]), 'utf8');
  git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const job of Object.keys(files) as Job[]) writeFileSync(join(repo, files[job]), initial(job));
  git(repo, 'add', '--', '.');
  git(repo, 'commit', '-qm', 'Fixture base');
  const base = head(repo);

  installClaude(bin, gates, executable);
  const store = new Store(), device = new Device(), devices = new Devices(store, device), engine = new Engine(store, devices);
  const hub = new HttpHub({ store, device, devices, engine, link: new HubLink(device) }, 0);
  const oldPath = process.env.PATH;
  process.env.PATH = [bin, oldPath].filter(Boolean).join(delimiter);
  t.after(async () => {
    engine.pause();
    hub.close();
    device.stopAll();
    try { await until(() => !device.busy(), 'fixture workers to exit'); } finally {
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      store.close();
    }
  });
  // Bind only loopback; do not discover or invoke any installed model CLI.
  await hub.listen(true);
  engine.start();
  const { port } = hub['servers'].get('127.0.0.1')!.server.address() as { port: number };
  const api = async <T>(method: string, path: string, body?: object, expected = 200, runId?: string): Promise<T> => {
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method, headers: { 'content-type': 'application/json', 'x-aoz': '1', ...(runId && { 'x-aoz-run': runId }) },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    const text = await r.text();
    assert.equal(r.status, expected, `${method} ${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  const { path: registered, id: folderId } = await api<Folder>('POST', `/devices/${device.id}/call`, {
    method: 'folders.add', params: { path: repo, access: 'work' },
  });
  assert.equal(registered, repo);
  const { id: pid } = await api<{ id: string }>('POST', '/projects', {
    name: 'Worktree daemon fixture', backend: 'claude', folders: [{ device_id: device.id, folder_id: folderId, label: 'repo' }],
  });
  const policy = `/projects/${pid}/worktree`;
  type Policy = { effective: { enabled: boolean; max: number } };
  assert.equal((await api<Policy>('GET', policy)).effective.enabled, false);
  assert.deepEqual((await api<Policy>('PUT', policy, { enabled: true, max: 2 })).effective, { enabled: true, max: 2 });

  const start = async (job: Job, dependsOn?: number[]) => (await api<{ id: number }>('POST', `/projects/${pid}/tasks`, {
    folder: 'repo', title: `Edit ${files[job]}`, instructions: `Fixture job: ${job}\nEdit ${files[job]} and verify its contents.`,
    worktree: true, paths: [files[job]], dependsOn,
  })).id;
  const detail = async (id: number) => (await api<{ task: TaskView }>('GET', `/tasks/${id}`)).task;
  const waitFor = async (id: number, status: Task['status']) => {
    await until(() => {
      const current = store.task(id)?.status;
      return current && !['queued', 'running'].includes(current);
    }, `task ${id} to finish`, 10_000);
    const task = await detail(id);
    assert.equal(task.status, status, JSON.stringify(task));
    return task;
  };
  const release = (job: Job) => writeFileSync(join(gates, `${job}.release`), '');
  const worker = async (job: Job, id: number): Promise<Worker> => {
    const marker = join(gates, `${job}.started`);
    await until(() => existsSync(marker) || !['queued', 'running'].includes(store.task(id)!.status), `${job} subprocess at its barrier`, 10_000);
    if (!existsSync(marker)) assert.fail(`${job} finished before its barrier: ${JSON.stringify(await detail(id))}`);
    const seen: Worker = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(dirname(seen.cwd), join(registered, '.worktrees'));
    assert.match(seen.branch, /^aoz\//);
    assert.equal(git(seen.cwd, 'symbolic-ref', '--short', 'HEAD').trim(), seen.branch);
    assert.equal(contents(job, seen.cwd), edited(job));
    return seen;
  };

  const [first, second] = await Promise.all([start('left'), start('right')]);
  const [left, right] = await Promise.all([worker('left', first), worker('right', second)]);
  // Neither subprocess can finish until the test opens its gate, so these runs really overlap.
  assert.deepEqual(device.active().sort(), [left.runId, right.runId].sort());
  assert.notEqual(left.cwd, right.cwd);
  assert.notEqual(left.branch, right.branch);
  for (const [id, seen] of [[first, left], [second, right]] as const) {
    const task = await detail(id);
    assert.equal(task.status, 'running');
    assert.equal(task.worktree?.status, 'running');
    assert.equal(task.worktree?.path, seen.cwd);
    assert.equal(task.worktree?.branch, seen.branch);
  }

  release('left');
  const readyLeft = await waitFor(first, 'blocked');
  assert.equal(readyLeft.worktree?.status, 'ready', JSON.stringify(readyLeft));
  await api('POST', `/tasks/${first}/integrate`, { head: head(left.cwd) }, 409); // the second run still owns a lease
  release('right');
  const readyRight = await waitFor(second, 'blocked');

  const stopped = await start('cancel'), cancelled = await worker('cancel', stopped);
  assert.ok(device.active().includes(cancelled.runId));
  await api('POST', `/tasks/${stopped}/stop`);
  const stoppedTask = await waitFor(stopped, 'stopped');
  assert.equal(stoppedTask.worktree?.status, 'stopped');
  assert.equal(stoppedTask.worktree?.canIntegrate, false);
  assert.ok(!device.active().includes(cancelled.runId));
  assert.equal(head(cancelled.cwd), base, 'stop occurred before the worker could commit');
  await api('POST', `/tasks/${stopped}/integrate`, undefined, 409);

  // The approver reviews each successful report and its actual Git change before approving.
  for (const [task, job, seen] of [[readyLeft, 'left', left], [readyRight, 'right', right]] as const) {
    assert.equal(task.worktree?.status, 'ready', JSON.stringify(task));
    assert.equal(task.worktree?.canIntegrate, true);
    assert.deepEqual(task.worktree?.paths, [files[job]]);
    assert.equal(task.result, `Verified ${files[job]}`);
    assert.equal(git(seen.cwd, 'diff', '--name-only', '-z', base, 'HEAD'), `${files[job]}\0`);
    assert.equal(contents(job, seen.cwd), edited(job));
  }
  await api('POST', `/tasks/${first}/integrate`, undefined, 403, left.runId);
  assert.equal(head(repo), base);
  assert.deepEqual([contents('left'), contents('right'), contents('cancel')], [initial('left'), initial('right'), initial('cancel')]);

  const follow = await start('follow', [first, second]);
  assert.equal((await detail(follow)).status, 'queued');
  assert.equal((await detail(follow)).worktree?.base, undefined);
  await api('POST', `/tasks/${first}/integrate`, { head: base }, 409); // refuses stale approval without applying either branch
  assert.equal(head(repo), base);
  const approvedLeft = await api<TaskView>('POST', `/tasks/${first}/integrate`, { head: head(left.cwd) });
  assert.equal(approvedLeft.worktree?.status, 'integrated', JSON.stringify(approvedLeft));
  assert.equal(approvedLeft.status, 'done');
  assert.deepEqual([contents('left'), contents('right')], [edited('left'), initial('right')]);
  assert.ok(!existsSync(left.cwd) && existsSync(right.cwd));
  assert.equal((await detail(second)).worktree?.status, 'ready');
  assert.equal((await detail(follow)).status, 'queued', 'a ready-but-unintegrated second dependency is insufficient');
  const approvedRight = await api<TaskView>('POST', `/tasks/${second}/integrate`, { head: head(right.cwd) });
  assert.equal(approvedRight.worktree?.status, 'integrated', JSON.stringify(approvedRight));
  assert.equal(approvedRight.status, 'done');
  assert.deepEqual([contents('left'), contents('right'), contents('cancel')], [edited('left'), edited('right'), initial('cancel')]);
  assert.equal(git(repo, 'branch', '--show-current').trim(), 'main');
  assert.equal(git(repo, 'status', '--porcelain'), '');

  const postIntegration = head(repo);
  assert.notEqual(postIntegration, base);
  const follower = await worker('follow', follow);
  assert.equal(head(follower.cwd), postIntegration);
  assert.equal((await detail(follow)).worktree?.base, postIntegration);
  assert.equal(contents('left', follower.cwd), edited('left'));
  assert.equal(contents('right', follower.cwd), edited('right'));
  release('follow');
  const readyFollow = await waitFor(follow, 'blocked');
  assert.equal(readyFollow.worktree?.status, 'ready', JSON.stringify(readyFollow));
  await api('POST', `/tasks/${follow}/integrate`, { head: head(follower.cwd) });
  assert.equal(contents('follow'), edited('follow'));
  assert.ok(!existsSync(right.cwd) && !existsSync(follower.cwd));
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/aoz/').trim(), cancelled.branch);
  const worktrees = git(repo, 'worktree', 'list', '--porcelain').split('\n');
  assert.equal(worktrees.filter((line) => line.startsWith('worktree ')).length, 2);
  assert.deepEqual(worktrees.filter((line) => line.startsWith('branch ')).sort(),
    [`branch refs/heads/${cancelled.branch}`, 'branch refs/heads/main'].sort());
  assert.equal(contents('cancel', cancelled.cwd), edited('cancel'), 'stopped worker edits survive both integrations');
});
