import { randomBytes } from 'node:crypto';
import { constants, lstatSync, mkdirSync, realpathSync as realpath } from 'node:fs';
import { copyFile, link, lstat, open, readdir, rm, rmdir, statfs, type FileHandle } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mimeOf, projectKey, safeName } from '../../web/media-source.js';
import { matchesMedia } from '../server/chat-media.ts';
import { dataDir, HttpError } from '../util.ts';

/** 한 번에 옮기는 크기. 받는 쪽이 적은 뒤에 다음 것을 부르므로 메모리에는 이만큼만 둔다. */
export const CHUNK = 1024 * 1024;
const MAX_OPEN = 4;
/** 허브가 말없이 사라졌다고 보는 시간. 호출 제한 시간(30초)보다 길다. */
const IDLE_MS = 90_000;
/** 파일시스템의 시계가 이 컴퓨터와 조금 다를 수 있다. */
const CLOCK_SLACK = 60_000;
/** 받은 사본은 마지막으로 바뀐 지 이만큼 지나면 지운다. */
export const KEEP_DAYS = 14;
const SPARE_BYTES = 512 * 1024 * 1024;

/** 이 세션이 파일을 주고받을 수 있는 자리. folder: 등록 폴더나 작업의 체크아웃. extra: 데이터 폴더 안에 있지만 이 세션의 것인 자리. */
export interface Place { folder?: string; extra: string[]; /** 권한이 그대로인지. 아니면 던진다 */ check(): void }
interface Transfer { kind: 'send' | 'receive'; file: FileHandle; size: number; at: number; stamp: string; busy: boolean; check(): void; timer: NodeJS.Timeout; tmp?: string; dir?: string; name?: string }

/** 대소문자만 다르게 쓴 경로도 디스크의 이름으로 맞춘다. */
const realpathSync = realpath.native;
const within = (parent: string, path: string): boolean => {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
const real = (path: string): string | undefined => { try { return realpathSync(path); } catch { return undefined; } };
const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;
const MISSING = '파일을 찾을 수 없습니다';

/** 저장소와 이 기기에서 모두 쓸 수 있는 미디어 파일 이름 */
function mediaName(given: string): string {
  const clean = given.normalize('NFC').trim().replace(/[^\p{L}\p{N}\p{M} _.,()'&+-]/gu, '_').replace(/^[. ]+/, ''), ext = extname(clean);
  const stem = clean.slice(0, clean.length - ext.length).slice(0, 56).replace(/[\uD800-\uDBFF]$/, '').replace(/[. ]+$/, '');
  const name = `${/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(stem) ? '_' : ''}${stem}${ext}`;
  if (!safeName(name)) throw new HttpError(415, '그림, 영상, 소리 파일만 주고받을 수 있습니다 (png, jpg, webp, gif, svg, mp4, webm, ogv, mp3, wav, ogg, m4a, aac, flac)');
  return name;
}

const ownerPath = (pid: unknown, owner: unknown): string => {
  if (typeof pid !== 'string' || !projectKey.test(pid) || typeof owner !== 'string' || !/^(?:chat|[1-9]\d{0,15})$/.test(owner)) throw new HttpError(400, '시안을 받을 자리가 올바르지 않습니다');
  return join(pid, owner);
};
/** 다른 곳에서 받은 사본을 두는 자리. 작업마다 하나이고 사용자의 폴더 밖이다. */
export const deliveryDir = (pid: unknown, owner: unknown): string => join(dataDir(), 'transfers', ownerPath(pid, owner));

/** 허브가 부르는 파일 옮기기. 허브는 무엇을 옮길지 말하고, 어디까지 닿을 수 있는지는 기기가 정한다. */
export class Transfers {
  private open = new Map<string, Transfer>();
  private starting = 0;
  get active(): boolean { return this.open.size + this.starting > 0; }

  private async start(make: () => Promise<Omit<Transfer, 'at' | 'busy' | 'timer'>>): Promise<string> {
    if (this.open.size + this.starting >= MAX_OPEN) throw new HttpError(429, '이 기기가 다른 시안을 옮기는 중입니다. 잠시 뒤 다시 시도하세요');
    this.starting++;
    try {
      const made = await make(), id = randomBytes(16).toString('hex');
      this.open.set(id, { ...made, at: 0, busy: false, timer: setTimeout(() => void this.close(id), IDLE_MS).unref() });
      return id;
    } finally { this.starting--; }
  }

  /** 세션이 이름을 댄 파일 하나를 연다. age: 이 세션이 시작한 지 지난 시간. 두 컴퓨터의 시계를 견주지 않는다. */
  async send(place: Place, p: { file?: unknown; name?: unknown; age?: unknown }): Promise<{ id: string; name: string; size: number }> {
    if (typeof p.file !== 'string' || !p.file || p.file.length > 4096 || p.file.includes('\0')) throw new HttpError(400, '올릴 파일의 경로가 필요합니다');
    const age = Number(p.age);
    if (!Number.isFinite(age) || age < 0) throw new HttpError(400, '세션의 시작을 확인할 수 없습니다');
    place.check();
    const folder = place.folder && real(place.folder), extra = place.extra.map(real).filter((d): d is string => !!d), base = folder ?? extra[0];
    if (!base) throw new HttpError(409, '이 세션의 폴더를 찾을 수 없습니다');
    const asked = resolve(base, p.file), entry = await lstat(asked).catch(() => null);
    if (!entry) throw new HttpError(404, MISSING);
    if (entry.isSymbolicLink()) throw new HttpError(403, '링크는 올릴 수 없습니다. 파일의 경로를 쓰세요');
    const path = real(asked);
    if (!path) throw new HttpError(404, MISSING);
    const home = real(dataDir());
    if (!extra.some((d) => within(d, path)) && !(folder && within(folder, path) && !(home && within(home, path))
      && !relative(folder, path).split(sep).some((part) => /^\.(?:git|worktrees)$/i.test(part))))
      throw new HttpError(403, '이 세션의 폴더 밖에 있는 파일입니다');
    const name = mediaName(typeof p.name === 'string' && p.name.trim() ? p.name : basename(path));
    const id = await this.start(async () => {
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => { throw new HttpError(404, '파일을 열 수 없습니다'); });
      try {
        const info = await file.stat();
        // 확인한 뒤 여는 사이에 경로의 폴더가 링크로 바뀌었으면 다른 파일이다.
        const now = await lstat(path).catch(() => null);
        if (!now || now.ino !== info.ino || now.dev !== info.dev || real(path) !== path) throw new HttpError(409, '확인하는 사이에 파일이 바뀌었습니다');
        if (!info.isFile()) throw new HttpError(400, '보통 파일만 올릴 수 있습니다');
        if (info.nlink > 1) throw new HttpError(403, '다른 이름으로도 이어진 파일(하드 링크)입니다. 사본을 만들어 올리세요');
        if (!info.size) throw new HttpError(400, '빈 파일입니다');
        if (Math.max(info.ctimeMs, info.mtimeMs) < Date.now() - age - CLOCK_SLACK) throw new HttpError(403, '이 세션이 만들거나 고친 파일이 아닙니다. 원래 있던 파일을 보여 줘야 하면 사본을 만들어 올리세요');
        const header = Buffer.alloc(Math.min(info.size, 4096));
        await file.read(header, 0, header.length, 0);
        if (!matchesMedia(header, mimeOf(name)!)) throw new HttpError(415, '파일의 내용이 확장자와 맞지 않습니다');
        return { kind: 'send', file, size: info.size, stamp: stampOf(info), check: place.check };
      } catch (e) { await file.close(); throw e; }
    });
    return { id, name, size: this.open.get(id)!.size };
  }

  /** 받을 자리를 연다. 늘 새 파일이며, 사용자의 폴더에는 쓰지 않는다. */
  async receive(place: Place, p: { pid?: unknown; owner?: unknown; name?: unknown; size?: unknown }): Promise<{ id: string }> {
    const size = p.size, name = mediaName(String(p.name ?? ''));
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, '받을 파일의 크기가 올바르지 않습니다');
    place.check();
    const sub = ownerPath(p.pid, p.owner);
    mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
    const root = join(realpathSync(dataDir()), 'transfers'), dir = join(root, sub);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) throw new HttpError(409, '시안을 받을 폴더가 안전하지 않습니다');
    return { id: await this.start(async () => {
      await sweep(root, dir).catch(() => {});
      const disk = await statfs(dir).catch(() => null);
      if (disk && disk.bavail * disk.bsize < size + SPARE_BYTES) throw new HttpError(507, '이 기기의 디스크 공간이 모자랍니다');
      const tmp = join(dir, `.${randomBytes(8).toString('hex')}.part`), file = await open(tmp, 'wx', 0o600);
      return { kind: 'receive', file, size, stamp: '', check: place.check, tmp, dir, name };
    }) };
  }

  /** 옮기는 일 하나를 잡는다. 실패하면 거기서 끝이므로 바로 닫는다. */
  private async use<T>(id: unknown, kind: Transfer['kind'], work: (t: Transfer) => Promise<T>): Promise<T> {
    const t = typeof id === 'string' ? this.open.get(id) : undefined;
    if (!t || t.kind !== kind) throw new HttpError(410, '옮기던 일이 이미 끝났거나 끊겼습니다');
    if (t.busy) throw new HttpError(409, '앞의 조각을 아직 옮기는 중입니다');
    t.busy = true;
    try { t.check(); return await work(t); }
    catch (e) { t.busy = false; await this.close(id as string); throw e; }
    finally { t.busy = false; if (this.open.has(id as string)) t.timer.refresh(); }
  }

  read(id: unknown, offset: unknown): Promise<{ data: string }> {
    return this.use(id, 'send', async (t) => {
      const want = Math.min(CHUNK, t.size - t.at);
      if (offset !== t.at || want <= 0) throw new HttpError(409, '조각의 위치가 맞지 않습니다');
      const data = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await t.file.read(data, got, want - got, t.at + got);
        if (!bytesRead) throw new HttpError(409, '올리는 사이에 파일이 바뀌었습니다');
        got += bytesRead;
      }
      if (stampOf(await t.file.stat()) !== t.stamp) throw new HttpError(409, '올리는 사이에 파일이 바뀌었습니다');
      t.at += want;
      return { data: data.toString('base64') };
    });
  }

  write(id: unknown, offset: unknown, data: unknown): Promise<null> {
    return this.use(id, 'receive', async (t) => {
      if (typeof data !== 'string' || data.length > Math.ceil(CHUNK / 3) * 4) throw new HttpError(400, '조각이 올바르지 않습니다');
      const bytes = Buffer.from(data, 'base64');
      if (offset !== t.at || !bytes.length || t.at + bytes.length > t.size) throw new HttpError(409, '조각의 위치가 맞지 않습니다');
      for (let done = 0; done < bytes.length;) done += (await t.file.write(bytes, done, bytes.length - done, t.at + done)).bytesWritten;
      t.at += bytes.length;
      return null;
    });
  }

  /** 다 받은 파일에 이름을 붙인다. 같은 이름이 있으면 덮지 않고 번호를 붙인다. */
  async finish(id: unknown): Promise<{ path: string }> {
    const path = await this.use(id, 'receive', async (t) => {
      if (t.at !== t.size) throw new HttpError(409, '파일을 끝까지 받지 못했습니다');
      await t.file.sync();
      const ext = extname(t.name!), stem = t.name!.slice(0, -ext.length);
      for (let n = 1; n <= 1000; n++) {
        const dest = join(t.dir!, n === 1 ? t.name! : `${stem}-${n}${ext}`);
        try {
          // 하드 링크가 없는 파일시스템에서는 복사한다. 둘 다 있는 파일을 덮지 않는다.
          await link(t.tmp!, dest).catch((e) => { if (code(e) === 'EEXIST') throw e; return copyFile(t.tmp!, dest, constants.COPYFILE_EXCL); });
          return dest;
        } catch (e) { if (code(e) !== 'EEXIST') throw e; }
      }
      throw new HttpError(409, '같은 이름의 사본이 너무 많습니다');
    });
    await this.close(id as string);
    return { path };
  }

  /** 끝났거나 그만둔 것을 닫는다. 다 받지 못한 조각은 남기지 않는다. */
  async close(id: unknown): Promise<null> {
    const t = this.open.get(String(id));
    if (!t) return null;
    this.open.delete(String(id));
    clearTimeout(t.timer);
    await t.file.close().catch(() => {});
    if (t.tmp) await rm(t.tmp, { force: true }).catch(() => {});
    return null;
  }
  closeAll(): void { for (const id of [...this.open.keys()]) void this.close(id); }
}

const stampOf = (s: { ino: number; size: number; mtimeMs: number }): string => `${s.ino}:${s.size}:${s.mtimeMs}`;

/** 오래된 사본을 지운다. 작업이 만든 하위 폴더나 링크는 건드리지 않는다. */
async function sweep(root: string, using: string): Promise<void> {
  const before = Date.now() - KEEP_DAYS * 86_400_000;
  for (const pid of await readdir(root)) {
    if (!projectKey.test(pid)) continue;
    const project = join(root, pid);
    if (!(await lstat(project)).isDirectory()) continue;
    for (const owner of await readdir(project)) {
      const dir = join(project, owner);
      if (!(await lstat(dir)).isDirectory()) continue;
      for (const name of await readdir(dir)) {
        const s = await lstat(join(dir, name)).catch(() => null);
        if (s?.isFile() && Math.max(s.mtimeMs, s.ctimeMs) < before) await rm(join(dir, name), { force: true });
      }
      if (dir !== using) await rmdir(dir).catch(() => {});
    }
  }
}
