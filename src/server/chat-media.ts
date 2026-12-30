import { closeSync, constants, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, renameSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { MAX_MEDIA, mediaKey, mediaPath, mimeOf, projectKey, safeName } from '../../web/media-source.js';
import { dataDir, HttpError, imageType } from '../util.ts';

/** Content-Type은 요청 헤더에서 가져오지 않는다. 브라우저가 실제 디코딩 가능 여부를 판정한다. */
export function matchesMedia(b: Buffer, mime: string): boolean {
  const at = (s: string, i = 0): boolean => b.toString('latin1', i, i + s.length) === s;
  switch (mime) {
    case 'image/png': case 'image/jpeg': case 'image/webp': return imageType(b) === mime;
    case 'image/gif': return at('GIF87a') || at('GIF89a');
    case 'image/svg+xml': return /^\s*(?:<\?xml\s[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?=[\s/>])/.test(b.toString('utf8'));
    case 'video/mp4': case 'audio/mp4': return at('ftyp', 4) && b.length >= 16;
    case 'video/webm': return b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    case 'video/ogg': case 'audio/ogg': return at('OggS');
    case 'audio/mpeg': return at('ID3') || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe6) === 0xe2);
    case 'audio/aac': return b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0;
    case 'audio/wav': return at('RIFF') && at('WAVE', 8);
    case 'audio/flac': return at('fLaC');
    default: return false;
  }
}

const missing = (): HttpError => new HttpError(404, '대화에 올린 파일이 없습니다');
const mediaDir = (pid: string): string => join(dataDir(), 'projects', pid, 'media');
const fileAt = (pid: string, key: string, name: string): string => join(mediaDir(pid), `${key}--${name}`);

/** 사람이 선택해 전송한 바이트만 보관한다. 작업 폴더/기기/URL에서 파일을 읽지 않는다. */
export async function sendMedia(req: IncomingMessage, pid: string, originalName: string, stillExists: () => boolean, say: (text: string) => number): Promise<{ id: number }> {
  if (!projectKey.test(pid)) throw missing();
  const name = originalName.normalize('NFC').trim().replace(/[^\p{L}\p{N}\p{M} _.,()'&+-]/gu, '_');
  const type = mimeOf(name);
  if (!type || !safeName(name)) throw new HttpError(415, '지원하는 미디어 형식과 64자 이하의 파일 이름을 사용하세요');
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, '크기를 확인할 수 없는 파일입니다');
  if (size > MAX_MEDIA) throw new HttpError(413, '미디어는 파일당 100MB까지 보낼 수 있습니다');

  const key = randomBytes(16).toString('hex'), incoming = join(dataDir(), 'media-incoming'), tmp = join(incoming, key);
  mkdirSync(incoming, { recursive: true, mode: 0o700 });
  try {
    // Node의 HTTP 파서가 Content-Length만큼만 이 요청의 본문으로 전달한다.
    await pipeline(req, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    const f = await open(tmp, 'r'), header = Buffer.alloc(Math.min(size, 4096));
    try { await f.read(header); } finally { await f.close(); }
    if (!matchesMedia(header, type)) throw new HttpError(415, '파일의 내용이 확장자와 맞지 않습니다');
    if (!stillExists()) throw missing();
    const dest = fileAt(pid, key, name);
    mkdirSync(mediaDir(pid), { recursive: true, mode: 0o700 });
    renameSync(tmp, dest);
    try {
      const path = mediaPath(pid, key, name);
      return { id: say(`${type.startsWith('image/') ? '!' : ''}[${name}](<${path}>)`) };
    } catch (err) { rmSync(dest, { force: true }); throw err; }
  } finally { rmSync(tmp, { force: true }); }
}

export function byteRange(header: string | undefined, size: number): [number, number] | false | null {
  // 미디어 탐색에 필요한 단일 범위만 지원한다. 여러 범위는 무시한다.
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!m) return null;
  const [, from, to] = m;
  if (!from) return Number(to) > 0 ? [Math.max(0, size - Number(to)), size - 1] : false;
  const start = Number(from), end = to ? Math.min(Number(to), size - 1) : size - 1;
  return start < size && end >= start ? [start, end] : false;
}

export class ChatMedia {
  readonly ref: { pid: string; key: string; name: string };
  constructor(pid: string, key: string, name: string) { this.ref = { pid, key, name }; }
  async reply(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pid, key, name } = this.ref;
    if (!projectKey.test(pid) || !mediaKey.test(key) || !safeName(name)) throw missing();
    const type = mimeOf(name)!;
    let fd: number;
    try { fd = openSync(fileAt(pid, key, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { throw missing(); }
    let streamOwnsFd = false;
    try {
      const info = fstatSync(fd), size = info.size;
      if (!info.isFile() || !size || size > MAX_MEDIA) throw missing();
      res.setHeader('content-type', type);
      res.setHeader('cache-control', 'no-store');
      res.setHeader('accept-ranges', 'bytes');
      if (type === 'image/svg+xml') {
        // <img>는 SVG 스크립트/외부 리소스를 실행하지 않는다. 직접 탐색도 다운로드 및 sandbox로 막는다.
        res.setHeader('content-security-policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
        res.setHeader('content-disposition', 'attachment');
      }
      const range = req.method === 'HEAD' || req.headers['if-range'] ? null : byteRange(req.headers.range, size);
      if (range === false) { res.writeHead(416, { 'content-range': `bytes */${size}` }); res.end(); return; }
      const [start, end] = range ?? [0, size - 1];
      res.setHeader('content-length', end - start + 1);
      if (range) { res.statusCode = 206; res.setHeader('content-range', `bytes ${start}-${end}/${size}`); }
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = createReadStream('', { fd, start, end });
      streamOwnsFd = true;
      // 탐색을 바꾸거나 창을 닫아 브라우저가 중간에 끊어도 파일 스트림을 닫는다.
      await pipeline(stream, res).catch(() => {});
    } finally { if (!streamOwnsFd) closeSync(fd); }
  }
}
