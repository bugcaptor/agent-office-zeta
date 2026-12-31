import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { rename, WINDOWS } from './platform.ts';

export const PACKAGE = 'agent-office-zeta';
export const DATA_EPOCH = 6;
export const MAX_BUNDLE = 32 * 1024 * 1024;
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

export interface Release { version: string; sha256: string }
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

export function safePath(name: string): boolean {
  const parts = name.split('/');
  return name === 'package.json' || (name.length <= 240 && parts.length >= 2 && TREE.has(parts[0]) &&
    parts.every((p) => /^[A-Za-z0-9_@.-]+$/.test(p) && !['.', '..', '.git', '.bin'].includes(p)));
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
