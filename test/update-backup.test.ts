import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MANAGED_MARKER } from '../src/update/daemon.ts';
import { assertStoppedData, importStoppedData, restoreData, snapshotData, verifySnapshot } from '../src/update/backup.ts';
import { home } from './helpers.ts';

const opts = { skip: !['darwin', 'linux'].includes(process.platform) };
function layout(name: string) {
  const root = join(realpathSync(home), name), data = join(root, 'data'), backups = join(root, 'backups');
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(data, { mode: 0o700 });
  mkdirSync(backups, { mode: 0o700 });
  return { root, data, snapshot: join(backups, 'before') };
}

function oldDB(dir: string): string {
  const file = join(dir, 'aoz.db'), db = new DatabaseSync(file);
  try { db.exec("PRAGMA journal_mode=WAL; CREATE TABLE state (value TEXT); INSERT INTO state VALUES ('unchanged'); PRAGMA user_version=6;"); }
  finally { db.close(); }
  return file;
}

function expectOld(file: string): void {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 6);
    assert.equal(db.prepare('SELECT value FROM state').get()?.value, 'unchanged');
  } finally { db.close(); }
}

test('종료된 AOZ의 DB·파일·서비스 정의 백업을 검증하고 스키마 변경까지 원복한다', opts, () => {
  const { root, data, snapshot } = layout('migration');
  const file = oldDB(data), config = join(data, 'config.json'), service = join(root, 'old.plist');
  writeFileSync(config, '{"token":"kept"}');
  writeFileSync(service, '<plist>old</plist>');
  mkdirSync(join(data, 'empty'));
  writeFileSync(join(data, 'launcher'), 'launcher', { mode: 0o755 });
  snapshotData(snapshot, data, service);
  verifySnapshot(snapshot);
  const upgraded = new DatabaseSync(file);
  try { upgraded.exec("DROP TABLE state; CREATE TABLE different (x TEXT); PRAGMA user_version=999;"); }
  finally { upgraded.close(); }
  writeFileSync(config, '{"token":"damaged"}');
  writeFileSync(join(data, 'new-file'), 'candidate');
  restoreData(snapshot, data);
  expectOld(file);
  assert.equal(readFileSync(config, 'utf8'), '{"token":"kept"}');
  assert.equal(readFileSync(join(snapshot, 'service-config'), 'utf8'), '<plist>old</plist>');
  assert.equal(readFileSync(service, 'utf8'), '<plist>old</plist>');
  assert.equal(lstatSync(join(data, 'empty')).isDirectory(), true);
  assert.equal(lstatSync(join(data, 'launcher')).mode & 0o777, 0o700);
  assert.equal(existsSync(join(data, 'new-file')), false);
  restoreData(snapshot, data);
  expectOld(file);
  verifySnapshot(snapshot);
});

test('원복 도중 이전 디렉터리 격리 또는 새 디렉터리 설치 직후 중단되어도 복구한다', opts, () => {
  const { root, data, snapshot } = layout('interrupted');
  oldDB(data);
  snapshotData(snapshot, data);
  const id = createHash('sha256').update(JSON.stringify([snapshot, data])).digest('hex').slice(0, 32);
  const displaced = join(root, `.restore-old-${id}`);
  renameSync(data, displaced);
  mkdirSync(join(root, `.restore-stage-${id}`));
  restoreData(snapshot, data);
  assert.deepEqual(readFileSync(join(data, 'aoz.db')), readFileSync(join(snapshot, 'data', 'aoz.db')));
  assert(!existsSync(displaced));
  mkdirSync(displaced, { mode: 0o700 });
  writeFileSync(join(displaced, 'candidate-data'), 'discarded');
  restoreData(snapshot, data);
  expectOld(join(data, 'aoz.db'));
  assert(!existsSync(displaced));
  verifySnapshot(snapshot);
});

test('실행 중 잠금·링크·변조된 백업·손상된 DB는 원본을 수정하지 않고 거부한다', opts, () => {
  const { data, snapshot } = layout('unsafe');
  const lock = join(data, 'daemon.json'), original = join(data, 'config.json');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, port: 9000 }));
  assert.throws(() => assertStoppedData(data), /실행 중/);
  assert.throws(() => snapshotData(snapshot, data), /실행 중/);
  assert(!existsSync(snapshot));
  writeFileSync(lock, '{"pid":-2}');
  assert.throws(() => snapshotData(snapshot, data), /PID/);
  renameSync(lock, original);
  const alias = join(data, 'link');
  symlinkSync(original, alias);
  assert.throws(() => snapshotData(snapshot, data), /일반 파일/);
  renameSync(alias, join(home, 'old-backup-symlink'));
  linkSync(original, alias);
  assert.throws(() => snapshotData(snapshot, data), /일반 파일/);
  renameSync(alias, join(home, 'old-backup-hardlink'));
  // Both names still link to the original inode; replace the file with ordinary data.
  renameSync(original, join(home, 'old-backup-target'));
  writeFileSync(original, 'original');
  chmodSync(original, 0o666);
  assert.throws(() => snapshotData(snapshot, data), /일반 파일/);
  chmodSync(original, 0o600);
  const bad = join(data, 'aoz.db');
  writeFileSync(bad, 'corrupt sqlite data');
  assert.throws(() => snapshotData(snapshot, data), /database/i);
  assert(!existsSync(snapshot));
  renameSync(bad, join(home, 'invalid-aoz-db'));
  snapshotData(snapshot, data);
  writeFileSync(join(snapshot, 'data/config.json'), 'modified');
  assert.throws(() => verifySnapshot(snapshot), /해시/);
  assert.throws(() => restoreData(snapshot, data), /해시/);
  assert.equal(readFileSync(original, 'utf8'), 'original');
});

test('변환은 정지된 원본과 SQLite WAL을 보존하고 새 관리형 복사본만 만든다', opts, () => {
  const { root, data, snapshot } = layout('import');
  const live = new DatabaseSync(join(root, 'wal-fixture.db'));
  try {
    live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE state(value TEXT); INSERT INTO state VALUES ('unchanged'); PRAGMA user_version=6;");
    for (const suffix of ['', '-wal', '-shm']) copyFileSync(join(root, `wal-fixture.db${suffix}`), join(data, `aoz.db${suffix}`));
  } finally { live.close(); }
  const target = join(root, 'managed'), service = join(root, 'previous-service');
  mkdirSync(target, { mode: 0o700 });
  writeFileSync(join(target, MANAGED_MARKER), '');
  writeFileSync(service, 'previous settings');
  const bytes = new Map(['', '-wal', '-shm'].map((suffix) => [suffix, readFileSync(join(data, `aoz.db${suffix}`))]));
  importStoppedData(snapshot, data, target, service);
  assert(existsSync(join(target, MANAGED_MARKER)));
  assert(!existsSync(join(data, MANAGED_MARKER)));
  assert(!existsSync(join(snapshot, 'data', MANAGED_MARKER)));
  assert.equal(readFileSync(join(snapshot, 'service-config'), 'utf8'), 'previous settings');
  verifySnapshot(snapshot);
  for (const [suffix, raw] of bytes) {
    assert.deepEqual(readFileSync(join(data, `aoz.db${suffix}`)), raw);
    assert.deepEqual(readFileSync(join(snapshot, `data/aoz.db${suffix}`)), raw);
  }
  expectOld(join(target, 'aoz.db'));
  assert.throws(() => importStoppedData(snapshot + '-again', data, target), /기존 데이터/);
});

test('감독 잠금을 확보한 복원은 손상되거나 재사용된 daemon.json이 남아 있어도 원복한다', opts, () => {
  const { root, data, snapshot } = layout('corrupt-lock');
  oldDB(data);
  snapshotData(snapshot, data);
  writeFileSync(join(data, 'daemon.json'), '', { mode: 0o600 });
  assert.throws(() => restoreData(snapshot, data), /잠금 파일/);
  restoreData(snapshot, data, { skipLockCheck: true });
  assert(!existsSync(join(data, 'daemon.json')));
  expectOld(join(data, 'aoz.db'));
  writeFileSync(join(data, 'daemon.json'), JSON.stringify({ pid: process.pid, port: 9000 }), { mode: 0o600 });
  assert.throws(() => restoreData(snapshot, data), /실행 중/);
  restoreData(snapshot, data, { skipLockCheck: true });
  assert(!existsSync(join(data, 'daemon.json')));
  const decoy = join(root, 'decoy');
  mkdirSync(decoy, { mode: 0o700 });
  renameSync(data, join(root, 'moved-data'));
  symlinkSync(decoy, data);
  assert.throws(() => restoreData(snapshot, data, { skipLockCheck: true }), /안전한 디렉터리/);
});
