import { constants, createReadStream, readFileSync, renameSync, writeFileSync, type ReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import { FILE_MIME, mimeOf, plainName, projectKey, safeName } from '../../web/media-source.js';
import { count, folderName, MARKER, MAX_DAYS, parseRecord, RECORD, type Item, type Shelf, type State } from '../artifact-record.ts';
import { dataDir, errorText, HttpError, log } from '../util.ts';
import { fileName, matchesMedia, mediaName } from './chat-media.ts';

/** 작업자나 사람이 올린 시안. 시각은 epoch ms, 고정한 시안은 expiresAt이 null */
export interface Artifact { key: string; name: string; mime: string; size: number; createdAt: number; expiresAt: number | null; pinned: boolean; url: string }
export interface ArtifactPolicy { root: string; maxBytes: number; fileMaxBytes: number; days: number }
export interface ArtifactSettings extends ArtifactPolicy { usedBytes: number }

interface Upload { key: string; pid: string; size: number; store: string; dead: boolean }

const DAY = 24 * 3_600_000;
const DEFAULTS = { maxBytes: 20_000_000_000, fileMaxBytes: 500_000_000, days: 30 };
/** 지운 시안을 '없음'이 아니라 '만료'로 답하려고 기억하는 수 */
const GONE = 2_000;
const PART = '.part';
/** 보내는 쪽이 이만큼 조용하면 끊긴 것으로 본다. 원격 기기의 호출 제한(30초)보다 길다. */
const IDLE_MS = 60_000;
/** 이 저장소가 만든 이름만 지운다. */
const ours = /^[0-9a-f]{32}(?:\.part)?$/;
const NOFOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
/** 파일 시스템의 오류 문구에는 허브의 경로가 들어 있어 그대로 내보내지 않는다. */
const hide = (e: unknown): unknown => {
  if (code(e) === 'ENOSPC' || code(e) === 'EDQUOT') return new HttpError(507, '시안을 저장할 드라이브에 남은 공간이 없습니다');
  if (!code(e) || !(e as NodeJS.ErrnoException).path) return e;
  log('시안 저장소 오류:', e);
  return new HttpError(503, `시안 저장소를 쓸 수 없습니다 (${code(e)})`);
};
const missing = (): HttpError => new HttpError(404, '시안이 없습니다');
const expired = (): HttpError => new HttpError(410, '보존 기간이 지났거나 용량을 비우려고 정리한 시안입니다');
const away = (): HttpError => new HttpError(503, '시안 저장 위치를 찾을 수 없습니다. 드라이브를 연결하거나, 설정에서 기본 위치로 바꾼 뒤 저장할 폴더를 다시 고르세요');
const full = (): HttpError => new HttpError(507, '시안 저장 공간이 모자랍니다. 고정을 풀거나 전체 용량을 늘리세요');
const inside = (parent: string, child: string): boolean => { const r = relative(parent, child); return !r || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`)); };
const clock = (s: State, i: Item): number => i.since + s.policy.days * DAY;
const over = (s: State, i: Item, now = Date.now()): boolean => !i.pinned && clock(s, i) <= now;
const oldest = (a: Item, b: Item): number => a.since - b.since || a.createdAt - b.createdAt;

/** source를 하나씩 받는다. 답이 없으면 기다리던 것을 버리고 실패한다. 멈춘 source는 닫으라는 말에도 답하지 않으므로 닫기를 기다리지 않는다. */
async function* lively(source: AsyncIterable<Uint8Array>, ms: number): AsyncGenerator<Uint8Array> {
  const it = source[Symbol.asyncIterator]();
  let ended = false;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new HttpError(504, '시안을 보내던 기기가 응답하지 않습니다')), ms); });
      const next = await Promise.race([it.next(), late]).finally(() => clearTimeout(timer));
      if (next.done) { ended = true; return; }
      yield next.value;
    }
  } finally { if (!ended) void Promise.resolve(it.return?.()).catch(() => {}); }
}

export class Artifacts {
  private state: State | null = null;
  private uploads = new Set<Upload>();
  private turn: Promise<unknown> = Promise.resolve();
  private exists: (pid: string) => boolean = () => true;
  private changed: (pid: string) => void = () => {};
  private idle: number;
  constructor(idle = IDLE_MS) { this.idle = idle; }

  /** exists: 프로젝트가 아직 있는지. changed: 시안 목록이 바뀌었음을 알린다. */
  watch(exists: (pid: string) => boolean, changed: (pid: string) => void): void { this.exists = exists; this.changed = changed; }
  get busy(): boolean { return this.uploads.size > 0; }

  // ── 기록

  private file(): string { return join(dataDir(), RECORD); }
  private load(): State {
    if (this.state) return this.state;
    let text: string;
    try { text = readFileSync(this.file(), 'utf8'); }
    catch (e) {
      if (code(e) !== 'ENOENT') throw new HttpError(503, '시안 기록을 읽을 수 없습니다');
      return this.state = { policy: { ...DEFAULTS }, active: null, shelves: [], items: [], gone: [] };
    }
    try { return this.state = parseRecord(text); }
    catch (e) { log('시안 기록을 읽지 못했습니다:', errorText(e)); throw new HttpError(503, '시안 기록이 손상되어 읽을 수 없습니다. 허브의 데이터 폴더에 있는 artifacts.json을 확인하세요'); }
  }
  /** 디스크에 적힌 뒤에만 메모리를 바꾼다. */
  private save(change: Partial<State>): State {
    const next = { ...this.load(), ...change };
    next.gone = next.gone.slice(-GONE);
    const tmp = `${this.file()}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flush: true });
    renameSync(tmp, this.file());
    return this.state = next;
  }
  /** 기록과 파일을 함께 바꾸는 일은 한 번에 하나씩 한다. 내용을 받는 동안에는 잡지 않는다. */
  private lock<T>(job: () => Promise<T>): Promise<T> {
    const run = this.turn.then(job);
    this.turn = run.catch(() => {});
    return run.catch((e) => { throw hide(e); });
  }

  // ── 전용 폴더

  /** 우리가 만든 폴더가 그 자리에 그대로 있을 때만 경로를 준다. 빠진 드라이브의 빈 자리나 바꿔치기한 링크에는 쓰지도 지우지도 않는다. */
  private async folder(shelf: Shelf): Promise<string> {
    try {
      const base = await realpath(shelf.root || dataDir()), dir = join(base, folderName(shelf.id));
      if ((shelf.root && base !== shelf.root) || !(await lstat(dir)).isDirectory()) throw away();
      const f = await open(join(dir, MARKER), constants.O_RDONLY | NOFOLLOW);
      try { if (!(await f.stat()).isFile() || JSON.parse(await f.readFile('utf8')).id !== shelf.id) throw away(); } finally { await f.close(); }
      return dir;
    } catch { throw away(); }
  }
  private at(s: State, id: string): Shelf { return s.shelves.find((x) => x.id === id)!; }
  private async make(root: string): Promise<Shelf> {
    const shelf = { id: randomBytes(12).toString('hex'), root }, dir = join(root || await realpath(dataDir()), folderName(shelf.id));
    await mkdir(dir, { mode: 0o700 });
    try { await writeFile(join(dir, MARKER), JSON.stringify({ id: shelf.id }), { flag: 'wx', mode: 0o600, flush: true }); }
    catch (e) { await this.unmake(dir); throw e; }
    return shelf;
  }
  /** 우리 표시만 남은 폴더를 없앤다. 다른 파일이 있으면 그대로 둔다. */
  private async unmake(dir: string): Promise<void> {
    try {
      if ((await readdir(dir)).some((n) => n !== MARKER)) return;
      await unlink(join(dir, MARKER)).catch((e) => { if (code(e) !== 'ENOENT') throw e; });
      await rmdir(dir);
    } catch { /* 빈 폴더가 남을 뿐이다 */ }
  }
  /** 지금 쓰는 폴더. 데이터 폴더 안이면 없어졌을 때 다시 만들지만, 고른 위치는 드라이브가 빠진 것일 수 있어 만들지 않는다. */
  private async active(): Promise<Shelf> {
    const s = this.load(), now = s.active ? this.at(s, s.active) : null;
    if (now) try { await this.folder(now); return now; } catch (e) { if (now.root) throw e; }
    const shelf = await this.make('');
    try { this.save({ active: shelf.id, shelves: [...s.shelves, shelf] }); }
    catch (e) { await this.unmake(join(dataDir(), folderName(shelf.id))); throw e; }
    return shelf;
  }

  // ── 정리. 모두 lock 안에서 부른다.

  /** 파일을 지우고, 지워졌거나 이미 없는 것만 기록에서 뺀다. 닿지 않는 드라이브의 시안은 다시 연결될 때까지 남긴다. */
  private async remove(items: Item[], remember = true): Promise<void> {
    if (!items.length) return;
    const s = this.load(), dirs = new Map<string, string | null>(), done = new Set<Item>();
    for (const i of items) {
      if (!dirs.has(i.store)) dirs.set(i.store, await this.folder(this.at(s, i.store)).catch(() => null));
      const dir = dirs.get(i.store);
      if (!dir) continue;
      try { await unlink(join(dir, i.key)); done.add(i); }
      catch (e) { if (code(e) === 'ENOENT') done.add(i); else log('시안을 지우지 못했습니다:', code(e) ?? ''); }
    }
    this.drop(done, remember);
  }
  private drop(done: Set<Item>, remember = true): void {
    if (!done.size) return;
    const s = this.load();
    this.save({ items: s.items.filter((i) => !done.has(i)), gone: remember ? [...s.gone, ...[...done].map((i): [string, string] => [i.key, i.pid])] : s.gone });
    for (const pid of new Set([...done].map((i) => i.pid))) this.changed(pid);
  }
  /** 한도에 세는 크기. 기간이 지났거나 프로젝트가 없어졌는데 드라이브가 빠져 못 지운 시안은 세지 않는다. */
  private used(): number { const s = this.load(), now = Date.now(); return s.items.reduce((n, i) => n + (over(s, i, now) || !this.exists(i.pid) ? 0 : i.size), 0); }

  /** size만큼 더 넣으려면 비워야 할 것을 오래된 미고정 시안부터 고른다. 지우지는 않는다. 다 비워도 모자라면 null. */
  private async room(size: number): Promise<Item[] | null> {
    const s = this.load(), need = this.used() + size - s.policy.maxBytes, out: Item[] = [];
    if (need <= 0) return out;
    const reach = new Set<string>();
    for (const shelf of s.shelves) if (await this.folder(shelf).then(() => true, () => false)) reach.add(shelf.id);
    let freed = 0;
    for (const i of s.items.filter((x) => !x.pinned && reach.has(x.store) && !over(s, x)).sort(oldest)) { if (freed >= need) break; out.push(i); freed += i.size; }
    return freed < need && size ? null : out;
  }

  /** 기간과 용량에 따라 지우고, 기록과 폴더의 어긋남을 맞추고, 비어 있는 옛 위치를 치운다. */
  sweep(): Promise<void> { return this.lock(() => this.clean()); }
  private async clean(): Promise<void> {
    await this.remove(this.load().items.filter((i) => !this.exists(i.pid)), false);
    const stuck = new Set<string>();
    for (const shelf of this.load().shelves) {
      let dir: string, names: string[];
      try { dir = await this.folder(shelf); names = await readdir(dir); } catch { continue; }
      const s = this.load(), here = new Set(names), known = new Set(s.items.filter((i) => i.store === shelf.id).map((i) => i.key));
      for (const u of this.uploads) known.add(u.key + PART);
      this.drop(new Set(s.items.filter((i) => i.store === shelf.id && !here.has(i.key))));
      // 받다가 꺼졌거나, 옮긴 뒤 기록하기 전에 꺼졌거나, 기록에서 뺀 뒤 지우지 못한 파일
      for (const n of names) if (ours.test(n) && !known.has(n)) try { const p = join(dir, n); if ((await lstat(p)).isFile()) await unlink(p); } catch { stuck.add(shelf.id); /* 다음에 다시 본다 */ }
    }
    await this.remove(this.load().items.filter((i) => over(this.load(), i)));
    await this.remove((await this.room(0))!);
    const s = this.load(), keep = new Set([s.active, ...stuck, ...s.items.map((i) => i.store), ...[...this.uploads].map((u) => u.store)]), empty = s.shelves.filter((x) => !keep.has(x.id));
    if (!empty.length) return;
    this.save({ shelves: s.shelves.filter((x) => keep.has(x.id)) });
    for (const x of empty) await this.folder(x).then((dir) => this.unmake(dir), () => {});
  }

  // ── 설정

  settings(): ArtifactSettings {
    const s = this.load();
    return { root: s.active ? this.at(s, s.active).root : '', ...s.policy, usedBytes: this.used() };
  }

  /** 빠진 값은 그대로 둔다. 저장 위치를 바꾸면 새 시안부터 그곳에 두고, 먼저 올린 시안은 제자리에서 같은 정책을 따른다. */
  configure(b: Partial<Record<keyof ArtifactPolicy, unknown>>): Promise<ArtifactSettings> {
    return this.lock(async () => {
      const s = this.load(), now = this.settings(), root = b.root ?? now.root;
      const policy = { maxBytes: b.maxBytes ?? now.maxBytes, fileMaxBytes: b.fileMaxBytes ?? now.fileMaxBytes, days: b.days ?? now.days };
      if (!count(policy.maxBytes) || !count(policy.fileMaxBytes)) throw new HttpError(400, '용량은 1바이트 이상의 정수입니다');
      if (policy.fileMaxBytes > policy.maxBytes) throw new HttpError(400, '파일당 용량은 전체 용량보다 클 수 없습니다');
      if (!count(policy.days, MAX_DAYS)) throw new HttpError(400, `보존 기간은 1일부터 ${MAX_DAYS}일까지입니다`);
      if (typeof root !== 'string') throw new HttpError(400, '저장 위치가 올바르지 않습니다');
      let { shelves, active } = s, made: Shelf | null = null;
      // 같은 위치면 드라이브가 빠져 있어도 나머지 설정을 바꿀 수 있다.
      if (root !== now.root) {
        const base = root && await this.place(root);
        if (base !== now.root) {
          const old = await this.adopt(s, base);
          if (!old) try { made = await this.make(base); } catch (e) { throw new HttpError(400, `이 폴더에 저장할 수 없습니다 (${code(e) ?? '오류'})`); }
          const next = old ?? made!;
          active = next.id;
          shelves = [...s.shelves.filter((x) => x.id !== next.id), next];
        }
      }
      try { this.save({ policy: policy as State['policy'], shelves, active }); }
      catch (e) { if (made) await this.folder(made).then((dir) => this.unmake(dir), () => {}); throw e; }
      await this.clean();
      return this.settings();
    });
  }
  private async place(root: string): Promise<string> {
    if (root.length > 1024 || root.includes('\0') || !isAbsolute(root)) throw new HttpError(400, '저장 위치는 절대 경로로 적으세요');
    let base: string;
    try { base = await realpath(root); if (!(await stat(base)).isDirectory()) throw new Error(); } catch { throw new HttpError(400, '저장 위치가 없거나 폴더가 아닙니다'); }
    if (inside(await realpath(dataDir()), base)) throw new HttpError(400, '데이터 폴더 안은 고를 수 없습니다. 비워 두면 기본 위치를 씁니다');
    return base;
  }
  /** 전에 쓰던 위치로 돌아왔거나, 드라이브가 다른 이름으로 연결되었으면 그 폴더를 이어 쓴다. */
  private async adopt(s: State, root: string): Promise<Shelf | null> {
    for (const x of s.shelves) {
      if (x.root !== root && (!x.root || !root || await this.folder(x).then(() => true, () => false))) continue;
      const moved = { ...x, root };
      if (await this.folder(moved).then(() => true, () => false)) return moved;
    }
    return null;
  }

  // ── 시안

  private view(s: State, i: Item): Artifact {
    return { key: i.key, name: i.name, mime: i.raw ? FILE_MIME : mimeOf(i.name)!, size: i.size, createdAt: i.createdAt, expiresAt: i.pinned ? null : clock(s, i), pinned: i.pinned,
      url: `/api/projects/${i.pid}/artifacts/${i.key}/${encodeURIComponent(i.name)}` };
  }
  private find(pid: string, key: string): Item {
    const s = this.load(), i = s.items.find((x) => x.key === key && x.pid === pid);
    if (i) { if (over(s, i)) throw expired(); return i; }
    throw s.gone.some(([k, p]) => k === key && p === pid) ? expired() : missing();
  }

  /** 새것부터 */
  async list(pid: string): Promise<Artifact[]> {
    const s = this.load(), now = Date.now();
    return s.items.filter((i) => i.pid === pid && !over(s, i, now)).map((i) => this.view(s, i)).reverse();
  }

  /** any: 사람이 올리는 파일. 형식을 가리지 않고 받되, 내용을 미디어로 확인하지 못하면 내려받기만 하는 일반 파일로 적는다. */
  async put(pid: string, name: string, size: number, source: AsyncIterable<Uint8Array>, any = false): Promise<Artifact> {
    // 올린 쪽의 경로가 이름에 남지 않게 마지막 조각만 쓴다.
    const file = any ? fileName(name) : mediaName(name.split(/[\\/]/).at(-1)!), mime = mimeOf(file);
    let raw = any && !mime;
    if (!projectKey.test(pid)) throw missing();
    if (any && !plainName(file)) throw new HttpError(400, '파일 이름이 필요합니다');
    if (!any && (!mime || !safeName(file))) throw new HttpError(415, '지원하는 미디어 형식과 64자 이하의 파일 이름을 사용하세요');
    if (!count(size)) throw new HttpError(400, '크기를 확인할 수 없는 파일입니다');
    const fits = (): void => { const max = this.load().policy.fileMaxBytes; if (size > max) throw new HttpError(413, `시안은 파일당 ${max / 1e6}MB까지 올릴 수 있습니다`); };

    // 자리만 잡아 두고 먼저 올린 시안은 다 받은 뒤에 비운다. 실패한 전송이 남의 시안을 지우지 않는다.
    const { up, tmp } = await this.lock(async () => {
      fits();
      if (!this.exists(pid)) throw missing();
      const s = this.load(), held = s.items.reduce((n, i) => n + (i.pinned ? i.size : 0), 0) + [...this.uploads].reduce((n, u) => n + u.size, 0);
      if (held + size > s.policy.maxBytes) throw full();
      const shelf = await this.active(), key = randomBytes(16).toString('hex'), tmp = join(await this.folder(shelf), key + PART);
      const up: Upload = { key, pid, size, store: shelf.id, dead: false };
      this.uploads.add(up);
      return { up, tmp };
    });
    try {
      const idle = this.idle, body = async function* (): AsyncGenerator<Buffer> {
        let got = 0, head: Buffer | null = mime ? Buffer.alloc(0) : null;
        const check = (): void => {
          if (!matchesMedia(head!.subarray(0, 4096), mime!)) { if (!any) throw new HttpError(415, '파일의 내용이 확장자와 맞지 않습니다'); raw = true; }
          head = null;
        };
        for await (const c of lively(source, idle)) {
          if (up.dead) throw missing();
          const b = Buffer.from(c.buffer, c.byteOffset, c.byteLength);
          if ((got += b.length) > size) throw new HttpError(400, '알린 크기보다 많은 내용이 왔습니다');
          if (head) { head = Buffer.concat([head, b.subarray(0, 4096)]); if (head.length >= 4096) check(); }
          yield b;
        }
        if (got !== size) throw new HttpError(400, '파일을 끝까지 받지 못했습니다');
        if (head) check();
      };
      const out = await open(tmp, 'wx', 0o600);
      try {
        for await (const b of body()) for (let at = 0; at < b.length;) at += (await out.write(b, at)).bytesWritten;
        await out.sync();
      } finally { await out.close(); }
      const view = await this.lock(async () => {
        if (up.dead || !this.exists(pid)) throw missing();
        fits();
        const dir = await this.folder(this.at(this.load(), up.store)), part = join(dir, up.key + PART), dest = join(dir, up.key), info = await lstat(part);
        if (!info.isFile() || info.size !== size) throw new HttpError(500, '받은 시안이 온전하지 않습니다');
        await this.remove(this.load().items.filter((i) => over(this.load(), i)));
        const out = await this.room(size);
        if (!out) throw full();
        const now = Date.now(), item: Item = { key: up.key, pid, name: file, size, createdAt: now, since: now, pinned: false, store: up.store, ...(raw ? { raw: true } : {}) };
        // 새 시안을 자리에 놓고, 비울 시안을 뺀 기록과 함께 한 번에 적은 뒤에야 지운다. 도중에 실패하거나 꺼져도 먼저 올린 시안은 남는다.
        await rename(part, dest);
        let s = this.load();
        try { s = this.save({ items: [...s.items.filter((i) => !out.includes(i)), item], gone: [...s.gone, ...out.map((i): [string, string] => [i.key, i.pid])] }); }
        catch (e) { await unlink(dest).catch(() => {}); throw e; }
        for (const i of out) try { await unlink(join(await this.folder(this.at(s, i.store)), i.key)); }
        catch (e) { if (code(e) !== 'ENOENT') log('비운 시안의 파일을 지우지 못했습니다. 다음 정리 때 다시 지웁니다:', code(e) ?? ''); }
        for (const other of new Set(out.map((i) => i.pid))) if (other !== pid) this.changed(other);
        return this.view(s, item);
      });
      this.changed(pid);
      return view;
    } catch (e) {
      throw hide(e);
    } finally {
      await unlink(tmp).catch(() => {});
      this.uploads.delete(up);
    }
  }

  async pin(pid: string, key: string, pinned: boolean): Promise<Artifact> {
    const view = await this.lock(async () => {
      const s = this.load(), old = this.find(pid, key);
      if (old.pinned === pinned) return this.view(s, old);
      // 오래 고정했던 시안이 푸는 순간 사라지지 않게 그때부터 기간을 센다.
      const item = { ...old, pinned, since: pinned ? old.since : Date.now() };
      return this.view(this.save({ items: s.items.map((i) => i === old ? item : i) }), item);
    });
    this.changed(pid);
    return view;
  }

  /** 읽을 파일을 연다. 받은 쪽이 닫는다. 연 뒤에 정리되어도 끝까지 읽을 수 있다. */
  async handle(pid: string, key: string): Promise<{ item: Artifact; file: FileHandle }> {
    const i = this.find(pid, key), s = this.load(), dir = await this.folder(this.at(s, i.store));
    let file: FileHandle;
    try { file = await open(join(dir, i.key), constants.O_RDONLY | NOFOLLOW); }
    catch (e) { this.find(pid, key); throw code(e) === 'ENOENT' ? expired() : new HttpError(503, '시안을 읽을 수 없습니다'); }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== i.size) throw new HttpError(503, '시안 파일이 바뀌어 읽을 수 없습니다');
      return { item: this.view(s, i), file };
    } catch (e) { await file.close(); throw e; }
  }
  async open(pid: string, key: string): Promise<{ item: Artifact; stream: ReadStream }> {
    const { item, file } = await this.handle(pid, key);
    return { item, stream: createReadStream('', { fd: file }) };
  }

  /** 프로젝트를 지웠을 때. 받고 있던 시안도 버린다. */
  forget(pid: string): Promise<void> {
    for (const u of this.uploads) if (u.pid === pid) u.dead = true;
    return this.lock(() => this.remove(this.load().items.filter((i) => i.pid === pid), false));
  }
}

/** 이 데몬의 시안 저장소 */
export const artifacts = new Artifacts();
