import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';

export const VERSION = '0.4.12';
export const DEFAULT_PORT = 7790;

export const dataDir = (): string => process.env.AOZ_HOME || join(homedir(), '.agent-office-zeta');
export const machineName = (): string => hostname().replace(/\.(local|lan)$/i, '');

export const id = (prefix: string): string => `${prefix}_${randomBytes(6).toString('hex')}`;
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const bytes = (s: string): number => Buffer.byteLength(s);
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 글자 단위로 자른다. 잘렸으면 끝에 표시를 남긴다. */
export function clip(text: string, max: number, mark = '…'): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('') + mark;
}

export function writeAtomic(file: string, data: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode });
  renameSync(tmp, file);
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function log(...parts: unknown[]): void {
  console.log(new Date().toISOString(), ...parts);
}

/** 이름이나 헤더가 아니라 내용으로 그림 형식을 가린다. */
export function imageType(b: Buffer): string | null {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** 되돌릴 수 없는 짧은 값. 같은지 견주는 데만 쓴다. */
export const digest = (...parts: string[]): string => sha256(JSON.stringify(parts)).slice(0, 16);
