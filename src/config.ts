import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, writeAtomic } from './util.ts';

/** 구독 사용량이 모자랄 것 같으면 작업을 세워 둘지, 한도마다 얼마(%)를 남겨 둘지 */
export interface QuotaPolicy { hold: boolean; reserve: number }
/** 이 컴퓨터의 설정. 처음에는 localhost에만 열려 있다. lan: 열어 둔 LAN 네트워크 (192.168.0.0/24) */
export interface WorktreePolicy { enabled: boolean; max: number }
export interface WorktreeOverride { enabled: boolean | null; max: number | null }
export const WORKTREE_MAX = 8;
export const isWorktreeMax = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= WORKTREE_MAX;
export interface Config { tailnet: boolean; lan: string[]; setup: boolean; quota: QuotaPolicy; worktree: WorktreePolicy; projectWorktrees: Record<string, WorktreeOverride> }

const file = (): string => join(dataDir(), 'config.json');
export function readConfig(): Config {
  let c: any = {};
  try { c = JSON.parse(readFileSync(file(), 'utf8')); } catch { /* 처음 */ }
  const projectWorktrees = Object.fromEntries(Object.entries(c?.projectWorktrees ?? {}).flatMap(([id, entry]) => {
    const v = entry as Partial<WorktreeOverride> | null;
    const enabled = typeof v?.enabled === 'boolean' ? v.enabled : null, max = isWorktreeMax(v?.max) ? v.max : null;
    return enabled === null && max === null ? [] : [[id, { enabled, max }]];
  }));
  return { tailnet: c?.tailnet === true, lan: Array.isArray(c?.lan) ? c.lan.map(String) : [], setup: c?.setup === true,
    quota: { hold: c?.quota?.hold !== false, reserve: Number.isInteger(c?.quota?.reserve) && c.quota.reserve >= 0 && c.quota.reserve <= 50 ? c.quota.reserve : 5 },
    worktree: { enabled: c?.worktree?.enabled === true, max: isWorktreeMax(c?.worktree?.max) ? c.worktree.max : 3 }, projectWorktrees };
}
export function saveConfig(change: Partial<Config>): Config {
  const next = { ...readConfig(), ...change };
  writeAtomic(file(), JSON.stringify(next));
  return next;
}
