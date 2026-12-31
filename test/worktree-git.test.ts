import { until } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RunEvent, RunSpec, WorktreeSpec } from '../src/cli/types.ts';
import { Device } from '../src/device/device.ts';
import { DeviceWorktrees, validateWorktreeSpec } from '../src/device/worktree.ts';

const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))),
  LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-worktree-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), home = join(dir, 'home');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  writeFileSync(join(repo, 'b.txt'), 'b\n');
  mkdirSync(join(repo, 'sub'));
  writeFileSync(join(repo, 'sub', 'c.txt'), 'c\n');
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD'), common = realpathSync(join(repo, '.git'));
  const worktrees = new DeviceWorktrees(() => home);
  const spec = (...paths: string[]): WorktreeSpec => ({ key: `wt-${randomUUID()}`, repo: common, paths });
  return { dir, repo, home, base, common, worktrees, spec };
}
function commit(path: string, file: string, text: string): string {
  writeFileSync(join(path, file), text);
  git(path, 'add', '--', file);
  git(path, 'commit', '-qm', `change ${file}`);
  return git(path, 'rev-parse', 'HEAD');
}

test('worktree.inspect returns one canonical identity for primary, linked, and subdirectory registrations', async (t) => {
  const { dir, repo, common, worktrees } = fixture(t);
  const linked = join(dir, 'linked checkout');
  git(repo, 'worktree', 'add', '--detach', linked);
  assert.deepEqual(await worktrees.inspect(repo, true), { repo: common });
  for (const path of [linked, join(repo, 'sub')]) {
    const inspection = await worktrees.inspect(path, true);
    assert.equal(inspection.repo, common);
    assert.match(inspection.reason!, /primary/);
  }
  const readonly = await worktrees.inspect(repo, false);
  assert.equal(readonly.repo, common);
  assert.match(readonly.reason!, /Read-only/);
  // TMP/TEMP can live inside a checkout. Check Git discovery independently so the
  // test distinguishes a non-repository from a non-primary directory in an ancestor repo.
  let ancestor: string | undefined;
  try { ancestor = git(dir, 'rev-parse', '--absolute-git-dir'); }
  catch (e) {
    const gitError = e as { status?: number; stderr?: string };
    assert.equal(gitError.status, 128);
    assert.match(String(gitError.stderr), /not a git repository/i);
  }
  const outside = await worktrees.inspect(dir, true);
  if (ancestor) {
    t.diagnostic('Fixture temp directory is inside an ancestor repository; testing non-primary refusal');
    assert.equal(outside.repo, realpathSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')));
    assert.match(outside.reason!, /primary/);
  } else {
    assert.equal(outside.repo, undefined);
    assert.match(outside.reason!, /not a Git repository/);
  }
});

test('worktree.integrate lands independent same-base changes sequentially, removes only owned ready checkouts, and is idempotent', async (t) => {
  const { home, repo, base, worktrees, spec } = fixture(t);
  const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'));
  const a = spec('a.txt'), b = spec('b.txt');
  const [one, two] = await Promise.all([worktrees.open('f', repo, a), worktrees.open('f', repo, b)]);
  assert.equal(one.running.status, 'running');
  assert.equal(one.running.baseBranch, 'main');
  assert.equal(one.path, join(repo, '.worktrees', a.key));
  assert.equal(git(one.path, 'branch', '--show-current'), `aoz/${a.key}`);
  const aHead = commit(one.path, 'a.txt', 'a changed\n');
  const bHead = commit(two.path, 'b.txt', 'b changed\n');
  assert.deepEqual(await one.finish(), { status: 'ready', path: one.path, base, branch: `aoz/${a.key}`, baseBranch: 'main', head: aHead, key: a.key, repo: a.repo, changedPaths: ['a.txt'] });
  assert.equal((await two.finish()).status, 'ready');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  assert.equal((await worktrees.integrate('f', repo, a, bHead)).status, 'error');
  assert.ok(existsSync(one.path));
  assert.equal((await worktrees.integrate('f', repo, a, aHead)).status, 'integrated');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), aHead);
  const merged = await worktrees.integrate('f', repo, b, bHead);
  assert.equal(merged.status, 'integrated', merged.reason);
  assert.equal(merged.path, undefined);
  assert.equal(git(repo, 'rev-list', '--parents', '-n', '1', 'HEAD'), `${merged.head} ${aHead} ${bHead}`);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.deepEqual(await worktrees.integrate('f', repo, b, bHead), merged);
  assert.equal((await worktrees.integrate('f', repo, b, aHead)).status, 'error');
  const updatedExclude = readFileSync(join(repo, '.git', 'info', 'exclude'));
  assert.deepEqual(updatedExclude.subarray(0, exclude.length), exclude);
  assert.equal(updatedExclude.subarray(exclude.length).toString(), '/.worktrees/\n');
  assert.equal(git(repo, 'branch', '--list', 'aoz/*'), '');
  assert.ok(existsSync(join(home, 'worktrees', 'journal', `${b.key}.json`)));
  assert.ok(!existsSync(one.path) && !existsSync(two.path));
  await assert.rejects(worktrees.open('f', repo, b), /already finished/);
});

test('one repository can open eight independent worktrees requested concurrently', async (t) => {
  const { repo, base, common, worktrees, spec } = fixture(t);
  const jobs = Array.from({ length: 8 }, (_, i) => spec(`file-${i}.txt`));
  const releases = jobs.map(({ key }) => worktrees.claim({ kind: 'worktree', path: repo, repo: common, key }));
  try {
    // Let every request settle before the temporary repository is removed, even on failure.
    const results = await Promise.allSettled(jobs.map((job) => worktrees.open('f', repo, job)));
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      const { key } = jobs[i], { running, path } = result.value;
      assert.equal(running.status, 'running');
      assert.equal(running.base, base);
      assert.equal(path, join(repo, '.worktrees', key));
      assert.equal(git(path, 'branch', '--show-current'), `aoz/${key}`);
    }
    assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
    assert.equal(git(repo, 'status', '--porcelain'), '');
  } finally { for (const release of releases) release(); }
});

test('worktree.integrate preserves conflicting and changed-after-approval worker checkouts', async (t) => {
  const { repo, worktrees, spec } = fixture(t);
  const a = spec('a.txt'), z = spec('a.txt');
  const one = await worktrees.open('f', repo, a), two = await worktrees.open('f', repo, z);
  const aHead = commit(one.path, 'a.txt', 'one\n'), zHead = commit(two.path, 'a.txt', 'two\n');
  await one.finish(); await two.finish();
  assert.equal((await worktrees.integrate('f', repo, a, aHead)).status, 'integrated');
  const conflict = await worktrees.integrate('f', repo, z, zHead);
  assert.equal(conflict.status, 'conflict', conflict.reason);
  assert.equal(conflict.head, zHead);
  assert.ok(existsSync(two.path));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), aHead);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  commit(two.path, 'a.txt', 'different\n');
  const changed = await worktrees.integrate('f', repo, z, zHead);
  assert.match(changed.reason!, /verified worktree head has changed/);
  assert.ok(existsSync(two.path));
});

test('application locks the intended checked-out branch and cannot advance a different branch at the same base', async (t) => {
  const { repo, base, worktrees, spec } = fixture(t);
  const job = spec('a.txt'), checkout = await worktrees.open('f', repo, job);
  const head = commit(checkout.path, 'a.txt', 'verified\n');
  assert.equal((await checkout.finish()).status, 'ready');
  git(repo, 'branch', 'other', base);
  let first = true;
  const switched = await worktrees.integrate('f', repo, job, head, () => {
    if (first) { first = false; git(repo, 'switch', '-q', 'other'); }
  });
  assert.equal(switched.status, 'interrupted');
  assert.equal(git(repo, 'branch', '--show-current'), 'other');
  assert.equal(git(repo, 'rev-parse', 'main'), base);
  assert.equal(git(repo, 'rev-parse', 'other'), base);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'a\n');
  assert.ok(existsSync(checkout.path));
  git(repo, 'switch', '-q', 'main');
  assert.equal((await worktrees.integrate('f', repo, job, head)).status, 'integrated');
  assert.equal(git(repo, 'rev-parse', 'main'), head);
  assert.equal(git(repo, 'rev-parse', 'other'), base);
});

test('repeated device integration requests join the same Git operation', async (t) => {
  const { repo, home, worktrees, spec } = fixture(t);
  const old = process.env.AOZ_HOME;
  process.env.AOZ_HOME = home;
  t.after(() => { if (old === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = old; });
  const device = new Device(), f = device.addFolder({ path: repo, access: 'work' });
  const worktree = spec('a.txt'), checkout = await worktrees.open(f.id, repo, worktree);
  const head = commit(checkout.path, 'a.txt', 'landed\n');
  assert.equal((await checkout.finish()).status, 'ready');
  const request = { folderId: f.id, worktree, head };
  const first = device.call('worktree.integrate', request);
  const same = device.call('worktree.integrate', request);
  assert.equal(device.busy(), true);
  const [one, two] = await Promise.all([first, same]) as { status: string; reason?: string }[];
  assert.equal(one.status, 'integrated', one.reason);
  assert.deepEqual(one, two);
  assert.equal(device.busy(), false);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.ok(!existsSync(checkout.path));
});

test('an interrupted integration reconciles an already-landed approval without repeating the update', async (t) => {
  const { repo, base, home, worktrees, spec } = fixture(t);
  const job = spec('a.txt'), checkout = await worktrees.open('f', repo, job);
  const head = commit(checkout.path, 'a.txt', 'landed\n');
  assert.equal((await checkout.finish()).status, 'ready');
  const file = join(home, 'worktrees', 'journal', `${job.key}.json`), saved = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...saved, phase: 'integrating', applying: { from: base, target: head } }));
  git(repo, 'merge', '--ff-only', head); // simulate stopping after the ref was published, before completion was recorded
  const replay = await new DeviceWorktrees(() => home).integrate('f', repo, job, head);
  assert.equal(replay.status, 'integrated', replay.reason);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.ok(!existsSync(checkout.path));
});

test('worktree.open resumes the same owned checkout with dirty original and refuses a changed task identity or path scope', async (t) => {
  const { repo, common, worktrees, spec } = fixture(t);
  const job = spec('sub'), first = await worktrees.open('f', repo, job);
  assert.equal(first.resumed, false);
  assert.equal((await first.finish()).status, 'empty');
  assert.match((await first.finish()).reason!, /no committed changes/);
  writeFileSync(join(repo, 'b.txt'), 'dirty original\n');
  assert.match((await worktrees.inspect(repo, true)).reason!, /not clean/);
  await assert.rejects(worktrees.open('f', repo, spec('sub')), /not clean/);
  const resume = await worktrees.open('f', repo, job);
  assert.equal(resume.resumed, true);
  assert.equal(resume.path, first.path);
  await assert.rejects(worktrees.open('other-folder', repo, job), /does not belong/);
  await assert.rejects(worktrees.open('f', repo, { ...job, paths: ['a.txt'] }), /does not belong/);
  writeFileSync(join(first.path, 'ignored.txt'), 'keep this\n');
  assert.equal((await resume.finish()).status, 'dirty');
  rmSync(join(first.path, 'ignored.txt'));
  commit(first.path, 'b.txt', 'out of scope\n');
  commit(first.path, 'b.txt', 'b\n');
  commit(first.path, 'sub/c.txt', 'in scope\n');
  await assert.rejects(resume.finish(), /outside the expected scope: b.txt/);
  assert.ok(existsSync(first.path));
  for (const path of ['../a', 'a/../../b', '/a', 'C:\\a', 'a//b', '.git/config', '.worktrees/x'])
    assert.throws(() => validateWorktreeSpec({ key: job.key, repo: common, paths: [path] }), /Invalid/);
});

test('worktrees refuse unsafe Git configuration, operation state, submodule entries, and hidden index changes', async (t) => {
  const { repo, base, worktrees } = fixture(t);
  for (const key of ['filter.test.clean', 'merge.test.driver', 'include.path']) {
    git(repo, 'config', key, './not-to-execute');
    assert.match((await worktrees.inspect(repo, true)).reason!, /Unsupported Git configuration/);
    git(repo, 'config', '--unset', key);
  }
  const operation = join(repo, '.git', 'MERGE_HEAD');
  writeFileSync(operation, `${base}\n`);
  assert.match((await worktrees.inspect(repo, true)).reason!, /Git operation in progress/);
  rmSync(operation);
  git(repo, 'update-index', '--assume-unchanged', 'a.txt');
  assert.match((await worktrees.inspect(repo, true)).reason!, /Unsupported Git index state/);
  git(repo, 'update-index', '--no-assume-unchanged', 'a.txt');
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${base},submodule`);
  git(repo, 'commit', '-qm', 'gitlink');
  assert.match((await worktrees.inspect(repo, true)).reason!, /Submodules/);
});

test('worktrees refuse tracked or redirected reserved roots and redirected exclude files', async (t) => {
  const { dir, repo, base, worktrees, spec } = fixture(t);
  const reserved = join(repo, '.worktrees'), outside = join(dir, 'outside'), exclude = join(repo, '.git', 'info', 'exclude');
  mkdirSync(outside);
  symlinkSync(outside, reserved, 'junction');
  assert.match((await worktrees.inspect(repo, true)).reason!, /Unsafe reserved .worktrees path/);
  await assert.rejects(worktrees.open('f', repo, spec('a.txt')), /Unsafe reserved .worktrees path/);
  rmSync(reserved);
  mkdirSync(reserved);
  commit(repo, '.worktrees/a.txt', 'tracked content\n');
  assert.match((await worktrees.inspect(repo, true)).reason!, /reserved .worktrees directory is tracked/);
  git(repo, 'checkout', '--detach', base);
  git(repo, 'checkout', '-b', 'clean');
  const externalExclude = join(outside, 'exclude');
  writeFileSync(externalExclude, 'keep outside\n');
  rmSync(exclude);
  const rejectExclude = async () => {
    assert.match((await worktrees.inspect(repo, true)).reason!, /Unsafe Git info\/exclude/);
    await assert.rejects(worktrees.open('f', repo, spec('a.txt')), /Unsafe Git info\/exclude/);
    assert.equal(readFileSync(externalExclude, 'utf8'), 'keep outside\n');
  };
  let fileSymlink = true;
  try { symlinkSync(externalExclude, exclude, 'file'); }
  catch (e) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    fileSymlink = false;
    t.diagnostic('File symlinks are not permitted here; checking hard-link and junction refusal');
  }
  if (fileSymlink) { await rejectExclude(); rmSync(exclude); }
  linkSync(externalExclude, exclude);
  await rejectExclude();
  const info = join(repo, '.git', 'info');
  rmSync(info, { recursive: true });
  symlinkSync(outside, info, 'junction'); // Redirection coverage even without file-symlink privilege.
  await rejectExclude();
});

test('Git worktree operations do not execute configured hooks or overwrite ignored originals', async (t) => {
  const { dir, repo, worktrees, spec } = fixture(t);
  const hooks = join(dir, 'hooks'), marker = join(dir, 'hook-ran');
  mkdirSync(hooks);
  for (const name of ['post-checkout', 'pre-merge-commit', 'reference-transaction', 'post-merge'])
    writeFileSync(join(hooks, name), `#!/bin/sh\nprintf ran > "${marker}"\n`, { mode: 0o700 });
  const job = spec('ignored.txt');
  git(repo, 'config', 'core.hooksPath', hooks);
  const checkout = await worktrees.open('f', repo, job);
  assert.ok(!existsSync(marker));
  git(repo, 'config', '--unset', 'core.hooksPath');
  writeFileSync(join(checkout.path, 'ignored.txt'), 'tracked worker file\n');
  git(checkout.path, 'add', '-f', 'ignored.txt');
  git(checkout.path, 'commit', '-qm', 'track ignored path');
  const head = git(checkout.path, 'rev-parse', 'HEAD');
  assert.equal((await checkout.finish()).status, 'ready');
  writeFileSync(join(repo, 'ignored.txt'), 'existing ignored original\n');
  git(repo, 'config', 'core.hooksPath', hooks);
  assert.equal((await worktrees.integrate('f', repo, job, head)).status, 'error');
  assert.ok(existsSync(checkout.path));
  assert.equal(readFileSync(join(repo, 'ignored.txt'), 'utf8'), 'existing ignored original\n');
  rmSync(join(repo, 'ignored.txt'));
  assert.equal((await worktrees.integrate('f', repo, job, head)).status, 'integrated');
  assert.ok(!existsSync(marker));
});

test('Device.run.start is idempotent and emits checkout and verification metadata around the real worker cwd', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, home, repo, base, spec } = fixture(t);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const before = { home: process.env.AOZ_HOME, path: process.env.PATH };
  process.env.AOZ_HOME = home;
  process.env.PATH = `${bin}${delimiter}${before.path}`;
  t.after(() => {
    if (before.home === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before.home;
    if (before.path === undefined) delete process.env.PATH; else process.env.PATH = before.path;
  });
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}\n` + `
    const { execFileSync } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    if (process.argv.includes('--resume')) throw new Error('An original session cannot be resumed in a new checkout');
    writeFileSync('a.txt', 'worker change\\n');
    execFileSync('git', ['add', 'a.txt']);
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'worker change']);
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }));
  `, { mode: 0o700 });
  const device = new Device(), f = device.addFolder({ path: repo, access: 'full', claudePermissionMode: 'bypassPermissions' });
  const worktree = spec('a.txt'), run: RunSpec = { runId: 'same-run', backend: 'claude', mode: 'work', folderId: f.id, prompt: '', session: 'original', worktree };
  const events: RunEvent[] = [];
  const done = new Promise<void>((res) => { device.onEvent = (_id, _seq, event) => { events.push(event); if (event.t === 'end') res(); }; });
  device.start(run);
  device.start(run);
  await done;
  const metadata = events.flatMap((event) => event.t === 'worktree' ? [event.worktree] : []);
  assert.deepEqual(metadata.map((r) => r.status), ['running', 'ready']);
  const permission = events.find((e) => e.t === 'permission');
  assert.equal(permission?.requestedPermissionMode, 'bypassPermissions');
  assert.equal(permission?.launchCwd, join(repo, '.worktrees', worktree.key));
  assert.equal(events.at(-1)?.t, 'end');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  const landed = await device.call('worktree.integrate', { folderId: f.id, worktree, head: metadata[1].head });
  assert.equal((landed as { status: string }).status, 'integrated');
});

test('Device advertises worktree inspect and refuses worktree starts and integration at read access', async (t) => {
  const { home, repo, worktrees, spec, base, common } = fixture(t);
  const saved = process.env.AOZ_HOME;
  process.env.AOZ_HOME = home;
  t.after(() => { if (saved === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = saved; });
  const device = new Device();
  const folder = device.addFolder({ path: repo, access: 'read' });
  const job = spec('a.txt');
  assert.equal(device.info().worktrees, true);
  assert.equal((await device.call('worktree.inspect', { folderId: folder.id }) as { repo: string }).repo, common);
  await assert.rejects(device.call('worktree.integrate', { folderId: folder.id, worktree: job, head: base }), /Read-only/);
  assert.throws(() => device.start({ runId: 'run', backend: 'claude', mode: 'work', folderId: folder.id, prompt: '', worktree: job }), /writable/);
  assert.throws(() => device.start({ runId: 'run', backend: 'claude', mode: 'chat', prompt: '', worktree: job }), /writable/);
  const release = worktrees.claim({ kind: 'direct', path: join(repo, '..') });
  assert.throws(() => worktrees.claim({ kind: 'worktree', repo: common, path: repo, key: job.key }), /busy/);
  release();
  const linked = join(home, 'linked');
  git(repo, 'worktree', 'add', '--detach', linked);
  const wt = worktrees.claim({ kind: 'worktree', repo: common, path: repo, key: job.key });
  assert.throws(() => worktrees.claim({ kind: 'direct', repo: common, path: linked }), /busy/);
  assert.throws(() => worktrees.claim({ kind: 'integration', repo: common, path: repo, key: spec('b.txt').key }), /busy/);
  const parallel = worktrees.claim({ kind: 'worktree', repo: common, path: repo, key: spec('b.txt').key });
  parallel(); wt();
});

test('Device does not treat a CLI read folder as a certified read-only run while a worktree lease is active', async (t) => {
  const { home, repo, spec } = fixture(t);
  const saved = process.env.AOZ_HOME, savedPath = process.env.PATH, bin = join(home, 'bin'), gate = join(home, 'gate');
  mkdirSync(bin, { recursive: true });
  const worker = join(bin, 'claude-mock.cjs');
  writeFileSync(worker, `const fs = require('node:fs');
const isRead = process.env.AOZ_RUN === 'run-ro';
if (!isRead) { while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); }
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: isRead ? 'read-ok' : 'wt-ok' }));
`);
  if (process.platform === 'win32') writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "${worker}" %*\r\n`);
  else writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${worker}" "$@"\n`, { mode: 0o755 });
  process.env.AOZ_HOME = home;
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
  const device = new Device(), ends = new Map<string, Extract<RunEvent, { t: 'end' }>>();
  t.after(() => {
    device.stopAll();
    if (saved === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = saved;
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  });
  let wtRunning = false;
  device.onEvent = (runId, _seq, e) => {
    if (runId === 'run-wt' && e.t === 'worktree' && e.worktree.status === 'running') wtRunning = true;
    if (e.t === 'end') ends.set(runId, e);
  };
  const rw = device.addFolder({ path: repo, access: 'work' });
  const sub = join(repo, 'sub'); mkdirSync(sub, { recursive: true });
  const ro = device.addFolder({ path: sub, access: 'read' });
  device.start({ runId: 'run-wt', backend: 'claude', mode: 'work', folderId: rw.id, prompt: 'wt', worktree: spec('a.txt') });
  await until(() => wtRunning, 'worktree run running');
  device.start({ runId: 'run-ro', backend: 'claude', mode: 'work', folderId: ro.id, prompt: 'ro' });
  await until(() => ends.has('run-ro'), 'read-only run finished');
  assert.equal(ends.get('run-ro')?.ok, false);
  assert.match(ends.get('run-ro')?.error ?? '', /busy/);
  writeFileSync(gate, 'go');
  await until(() => ends.has('run-wt'), 'worktree run finished');
  assert.equal(ends.get('run-wt')?.ok, true, ends.get('run-wt')?.error);
});
