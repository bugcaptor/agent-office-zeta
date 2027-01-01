import assert from 'node:assert/strict';
import { createServer, get as request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FileHandle } from 'node:fs/promises';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { text } from 'node:stream/consumers';
import { Artifacts } from '../src/server/artifacts.ts';
import { ArtifactMedia } from '../src/server/chat-media.ts';
import { eventually, fixture } from './fixture.ts';

const DAY = 86_400_000, windows = process.platform === 'win32';
const pid = 'prj_0123456789ab', other = 'prj_ba9876543210';
const png = (size: number, fill = 1): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size - 8, fill)]);
async function* parts(data: Buffer, step = 1000): AsyncGenerator<Uint8Array> { for (let i = 0; i < data.length; i += step) yield data.subarray(i, i + step); }
const fails = (status: number) => (e: any) => { assert.equal(e.status, status, String(e)); return true; };

/** 시험마다 새 데이터 폴더와 외장 드라이브를 흉내 낸 폴더를 쓴다. */
function place(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-artifacts-'))), data = join(home, 'data'), drive = join(home, 'drive'), before = process.env.AOZ_HOME;
  mkdirSync(data); mkdirSync(drive);
  process.env.AOZ_HOME = data;
  t.after(() => {
    if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before;
    rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const shelves = (at: string) => readdirSync(at).filter((n) => n.startsWith('aoz-artifacts-')).map((n) => join(at, n));
  /** 저장소가 둔 파일. 표시 파일은 뺀다. */
  const files = (at: string) => shelves(at).flatMap((d) => readdirSync(d).filter((n) => !n.startsWith('.')));
  return { home, data, drive, shelves, files };
}
const add = (a: Artifacts, size = 1000, name = '시안.png', project = pid) => a.put(project, name, size, parts(png(size)));
const keys = async (a: Artifacts, project = pid) => (await a.list(project)).map((x) => x.key);

test('올린 시안은 계약한 모양으로 나오고, 재시작 뒤에도 프로젝트 안에서만 읽힌다', async (t) => {
  const p = place(t), a = new Artifacts(), from = Date.now();
  assert.deepEqual(a.settings(), { root: '', maxBytes: 20_000_000_000, fileMaxBytes: 500_000_000, days: 30, usedBytes: 0 });
  assert.deepEqual(readdirSync(p.data), [], '쓰기 전에는 아무것도 만들지 않는다');
  const item = await a.put(pid, '/Users/someone/비밀 폴더/첫 시안 (1).png', 9000, parts(png(9000)));
  assert.match(item.key, /^[0-9a-f]{32}$/);
  assert.ok(item.createdAt >= from && item.createdAt <= Date.now());
  assert.deepEqual(item, { key: item.key, name: '첫 시안 (1).png', mime: 'image/png', size: 9000, createdAt: item.createdAt, expiresAt: item.createdAt + 30 * DAY, pinned: false,
    url: `/api/projects/${pid}/artifacts/${item.key}/${encodeURIComponent('첫 시안 (1).png')}` });
  const again = new Artifacts();
  assert.deepEqual(await again.list(pid), [item]);
  assert.equal(again.settings().usedBytes, 9000);
  const { item: same, stream } = await again.open(pid, item.key), got: Buffer[] = [];
  for await (const c of stream) got.push(c as Buffer);
  assert.deepEqual(same, item);
  assert.ok(Buffer.concat(got).equals(png(9000)));
  assert.deepEqual(await again.list(other), []);
  await assert.rejects(again.open(other, item.key), fails(404));
  await assert.rejects(again.pin(other, item.key, true), fails(404));
  if (!windows) { assert.equal(statSync(p.shelves(p.data)[0]).mode & 0o777, 0o700); assert.equal(statSync(join(p.shelves(p.data)[0], item.key)).mode & 0o777, 0o600); }
});

test('길이, 형식, 내용이 맞지 않거나 끊긴 전송은 아무것도 남기지 않는다', async (t) => {
  const p = place(t), a = new Artifacts(), ok = await add(a), data = png(5000);
  const cases: [number, string, number, AsyncIterable<Uint8Array>][] = [
    [400, 'a.png', 6000, parts(data)], [400, 'a.png', 4000, parts(data)], [400, 'a.png', 0, parts(data)], [400, 'a.png', 1.5, parts(data)],
    [415, 'a.html', 5000, parts(data)], [415, 'a.jpg', 5000, parts(data)], [415, 'a.svg', 5000, parts(data)], [415, `${'가'.repeat(70)}.png`, 5000, parts(data)], [415, '', 5000, parts(data)],
    [413, 'a.png', 500_000_001, parts(data)],
  ];
  for (const [status, name, size, source] of cases) await assert.rejects(a.put(pid, name, size, source), fails(status), `${name} ${size}`);
  await assert.rejects(a.put('../../etc', 'a.png', 5000, parts(data)), fails(404));
  await assert.rejects(a.put(pid, 'a.png', 5000, (async function* () { yield data.subarray(0, 3000); throw new Error('기기와 연결이 끊겼습니다'); })()), /연결이 끊겼습니다/);
  // 내용이 틀린 큰 파일은 끝까지 받지 않는다.
  let sent = 0;
  await assert.rejects(a.put(pid, 'a.png', 100_000_000, (async function* () { for (; sent < 100; sent++) yield Buffer.alloc(1_000_000); })()), fails(415));
  assert.ok(sent < 5, `${sent}MB`);
  assert.deepEqual(p.files(p.data), [ok.key]);
  assert.equal(a.busy, false);
  // 한 바이트씩 와도 시그니처를 확인한다.
  const svg = Buffer.from('<?xml version="1.0"?>\n<!-- 시안 --><svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal((await a.put(pid, 'a.svg', svg.length, parts(svg, 1))).mime, 'image/svg+xml');
});

test('용량이 차면 오래된 미고정 시안부터 비우고, 고정한 시안은 남기되 한도에 센다', async (t) => {
  const p = place(t), a = new Artifacts();
  await a.configure({ maxBytes: 3000, fileMaxBytes: 3000 });
  const [one, two, three] = [await add(a), await add(a, 1000, 'b.png', other), await add(a)];
  const pinned = await a.pin(pid, one.key, true);
  assert.deepEqual([pinned.pinned, pinned.expiresAt], [true, null]);
  // 실패한 전송은 먼저 올린 시안을 밀어내지 않는다.
  await assert.rejects(a.put(pid, 'x.png', 2000, parts(png(1500))), fails(400));
  assert.deepEqual([await keys(a), await keys(a, other)], [[three.key, one.key], [two.key]]);
  const four = await add(a);
  assert.deepEqual([await keys(a), await keys(a, other)], [[four.key, three.key, one.key], []]);
  await assert.rejects(a.open(other, two.key), fails(410));
  await assert.rejects(new Artifacts().open(other, two.key), fails(410));
  await assert.rejects(a.open(pid, two.key), fails(404), '다른 프로젝트에는 있었다는 것도 알리지 않는다');
  // 고정한 것을 빼고도 들어갈 수 없으면 하나도 지우지 않는다.
  await assert.rejects(add(a, 2001), fails(507));
  assert.equal(a.settings().usedBytes, 3000);
  // 한도를 줄이면 바로 맞춘다. 고정한 시안만으로 넘으면 그대로 두고 새로 받지 않는다.
  assert.equal((await a.configure({ maxBytes: 500, fileMaxBytes: 500 })).usedBytes, 1000);
  assert.deepEqual(await keys(a), [one.key]);
  await assert.rejects(add(a, 100), fails(507));
  assert.deepEqual(p.files(p.data), [one.key]);
});

test('보존 기간이 지나면 만료로 답하고 지우며, 고정을 풀면 그때부터 다시 센다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const p = place(t), a = new Artifacts(), old = await add(a), kept = await add(a);
  await a.pin(pid, kept.key, true);
  t.mock.timers.tick(30 * DAY - 1);
  assert.equal((await keys(a)).length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(await keys(a), [kept.key], '지우기 전에도 보이지 않는다');
  await assert.rejects(a.open(pid, old.key), fails(410));
  await assert.rejects(a.pin(pid, old.key, true), fails(410));
  assert.equal(p.files(p.data).length, 2);
  await a.sweep();
  assert.deepEqual(p.files(p.data), [kept.key]);
  await assert.rejects(a.open(pid, old.key), fails(410));
  const loose = await a.pin(pid, kept.key, false);
  assert.equal(loose.expiresAt, Date.now() + 30 * DAY);
  assert.equal(loose.createdAt, kept.createdAt);
  assert.equal((await a.configure({ days: 10 })).days, 10);
  assert.equal((await a.list(pid))[0].expiresAt, Date.now() + 10 * DAY);
});

test('동시에 올려도 한도를 넘지 않고, 받는 중인 파일은 정리에 휩쓸리지 않는다', async (t) => {
  const p = place(t), a = new Artifacts();
  await a.configure({ maxBytes: 5000, fileMaxBytes: 3000 });
  const all = await Promise.allSettled(Array.from({ length: 12 }, () => add(a)));
  assert.ok(all.filter((r) => r.status === 'fulfilled').length >= 5);
  for (const r of all) if (r.status === 'rejected') fails(507)(r.reason);
  assert.equal(a.settings().usedBytes, 5000);
  assert.deepEqual(p.files(p.data).sort(), (await keys(a)).sort());

  let go!: () => void;
  const gate = new Promise<void>((ok) => { go = ok; }), data = png(3000);
  const slow = a.put(pid, 'slow.png', 3000, (async function* () { yield data.subarray(0, 1500); await gate; yield data.subarray(1500); })());
  await eventually(() => p.files(p.data).some((n) => n.endsWith('.part')), '받는 중');
  assert.ok(a.busy);
  await assert.rejects(add(a, 2001), fails(507), '받는 중인 크기도 자리를 잡는다');
  await a.sweep();
  go();
  const done = await slow;
  assert.equal((await keys(a))[0], done.key);
  assert.equal(a.settings().usedBytes, 5000);
});

test('보내던 쪽이 말없이 멈추면 실패로 끝내고 조각과 잡아 둔 자리를 돌려준다', { timeout: 20_000 }, async (t) => {
  const p = place(t), a = new Artifacts(150);
  await a.configure({ maxBytes: 3000, fileMaxBytes: 3000 });
  const old = await add(a), data = png(2000), never = new Promise<never>(() => {});
  let closed = 0;
  const silent = (first: boolean): AsyncIterable<Uint8Array> => ({ [Symbol.asyncIterator]: () => {
    let sent = !first;
    return { next: () => sent ? never : (sent = true, Promise.resolve({ done: false, value: data.subarray(0, 1000) })), return: () => { closed++; return never; } };
  } });
  // 만들기 함수는 멈춘 채로는 닫으라는 말에도 답하지 않는다. 그래도 기다리지 않는다.
  const stuck = async function* () { yield data.subarray(0, 1000); await never; };
  for (const source of [silent(false), silent(true), stuck()]) {
    await assert.rejects(a.put(pid, 'a.png', 2000, source), fails(504));
    assert.equal(a.busy, false, '업데이트를 막지 않는다');
    assert.deepEqual(p.files(p.data), [old.key]);
  }
  assert.equal(closed, 2);
  // 느려도 이어서 오면 끊지 않는다.
  const slow = await a.put(pid, 'b.png', 2000, (async function* () { for (let i = 0; i < 2000; i += 500) { await new Promise((ok) => setTimeout(ok, 60)); yield data.subarray(i, i + 500); } })());
  assert.deepEqual(await keys(a), [slow.key, old.key], '돌려받은 자리에 다시 올린다');
});

test('자리를 비우며 올리다 실패하면 먼저 올린 시안을 잃지 않는다', { skip: (windows || process.getuid?.() === 0) && '폴더의 쓰기 권한으로 실패를 만든다' }, async (t) => {
  const p = place(t), a = new Artifacts(), tmp = join(p.data, 'artifacts.json.tmp');
  await a.configure({ maxBytes: 2000, fileMaxBytes: 2000 });
  const old = [await add(a), await add(a, 1000, 'b.png', other)], [dir] = p.shelves(p.data), record = readFileSync(join(p.data, 'artifacts.json'), 'utf8');
  const kept = async (b: Artifacts) => {
    assert.deepEqual([await keys(b), await keys(b, other)], [[old[0].key], [old[1].key]]);
    for (const [project, item] of [[pid, old[0]], [other, old[1]]] as const) assert.equal((await text((await b.open(project, item.key)).stream)).length > 0, true);
    assert.equal(readFileSync(join(p.data, 'artifacts.json'), 'utf8'), record);
  };
  // 기록을 적지 못한다.
  mkdirSync(tmp);
  await assert.rejects(add(a, 2000), fails(503));
  await kept(a); await kept(new Artifacts());
  assert.deepEqual(p.files(p.data).sort(), old.map((x) => x.key).sort(), '새 파일은 남지 않는다');
  rmSync(tmp, { recursive: true });
  // 받은 파일의 이름을 바꾸지 못한다.
  const data = png(2000);
  await assert.rejects(a.put(pid, 'c.png', 2000, (async function* () { yield data.subarray(0, 1000); chmodSync(dir, 0o500); yield data.subarray(1000); })()), fails(503));
  await kept(a);
  chmodSync(dir, 0o700);
  await a.sweep();
  assert.deepEqual(p.files(p.data).sort(), old.map((x) => x.key).sort(), '남은 조각은 다음 정리 때 치운다');

  // 기록에서 뺀 뒤 지우지 못한 파일은 그 위치를 잊지 않고 다시 지운다.
  await a.configure({ root: p.drive });
  chmodSync(dir, 0o500);
  const next = await add(a, 2000);
  await assert.rejects(a.open(other, old[1].key), fails(410));
  await a.sweep();
  assert.equal(p.files(p.data).length, 2);
  chmodSync(dir, 0o700);
  await new Artifacts().sweep();
  assert.deepEqual([p.shelves(p.data), p.files(p.drive)], [[], [next.key]]);
});

test('프로젝트를 지우면 시안과 받던 전송을 함께 버린다', async (t) => {
  const p = place(t), a = new Artifacts(), left = await add(a, 1000, 'a.png', other), live = new Set([pid, other]), seen: string[] = [];
  a.watch((id) => live.has(id), (id) => seen.push(id));
  await add(a);
  let go!: () => void;
  const gate = new Promise<void>((ok) => { go = ok; }), data = png(2000);
  const slow = a.put(pid, 'a.png', 2000, (async function* () { yield data.subarray(0, 1000); await gate; yield data.subarray(1000); })());
  await eventually(() => p.files(p.data).some((n) => n.endsWith('.part')), '받는 중');
  live.delete(pid);
  await a.forget(pid);
  go();
  await assert.rejects(slow, fails(404));
  assert.deepEqual(p.files(p.data), [left.key]);
  assert.deepEqual(seen, [pid, pid]);
  // 데몬이 꺼진 사이에 없어진 프로젝트의 시안은 정리할 때 지운다.
  const b = new Artifacts();
  b.watch(() => false, () => {});
  await b.sweep();
  assert.deepEqual(p.files(p.data), []);
});

test('저장 위치를 바꾸거나 드라이브가 빠져도 먼저 올린 시안과 정책이 이어진다', async (t) => {
  const p = place(t), a = new Artifacts(), first = await add(a), outside = join(p.drive, '사진.png');
  writeFileSync(outside, 'mine');
  for (const root of ['relative/path', join(p.home, 'nope'), outside, p.data, join(p.data, 'aoz-artifacts-x'), 7]) await assert.rejects(a.configure({ root }), fails(400), String(root));
  for (const bad of [{ maxBytes: 0 }, { maxBytes: '5' }, { days: 1.5 }, { days: 0 }, { maxBytes: 10, fileMaxBytes: 11 }]) await assert.rejects(a.configure(bad), fails(400), JSON.stringify(bad));
  assert.equal((await a.configure({ root: p.drive })).root, p.drive);
  const second = await add(a);
  assert.deepEqual([p.files(p.data), p.files(p.drive)], [[first.key], [second.key]]);
  assert.deepEqual(await keys(a), [second.key, first.key]);

  // 드라이브가 빠지고 같은 자리에 빈 폴더만 남는다.
  const gone = join(p.home, 'unplugged');
  renameSync(p.drive, gone); mkdirSync(p.drive);
  const b = new Artifacts();
  await b.sweep();
  assert.deepEqual(await keys(b), [second.key, first.key], '빠진 드라이브의 시안을 잊지 않는다');
  await assert.rejects(b.open(pid, second.key), fails(503));
  (await b.open(pid, first.key)).stream.destroy();
  await assert.rejects(add(b), (e: any) => fails(503)(e) && !e.message.includes(p.home));
  assert.deepEqual(readdirSync(p.drive), [], '빈 자리에 쓰지 않는다');
  assert.equal((await b.configure({ root: p.drive, days: 20 })).days, 20, '빠져 있어도 다른 설정은 바꾼다');
  assert.equal((await b.configure({ maxBytes: 1000, fileMaxBytes: 1000 })).usedBytes, 1000, '닿는 시안만 비운다');
  assert.deepEqual(await keys(b), [second.key]);
  await b.configure({ maxBytes: 9000 });

  // 다른 이름으로 다시 연결되면 그 폴더를 이어 쓴다.
  assert.equal((await b.configure({ root: gone })).root, gone);
  assert.equal(await text((await b.open(pid, second.key)).stream).then((s) => s.length > 0), true);
  await b.configure({ root: '' });
  const third = await add(b);
  assert.deepEqual([p.files(p.data), p.files(gone)], [[third.key], [second.key]]);
  // 비어 있는 옛 위치의 전용 폴더만 치운다.
  await b.forget(pid);
  await b.sweep();
  assert.deepEqual(readdirSync(gone), ['사진.png']);
  assert.equal(readFileSync(join(gone, '사진.png'), 'utf8'), 'mine');
});

test('중간에 꺼져 남은 파일은 치우고, 만들지 않은 파일과 링크 너머는 건드리지 않는다', async (t) => {
  const p = place(t), a = new Artifacts(), item = await add(a), lost = await add(a), [dir] = p.shelves(p.data);
  const at = (n: string) => join(dir, n), hex = (c: string) => c.repeat(32);
  writeFileSync(at(`${hex('a')}.part`), 'half'); writeFileSync(at(hex('b')), 'unrecorded');
  writeFileSync(at('메모.txt'), 'mine'); mkdirSync(at(hex('c')));
  const secret = join(p.home, 'secret.png'); writeFileSync(secret, png(1000));
  if (!windows) symlinkSync(secret, at(hex('d')));
  rmSync(at(lost.key));
  const b = new Artifacts();
  await b.sweep();
  assert.deepEqual(readdirSync(dir).sort(), ['.aoz-artifacts.json', '메모.txt', item.key, hex('c'), ...(windows ? [] : [hex('d')])].sort());
  await assert.rejects(b.open(pid, lost.key), fails(410));
  if (windows) return;
  // 파일을 링크로 바꿔치기해도 따라가지 않는다.
  rmSync(at(item.key)); symlinkSync(secret, at(item.key));
  await assert.rejects(b.open(pid, item.key), fails(503));
  // 전용 폴더를 링크로 바꿔도 쓰거나 지우지 않는다.
  const real = join(p.home, 'real');
  renameSync(dir, real); symlinkSync(real, dir);
  await b.forget(pid);
  assert.ok(lstatSync(join(real, item.key)).isSymbolicLink() && existsSync(secret));
  await assert.rejects(b.open(pid, item.key), fails(503));
  const next = await add(b);
  assert.ok(!existsSync(join(real, next.key)));
});

test('기록이 손상되면 파일을 지우지 않고 멈춘다', async (t) => {
  const p = place(t), item = await add(new Artifacts()), file = join(p.data, 'artifacts.json'), good = readFileSync(file, 'utf8');
  for (const bad of ['', '{', '{"items":[]}', good.replace(item.key, '../../x')]) {
    writeFileSync(file, bad);
    const a = new Artifacts();
    await assert.rejects(a.sweep(), fails(503)); await assert.rejects(a.list(pid), fails(503)); await assert.rejects(add(a), fails(503));
    assert.deepEqual([p.files(p.data), readFileSync(file, 'utf8')], [[item.key], bad]);
  }
});

test('응답이 끝나거나 브라우저가 중간에 끊어도 연 파일을 닫는다', { timeout: 20_000 }, async (t) => {
  place(t);
  const a = new Artifacts(), size = 30_000_000, item = await add(a, size), opened: FileHandle[] = [];
  let ended = 0;
  const server = createServer((req, res) => void new ArtifactMedia(async () => { const h = await a.handle(pid, item.key); opened.push(h.file); return h; }, req.url === '/wrong' ? 'x.png' : item.name, false)
    .reply(req, res).catch(() => res.writeHead(404).end()).finally(() => ended++));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  assert.equal((await (await fetch(url)).arrayBuffer()).byteLength, size);
  assert.equal((await (await fetch(url, { headers: { range: 'bytes=-10' } })).arrayBuffer()).byteLength, 10);
  for (const [path, init, status] of [['', { method: 'HEAD' }, 200], ['', { headers: { range: `bytes=${size}-` } }, 416], ['wrong', {}, 404]] as const) assert.equal((await fetch(url + path, init)).status, status);
  await new Promise<void>((ok) => { const r = request(url, (res) => res.once('data', () => { r.destroy(); ok(); })); r.on('error', () => {}); });
  await eventually(() => ended === 6, '응답 마침');
  assert.deepEqual(opened.map((h) => h.fd), Array(6).fill(-1));
});

test('HTTP: 설정, 목록, 고정, Range·HEAD·다운로드와 만료, 프로젝트 삭제', { timeout: 55_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), drive = join(f.home, 'drive');
  mkdirSync(drive);
  const { id } = await hub.api('POST', '/projects', { name: '시안' }), { id: second } = await hub.api('POST', '/projects', { name: '별도' });
  const defaults = { root: '', maxBytes: 20_000_000_000, fileMaxBytes: 500_000_000, days: 30 };
  assert.deepEqual(await hub.api('GET', '/artifacts/settings'), { ...defaults, usedBytes: 0 });
  assert.deepEqual(await hub.api('PUT', '/artifacts/settings', { ...defaults, root: drive, days: 7 }), { ...defaults, root: drive, days: 7, usedBytes: 0 });
  for (const method of ['GET', 'PUT']) await hub.api(method, '/artifacts/settings', method === 'PUT' ? defaults : undefined, 403, { 'x-aoz-run': 'run_1' });
  await hub.api('PUT', '/artifacts/settings', { root: 'x' }, 400);
  assert.deepEqual(await hub.api('GET', `/projects/${id}/artifacts`), []);
  await hub.api('GET', '/projects/prj_000000000000/artifacts', undefined, 404);

  // 올리는 길은 기기 연결이라 HTTP에 없다. 데몬이 꺼진 동안 같은 데이터 폴더에 넣어 재시작까지 함께 본다.
  await hub.stop();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), before = process.env.AOZ_HOME;
  process.env.AOZ_HOME = hub.data;
  const store = new Artifacts(), image = await store.put(id, "시안 (1)'s.png", 5000, parts(png(5000))), vector = await store.put(id, 'b.svg', svg.length, parts(svg));
  const foreign = await store.put(second, 'c.png', 1000, parts(png(1000)));
  if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before;
  await hub.start();
  assert.deepEqual(await hub.api('GET', `/projects/${id}/artifacts`), [vector, image]);
  assert.equal((await hub.api('GET', '/artifacts/settings')).usedBytes, 6000 + svg.length);

  const get = (url: string, headers = {}, method = 'GET') => fetch(hub.origin + url, { method, headers });
  const whole = await get(image.url);
  assert.deepEqual([whole.status, whole.headers.get('content-type'), whole.headers.get('content-length'), whole.headers.get('accept-ranges'), whole.headers.get('content-disposition'), whole.headers.get('x-content-type-options')],
    [200, 'image/png', '5000', 'bytes', null, 'nosniff']);
  assert.ok(Buffer.from(await whole.arrayBuffer()).equals(png(5000)));
  const range = await get(image.url, { range: 'bytes=0-7' });
  assert.deepEqual([range.status, range.headers.get('content-range')], [206, 'bytes 0-7/5000']);
  assert.ok(Buffer.from(await range.arrayBuffer()).equals(png(8)));
  assert.equal((await get(image.url, { range: 'bytes=5000-' })).status, 416);
  const head = await get(image.url, {}, 'HEAD');
  assert.deepEqual([head.status, head.headers.get('content-length'), (await head.arrayBuffer()).byteLength], [200, '5000', 0]);
  assert.equal((await get(`${image.url}?download=1`)).headers.get('content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('시안 ')}%281%29%27s.png`);
  const safe = await get(vector.url);
  assert.deepEqual([safe.headers.get('content-type'), safe.headers.get('content-disposition')], ['image/svg+xml', 'attachment']);
  assert.match(safe.headers.get('content-security-policy')!, /^sandbox; default-src 'none'/);
  for (const url of [foreign.url.replace(second, id), image.url.replace(/[^/]+$/, 'other.png'), image.url.replace(image.key, 'f'.repeat(32)), image.url.replace(image.key, '..%2f..')]) assert.equal((await get(url)).status, 404, url);

  const at = `/projects/${id}/artifacts/${image.key}`;
  assert.deepEqual(await hub.api('PATCH', at, { pinned: true }), { ...image, pinned: true, expiresAt: null });
  await hub.api('PATCH', at, { pinned: 1 }, 400);
  await hub.api('PATCH', at, { pinned: false }, 403, { 'x-aoz-run': 'run_1' });
  await hub.api('PUT', '/artifacts/settings', { maxBytes: 5000, fileMaxBytes: 5000 });
  assert.equal((await get(vector.url)).status, 410);
  assert.equal((await get(image.url)).status, 200);
  const files = () => readdirSync(drive).flatMap((d) => readdirSync(join(drive, d)).filter((n) => !n.startsWith('.')));
  assert.deepEqual(files(), [image.key]);
  await hub.api('DELETE', `/projects/${id}`);
  await eventually(() => files().length === 0, '프로젝트와 함께 시안 삭제');
  assert.equal((await get(image.url)).status, 404);
});
