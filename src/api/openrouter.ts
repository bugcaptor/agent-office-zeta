import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Access, LimitWindow, RunEvent, RunSpec, WorkModel } from '../cli/types.ts';
import { hasTokenCounts, noTokens } from '../cli/types.ts';
import { clip, dataDir, digest, errorText, writeAtomic } from '../util.ts';
import { secret } from './secrets.ts';
import { toolsFor, useTool } from './tools.ts';

const base = (): string => process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1';
const MAX_STEPS = 100;

interface Message { role: string; content: any; tool_calls?: any[]; tool_call_id?: string; reasoning_details?: any[] }
interface Saved { model: string; messages: Message[] }

const finite = (n: number | undefined): number | undefined => (Number.isFinite(n) ? n : undefined);
const file = (session: string): string => join(dataDir(), 'api-sessions', `${session.replace(/[^\w-]/g, '_')}.json`);

function headers(): Record<string, string> {
  const key = secret('openrouter');
  if (!key) throw new Error('OpenRouter API 키가 없습니다. 기기 화면에서 저장하거나 OPENROUTER_API_KEY를 설정하세요.');
  return { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
}

async function models(): Promise<any[]> {
  const r = await fetch(`${base()}/models`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`모델 목록을 받지 못했습니다 (${r.status})`);
  return ((await r.json()) as any).data;
}

let windows: { at: number; of: Map<string, number> } | null = null;
/** 모델의 문맥 한도. 실행을 기다리게 하지 않도록 받아 두기만 하고, 아직 없으면 다음 실행부터 알린다. */
function loadWindows(): void {
  if (windows && Date.now() - windows.at < 6 * 3_600_000) return;
  const mine = (windows = { at: Date.now(), of: windows?.of ?? new Map<string, number>() });
  models().then((list) => { mine.of = new Map(list.map((m) => [m.id, Math.min(m.context_length || Infinity, m.top_provider?.context_length || Infinity)])); }).catch(() => { mine.at = 0; });
}

export async function listWorkModels(): Promise<WorkModel[]> {
  return (await models()).filter((m: any) => m.supported_parameters?.includes('tools')).map((m: any): WorkModel => ({
    id: m.id, efforts: m.supported_parameters?.includes('reasoning') || m.supported_parameters?.includes('reasoning_effort') ? ['low', 'medium', 'high'] : [],
  })).sort((a, b) => a.id.localeCompare(b.id));
}

export async function keyLimits(): Promise<{ account: string; windows: LimitWindow[]; note?: string; spent: { day: number; month: number } }> {
  const r = await fetch(`${base()}/key`, { headers: headers(), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`키 정보를 받지 못했습니다 (${r.status})`);
  const d = ((await r.json()) as any).data;
  const usd = (n: number): string => `$${(n ?? 0).toFixed(2)}`;
  const used = d.limit ? d.limit - d.limit_remaining : 0;
  return {
    account: digest('openrouter', secret('openrouter')!), // 금액은 키마다 따로 센다
    spent: { day: d.usage_daily ?? 0, month: d.usage_monthly ?? 0 },
    windows: d.limit ? [{ name: `키 한도 ${usd(d.limit)}`, usedPercent: Math.round((used / d.limit) * 100), resetsAt: null }] : [],
    note: `실제 청구: 오늘 ${usd(d.usage_daily)} · 이번 주 ${usd(d.usage_weekly)} · 이번 달 ${usd(d.usage_monthly)}`,
  };
}

/**
 * Anthropic·Gemini·Qwen은 표시한 곳까지만 캐시한다. 시스템 프롬프트와 마지막 메시지에 표시하면
 * 다음 요청이 그 앞을 모두 읽는다. 사람 속도의 대화는 1시간, 도구를 연달아 부르는 작업은 5분으로 둔다.
 * OpenAI·DeepSeek 등은 표시 없이 스스로 캐시한다.
 */
export function withCacheMarks(model: string, messages: Message[], ttl: '5m' | '1h'): Message[] {
  if (!/^~?(anthropic|google|qwen|alibaba)\//.test(model)) return messages;
  const mark = { type: 'ephemeral', ...(ttl === '1h' && /anthropic\//.test(model) ? { ttl } : {}) };
  return messages.map((m, i) => {
    if ((i !== 0 && i !== messages.length - 1) || typeof m.content !== 'string' || !m.content) return m;
    return { ...m, content: [{ type: 'text', text: m.content, cache_control: mark }] };
  });
}

/** 도구를 부른 답을 되돌려줄 때 추론 블록이 원래 모양이어야 하므로 조각을 이어 붙인다. */
function mergeReasoning(all: any[], parts: any[]): void {
  for (const p of parts) {
    const old = all.find((x) => x.index === p.index && x.type === p.type);
    if (!old || p.index === undefined) { all.push({ ...p }); continue; }
    for (const [k, v] of Object.entries(p)) {
      if (['text', 'summary', 'data'].includes(k) && typeof v === 'string') old[k] = (old[k] ?? '') + v; else if (v != null) old[k] = v;
    }
  }
}

async function request(body: any, signal: AbortSignal, onText: (d: string) => void, onModel?: (id: string) => void): Promise<{ message: Message; usage: any; finish: string }> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${base()}/chat/completions`, { method: 'POST', headers: headers(), body: JSON.stringify({ ...body, stream: true }), signal });
    if (res.ok) break;
    const text = await res.text();
    // 아직 아무것도 내보내지 않았으므로 다시 보내도 안전하다.
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); signal.throwIfAborted(); continue; }
    let message = text;
    try { message = JSON.parse(text).error.message; } catch { /* 원문을 쓴다 */ }
    throw new Error(`OpenRouter ${res.status}: ${clip(message, 500)}`);
  }
  const message: Message = { role: 'assistant', content: '' };
  const calls: any[] = [], reasoning: any[] = [];
  let usage: any = null, finish = '', buffer = '', model: string | undefined;
  const decoder = new TextDecoder();
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
      const j = JSON.parse(line.slice(5));
      if (j.error) throw new Error(`OpenRouter: ${j.error.message}`);
      if (onModel && typeof j.model === 'string' && j.model && j.model !== model) onModel(model = j.model);
      if (j.usage) usage = j.usage;
      const c = j.choices?.[0];
      if (!c) continue;
      if (c.finish_reason) finish = c.finish_reason;
      const d = c.delta ?? {};
      if (d.content) { message.content += d.content; onText(d.content); }
      if (d.reasoning_details) mergeReasoning(reasoning, d.reasoning_details);
      for (const t of d.tool_calls ?? []) {
        const call = (calls[t.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (t.id) call.id = t.id;
        if (t.function?.name) call.function.name += t.function.name;
        if (t.function?.arguments) call.function.arguments += t.function.arguments;
      }
    }
  }
  if (!finish) throw new Error('OpenRouter 응답이 중간에 끊겼습니다');
  if (calls.length) message.tool_calls = calls.filter(Boolean);
  if (reasoning.length) message.reasoning_details = reasoning;
  return { message, usage, finish };
}

/** API 직접 호출. 대화는 요청 한 번, 작업은 도구를 다 쓸 때까지 반복한다. */
export async function runApi(spec: RunSpec, folder: { path: string; access: Access } | null, signal: AbortSignal, emit: (e: RunEvent) => void): Promise<{ text: string; error?: string }> {
  if (!spec.model) return { text: '', error: 'OpenRouter는 모델을 지정해야 합니다. 예: anthropic/claude-sonnet-5.6' };
  loadWindows();
  const session = spec.session ?? randomUUID();
  let messages: Message[] = [];
  if (spec.session) {
    try { messages = (JSON.parse(readFileSync(file(session), 'utf8')) as Saved).messages; } catch { return { text: '', error: 'session not found: 저장된 API 대화가 없습니다' }; }
  } else if (spec.system || folder) {
    messages.push({ role: 'system', content: [spec.system, folder && `You are a coding agent working in the folder ${folder.path} on ${process.platform}. Use the tools; paths are relative to that folder. When finished, reply with a short report of what you did and what you verified.`].filter(Boolean).join('\n\n') });
  }
  emit({ t: 'session', id: session, model: spec.model });
  messages.push({ role: 'user', content: spec.prompt });

  const tokens = noTokens();
  let cost = 0, priced = false, measured = false, context = 0, text = '', error: string | undefined;
  const ttl = folder ? '5m' : '1h';
  const anthropic = /^~?anthropic\//.test(spec.model);
  try {
    for (let step = 0; ; step++) {
      if (step >= MAX_STEPS) { error = `도구 호출이 ${MAX_STEPS}번을 넘어 멈췄습니다`; break; }
      if (step && text && !text.endsWith('\n')) emit({ t: 'text', delta: '\n\n' });
      const { message, usage, finish } = await request({
        model: spec.model, session_id: session, messages: withCacheMarks(spec.model, messages, ttl),
        ...(folder ? { tools: toolsFor(folder.access) } : {}), ...(spec.effort ? { reasoning: { effort: spec.effort } } : {}),
      }, signal, (delta) => emit({ t: 'text', delta }), spec.mode === 'chat' ? (model) => emit({ t: 'model', model }) : undefined).catch((e) => {
        emit({ t: 'usage-part', at: Date.now(), model: spec.model, tokens: null });
        throw e;
      });
      const u = usage ?? {}, read = u.prompt_tokens_details?.cached_tokens ?? 0, write = u.prompt_tokens_details?.cache_write_tokens ?? 0;
      const hour = anthropic && ttl === '1h';
      const part = { input: Math.max(0, (u.prompt_tokens ?? 0) - read - write), cacheRead: read, output: u.completion_tokens ?? 0,
        cacheWrite1h: hour ? write : 0, cacheWrite5m: hour ? 0 : write };
      tokens.input += part.input; tokens.cacheRead += part.cacheRead; tokens.output += part.output;
      tokens.cacheWrite5m += part.cacheWrite5m; tokens.cacheWrite1h += part.cacheWrite1h;
      const costUsd = Number.isFinite(u.cost) ? u.cost as number : undefined;
      if (costUsd !== undefined) { cost += costUsd; priced = true; }
      const observed = hasTokenCounts(u, 'prompt_tokens', 'completion_tokens');
      measured ||= observed || priced;
      emit({ t: 'usage-part', at: Date.now(), model: spec.model, tokens: observed ? part : null, costUsd });
      context = u.total_tokens ?? context;
      messages.push(message);
      text = message.content || text;
      if (!message.tool_calls?.length) { if (finish === 'length') error = '출력 한도에 걸려 답이 잘렸습니다'; break; }
      if (!folder) { error = '도구 없는 대화에서 도구를 불렀습니다'; messages.pop(); break; }
      for (const call of message.tool_calls) {
        let result: string;
        try {
          const args = JSON.parse(call.function.arguments || '{}');
          emit({ t: 'tool', name: call.function.name, detail: clip(String(args.command ?? args.path ?? args.pattern ?? ''), 200) });
          result = await useTool(call.function.name, args, folder.path, folder.access, signal, spec.runId);
        } catch (e) { result = `오류: ${errorText(e)}`; }
        messages.push({ role: 'tool', tool_call_id: call.id, content: result });
      }
      signal.throwIfAborted();
    }
  } catch (e) { error = signal.aborted ? '중단됨' : errorText(e); }
  // 답을 받지 못한 끝부분은 저장하지 않는다. 짝이 없는 도구 호출이 남으면 다음 요청이 거절된다.
  while (messages.length && messages.at(-1)!.role !== 'assistant') messages.pop();
  if (messages.at(-1)?.tool_calls) messages.pop();
  if (messages.some((m) => m.role === 'assistant')) writeAtomic(file(session), JSON.stringify({ model: spec.model, messages } satisfies Saved));
  if (measured) emit({ t: 'usage', tokens, cumulative: false, costUsd: priced ? cost : undefined, context: context || undefined, window: finite(windows?.of.get(spec.model)), model: spec.model, ttl: tokens.cacheWrite1h ? '1h' : undefined });
  return { text, error };
}
