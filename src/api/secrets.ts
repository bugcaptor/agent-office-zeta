import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackendId } from '../cli/types.ts';
import { dataDir, writeAtomic } from '../util.ts';

const ENV: Partial<Record<BackendId, string>> = { openrouter: 'OPENROUTER_API_KEY' };
const file = (): string => join(dataDir(), 'secrets.json');
const saved = (): Record<string, string> => { try { return JSON.parse(readFileSync(file(), 'utf8')); } catch { return {}; } };

/** 화면에서 저장한 키가 환경 변수보다 먼저다. 값은 어떤 API로도 돌려주지 않는다. */
export const secret = (b: BackendId): string | null => saved()[b] || process.env[ENV[b] ?? ''] || null;
export const secretSource = (b: BackendId): string | null => (saved()[b] ? '저장된 키' : process.env[ENV[b] ?? ''] ? '환경 변수' : null);

export function setSecret(b: BackendId, key: string): void {
  const all = saved();
  if (key) all[b] = key; else delete all[b];
  writeAtomic(file(), JSON.stringify(all));
}
