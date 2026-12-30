import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, writeAtomic } from './util.ts';

/** 구독 사용량이 모자랄 것 같으면 작업을 세워 둘지, 한도마다 얼마(%)를 남겨 둘지 */
export interface QuotaPolicy { hold: boolean; reserve: number }
/** 이 컴퓨터의 설정. 처음에는 localhost에만 열려 있다. lan: 열어 둔 LAN 네트워크 (192.168.0.0/24) */
export interface Config { tailnet: boolean; lan: string[]; setup: boolean; quota: QuotaPolicy }

const file = (): string => join(dataDir(), 'config.json');
export function readConfig(): Config {
  let c: any = {};
  try { c = JSON.parse(readFileSync(file(), 'utf8')); } catch { /* 처음 */ }
  return { tailnet: c?.tailnet === true, lan: Array.isArray(c?.lan) ? c.lan.map(String) : [], setup: c?.setup === true,
    quota: { hold: c?.quota?.hold !== false, reserve: Number.isInteger(c?.quota?.reserve) && c.quota.reserve >= 0 && c.quota.reserve <= 50 ? c.quota.reserve : 5 } };
}
export function saveConfig(change: Partial<Config>): Config {
  const next = { ...readConfig(), ...change };
  writeAtomic(file(), JSON.stringify(next));
  return next;
}
