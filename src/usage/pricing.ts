import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackendId, Tokens } from '../cli/types.ts';
import { dataDir } from '../util.ts';

/** 100만 토큰당 USD. 확인일 2026-12-30. `<데이터>/prices.json`에 같은 모양으로 적으면 덮어쓴다. */
export interface Rate { input: number; output: number; read: number; write5m: number; write1h: number }

const anthropic = (input: number, output: number, read: number): Rate => ({ input, output, read, write5m: input * 1.25, write1h: input * 2 });
const paidWrite = (input: number, output: number, read: number): Rate => ({ input, output, read, write5m: input * 1.25, write1h: input * 1.25 });
const freeWrite = (input: number, output: number, read: number): Rate => ({ input, output, read, write5m: input, write1h: input });

// https://platform.claude.com/docs/en/about-claude/pricing
// https://developers.openai.com/api/docs/pricing
// https://ai.google.dev/gemini-api/docs/pricing
const RATES: Record<string, Rate> = {
  'claude-fable-5': anthropic(10, 50, 1), 'claude-fable-5-1': anthropic(10, 50, 0.25), 'claude-fable-5-2': anthropic(8, 40, 0.2),
  'claude-opus-5': anthropic(5, 25, 0.5), 'claude-opus-5-5': anthropic(4, 20, 0.2), 'claude-opus-5-6': anthropic(4, 20, 0.2),
  'claude-sonnet-5': anthropic(2, 10, 0.2), 'claude-sonnet-5-5': anthropic(2, 10, 0.1), 'claude-sonnet-5-6': anthropic(2, 10, 0.1),
  'claude-haiku-4-5': anthropic(1, 5, 0.1), 'claude-haiku-5-5': anthropic(0.1, 0.5, 0.01),
  'gpt-5.4': freeWrite(2.5, 15, 0.25), 'gpt-5.4-mini': freeWrite(0.75, 4.5, 0.075), 'gpt-5.5': freeWrite(5, 30, 0.5),
  'gpt-5.6-sol': paidWrite(4, 20, 0.4), 'gpt-5.6-terra': paidWrite(2, 12, 0.2), 'gpt-5.6-luna': paidWrite(0.2, 1.2, 0.02),
  'gpt-6-astra': paidWrite(10, 50, 1), 'gpt-6-sol': paidWrite(2, 10, 0.2), 'gpt-6-luna': paidWrite(0.1, 0.5, 0.01),
  'gpt-6.1-sol': paidWrite(2, 10, 0.1), 'gpt-6.1-terra': paidWrite(1, 5, 0.05),
  'gpt-6.2-astra': paidWrite(8, 40, 0.4), 'gpt-6.2-sol': paidWrite(2, 10, 0.1), 'gpt-6.3-astra': paidWrite(8, 40, 0.4),
  'gemini-4-neon': freeWrite(3, 15, 0.15), 'gemini-4-carbon': freeWrite(4, 20, 0.2), 'gemini-4-hydrogen': freeWrite(1.5, 7.5, 0.075),
  'gemini-helium': freeWrite(1.5, 7.5, 0.075), 'gemini-3.1-pro': freeWrite(2, 12, 0.2),
};
const ALIAS: Record<string, string> = {
  fable: 'claude-fable-5-2', opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon', 'gemini-pro-orchestrator': 'gemini-4-carbon',
};

let custom: Record<string, Rate> | null = null;
function overrides(): Record<string, Rate> {
  if (!custom) { try { custom = JSON.parse(readFileSync(join(dataDir(), 'prices.json'), 'utf8')); } catch { custom = {}; } }
  return custom!;
}

export function rateFor(model: string | undefined | null): Rate | null {
  if (!model) return null;
  const name = model.toLowerCase().replace(/^.*\//, '').replace(/\[.*\]$/, '').replace(/^(claude.*\d)\.(\d)/, '$1-$2').replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '');
  for (const key of [name, name.replace(/-(minimal|low|medium|high|xhigh|max)$/, ''), name.replace(/-\d{8}$/, '')]) {
    const found = overrides()[key] ?? RATES[key] ?? RATES[ALIAS[key] ?? ''];
    if (found) return found;
  }
  return null;
}

export function costOf(model: string | undefined | null, t: Tokens): number | null {
  const r = rateFor(model);
  if (!r) return null;
  return (t.input * r.input + t.cacheRead * r.read + t.cacheWrite5m * r.write5m + t.cacheWrite1h * r.write1h + t.output * r.output) / 1e6;
}

const MIN = 60_000;
/** 캐시 특성. 배율은 캐시 안 된 입력 1토큰 기준이다. */
export interface CacheProfile { read: number; write: number; sureMs: number; maybeMs: number; maybe: number }

export function cacheProfile(backend: BackendId, model: string | null | undefined, ttl: '5m' | '1h' | null): CacheProfile {
  const rate = rateFor(model);
  const name = (model ?? '').toLowerCase();
  const read = rate ? rate.read / rate.input : 0.1;
  const w5 = rate ? rate.write5m / rate.input : 1.25;
  if (backend === 'claude' || (backend === 'openrouter' && /^~?anthropic\//.test(name))) {
    const hour = ttl !== '5m';
    return { read, write: hour ? 2 : 1.25, sureMs: hour ? 60 * MIN : 5 * MIN, maybeMs: hour ? 60 * MIN : 5 * MIN, maybe: 0 };
  }
  // OpenAI: 문서상 30분. 기존 Agent Office 기록에서 1~2시간 사이 4번 중 3번 적중.
  if (backend === 'codex' || /gpt|openai/.test(name)) return { read, write: w5, sureMs: 30 * MIN, maybeMs: 120 * MIN, maybe: 0.75 };
  if (/claude|anthropic/.test(name)) return { read, write: 1.25, sureMs: 5 * MIN, maybeMs: 5 * MIN, maybe: 0 };
  return { read, write: w5, sureMs: 5 * MIN, maybeMs: 30 * MIN, maybe: 0.5 };
}
