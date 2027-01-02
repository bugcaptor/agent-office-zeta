import { constants, createReadStream, createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { FILE_MIME, MAX_MEDIA, mediaKey, mediaPath, mimeOf, projectKey, safeName } from '../../web/media-source.js';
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

/** 이름에 쓸 수 없는 글자를 바꾼다. 형식과 길이는 부르는 쪽이 확인한다. */
export const mediaName = (name: string): string => name.normalize('NFC').trim().replace(/[^\p{L}\p{N}\p{M} _.,()'&+-]/gu, '_');
/**
 * 허브와 어느 기기에나 둘 수 있는 파일 이름. 경로는 마지막 조각만 쓰고, 숨김 파일과 Windows의 예약된 이름을 피하며, 확장자를 남기고 줄인다.
 * 쓸 글자가 없으면 빈 문자열이다. 이미 고친 이름은 그대로 나온다.
 */
export function fileName(given: string): string {
  const clean = mediaName(given.split(/[\\/]/).at(-1)!).replace(/^[. ]+|[. ]+$/g, ''), found = extname(clean), ext = found.length <= 16 ? found : '';
  const fit = (s: string): string => s.slice(0, Math.min(56, 64 - ext.length)).replace(/[\uD800-\uDBFF]$/, '').replace(/[. ]+$/, '');
  const stem = fit(clean.slice(0, clean.length - ext.length));
  return `${/^(?:con|prn|aux|nul|(?:com|lpt)[\d¹²³])(?:\.|$)/i.test(stem) ? fit(`_${stem}`) : stem}${ext}`;
}

const missing = (): HttpError => new HttpError(404, '대화에 올린 파일이 없습니다');
const mediaDir = (pid: string): string => join(dataDir(), 'projects', pid, 'media');
const fileAt = (pid: string, key: string, name: string): string => join(mediaDir(pid), `${key}--${name}`);

/** 사람이 선택해 전송한 바이트만 보관한다. 작업 폴더/기기/URL에서 파일을 읽지 않는다. */
export async function sendMedia(req: IncomingMessage, pid: string, originalName: string, stillExists: () => boolean, say: (text: string) => number): Promise<{ id: number }> {
  if (!projectKey.test(pid)) throw missing();
  const name = mediaName(originalName);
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

/** 연 파일을 보내고 닫는다. 탐색(Range)과 HEAD를 지원한다. download: 저장할 이름 */
export async function sendFile(req: IncomingMessage, res: ServerResponse, file: FileHandle, size: number, type: string, download?: string): Promise<void> {
  try {
    res.setHeader('content-type', type);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('accept-ranges', 'bytes');
    // <img>는 SVG 스크립트/외부 리소스를 실행하지 않는다. 직접 탐색도 다운로드 및 sandbox로 막는다.
    if (type === 'image/svg+xml') res.setHeader('content-security-policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    // 확인하지 못한 내용은 어떤 경로로 열어도 문서나 스크립트가 되지 않게 한다.
    if (type === FILE_MIME) res.setHeader('content-security-policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
    if (download) res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(download).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`);
    else if (type === 'image/svg+xml') res.setHeader('content-disposition', 'attachment');
    const range = req.method === 'HEAD' || req.headers['if-range'] ? null : byteRange(req.headers.range, size);
    if (range === false) { res.writeHead(416, { 'content-range': `bytes */${size}` }); res.end(); return; }
    const [start, end] = range ?? [0, size - 1];
    res.setHeader('content-length', end - start + 1);
    if (range) { res.statusCode = 206; res.setHeader('content-range', `bytes ${start}-${end}/${size}`); }
    if (req.method === 'HEAD') { res.end(); return; }
    // 탐색을 바꾸거나 창을 닫아 브라우저가 중간에 끊어도 파일 스트림을 닫는다.
    await pipeline(createReadStream('', { fd: file, start, end }), res).catch(() => {});
  } finally { await file.close(); }
}

/** 파일을 직접 보내는 응답 */
export abstract class MediaReply { abstract reply(req: IncomingMessage, res: ServerResponse): Promise<void>; }

export class ChatMedia extends MediaReply {
  readonly ref: { pid: string; key: string; name: string };
  constructor(pid: string, key: string, name: string) { super(); this.ref = { pid, key, name }; }
  async reply(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pid, key, name } = this.ref;
    if (!projectKey.test(pid) || !mediaKey.test(key) || !safeName(name)) throw missing();
    let file: FileHandle;
    try { file = await open(fileAt(pid, key, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { throw missing(); }
    let size = 0;
    try { const info = await file.stat(); if (info.isFile() && info.size <= MAX_MEDIA) size = info.size; } finally { if (!size) await file.close(); }
    if (!size) throw missing();
    await sendFile(req, res, file, size, mimeOf(name)!);
  }
}

/** 시안. 지운 것과 없는 것은 store가 가려 알린다. */
export class ArtifactMedia extends MediaReply {
  private open: () => Promise<{ item: { name: string; mime: string; size: number }; file: FileHandle }>;
  private name: string;
  private download: boolean;
  constructor(open: ArtifactMedia['open'], name: string, download: boolean) { super(); this.open = open; this.name = name; this.download = download; }
  async reply(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { item, file } = await this.open();
    if (item.name !== this.name) { await file.close(); throw new HttpError(404, '시안이 없습니다'); }
    await sendFile(req, res, file, item.size, item.mime, this.download || item.mime === FILE_MIME ? item.name : undefined);
  }
}
