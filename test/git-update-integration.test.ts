import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { devNull, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { GitUpdateView } from '../src/update/daemon.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const platformOK = ['darwin', 'linux'].includes(process.platform) && !!process.getuid?.();

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve, reject) => s.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = s.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return address.port;
}

function client(port: number) {
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { 'x-aoz': '1', 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(2000) });
    const result = await r.json() as any;
    if (!r.ok) throw new Error(`${r.status} ${result.error}`);
    return result;
  };
}

async function eventual<T>(what: string, f: () => T | Promise<T>, log: () => string, timeout = 28_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  let last: unknown;
  do {
    try { const result = await f(); if (result) return result; }
    catch (e) { last = e; }
    await wait(100);
  } while (Date.now() < end);
  throw new Error(`${what}: ${last ?? '시간 초과'}\n${log().slice(-5000)}`);
}

test('격리 Git 관리형 설치: 기존 데이터 복사, 같은 버전·SHA 전환, 대기열, 강제 푸시 거부와 마이그레이션 롤백',
  { skip: !platformOK, timeout: 160_000 }, async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-git-integration-')));
  const bin = join(tmp, 'bin'), home = join(tmp, 'home'), legacy = join(tmp, 'old-data'), root = join(tmp, 'managed');
  const oldService = join(tmp, 'old-service.plist'), managedService = join(tmp, 'managed-service.plist'), remote = join(tmp, 'remote.git'), author = join(tmp, 'author'), checkout = join(tmp, 'installed checkout');
  const runner = join(tmp, 'fixed-supervisor'), entry = join(runner, 'bin/aoz.mjs');
  const released = join(tmp, 'chat-finished'), migration = join(tmp, 'migration-was-run');
  for (const d of [bin, home, legacy]) mkdirSync(d, { mode: 0o700 });
  // The fixture keeps all runtime processes off the network except loopback; npm ci's
  // strictly checked production dependency tree is supplied from this checkout, not a registry.
  const env: NodeJS.ProcessEnv = { HOME: home, AOZ_HOME: legacy, AOZ_GIT_TEST_MIGRATION: migration, TMPDIR: tmp,
    PATH: [bin, '/usr/bin', '/bin'].join(delimiter), GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  symlinkSync(gitPath, join(bin, 'git'));
  const children = new Set<ChildProcess>();
  const output: string[] = [];
  const logs = (): string => output.join('');
  function launch(args: string[]): ChildProcess {
    const p = spawn(process.execPath, [entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(p);
    p.once('close', () => children.delete(p));
    p.stdout!.on('data', (chunk: Buffer) => output.push(String(chunk)));
    p.stderr!.on('data', (chunk: Buffer) => output.push(String(chunk)));
    return p;
  }
  const exit = (p: ChildProcess): Promise<number | null> => p.exitCode !== null || p.signalCode !== null ? Promise.resolve(p.exitCode) : new Promise((resolve, reject) => { p.once('exit', resolve); p.once('error', reject); });
  t.after(async () => {
    for (const child of children) child.kill('SIGTERM');
    await Promise.all([...children].map(exit));
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });
  const cli = (args: string[], expected = 0): string => {
    const p = spawnSync(process.execPath, [entry, 'update', ...args], { env, encoding: 'utf8', timeout: 25_000 });
    assert.equal(p.status, expected, `${args[0]}: ${p.error ?? ''} ${p.stderr}\n${p.stdout}`);
    return (expected ? p.stderr : p.stdout).trim();
  };
  const git = (cwd: string, ...args: string[]) => execFileSync(gitPath, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (message: string) => { git(author, 'add', '-A'); git(author, 'commit', '-m', message); return git(author, 'rev-parse', 'HEAD'); };
  const publish = (...flags: string[]) => git(author, 'push', ...flags, 'origin', 'HEAD:refs/heads/stable');
  const fixedLock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  const deps = Object.fromEntries(Object.entries<any>(fixedLock.packages).filter(([name, p]) => !!name && !p.dev).map(([name, p]) => [name, [p.version, p.integrity]]));
  function shim(name: string, script: string): void {
    const path = join(bin, name + '.cjs');
    writeFileSync(path, script);
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${q(process.execPath)} ${q(path)} "$@"\n`, { mode: 0o700 });
  }
  shim('npm', `const assert = require('node:assert/strict');
    const { cpSync, existsSync, mkdirSync, readFileSync } = require('node:fs');
    const { dirname, join } = require('node:path');
    const args = process.argv.slice(2), pinned = ${JSON.stringify(deps)};
    assert.equal(args[0], 'ci'); assert(args.includes('--ignore-scripts')); assert(args.includes('--omit=dev'));
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    const resolved = Object.fromEntries(Object.entries(lock.packages).filter(([name, p]) => name && !p.dev).map(([name, p]) => [name, [p.version, p.integrity]]));
    assert.deepEqual(resolved, pinned);
    for (const name of Object.keys(pinned)) {
      const d = join(${JSON.stringify(ROOT)}, name);
      if (!existsSync(d) && lock.packages[name].optional) continue;
      mkdirSync(dirname(name), { recursive: true }); cpSync(d, name, { recursive: true });
    }`);
  shim('claude', `const fs = require('node:fs');
    if (process.argv.includes('--version')) { console.log('9.9.0'); process.exit(); }
    process.stdin.resume().on('end', () => {
      const emit = x => console.log(JSON.stringify(x));
      emit({type:'system',subtype:'init',session_id:process.argv[process.argv.indexOf('--session-id')+1],model:'claude-haiku-5-5'});
      const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(released)})) {
        clearInterval(t); emit({type:'result',subtype:'success',result:'격리 답변',usage:{input_tokens:2,output_tokens:2}});
      } }, 40);
    });`);
  for (const name of ['tailscale', 'codex', 'pi', 'agy', 'gh']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

  git(tmp, 'init', '--bare', '-b', 'stable', remote);
  git(tmp, 'init', '-b', 'stable', author);
  git(author, 'config', 'user.name', 'AOZ Test'); git(author, 'config', 'user.email', 'aoz@example.invalid');
  git(author, 'remote', 'add', 'origin', pathToFileURL(remote).href);
  mkdirSync(runner, { mode: 0o700 });
  // Freeze the supervisor as a separate trusted installation, outside the writable fixture checkout.
  for (const d of ['bin', 'src', 'web', 'package.json', 'package-lock.json']) {
    cpSync(join(ROOT, d), join(runner, d), { recursive: true });
    cpSync(join(runner, d), join(author, d), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(runner, 'node_modules'));
  const first = commit('실제 AOZ 기준 커밋'); publish();
  git(tmp, 'clone', pathToFileURL(remote).href, checkout);
  const dirty = join(checkout, 'web/index.html');
  writeFileSync(dirty, '사용자의 미커밋 데이터');
  writeFileSync(oldService, '보존할 로컬 테스트 서비스 설정', { mode: 0o600 });

  const legacyPort = await freePort(), oldApi = client(legacyPort), old = launch(['serve', '--port', String(legacyPort)]);
  const oldState = await eventual('비관리형 데몬', () => oldApi('GET', '/state'), logs);
  const saved = await oldApi('POST', '/projects', { name: '보존할 기존 프로젝트', backend: 'claude', device_id: oldState.devices[0].id });
  await oldApi('POST', '/setup', { done: true });
  assert.match(cli(['git-init', join(tmp, 'must-refuse'), checkout, '--from-home', legacy], 1), /실행 중/);
  const oldExit = exit(old); old.kill('SIGTERM'); assert.equal(await oldExit, 0);
  const oldDb = readFileSync(join(legacy, 'aoz.db'));
  cli(['git-init', root, checkout, '--from-home', legacy, '--service-file', oldService]);
  assert.equal(readFileSync(join(root, 'backups', 'unmanaged-import', 'service-config'), 'utf8'), readFileSync(oldService, 'utf8'));
  assert.deepEqual(readFileSync(join(legacy, 'aoz.db')), oldDb);
  const preview = JSON.parse(cli(['git-preview', root]));
  assert.deepEqual(preview, { sha: first, branch: 'stable', version: oldState.version, remote: pathToFileURL(remote).href });
  const port = await freePort(), api = client(port);
  writeFileSync(managedService, '새 관리형 테스트 서비스 설정', { mode: 0o600 });
  const serve = ['supervise', root, '--port', String(port), '--service-file', managedService];
  assert.match(cli([...serve, '--bootstrap', '--commit', '0'.repeat(40)], 1), /git-preview로 초기에 적용할 브랜치와 SHA를 먼저 확인/);
  git(author, 'push', 'origin', 'HEAD:refs/heads/retarget');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/retarget');
  assert.match(cli([...serve, '--bootstrap', '--commit', first], 1), /초기 브랜치 또는 SHA와 현재 원격이 다릅니다/);
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/stable');
  let supervisor = launch(['update', ...serve, '--bootstrap', '--commit', first]);
  const initial = await eventual('명시적 SHA의 Git 관리형 시작', () => api('GET', '/state'), logs);
  assert.equal(initial.setup, true);
  assert.equal(initial.devices[0].id, oldState.devices[0].id);
  assert(initial.projects.some((p: any) => p.id === saved.id));
  const update = async (): Promise<GitUpdateView> => (await api('GET', '/update')).git;
  assert.equal((await update()).currentSha, first);
  assert.equal((await update()).intervalMinutes, 30);
  const info = () => JSON.parse(cli(['git-info', root]));
  const token = (...args: string[]): string => cli(['code', root, ...args]);
  const configure = (mode: string, code = token('git-config', checkout, '-', mode, '1')) =>
    api('POST', '/update', { action: 'git-config', source: checkout, branch: '', mode, intervalMinutes: 1, code });
  const apply = (sha: string, code = token('git-apply', sha)) => api('POST', '/update', { action: 'git-apply', sha, code });
  const awaitGit = (what: string, predicate: (g: GitUpdateView) => boolean) => {
    let seen: GitUpdateView | undefined;
    return eventual(what, async () => { seen = await update(); return predicate(seen) ? seen : null; }, () => `${logs()}\n최신 Git 상태: ${JSON.stringify(seen)}`);
  };

  writeFileSync(join(author, 'web', 'fixture.txt'), '같은 패키지 버전, 새 원격 커밋');
  const second = commit('동일 버전 fast-forward'); publish();
  await assert.rejects(api('POST', '/update', { action: 'git-check' }, { 'x-aoz-run': 'fixture-task' }), /403/);
  assert.equal((await api('POST', '/update', { action: 'git-check' })).git.phase, 'checking');
  const checked = await awaitGit('수동 Git 원격 확인', (g) => g.latest?.sha === second && g.phase === 'available');
  assert.equal(checked.currentSha, first);
  assert.equal(checked.mode, 'manual');
  const auth = token('git-config', checkout, '-', 'notify', '1');
  const request = { action: 'git-config', source: checkout, branch: '', mode: 'notify', intervalMinutes: 1, code: auth };
  await assert.rejects(api('POST', '/update', request, { 'x-aoz': '' }), /403/);
  await assert.rejects(api('POST', '/update', request, { origin: 'https://off-device.invalid' }), /403/);
  await assert.rejects(api('POST', '/update', request, { 'x-aoz-run': 'fixture-task' }), /403/);
  await assert.rejects(configure('idle', auth), /403/); // mode is part of the local approval
  await assert.rejects(configure('notify', auth), /403/); // wrong binding consumed the valid token
  const burnable = token('git-config', checkout, '-', 'notify', '1');
  for (let i = 0; i < 5; i++) await assert.rejects(configure('notify', 'Z'.repeat(22)), /403/);
  await assert.rejects(configure('notify', burnable), /403/); // 5 wrong guesses burn the approval code
  await configure('notify');
  const notified = await awaitGit('알림 전용 정책의 원격 확인', (g) => g.latest?.sha === second && (g.checkedAt ?? 0) > (checked.checkedAt ?? 0) && g.phase === 'available');
  assert.equal(notified.latest?.version, initial.version);
  assert.equal(notified.currentSha, first);
  assert.equal(notified.scheduled, null);
  assert.equal((await api('GET', '/state')).pid, initial.pid);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), first);
  assert.equal(readFileSync(dirty, 'utf8'), '사용자의 미커밋 데이터');
  const approveSecond = token('git-apply', second);
  await assert.rejects(apply(first, approveSecond), /403/); // SHA is also part of the approval
  await assert.rejects(apply(second, approveSecond), /403/);

  // A pending chat with no worker is real queued data, but deterministic independent of CLI timing.
  const queue = await api('POST', '/projects', { name: '대기열 프로젝트', backend: 'claude', device_id: oldState.devices[0].id });
  const database = join(root, 'data', 'aoz.db');
  function db<T>(fn: (s: DatabaseSync) => T): T { const conn = new DatabaseSync(database); try { return fn(conn); } finally { conn.close(); } }
  db((s) => s.prepare('UPDATE projects SET device_id=? WHERE id=?').run('dev_offline_fixture', queue.id));
  await api('POST', `/projects/${queue.id}/messages`, { text: '원격 작업 기기를 기다리는 대화' });
  await configure('idle');
  await awaitGit('자동 모드가 대기열을 침범하지 않음', (g) => g.phase === 'waiting' && /대기열/.test(g.detail ?? ''));
  assert.equal((await api('GET', '/state')).pid, initial.pid);
  await api('POST', `/projects/${saved.id}/messages`, { text: '갱신 도중 끝나지 않은 답변을 보호' });
  await eventual('대화가 실행 중', async () => (await api('GET', `/projects/${saved.id}`)).status.running, logs);
  db((s) => s.prepare('UPDATE messages SET state=1 WHERE project_id=?').run(queue.id));
  await awaitGit('유휴 자동 적용이 실행 중 대화를 보호함', (g) => g.phase === 'waiting' && /진행 중인 대화/.test(g.detail ?? ''));
  assert.equal((await api('GET', '/state')).pid, initial.pid);
  writeFileSync(released, 'go');
  await awaitGit('동일 버전의 새 SHA 유휴 적용', (g) => g.currentSha === second && g.phase === 'updated');
  const upgraded = await api('GET', '/state');
  assert.notEqual(upgraded.pid, initial.pid);
  assert.equal(upgraded.version, initial.version);
  assert.equal((await api('GET', `/projects/${saved.id}`)).messages.at(-1).body, '격리 답변');
  assert.equal(info().active.tip.sha, second);

  // Fail only after the fixture ran a committed schema migration and changed a state file.
  const epoch = db((s) => Number((s.prepare('PRAGMA user_version').get() as any).user_version));
  const store = join(author, 'src/hub/store.ts'), release = join(author, 'src/update/release.ts'), main = join(author, 'src/main.ts');
  const rewrite = (file: string, search: string, replacement: string): void => {
    const original = readFileSync(file, 'utf8'); assert(original.includes(search), `fixture anchor: ${file}: ${search}`);
    writeFileSync(file, original.replace(search, replacement));
  };
  const epochLine = readFileSync(release, 'utf8').match(/export const DATA_EPOCH = \d+;/)![0];
  rewrite(release, epochLine, `export const DATA_EPOCH = ${epoch + 1};`);
  const migrationAnchor = "  }\n\n  /** 1 → 2:";
  rewrite(store, migrationAnchor, `    if (user_version <= ${epoch}) this.tx(() => { this.db.exec(\"CREATE TABLE git_trial_sentinel(value TEXT); INSERT INTO git_trial_sentinel VALUES ('changed'); PRAGMA user_version=${epoch + 1}\"); });\n${migrationAnchor}`);
  const trialAnchor = '  const device = new Device(managed), link = new HubLink(device);';
  rewrite(main, trialAnchor, `  if (git) {\n    writeAtomic(join(dataDir(), 'migration-side-effect.txt'), 'restore this');\n    writeAtomic(process.env.AOZ_GIT_TEST_MIGRATION!, JSON.stringify(store.one('SELECT value FROM git_trial_sentinel')));\n    store.db.exec('DROP TABLE projects');\n  }\n${trialAnchor}`);
  const bad = commit('실패하는 스키마 변경'); publish();
  await configure('idle'); // Arm the next regular poll immediately, without a fake clock or network.
  const failed = await awaitGit('마이그레이션이 초기화에 필요한 테이블을 삭제한 시험 버전 복구', (g) => g.phase === 'rolled-back' && g.currentSha === second);
  assert.match(failed.lastResult?.detail ?? '', /실패/);
  assert.equal(readFileSync(migration, 'utf8'), '{"value":"changed"}');
  assert(!existsSync(join(root, 'data', 'migration-side-effect.txt')));
  assert.equal(db((s) => (s.prepare('PRAGMA user_version').get() as any).user_version), epoch);
  assert.equal(db((s) => s.prepare("SELECT name FROM sqlite_master WHERE name='git_trial_sentinel'").get()), undefined);
  assert.notEqual((await api('GET', '/state')).pid, upgraded.pid);
  assert.equal((await api('GET', `/projects/${saved.id}`)).messages.at(-1).body, '격리 답변');
  assert.deepEqual(info().failed, [bad]);
  assert.equal(readFileSync(managedService, 'utf8'), '새 관리형 테스트 서비스 설정');
  assert.equal(info().attempt, null);

  // A refresh must not repeat this failed SHA. A force-push behind the observed tip
  // must also need local approval even if it rewinds to what is still installed.
  await configure('idle');
  await awaitGit('실패 SHA 자동 재시도 억제', (g) => g.phase === 'error' && /자동 재시도/.test(g.detail ?? ''));

  // Kill the independent supervisor while a writable trial already owns its DB and
  // HTTP listener. Restart must wait for the detached child to release its lease.
  const readyAnchor = '  if (managed && !closing) updates.ready();';
  rewrite(main, "    store.db.exec('DROP TABLE projects');\n", '');
  rewrite(main, readyAnchor, `  if (git) {\n    writeAtomic(process.env.AOZ_GIT_TEST_MIGRATION! + '.holding', 'awaiting readiness');\n    await sleep(90_000);\n  }\n${readyAnchor}`);
  const interrupted = commit('시험 중 감독 중단'); publish();
  await configure('idle');
  await eventual('마이그레이션을 끝낸 시험 데몬이 준비 승인을 대기', () => existsSync(migration + '.holding'), logs);
  assert.equal(info().attempt.sha, interrupted);
  assert.equal(readFileSync(join(root, 'backups', info().attempt.backup, 'service-config'), 'utf8'), '새 관리형 테스트 서비스 설정');
  await assert.rejects(api('GET', '/state'), /503/);
  const killed = exit(supervisor); supervisor.kill('SIGKILL'); await killed;
  writeFileSync(join(root, 'data', 'daemon.json'), '', { mode: 0o600 }); // simulate truncated lock file on crash
  supervisor = launch(['update', ...serve]);
  await awaitGit('감독 프로세스 중단 후에도 이전 SHA와 데이터 복구', (g) => g.phase === 'rolled-back' && g.currentSha === second);
  assert(!existsSync(join(root, 'data', 'migration-side-effect.txt')));
  assert.equal(db((s) => (s.prepare('PRAGMA user_version').get() as any).user_version), epoch);
  assert.deepEqual(info().failed, [bad, interrupted]);
  assert.equal(info().attempt, null);

  git(author, 'push', '--force', 'origin', `${first}:refs/heads/stable`);
  await configure('idle');
  const rewind = await awaitGit('이미 본 SHA 뒤로 강제푸시하면 자동 거부', (g) => g.phase === 'approval' && g.latest?.sha === first);
  assert.match(rewind.detail ?? '', /역행|강제/);
  assert.equal(rewind.currentSha, second);
  assert.equal(rewind.scheduled, null);
  assert.equal((await apply(first)).git.scheduled?.sha, first);
  await awaitGit('별도로 승인한 역행 SHA만 수동 적용', (g) => g.currentSha === first && g.phase === 'updated');
  const exitSupervisor = exit(supervisor); supervisor.kill('SIGTERM'); assert.equal(await exitSupervisor, 0);
  supervisor = launch(['update', ...serve]);
  const rebooted = await eventual('부팅 후 적용 SHA 영속화', () => api('GET', '/state'), logs);
  assert.equal((await update()).currentSha, first);
  assert.equal(rebooted.devices[0].id, oldState.devices[0].id);
  assert.equal(readFileSync(dirty, 'utf8'), '사용자의 미커밋 데이터');
  assert.deepEqual(readFileSync(join(legacy, 'aoz.db')), oldDb);
});
