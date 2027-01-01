import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, writeSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { folderName, MARKER, parseRecord, RECORD, type State } from '../artifact-record.ts';
import { mediaKey } from '../../web/media-source.js';
import { owned, removeTree, rename } from './platform.ts';
import { bounded, durable, syncDirectory } from './release.ts';

const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const LOCK = 'daemon.json';
const SERVICE = 'service-config';
const MANIFEST = 'snapshot.json';
interface FileHash { size: number; sha256: string; executable: boolean }
type Entry = [path: string, info: FileHash | null];
/** An artifact the store has recorded: left in place, not copied. Two fields, so that the list reads the same on Windows. */
type Kept = [folder: string, key: string, size: number];
/** Format 2 has files that are not in it. An older program must refuse it, because restoring it the old way would delete them. */
type Manifest = { format: 1; entries: Entry[]; service: FileHash | null } | { format: 2; entries: Entry[]; service: FileHash | null; kept: Kept[] };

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

/** The record of the artifact store, if it is one. Without it nothing counts as an artifact. */
function artifactRecord(data: string): State | null {
  const file = join(data, RECORD);
  if (!stat(file)?.isFile()) return null;
  try { return parseRecord(bounded(file, MAX_MANIFEST).toString('utf8')); } catch { return null; }
}

/** Artifacts that a snapshot may leave out: recorded in artifacts.json, and lying as recorded in a folder under the data that
 * carries the store's own mark. A folder's name proves nothing. Anything else goes through the ordinary copy and its checks. */
function artifactsIn(data: string): Kept[] {
  const record = artifactRecord(data), kept: Kept[] = [], home = lstatSync(data);
  for (const shelf of record?.shelves ?? []) {
    const folder = folderName(shelf.id), dir = join(data, folder), s = stat(dir), mark = stat(join(dir, MARKER));
    // Another volume mounted there could not be moved along with the data.
    if (shelf.root || !s?.isDirectory() || !safeStat(s) || s.dev !== home.dev || !mark?.isFile() || !safeStat(mark) || mark.nlink !== 1) continue;
    try { if (JSON.parse(bounded(join(dir, MARKER), 4096).toString('utf8')).id !== shelf.id) continue; } catch { continue; }
    for (const i of record!.items) if (i.store === shelf.id) {
      const f = stat(join(dir, i.key));
      if (f?.isFile() && safeStat(f) && f.nlink === 1 && f.size === i.size && f.dev === home.dev) kept.push([folder, i.key, i.size]);
    }
  }
  if (kept.length > MAX_ENTRIES) throw new Error('백업 파일 수 한도를 초과했습니다');
  return kept.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
}
/** What the record in a format 2 snapshot expects but the snapshot does not hold. The list in the manifest is part of this, so a
 * file that the list lacks still does not go down with the replaced data. */
function leftOut(data: string): Kept[] {
  const record = artifactRecord(data), here = new Set(record?.shelves.filter((x) => !x.root && stat(join(data, folderName(x.id)))?.isDirectory()).map((x) => x.id));
  return (record?.items ?? []).filter((i) => here.has(i.store)).map((i): Kept => [folderName(i.store), i.key, i.size]).filter(([folder, key]) => !stat(join(data, folder, key)));
}
const paths = (kept: Kept[]): Set<string> => new Set(kept.map(([folder, key]) => join(folder, key)));

/** Put the artifacts of the replaced data back where the restored record expects them. Each is one rename on one volume, so an
 * interrupted run goes on where it stopped. Returns how many of the listed ones are in neither place. */
function bringBack(wanted: Kept[], kept: Kept[], from: string, data: string): number {
  let lost = 0;
  const dirs = new Set<string>(), listed = paths(kept);
  for (const [folder, key] of wanted) {
    const to = join(data, folder, key), old = join(from, folder, key);
    if (stat(to)) continue;
    const dir = stat(join(from, folder)), f = dir?.isDirectory() ? stat(old) : null;
    if (!f?.isFile()) { if (listed.has(join(folder, key))) lost++; continue; }
    requireDir(join(data, folder));
    rename(old, to);
    dirs.add(join(data, folder));
  }
  for (const dir of dirs) syncDirectory(dir);
  return lost;
}

function tree(source: string, dest?: string, skip?: Set<string>): Entry[] {
  const entries: Entry[] = [];
  const walk = (sub: string): void => {
    const from = join(source, sub);
    requireDir(from);
    if (dest) mkdirSync(join(dest, sub), { mode: 0o700 });
    for (const name of readdirSync(from).sort()) {
      const item = join(sub, name), path = join(source, item);
      if (skip?.has(item)) continue;
      const s = lstatSync(path);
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
    const kept = artifactsIn(data), entries = tree(data, copied, paths(kept));
    const service = serviceFile === undefined ? null : measureFile(resolve(serviceFile), join(temp, SERVICE));
    const manifest: Manifest = kept.length ? { format: 2, entries, service, kept } : { format: 1, entries, service };
    if (Buffer.byteLength(JSON.stringify(manifest)) > MAX_MANIFEST) throw new Error('백업 목록 크기 한도를 초과했습니다');
    durable(join(temp, MANIFEST), manifest);
    checkDatabase(copied, temp);
    assertStoppedData(data);
    verified(canonicalLeaf(temp));
    rename(temp, snapshot);
    syncDirectory(parent);
  } finally { removeTree(temp); }
}

/** The list of files that were left in place. It decides what moves, so it must agree with the record saved next to it. */
function keptIn(manifest: string, data: string): Kept[] | null {
  let m: { format?: unknown; kept?: Kept[] };
  try { m = JSON.parse(manifest); } catch { return null; }
  if (m?.format !== 2) return null;
  const record = artifactRecord(data), sizes = new Map(record?.items.map((i) => [`${folderName(i.store)}/${i.key}`, i.size]));
  const ours = new Set(record?.shelves.filter((x) => !x.root).map((x) => folderName(x.id)));
  if (!Array.isArray(m.kept) || !m.kept.length || new Set(m.kept.map(String)).size !== m.kept.length || !m.kept.every((k) => Array.isArray(k) && k.length === 3 && ours.has(k[0]) && mediaKey.test(k[1]) && sizes.get(`${k[0]}/${k[1]}`) === k[2] && !stat(join(data, k[0], k[1]))))
    throw new Error('백업에 넣지 않은 시안의 목록이 기록과 맞지 않습니다');
  return m.kept;
}

function verified(snapshot: string): Manifest {
  requireDir(snapshot, true);
  const servicePath = join(snapshot, SERVICE), service = stat(servicePath) ? measureFile(servicePath) : null;
  const names = readdirSync(snapshot).sort().join('\n');
  if (names !== (service ? 'data\nservice-config\nsnapshot.json' : 'data\nsnapshot.json')) throw new Error('백업에 예상하지 않은 파일이 있습니다');
  const text = bounded(join(snapshot, MANIFEST), MAX_MANIFEST).toString('utf8'), entries = tree(join(snapshot, 'data')), kept = keptIn(text, join(snapshot, 'data'));
  const actual: Manifest = kept ? { format: 2, entries, service, kept } : { format: 1, entries, service };
  if (text !== JSON.stringify(actual)) throw new Error('백업 파일의 목록 또는 해시가 일치하지 않습니다');
  return actual;
}

/** Restore while the caller holds the data lease. Keep the verified snapshot and replay after an interrupted rename.
 * Artifacts that the snapshot left in place move from the replaced data into the restored one; the old tree is deleted only
 * after that. Returns how many of them had disappeared since the snapshot. */
export function restoreData(snapshotPath: string, dataPath: string): number {
  const snapshot = canonicalLeaf(snapshotPath), data = canonicalLeaf(dataPath), parent = dirname(data);
  requireDir(parent);
  if (contains(data, snapshot) || contains(snapshot, data)) throw new Error('백업과 복원 대상은 분리되어야 합니다');
  const manifest = verified(snapshot), expected = manifest.entries, kept = manifest.format === 2 ? manifest.kept : [], wanted = kept.length ? leftOut(join(snapshot, 'data')) : [], skip = paths(wanted);
  const id = createHash('sha256').update(JSON.stringify([snapshot, data])).digest('hex').slice(0, 32);
  const stage = join(parent, `.restore-stage-${id}`), removed = join(parent, `.restore-old-${id}`);
  const current = stat(data), displaced = stat(removed);
  if (current) requireDir(data);
  if (displaced) requireDir(removed);
  const matches = (actual: Entry[]): boolean => JSON.stringify(actual) === JSON.stringify(expected);
  // If we crashed after installing the verified directory but before deleting the old one,
  // do not move the finished directory out of place a second time.
  if (current && displaced) {
    if (!matches(tree(data, undefined, skip))) throw new Error('중단된 복원 대상이 검증한 백업과 다릅니다. 자동으로 덮어쓰지 않습니다');
    const lost = bringBack(wanted, kept, removed, data);
    removeTree(removed);
    removeTree(stage);
    syncDirectory(parent);
    return lost;
  }
  removeTree(stage);
  if (!matches(tree(join(snapshot, 'data'), stage)) || !matches(tree(stage))) throw new Error('복원용 사본이 검증한 백업과 다릅니다');
  if (current) { rename(data, removed); syncDirectory(parent); }
  rename(stage, data);
  syncDirectory(parent);
  const lost = bringBack(wanted, kept, removed, data);
  removeTree(removed);
  syncDirectory(parent);
  return lost;
}
