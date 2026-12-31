import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { rename, WINDOWS } from './platform.ts';

export const PACKAGE = 'agent-office-zeta';
export const DATA_EPOCH = 6;
export const MAX_BUNDLE = 32 * 1024 * 1024;
const MAX_VALIDITY = 31 * 24 * 60 * 60 * 1000;
const TREE = new Set(['bin', 'src', 'web', 'node_modules']);
export const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** Stable SemVer only. No prerelease, build alias, coercion or leading zeros. */
export function stable(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value) && !/\s/.test(value);
}
export function compare(a: string, b: string): number {
  if (!stable(a) || !stable(b)) throw new Error('안정 버전 형식이 아닙니다');
  const aa = a.split('.').map(BigInt), bb = b.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] > bb[i] ? 1 : -1;
  return 0;
}

export interface Manifest { package: typeof PACKAGE; channel: 'stable'; format: 1; dataEpoch: typeof DATA_EPOCH; version: string; issuedAt: number; expiresAt: number; bytes: number; sha256: string }
export interface Release { version: string; sha256: string }
export function pinnedKey(pem: Buffer): KeyObject {
  const text = pem.toString('utf8');
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/.test(text)) throw new Error('Ed25519 공개키 PEM이 필요합니다 (개인키 금지)');
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 공개키만 사용할 수 있습니다');
  return key;
}
export function manifest(raw: Buffer, signature: Buffer, key: KeyObject, now = Date.now()): Manifest {
  if (signature.length !== 64 || !verify(null, raw, key, signature)) throw new Error('안정 릴리스 서명을 확인하지 못했습니다');
  const m = JSON.parse(raw.toString('utf8'));
  if (m?.package !== PACKAGE || m.channel !== 'stable' || m.format !== 1 || m.dataEpoch !== DATA_EPOCH || !stable(m.version) ||
    !Number.isSafeInteger(m.issuedAt) || !Number.isSafeInteger(m.expiresAt) || m.issuedAt > now + 5 * 60_000 || m.expiresAt <= now ||
    m.expiresAt <= m.issuedAt || m.expiresAt - m.issuedAt > MAX_VALIDITY || !Number.isSafeInteger(m.bytes) || m.bytes <= 0 ||
    m.bytes > MAX_BUNDLE || typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('릴리스 채널, 호환성, 유효 기간 또는 형식이 맞지 않습니다');
  return m;
}

/** Open the file once with no symlink following or blocking on a FIFO. */
export function bounded(file: string, limit: number): Buffer {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > limit) throw new Error('일반 파일이 아니거나 크기 한도를 넘었습니다');
    const out = Buffer.alloc(s.size);
    for (let n = 0; n < out.length;) {
      const got = readSync(fd, out, n, out.length - n, null);
      if (!got) throw new Error('읽는 동안 업데이트 파일이 바뀌었습니다');
      n += got;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null)) throw new Error('읽는 동안 업데이트 파일이 바뀌었습니다');
    return out;
  } finally { closeSync(fd); }
}

export function readManifest(inbox: string, key: KeyObject): Manifest {
  return manifest(bounded(join(inbox, 'manifest.json'), 4096), bounded(join(inbox, 'manifest.sig'), 64), key);
}

export function safePath(name: string): boolean {
  const parts = name.split('/');
  return name === 'package.json' || (name.length <= 240 && parts.length >= 2 && TREE.has(parts[0]) &&
    parts.every((p) => /^[A-Za-z0-9_@.-]+$/.test(p) && !['.', '..', '.git', '.bin'].includes(p)));
}

/** No tar, links, native plugins or package lifecycle execution; the signed blob describes regular files only. */
export function unpack(inbox: string, target: string, m: Manifest): string[] {
  const raw = bounded(join(inbox, 'bundle.json'), m.bytes);
  if (raw.length !== m.bytes || sha(raw) !== m.sha256) throw new Error('업데이트 묶음의 해시 또는 크기가 다릅니다');
  const list = JSON.parse(raw.toString('utf8'));
  if (!Array.isArray(list) || list.length > 10_000 || JSON.stringify(list) !== raw.toString('utf8')) throw new Error('업데이트 파일 목록이 올바르지 않습니다');
  const seen = new Set<string>();
  let version: string | undefined;
  for (const f of list) {
    if (!Array.isArray(f) || f.length !== 2 || typeof f[0] !== 'string' || !safePath(f[0]) || seen.has(f[0].toLowerCase()) ||
      typeof f[1] !== 'string' || /[^A-Za-z0-9+/=]/.test(f[1]) || /\.(?:node|dll|dylib|so)$/i.test(f[0])) throw new Error('지원하지 않는 업데이트 파일입니다');
    const data = Buffer.from(f[1], 'base64');
    if (data.toString('base64') !== f[1]) throw new Error('업데이트 파일 인코딩이 올바르지 않습니다');
    seen.add(f[0].toLowerCase());
    if (f[0] === 'package.json') {
      const p = JSON.parse(data.toString('utf8'));
      if (p.name !== PACKAGE) throw new Error('다른 패키지입니다');
      version = p.version;
    }
    const file = join(target, f[0]);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, data, { mode: 0o600, flag: 'wx', flush: true });
  }
  if (version !== m.version || !['bin/aoz.mjs', 'src/main.ts', 'web/index.html'].every((f) => seen.has(f))) throw new Error('릴리스의 버전 또는 필수 파일이 맞지 않습니다');
  return list.map(([path]) => path);
}

/** Recheck the runnable tree against the previously authenticated artifact hash, even on a cold start. */
export function verifyTree(dir: string, paths: unknown, expected: Release): void {
  const broken = (): never => { throw new Error('준비된 릴리스 파일이 검증한 묶음과 다릅니다'); };
  if (!Array.isArray(paths) || paths.length > 10_000 || !paths.every((p) => typeof p === 'string' && safePath(p)) || new Set(paths).size !== paths.length) return broken();
  const names = new Set<string>(paths), data = new Map<string, string>();
  const dirs = new Set<string>();
  for (const file of names) for (let p = dirname(file); p !== '.'; p = dirname(p)) dirs.add(p);
  let budget = MAX_BUNDLE;
  const walk = (prefix: string): void => {
    for (const ent of readdirSync(join(dir, prefix), { withFileTypes: true })) {
      const name = prefix + ent.name;
      if (name === '.verified.json' && ent.isFile()) continue;
      if (ent.isDirectory() && dirs.has(name)) walk(`${name}/`);
      else if (ent.isFile() && names.has(name)) {
        const file = bounded(join(dir, name), Math.floor(budget * 3 / 4)).toString('base64');
        budget -= file.length;
        data.set(name, file);
      } else broken();
    }
  };
  walk('');
  if (data.size !== paths.length || sha(Buffer.from(JSON.stringify(paths.map((p) => [p, data.get(p)])))) !== expected.sha256) broken();
}

export function syncDirectory(path: string): void {
  if (WINDOWS) return; // a directory cannot be flushed there; NTFS journals the rename itself
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function durable(file: string, value: unknown): void {
  const tmp = join(dirname(file), `.state-${randomUUID()}`);
  try { writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true }); rename(tmp, file); syncDirectory(dirname(file)); }
  finally { rmSync(tmp, { force: true }); }
}
