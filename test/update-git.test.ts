import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Device } from '../src/device/device.ts';
import { Devices } from '../src/hub/devices.ts';
import { Store } from '../src/hub/store.ts';
import { DaemonUpdates, type UpdateView } from '../src/update/daemon.ts';
import { GitRepository, resolveGitSource } from '../src/update/git.ts';
import { issueGitCode, provisionGit } from '../src/update/git-supervisor.ts';
import { PACKAGE, verifyTree } from '../src/update/release.ts';

const version = '0.4.11';
const pkg = { name: PACKAGE, version };
const fixture = (t: { after: (f: () => void) => void }) => {
  const root = mkdtempSync(join(tmpdir(), 'aoz-git-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = join(root, 'origin.git'), author = join(root, 'author'), local = join(root, 'local repo');
  git(root, 'init', '--bare', '-b', 'production', remote);
  git(root, 'init', '-b', 'production', author);
  git(author, 'config', 'user.name', 'AOZ Test'); git(author, 'config', 'user.email', 'aoz@example.invalid');
  git(author, 'remote', 'add', 'origin', pathToFileURL(remote).href);
  for (const dir of ['bin', 'src', 'web']) mkdirSync(join(author, dir));
  writeFileSync(join(author, 'bin/aoz.mjs'), 'process.exit(0);\n');
  writeFileSync(join(author, 'src/main.ts'), 'export {};\n');
  writeFileSync(join(author, 'src/util.ts'), `export const VERSION = '${version}';\n`);
  writeFileSync(join(author, 'web/index.html'), '<h1>First</h1>');
  writeFileSync(join(author, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(author, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }));
  const commit = (message: string) => { git(author, 'add', '-A'); git(author, 'commit', '-m', message); return git(author, 'rev-parse', 'HEAD'); };
  const publish = (...extra: string[]) => git(author, 'push', ...extra, 'origin', 'HEAD:refs/heads/production');
  const first = commit('first'); publish();
  git(root, 'clone', pathToFileURL(remote).href, local);
  return { root, remote, author, local, first, git, commit, publish };
};
const nix = { skip: process.platform === 'win32' };

test('Git URL 정규화 및 옵션·헬퍼·자격증명·브랜치 주입 금지', nix, async () => {
  assert.deepEqual(await resolveGitSource('HTTPS://EXAMPLE.invalid:443/team/repo.git', null),
    { source: 'https://example.invalid/team/repo.git', remote: 'https://example.invalid/team/repo.git', branch: null });
  assert.equal((await resolveGitSource('ssh://git@EXAMPLE.invalid:2222/team/repo.git', 'release/1')).remote, 'ssh://git@example.invalid:2222/team/repo.git');
  assert.equal((await resolveGitSource('git@EXAMPLE.invalid:team/repo.git', null)).remote, 'git@example.invalid:team/repo.git');
  for (const value of ['-C', 'ext::sh -c x', 'file://evil.invalid/tmp/repo', 'git://example.invalid/a', 'http://example.invalid/a', 'https://@example.invalid/a',
    'https://token@example.invalid/a', 'https://example.invalid/a?token=hidden', 'https://example.invalid/a/%2e%2e/x', 'ssh://git:pw@example.invalid/x',
    'ssh://-oProxyCommand/x', 'ssh://example.invalid/x;touch', 'ssh://example.invalid/x\ny', 'gh:one:two']) {
    await assert.rejects(resolveGitSource(value, null), /Git/);
  }
  for (const value of ['--upload-pack', 'release/../x', 'some:x', 'refs//main', 'release/.bad', 'release.lock']) {
    await assert.rejects(resolveGitSource('https://example.invalid/a', value), /브랜치/);
  }
});

test('로컬 설정을 격리해 원격 HEAD와 동일 버전 새 SHA를 추적하고 검증한 커밋만 스테이징한다', nix, async (t) => {
  const f = fixture(t), repo = new GitRepository(join(f.root, 'fetch'));
  const pinned = await resolveGitSource(f.local, null);
  assert.equal(pinned.remote, pathToFileURL(realpathSync(f.remote)).href);
  const marker = join(f.root, 'command-ran');
  const trap = join(f.root, 'trap.sh');
  writeFileSync(trap, `#!/bin/sh\ntouch '${marker}'\nexit 99\n`, { mode: 0o700 });
  f.git(f.local, 'config', 'include.path', join(f.root, 'bad-config'));
  f.git(f.local, 'config', `url.ext::${trap}.insteadOf`, pinned.remote);
  f.git(f.remote, 'config', 'uploadpack.packObjectsHook', trap);
  f.git(f.remote, 'config', 'core.hooksPath', f.root);
  f.git(f.remote, 'gc', '--prune=now'); // .pack/.idx and packed refs as well as loose objects
  const a = await repo.check(pinned);
  assert.deepEqual(a, { sha: f.first, version, branch: 'production' });
  writeFileSync(join(f.local, 'web/index.html'), 'uncommitted local data');
  writeFileSync(join(f.author, 'web/index.html'), '<h1>Second</h1>');
  writeFileSync(join(f.author, '.npmrc'), `registry=https://hostile.invalid/\n//hostile.invalid/:_authToken=secret\n`);
  writeFileSync(join(f.author, 'package.json'), JSON.stringify({ ...pkg, scripts: { install: `touch '${marker}'` } }));
  const second = f.commit('remote only'); f.publish();
  const b = await repo.check(pinned);
  assert.deepEqual(b, { sha: second, version, branch: 'production' });
  assert(await repo.isAncestor(a.sha, b.sha));
  assert.equal(f.git(f.local, 'rev-parse', 'HEAD'), a.sha);
  assert.equal(readFileSync(join(f.local, 'web/index.html'), 'utf8'), 'uncommitted local data');
  assert.equal((await repo.check(await resolveGitSource(f.local, 'production'))).sha, b.sha);
  await assert.rejects(repo.check(await resolveGitSource(f.local, 'missing')), /브랜치/);
  const stage = join(f.root, 'stage');
  const release = await repo.stage(stage, a);
  assert.equal(release.version, version);
  assert.equal(readFileSync(join(stage, 'web/index.html'), 'utf8'), '<h1>First</h1>');
  verifyTree(stage, JSON.parse(readFileSync(join(stage, '.verified.json'), 'utf8')).paths, release);
  const secondStage = join(f.root, 'second-stage');
  await repo.stage(secondStage, b);
  assert.equal(readFileSync(join(secondStage, 'web/index.html'), 'utf8'), '<h1>Second</h1>');
  assert.equal(existsSync(join(secondStage, '.npmrc')), false);
  assert.equal(existsSync(marker), false);
  const other = join(f.root, 'other.git'); f.git(f.root, 'init', '--bare', '-b', 'production', other);
  writeFileSync(join(other, 'refs/heads/production'), `${a.sha}\n`);
  writeFileSync(join(other, 'objects/info/alternates'), `${join(f.remote, 'objects')}\n`);
  assert.equal(f.git(other, 'rev-parse', 'HEAD'), a.sha);
  await assert.rejects(new GitRepository(join(f.root, 'alternate-fetch')).check(await resolveGitSource(pathToFileURL(other).href, null)), /git: 명령이 실패했습니다/);
  f.git(f.local, 'remote', 'set-url', 'origin', pathToFileURL(other).href);
  await assert.rejects(repo.check(pinned), /origin이 바뀌었습니다/);
  f.git(f.local, 'config', '--add', 'remote.origin.url', pathToFileURL(other).href);
  await assert.rejects(resolveGitSource(f.local, null), /단일 origin/);
});

test('강제 푸시와 기본 브랜치 전환을 숨기지 않고 로컬 저장소 교체 및 링크·외부 의존성 거부', nix, async (t) => {
  const f = fixture(t), repo = new GitRepository(join(f.root, 'git'));
  const pinned = await resolveGitSource(pathToFileURL(f.remote).href, null);
  await repo.check(pinned);
  writeFileSync(join(f.author, 'web/index.html'), 'advance'); const advance = f.commit('advance'); f.publish();
  await repo.check(pinned);
  f.git(f.author, 'reset', '--hard', f.first);
  writeFileSync(join(f.author, 'web/index.html'), 'forced'); const force = f.commit('diverge'); f.publish('--force');
  assert.equal((await repo.check(pinned)).sha, force);
  assert.equal(await repo.isAncestor(advance, force), false);
  f.git(f.author, 'push', 'origin', 'HEAD:refs/heads/selected');
  f.git(f.remote, 'symbolic-ref', 'HEAD', 'refs/heads/selected');
  assert.equal((await repo.check(pinned)).branch, 'selected');
  assert.equal((await repo.check(await resolveGitSource(f.local, 'production'))).branch, 'production');

  symlinkSync('/etc/passwd', join(f.author, 'src/symlink.ts'));
  f.commit('link'); f.publish();
  const explicit = await resolveGitSource(f.local, 'production');
  await assert.rejects(repo.stage(join(f.root, 'bad'), await repo.check(explicit)), /링크/);
  rmSync(join(f.author, 'src/symlink.ts'));
  const deps = { ...pkg, dependencies: { evil: 'git+https://hostile.invalid/repo' } };
  writeFileSync(join(f.author, 'package.json'), JSON.stringify(deps));
  writeFileSync(join(f.author, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': deps } }));
  f.commit('external deps'); f.publish();
  await assert.rejects(repo.stage(join(f.root, 'external'), await repo.check(explicit)), /npm 레지스트리/);

  const moved = join(f.root, 'moved.git'); renameSync(f.remote, moved);
  await assert.rejects(repo.check(pinned));
  cpSync(moved, f.remote, { recursive: true });
  await assert.rejects(repo.check(pinned), /origin이 바뀌었습니다/);
});

test('실제 잠금 파일은 격리된 npm 호출에 맞으며 실행 파일 재검증용 해시를 만든다', nix, async (t) => {
  const f = fixture(t), root = fileURLToPath(new URL('../', import.meta.url));
  const wrapper = join(f.root, 'bin'); mkdirSync(wrapper);
  const realNpm = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  const log = join(wrapper, 'seen.json'), npm = join(wrapper, 'npm');
  writeFileSync(npm, `#!${process.execPath}\n` + `
    const { cpSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
    const { dirname, join } = require('node:path');
    require('node:child_process').execFileSync(${JSON.stringify(realNpm)}, [...process.argv.slice(2), '--offline', '--dry-run']);
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), pkg: JSON.parse(readFileSync('package.json', 'utf8')), hasToken: !!process.env.NODE_AUTH_TOKEN }));
    for (const [name, item] of Object.entries(lock.packages)) {
      if (!name || item.dev) continue;
      mkdirSync(dirname(name), { recursive: true });
      cpSync(join(${JSON.stringify(root)}, name), name, { recursive: true });
    }
  `, { mode: 0o700 });
  const before = process.env.PATH, token = process.env.NODE_AUTH_TOKEN;
  process.env.PATH = `${wrapper}:${before}`; process.env.NODE_AUTH_TOKEN = 'must-not-leak';
  t.after(() => { if (before === undefined) delete process.env.PATH; else process.env.PATH = before; if (token === undefined) delete process.env.NODE_AUTH_TOKEN; else process.env.NODE_AUTH_TOKEN = token; });
  for (const file of ['package.json', 'package-lock.json']) cpSync(join(root, file), join(f.author, file));
  const copiedVersion = JSON.parse(readFileSync(join(f.author, 'package.json'), 'utf8')).version;
  const util = join(f.author, 'src/util.ts');
  const repo = new GitRepository(join(f.root, 'git')), pinned = await resolveGitSource(f.local, null);
  writeFileSync(util, `export const VERSION = '${copiedVersion === version ? '0.0.0' : version}';\n`);
  f.commit('mismatched runtime version'); f.publish();
  await assert.rejects(repo.stage(join(f.root, 'mismatch'), await repo.check(pinned)), /표시 버전과 실행 버전이 일치하지 않습니다/);
  assert.equal(existsSync(log), false);
  writeFileSync(util, `export const VERSION = ${JSON.stringify(copiedVersion)};\n`);
  f.commit('locked AOZ dependencies'); f.publish();
  const target = join(f.root, 'stage'), m = await repo.stage(target, await repo.check(pinned));
  assert.equal(m.version, copiedVersion);
  const seen = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(seen.hasToken, false);
  for (const flag of ['ci', '--ignore-scripts', '--omit=dev', '--bin-links=false', '--no-audit', '--registry=https://registry.npmjs.org/']) assert(seen.args.includes(flag));
  assert.equal(seen.pkg.scripts, undefined);
  const { paths } = JSON.parse(readFileSync(join(target, '.verified.json'), 'utf8'));
  verifyTree(target, paths, m);
  writeFileSync(join(target, 'web/index.html'), 'unexpected edit');
  assert.throws(() => verifyTree(target, paths, m), /검증한 묶음/);
});

test('Devices는 원격 Git 비공개 필드를 제거하고 held 상태에서는 WebSocket 저장/이벤트를 차단한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoz-devices-git-'));
  const prevHome = process.env.AOZ_HOME;
  process.env.AOZ_HOME = dir;
  try {
    const store = new Store(':memory:');
    const local = new Device();
    const devices = new Devices(store, local);
    const view: UpdateView = {
      managed: true, current: version, latest: null, policy: 'manual', phase: 'unchecked', checkedAt: null, detail: null, scheduled: null,
      git: {
        source: '/private/checkout', remote: 'ssh://secret.invalid/org/repo.git', branch: 'main', tracking: 'main',
        mode: 'notify', intervalMinutes: 15, currentSha: 'a'.repeat(40), latest: { sha: 'b'.repeat(40), version },
        checkedAt: 1234, phase: 'available', detail: 'local diagnostic', scheduled: null, approvalRequired: false,
        lastResult: { phase: 'error', detail: 'private error' },
      },
    };
    const { code } = devices.newCode();
    devices.pair(code, { ...local.info(), id: 'dev_remote_1', name: '원격', update: view });
    const listed = devices.get('dev_remote_1');
    assert.equal(listed?.update?.git?.source, null);
    assert.equal(listed?.update?.git?.remote, null);
    assert.equal(listed?.update?.git?.branch, null);
    assert.equal(listed?.update?.git?.tracking, null);
    assert.equal(listed?.update?.git?.detail, null);
    assert.equal(listed?.update?.git?.lastResult, null);
    assert.equal(listed?.update?.git?.latest?.sha, 'b'.repeat(40));

    const ws = Object.assign(new EventEmitter(), { send: () => {}, close: () => {}, terminate: () => {}, ping: () => {} });
    let events = 0, onlines = 0;
    devices.onEvent = () => { events++; };
    devices.onOnline = () => { onlines++; };
    devices.attach('dev_remote_1', ws as any);
    ws.emit('message', JSON.stringify({ t: 'info', info: { ...local.info(), id: 'dev_remote_1', name: '원격', update: view } }));
    assert.equal(onlines, 1);
    const stored = store.one<{ info: any; last_seen: number }>('SELECT info, last_seen FROM devices WHERE id=?', 'dev_remote_1')!;
    assert.equal(stored.info.update.git.remote, null);
    assert.equal(stored.info.update.git.source, null);

    local.updates = new DaemonUpdates({ blocker: () => null, pause: () => {}, close: () => {}, activate: async () => {} });
    local.updates.held = true;
    ws.emit('message', JSON.stringify({ t: 'event', runId: 'r1', seq: 1, event: { t: 'text', delta: 'x' } }));
    ws.emit('message', JSON.stringify({ t: 'info', info: { ...local.info(), id: 'dev_remote_1', name: '변경시도' } }));
    ws.emit('close');
    assert.equal(events, 0);
    const afterHeld = store.one<{ info: any; last_seen: number }>('SELECT info, last_seen FROM devices WHERE id=?', 'dev_remote_1')!;
    assert.equal(afterHeld.info.name, '원격');
    assert.equal(afterHeld.last_seen, stored.last_seen);
    store.close();
  } finally {
    if (prevHome === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('감독 미실행 시 issueGitCode는 명확한 오류를 내고 DaemonUpdates는 held 중 유휴 조회에 즉시 응답한다', nix, async (t) => {
  const f = fixture(t), managed = join(f.root, 'managed');
  await provisionGit(managed, f.local, null);
  await assert.rejects(issueGitCode(managed, { action: 'git-cancel' }), /Git 관리형 데몬을 먼저 시작하세요/);

  const sent: any[] = [];
  const prevSend = process.send, prevEnv = process.env.AOZ_UPDATE_CHILD;
  const listenersBefore = new Set(process.listeners('message'));
  const discBefore = new Set(process.listeners('disconnect'));
  let finishActivate!: () => void;
  let closed = 0;
  try {
    process.env.AOZ_UPDATE_CHILD = '1';
    (process as any).send = (v: any, cb?: () => void) => { sent.push(v); cb?.(); return true; };
    Object.defineProperty(process, 'connected', { value: true, configurable: true });
    const updates = new DaemonUpdates({
      blocker: () => null, pause: () => {}, close: () => { closed++; },
      activate: () => new Promise<void>((ok) => { finishActivate = ok; }),
    });
    assert.equal(updates.held, true);
    process.emit('message' as any, { t: 'idle', n: 1 });
    process.emit('message' as any, { t: 'drain', n: 2 });
    assert.deepEqual(sent.map((m) => [m.t, m.n, Boolean(m.blocker)]), [['idle', 1, true], ['drain', 2, true]]);
    process.emit('message' as any, { t: 'activate' });
    process.emit('message' as any, { t: 'stop' });
    finishActivate();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(updates.held, true);
    assert.equal(closed, 1);
  } finally {
    for (const fn of process.listeners('message')) if (!listenersBefore.has(fn)) process.off('message', fn as any);
    for (const fn of process.listeners('disconnect')) if (!discBefore.has(fn)) process.off('disconnect', fn as any);
    if (prevSend === undefined) delete (process as any).send; else (process as any).send = prevSend;
    if (prevEnv === undefined) delete process.env.AOZ_UPDATE_CHILD; else process.env.AOZ_UPDATE_CHILD = prevEnv;
  }
});
