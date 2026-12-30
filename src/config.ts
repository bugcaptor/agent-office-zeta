import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, writeAtomic } from './util.ts';

/** 이 컴퓨터의 설정. 처음에는 localhost에만 열려 있다. lan: 열어 둔 LAN 네트워크 (192.168.0.0/24) */
export interface Config { tailnet: boolean; lan: string[]; setup: boolean }

const file = (): string => join(dataDir(), 'config.json');
export function readConfig(): Config {
  let c: any = {};
  try { c = JSON.parse(readFileSync(file(), 'utf8')); } catch { /* 처음 */ }
  return { tailnet: c?.tailnet === true, lan: Array.isArray(c?.lan) ? c.lan.map(String) : [], setup: c?.setup === true };
}
export function saveConfig(change: Partial<Config>): Config {
  const next = { ...readConfig(), ...change };
  writeAtomic(file(), JSON.stringify(next));
  return next;
}
