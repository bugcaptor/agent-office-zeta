import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, writeSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { owned, removeTree, rename } from './platform.ts';
import { bounded, durable, syncDirectory } from './release.ts';

const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const LOCK = 'daemon.json';
const SERVICE = 'service-config';
const MANIFEST = 'snapshot.json';
interface FileHash { size: number; sha256: string; executable: boolean }
type Entry = [path: string, info: FileHash | null];
interface Manifest { format: 1; entries: Entry[]; service: FileHash | null }

function stat(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
const safeStat = (s: Stats): boolean => owned(s, 0o022);
function requireDir(path: string, isPrivate = false): void {
  const s = lstatSync(path);
  if (!s.isDirectory() || !safeStat(s) || (isPrivate && !owned(s, 0o077))) throw new Error('백업에 현재 사용자 소유의 안전한 디렉터리가 필요합니다');
}
function canonicalLeaf(path: string): string {
  const name = resolve(path);
  return join(realpathSync(dirname(name)), basename(name));
}
function contains(parent: string, child: string): boolean {
  const sub = relative(parent, child);
  return !sub || (!isAbsolute(sub) && sub !== '..' && !sub.startsWith(`..${sep}`));
}

/** The operator must also disable the old login service or keeper; a PID check is not a service lock. */
export function assertStoppedData(data: string): void {
  requireDir(data);
  const file = join(data, LOCK), s = stat(file);
  if (!s) return;
  if (!s.isFile() || !safeStat(s) || s.nlink !== 1) throw new Error('데몬 잠금 파일을 안전하게 확인할 수 없습니다');
  let pid: unknown;
  try { pid = JSON.parse(bounded(file, 4096).toString('utf8')).pid; }
  catch { throw new Error('데몬 잠금 파일이 올바르지 않습니다. 중지 상태를 직접 확인하세요'); }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid >= 0x8000_0000) throw new Error('데몬 잠금 파일의 PID가 올바르지 않습니다');
  try { process.kill(pid, 0); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return; throw new Error('기존 데몬의 중지 상태를 확인할 수 없습니다'); }
  throw new Error('데몬이 실행 중입니다. 서비스와 자동 재기동을 중지하고 다시 시도하세요');
}

function measureFile(file: string, dest?: string): FileHash {
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || !safeStat(before)) throw new Error('백업에는 사용자 소유의 일반 파일만 허용합니다 (링크 제외)');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let out: number | undefined;
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.dev !== before.dev || s.ino !== before.ino || !safeStat(s) || s.nlink !== 1) throw new Error('백업 중 파일이 바뀌었습니다');
    const executable = (s.mode & 0o100) !== 0;
    if (dest !== undefined) out = openSync(dest, 'wx', executable ? 0o700 : 0o600);
    const hash = createHash('sha256'), buf = Buffer.allocUnsafe(256 * 1024);
    let size = 0;
    for (let n: number; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) {
      size += n;
      if (size > s.size) throw new Error('백업 중 파일 크기가 증가했습니다');
      hash.update(buf.subarray(0, n));
      if (out !== undefined) for (let p = 0; p < n;) p += writeSync(out, buf, p, n - p);
    }
    const end = fstatSync(fd);
    if (size !== s.size || end.size !== s.size || end.mtimeMs !== s.mtimeMs || end.ctimeMs !== s.ctimeMs) throw new Error('백업 중 파일이 바뀌었습니다');
    if (out !== undefined) fsyncSync(out);
    return { size, sha256: hash.digest('hex'), executable };
  } finally {
    if (out !== undefined) closeSync(out);
    closeSync(fd);
  }
}

function tree(source: string, dest?: string): Entry[] {
  const entries: Entry[] = [];
  const walk = (sub: string): void => {
    const from = join(source, sub);
    requireDir(from);
    if (dest) mkdirSync(join(dest, sub), { mode: 0o700 });
    for (const name of readdirSync(from).sort()) {
      const item = join(sub, name), path = join(source, item), s = lstatSync(path);
      if (entries.length >= MAX_ENTRIES) throw new Error('백업 파일 수 한도를 초과했습니다');
      if (s.isDirectory()) { entries.push([item, null]); walk(item); }
      else entries.push([item, measureFile(path, dest ? join(dest, item) : undefined)]);
    }
    if (dest) syncDirectory(join(dest, sub));
  };
  walk('');
  return entries;
}

function checkDatabase(data: string, scratch: string): void {
  const db = join(data, 'aoz.db');
  if (!stat(db)) {
    if (['-wal', '-shm', '-journal'].some((suffix) => stat(db + suffix))) throw new Error('데이터베이스 본체 없이 SQLite 보조 파일만 있습니다');
    return;
  }
  // SQLite may create or rewrite SHM even in read-only mode. Give it a scratch copy,
  // including the saved WAL if any; never open the original or the published backup.
  const tmp = mkdtempSync(join(scratch, '.sqlite-'));
  try {
    const copied = join(tmp, 'aoz.db');
    for (const suffix of ['', '-wal', '-journal']) if (stat(db + suffix)) measureFile(db + suffix, copied + suffix);
    const sql = new DatabaseSync(copied, { readOnly: true });
    try {
      sql.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
      const rows = sql.prepare('PRAGMA integrity_check(1)').all();
      if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('데이터베이스 무결성 확인에 실패했습니다');
      const exists = sql.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
      for (const table of ['runs', 'tasks']) if (exists.get(table) && sql.prepare(`SELECT 1 FROM ${table} WHERE status='running' LIMIT 1`).get())
        throw new Error('백업할 데이터에 아직 진행 중인 대화·작업이 있습니다');
    } finally { sql.close(); }
  } finally { removeTree(tmp); }
}

/** Snapshot actual stopped data + optional old service definition. The backup is published only after verification and fsync. */
export function snapshotData(snapshotPath: string, dataPath: string, serviceFile?: string): void {
  const snapshot = canonicalLeaf(snapshotPath), data = canonicalLeaf(dataPath), parent = dirname(snapshot);
  requireDir(parent, true);
  if (contains(data, snapshot) || contains(snapshot, data) || stat(snapshot)) throw new Error('백업은 데이터와 분리된 새 경로여야 합니다');
  assertStoppedData(data);
  const temp = mkdtempSync(join(parent, '.snapshot-'));
  try {
    const copied = join(temp, 'data');
    const entries = tree(data, copied);
    const service = serviceFile === undefined ? null : measureFile(resolve(serviceFile), join(temp, SERVICE));
    const manifest: Manifest = { format: 1, entries, service };
    if (Buffer.byteLength(JSON.stringify(manifest)) > MAX_MANIFEST) throw new Error('백업 목록 크기 한도를 초과했습니다');
    durable(join(temp, MANIFEST), manifest);
    checkDatabase(copied, temp);
    assertStoppedData(data);
    verified(canonicalLeaf(temp));
    rename(temp, snapshot);
    syncDirectory(parent);
  } finally { removeTree(temp); }
}

function verified(snapshot: string): Manifest {
  requireDir(snapshot, true);
  const servicePath = join(snapshot, SERVICE), service = stat(servicePath) ? measureFile(servicePath) : null;
  const names = readdirSync(snapshot).sort().join('\n');
  if (names !== (service ? 'data\nservice-config\nsnapshot.json' : 'data\nsnapshot.json')) throw new Error('백업에 예상하지 않은 파일이 있습니다');
  const actual: Manifest = { format: 1, entries: tree(join(snapshot, 'data')), service };
  if (bounded(join(snapshot, MANIFEST), MAX_MANIFEST).toString('utf8') !== JSON.stringify(actual)) throw new Error('백업 파일의 목록 또는 해시가 일치하지 않습니다');
  return actual;
}

/** Restore while the caller holds the data lease. Keep the verified snapshot and replay after an interrupted rename. */
export function restoreData(snapshotPath: string, dataPath: string): void {
  const snapshot = canonicalLeaf(snapshotPath), data = canonicalLeaf(dataPath), parent = dirname(data);
  requireDir(parent);
  if (contains(data, snapshot) || contains(snapshot, data)) throw new Error('백업과 복원 대상은 분리되어야 합니다');
  const expected = verified(snapshot).entries;
  const id = createHash('sha256').update(JSON.stringify([snapshot, data])).digest('hex').slice(0, 32);
  const stage = join(parent, `.restore-stage-${id}`), removed = join(parent, `.restore-old-${id}`);
  const current = stat(data), displaced = stat(removed);
  if (current) requireDir(data);
  if (displaced) requireDir(removed);
  const matches = (actual: Entry[]): boolean => JSON.stringify(actual) === JSON.stringify(expected);
  // If we crashed after installing the verified directory but before deleting the old one,
  // do not move the finished directory out of place a second time.
  if (current && displaced) {
    if (!matches(tree(data))) throw new Error('중단된 복원 대상이 검증한 백업과 다릅니다. 자동으로 덮어쓰지 않습니다');
    removeTree(removed);
    removeTree(stage);
    syncDirectory(parent);
    return;
  }
  removeTree(stage);
  if (!matches(tree(join(snapshot, 'data'), stage)) || !matches(tree(stage))) throw new Error('복원용 사본이 검증한 백업과 다릅니다');
  if (current) { rename(data, removed); syncDirectory(parent); }
  rename(stage, data);
  syncDirectory(parent);
  removeTree(removed);
  syncDirectory(parent);
}
