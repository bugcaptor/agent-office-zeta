import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Artifacts } from '../src/server/artifacts.ts';
import { restoreData, snapshotData } from '../src/update/backup.ts';
import { root } from './fixture.ts';
import { png } from './fixture-artifact.ts';

// 업데이트 백업은 시안을 복사하지 않고 제자리에 두며, 되돌릴 때 기록과 함께 맞춘다.

const windows = process.platform === 'win32', pid = 'prj_0123456789ab';
const shelvesOf = (at: string) => readdirSync(at).filter((n) => n.startsWith('aoz-artifacts-')).sort();
/** 폴더의 모든 파일과 내용 */
const all = (dir: string): Record<string, string> => Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).filter((n) => lstatSync(join(dir, n)).isFile()).sort().map((n) => [n, readFileSync(join(dir, n), 'base64')]));

/** 데몬이 꺼진 데이터 폴더. 데이터 폴더에 시안 셋, 외장 드라이브를 흉내 낸 폴더에 하나가 있다. */
async function place(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-backup-'))), data = join(home, 'data'), drive = join(home, 'drive'), backups = join(home, 'backups'), before = process.env.AOZ_HOME;
  for (const dir of [data, drive, backups]) mkdirSync(dir, { mode: 0o700 });
  process.env.AOZ_HOME = data;
  t.after(() => { if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before; rmSync(home, { recursive: true, force: true, maxRetries: 10 }); });
  const a = new Artifacts(), items: Awaited<ReturnType<typeof a.put>>[] = [];
  const add = async (n: number) => { const body = png(40 + n, 30, [n * 40, 90, 200]); items.push(await a.put(pid, `안 ${n}.png`, body.length, (async function* () { yield body; })())); };
  for (const n of [1, 2, 3]) await add(n);
  await a.pin(pid, items[0].key, true);
  await a.configure({ root: drive });
  await add(4);
  const db = new DatabaseSync(join(data, 'aoz.db')); db.exec("CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('전')"); db.close();
  mkdirSync(join(data, 'projects', pid, 'media'), { recursive: true, mode: 0o700 });
  writeFileSync(join(data, 'projects', pid, 'media', '사용자 첨부.png'), png(10, 10, [1, 2, 3]), { mode: 0o600 });
  const [shelf] = shelvesOf(data), snap = (name = 'one') => { const at = join(backups, name); snapshotData(at, data); return at; };
  const manifest = (at: string) => JSON.parse(readFileSync(join(at, 'snapshot.json'), 'utf8'));
  /** 모든 시안이 기록대로 열리는지 */
  const readable = async () => { const b = new Artifacts(), list = await b.list(pid); for (const i of list) { const { file } = await b.handle(pid, i.key); await file.close(); } return list.map((i) => i.key); };
  /** 시험 데몬이 데이터를 바꾼 것처럼 만든다. */
  const trial = () => {
    const db = new DatabaseSync(join(data, 'aoz.db')); db.exec("UPDATE notes SET body='후'"); db.close();
    writeFileSync(join(data, 'artifacts.json'), '{"새 형식":true}'); writeFileSync(join(data, 'new.json'), '{}');
  };
  return { home, data, drive, backups, items, shelf, snap, manifest, readable, trial };
}

test('백업은 기록으로 확인한 시안만 빼고 나머지는 이름이 비슷해도 모두 담으며, 되돌리면 기록과 시안이 맞는다', async (t) => {
  const p = await place(t), key = (n: number) => p.items[n].key;
  // 이름만 같은 사용자의 폴더, 저장소 안에 사용자가 넣은 파일, 기록에 없는 조각
  const mine = `aoz-artifacts-${'a'.repeat(24)}`;
  mkdirSync(join(p.data, mine), { mode: 0o700 });
  writeFileSync(join(p.data, mine, '.aoz-artifacts.json'), JSON.stringify({ id: 'a'.repeat(24) }), { mode: 0o600 });
  for (const file of [join(mine, key(0)), join(p.shelf, '메모.txt'), join(p.shelf, 'b'.repeat(32))]) writeFileSync(join(p.data, file), 'mine', { mode: 0o600 });
  const before = all(p.data), outside = all(p.drive), node = statSync(join(p.data, p.shelf, key(0))).ino, at = p.snap();

  const saved = all(join(at, 'data')), left = [0, 1, 2].map((n) => join(p.shelf, key(n))).sort();
  assert.deepEqual(Object.keys(before).filter((n) => !(n in saved)).sort(), left);
  for (const [n, body] of Object.entries(saved)) assert.equal(body, before[n], n);
  assert.equal(p.manifest(at).format, 2);
  assert.deepEqual(p.manifest(at).kept.map((k: string[]) => join(k[0], k[1])), left);
  assert.deepEqual([all(p.data), all(p.drive)], [before, outside], '백업은 원본을 바꾸지 않는다');

  p.trial();
  assert.equal(restoreData(at, p.data), 0);
  assert.deepEqual([all(p.data), all(p.drive)], [before, outside]);
  assert.equal(statSync(join(p.data, p.shelf, key(0))).ino, node, '복사하지 않고 옮긴다');
  assert.deepEqual((await p.readable()).sort(), p.items.map((i) => i.key).sort());
  assert.deepEqual(readdirSync(p.home).sort(), ['backups', 'data', 'drive']);

  // 백업한 뒤 밖에서 지운 시안은 몇 개인지 알리고 나머지를 되돌린다. 데몬은 만료로 답한다.
  rmSync(join(p.data, p.shelf, key(1)));
  assert.equal(restoreData(at, p.data), 1);
  const b = new Artifacts();
  await b.sweep();
  assert.deepEqual((await b.list(pid)).map((i) => i.key), [key(3), key(2), key(0)]);
});

test('확인하지 못한 저장소는 전처럼 통째로 백업하고, 링크는 거절하며, 예전 형식의 백업도 되돌린다', async (t) => {
  const p = await place(t), dir = join(p.data, p.shelf), marker = join(dir, '.aoz-artifacts.json'), record = join(p.data, 'artifacts.json'), file = join(dir, p.items[1].key);
  const whole = (name: string) => { const at = p.snap(name); assert.equal(p.manifest(at).format, 1, name); assert.deepEqual(all(join(at, 'data')), all(p.data), name); return at; };
  const mark = readFileSync(marker), text = readFileSync(record, 'utf8');
  writeFileSync(marker, JSON.stringify({ id: 'c'.repeat(24) })); whole('marker');
  rmSync(marker); whole('bare');
  writeFileSync(marker, mark, { mode: 0o600 });
  for (const bad of ['{', text.replace(p.items[0].key, '../../x')]) { writeFileSync(record, bad); whole(`record${bad.length}`); }
  rmSync(record); const old = whole('none');
  writeFileSync(record, text, { mode: 0o600 });
  // 크기가 기록과 다르면 그 파일만 복사한다.
  const body = readFileSync(file);
  writeFileSync(file, 'changed');
  const part = p.snap('part');
  assert.equal(p.manifest(part).kept.length, 2);
  assert.equal(readFileSync(join(part, 'data', p.shelf, p.items[1].key), 'utf8'), 'changed');
  writeFileSync(file, body);

  // 시안까지 담긴 예전 형식은 지금 있는 시안과 상관없이 담긴 그대로 돌아온다.
  const full = all(join(old, 'data'));
  for (const i of p.items.slice(0, 3)) rmSync(join(dir, i.key));
  assert.equal(restoreData(old, p.data), 0);
  assert.deepEqual(all(p.data), full);
  writeFileSync(record, text, { mode: 0o600 });
  assert.equal((await p.readable()).length, 4);

  if (windows) return;
  const refused = (why: string, pattern = /링크|안전한 디렉터리/) => { assert.throws(() => p.snap('no'), pattern, why); assert.ok(!existsSync(join(p.backups, 'no'))); assert.deepEqual(readdirSync(p.backups).filter((n) => n.startsWith('.')), []); };
  linkSync(file, join(p.home, 'twice')); refused('하드 링크'); rmSync(join(p.home, 'twice'));
  renameSync(file, join(p.home, 'real.png')); symlinkSync(join(p.home, 'real.png'), file); refused('파일 링크'); rmSync(file); renameSync(join(p.home, 'real.png'), file);
  renameSync(dir, join(p.home, 'moved')); symlinkSync(join(p.home, 'moved'), dir); refused('폴더 링크'); rmSync(dir); renameSync(join(p.home, 'moved'), dir);
  chmodSync(file, 0o666); refused('다른 계정이 쓸 수 있는 파일'); chmodSync(file, 0o600);
  chmodSync(dir, 0o777); refused('다른 계정이 쓸 수 있는 폴더'); chmodSync(dir, 0o700);
  p.snap('yes');
});

test('손댄 백업 목록으로는 아무것도 옮기거나 지우지 않는다', async (t) => {
  const p = await place(t), at = p.snap(), file = join(at, 'snapshot.json'), good = p.manifest(at), before = all(p.data), [first, ...rest] = good.kept;
  const external = shelvesOf(p.drive)[0];
  for (const kept of [[], [...good.kept, first], [['../drive', first[1], first[2]], ...rest], [[first[0], '../../aoz.db', 1], ...rest], [[external, p.items[3].key, p.items[3].size], ...rest], [[first[0], first[1], first[2] + 1], ...rest]]) {
    writeFileSync(file, JSON.stringify({ ...good, kept }));
    assert.throws(() => restoreData(at, p.data), /백업/, JSON.stringify(kept));
    assert.deepEqual(all(p.data), before);
  }
  // 목록에서 빠진 시안은 백업만 보고는 알 수 없지만, 기록에 있으므로 바꾼 데이터와 함께 지우지 않는다.
  writeFileSync(file, JSON.stringify({ ...good, kept: rest }));
  assert.equal(restoreData(at, p.data), 0);
  assert.deepEqual(all(p.data), before);
  writeFileSync(file, JSON.stringify(good));
  assert.equal(restoreData(at, p.data), 0);
  assert.deepEqual(all(p.data), before);
});

test('되돌리는 도중 어느 순간에 꺼져도 다시 실행하면 시안과 기록이 모두 돌아온다', { timeout: 120_000 }, async (t) => {
  const p = await place(t), script = join(p.home, 'crash.mjs');
  // n번째 이름 바꾸기나 지우기의 바로 앞이나 뒤에서 죽는다.
  writeFileSync(script, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [backup, snapshot, data, at, when] = process.argv.slice(2);
let n = 0;
for (const name of ['renameSync', 'rmSync']) { const real = fs[name]; fs[name] = (...a) => { const hit = ++n === Number(at); if (hit && when === 'before') process.kill(process.pid, 'SIGKILL'); const v = real(...a); if (hit) process.kill(process.pid, 'SIGKILL'); return v; }; }
syncBuiltinESMExports();
(await import(backup)).restoreData(snapshot, data);
`);
  const at = p.snap(), before = all(p.data), outside = all(p.drive), pristine = join(p.home, 'pristine');
  p.trial();
  cpSync(p.data, pristine, { recursive: true, preserveTimestamps: true });
  let crashes = 0;
  for (const when of ['before', 'after']) for (let n = 1; ; n++) {
    const run = spawnSync(process.execPath, [script, pathToFileURL(join(root, 'src/update/backup.ts')).href, at, p.data, String(n), when], { encoding: 'utf8' });
    if (run.status !== 0) {
      assert.ok(run.signal === 'SIGKILL' || windows, run.stderr);
      crashes++;
      assert.equal(restoreData(at, p.data), 0, `${when} ${n}`);
    }
    assert.deepEqual([all(p.data), all(p.drive)], [before, outside], `${when} ${n}`);
    assert.deepEqual(readdirSync(p.home).filter((x) => x.startsWith('.')), [], `${when} ${n}`);
    if (run.status === 0) break;
    rmSync(p.data, { recursive: true }); cpSync(pristine, p.data, { recursive: true, preserveTimestamps: true });
  }
  assert.ok(crashes >= 12, `${crashes}번`);
  assert.equal((await p.readable()).length, 4);
});
