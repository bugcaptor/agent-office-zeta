import { clip, HttpError } from '../util.ts';
import { READ_ONLY_UNSUPPORTED } from './read-only.ts';
import { ClaudeDenials, claudePermissions } from './claude-permissions.ts';
import { effectiveAccess, hasTokenCounts, noTokens, type Adapter, type CliId, type LimitWindow, type PermissionDenial, type RunEvent, type RunSpec } from './types.ts';

// Legacy folder-level flags do not certify a CLI for lock-free execution.
function rejectReadOnlyCli(spec: RunSpec): void {
  if (spec.readOnly !== undefined && spec.readOnly !== false) throw new HttpError(409, READ_ONLY_UNSUPPORTED);
}

/** 총괄과 작업자 모두 CLI의 원래 시스템 프롬프트를 그대로 쓰고, AOZ의 안내는 새 세션의 첫 메시지 앞에 싣는다. */
const inline = (spec: RunSpec): string =>
  spec.system && !spec.session ? `<system>\n${spec.system}\n</system>\n\n${spec.prompt}` : spec.prompt;

function toolDetail(input: any): string {
  if (!input || typeof input !== 'object') return clip(String(input ?? ''), 200);
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.description ?? input.prompt;
  return clip(typeof v === 'string' ? v : JSON.stringify(v ?? input), 200);
}

const WINDOW_NAMES: Record<string, string> = { five_hour: '5시간', seven_day: '주간', seven_day_opus: '주간 Opus', seven_day_sonnet: '주간 Sonnet' };

const claude: Adapter = {
  id: 'claude', label: 'Claude Code',
  launch(spec, { access, claudePermissionMode, newSession }) {
    rejectReadOnlyCli(spec);
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    args.push(...(spec.session ? ['--resume', spec.session] : ['--session-id', newSession]));
    if (spec.model) args.push('--model', spec.model);
    if (spec.effort) args.push('--effort', spec.effort);
    const permissions = claudePermissions(effectiveAccess(access), spec.mode === 'image' ? undefined : claudePermissionMode);
    args.push(...permissions.args);
    return { args, stdin: inline(spec), permissionMode: permissions.permissionMode };
  },
  parser(spec, _newSession, access) {
    let text = '', final: string | null = null, error: string | undefined, done = false, context = 0, model: string | undefined, chatModel: string | undefined;
    let permissionDenials: PermissionDenial[] = [], quotaRejected = false;
    const denials = spec.mode === 'image' ? null : new ClaudeDenials(effectiveAccess(access) === 'read');
    return {
      line(m) {
        const out: RunEvent[] = [];
        denials?.observe(m);
        // 하위 에이전트가 낸 줄은 문맥 크기나 본문이 아니다.
        const main = !m.parent_tool_use_id;
        if (m.type === 'system' && m.subtype === 'init' && main) {
          model = chatModel = m.model;
          out.push({ t: 'session', id: m.session_id, model,
            ...(typeof m.permissionMode === 'string' ? { permissionMode: clip(m.permissionMode, 40) } : {}),
            ...(typeof m.claude_code_version === 'string' ? { cliVersion: clip(m.claude_code_version, 80) } : {}),
            ...(typeof m.cwd === 'string' ? { cliCwd: clip(m.cwd, 2000) } : {}) });
        }
        else if (m.type === 'stream_event' && main && m.event?.type === 'content_block_delta' && m.event.delta?.type === 'text_delta') {
          text += m.event.delta.text; out.push({ t: 'text', delta: m.event.delta.text });
        } else if (m.type === 'stream_event' && main && m.event?.type === 'message_start' && text && !text.endsWith('\n\n')) {
          text += '\n\n'; out.push({ t: 'text', delta: '\n\n' });
        } else if (m.type === 'assistant' && main) {
          const reported = m.message?.model;
          if (spec.mode !== 'image' && typeof reported === 'string' && reported && reported !== chatModel && reported !== '<synthetic>') out.push({ t: 'model', model: chatModel = reported });
          const u = m.message?.usage;
          if (u) context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
          for (const b of m.message?.content ?? []) if (b.type === 'tool_use') out.push({ t: 'tool', name: b.name, detail: toolDetail(b.input) });
        } else if (m.type === 'rate_limit_event') {
          const info = m.rate_limit_info;
          quotaRejected = info?.status === 'rejected' && info?.isUsingOverage !== true;
          const windows: LimitWindow[] = Object.entries(info?.unifiedWindows ?? {}).map(([k, w]: [string, any]) => ({
            name: WINDOW_NAMES[k] ?? k, usedPercent: Math.round((w.utilization ?? 0) * 100), resetsAt: w.resetsAt ? w.resetsAt * 1000 : null }));
          if (windows.length) out.push({ t: 'limits', windows });
        } else if (m.type === 'result') {
          done = true;
          permissionDenials = denials?.unresolved(m.permission_denials) ?? [];
          const u = m.usage ?? {};
          const c = u.cache_creation ?? {};
          const w1h = c.ephemeral_1h_input_tokens ?? 0;
          const w5m = c.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens ?? 0) - w1h);
          if (Number.isFinite(m.total_cost_usd) || hasTokenCounts(u, 'input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens')) {
            out.push({ t: 'usage', cumulative: false, costUsd: m.total_cost_usd, costCumulative: true, context: context || undefined, window: m.modelUsage?.[model ?? '']?.contextWindow, model,
              ttl: w1h ? '1h' : w5m ? '5m' : undefined,
              tokens: { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite5m: w5m, cacheWrite1h: w1h, output: u.output_tokens ?? 0 } });
          }
          if (m.is_error || m.subtype !== 'success') error = m.result || m.errors?.join('\n') || m.subtype;
          else final = m.result ?? '';
        }
        return out;
      },
      result: () => ({ text: spec.mode !== 'image' ? final ?? '' : final || text.trim(), error, done, ...(quotaRejected && (error || !final?.trim()) ? { failure: 'subscription' } : {}), ...(permissionDenials.length ? { permissionDenials } : {}) }),
    };
  },
};

/** `codex exec --effort`는 0.180부터 있다. 그 전 버전은 모르는 옵션이라며 끝나고, 그 뒤는 `-c`를 옛 방식이라고 알린다. */
const codexEffortFlag = (version?: string | null): boolean => {
  const [major, minor] = (version ?? '').split('.').map(Number);
  return major > 0 || minor >= 180;
};

const codex: Adapter = {
  id: 'codex', label: 'Codex',
  launch(spec, { access, version }) {
    rejectReadOnlyCli(spec);
    const args = ['exec'];
    // No interactive approval or sandbox escalation for a portrait.
    if (spec.mode === 'image') { args.unshift('-a', 'never'); args.push('-s', 'workspace-write', '--ephemeral'); }
    else if (access === 'read') args.push('-s', 'read-only');
    else if (access === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
    else args.push('--approve-for-me');
    args.push('--json', '--skip-git-repo-check');
    if (spec.model) args.push('-m', spec.model);
    if (spec.effort) args.push(...(codexEffortFlag(version) ? ['--effort', spec.effort] : ['-c', `model_reasoning_effort=${spec.effort}`]));
    args.push(...(spec.session ? ['resume', spec.session, '-'] : ['-']));
    return { args, stdin: inline(spec) };
  },
  parser(spec) {
    let text = '', last = '', error: string | undefined, done = false;
    return {
      line(m) {
        const out: RunEvent[] = [];
        if (m.type === 'thread.started') {
          out.push({ t: 'session', id: m.thread_id, model: spec.model });
          if (spec.mode !== 'image' && typeof m.model === 'string' && m.model) out.push({ t: 'model', model: m.model });
        } else if (m.type === 'item.completed' && m.item?.type === 'agent_message') {
          last = m.item.text; const delta = (text ? '\n\n' : '') + last; text += delta; out.push({ t: 'text', delta });
        } else if (m.type === 'item.started' && m.item && !['agent_message', 'reasoning'].includes(m.item.type)) {
          if (spec.mode !== 'image') last = '';
          if (m.item.type !== 'tool_call') out.push({ t: 'tool', name: m.item.type, detail: clip(m.item.command ?? m.item.query ?? m.item.tool ?? '', 200) });
        } else if (m.type === 'item.completed' && m.item?.type === 'file_change') {
          out.push({ t: 'tool', name: 'file_change', detail: clip((m.item.changes ?? []).map((c: any) => c.path).join(', '), 200) });
        } else if (m.type === 'turn.completed') {
          done = true;
          const u = m.usage ?? {};
          const cached = u.cached_input_tokens ?? 0, write = u.cache_write_input_tokens ?? 0;
          if (hasTokenCounts(u, 'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens')) {
            out.push({ t: 'usage', cumulative: true, model: spec.model,
              tokens: { ...noTokens(), input: Math.max(0, (u.input_tokens ?? 0) - cached - write), cacheRead: cached, cacheWrite5m: write, output: u.output_tokens ?? 0 } });
          }
        } else if (m.type === 'turn.failed') error = m.error?.message ?? '실패';
        else if (m.type === 'error') error = m.message;
        return out;
      },
      result: () => ({ text: last.trim(), error: done ? undefined : error, done }),
    };
  },
};

const pi: Adapter = {
  id: 'pi', label: 'Pi',
  launch(spec, { access, newSession }) {
    rejectReadOnlyCli(spec);
    // --session-id는 이어 갈 세션이 없으면 말없이 빈 세션을 만든다.
    const args = ['-p', '--mode', 'json', ...(spec.session ? ['--session', spec.session] : ['--session-id', newSession])];
    if (spec.model) args.push('--model', spec.model);
    if (spec.effort) args.push('--thinking', spec.effort);
    if (access === 'read') args.push('--tools', 'read,grep,find,ls', '--no-mcp');
    return { args, stdin: inline(spec) };
  },
  parser(spec, newSession) {
    let text = '', last = '', error: string | undefined, done = false, context = 0, cost = 0, model: string | undefined, chatModel: string | undefined, named = false, measured = false;
    const sum = noTokens();
    return {
      line(m) {
        const out: RunEvent[] = [];
        if (!named) { named = true; out.push({ t: 'session', id: spec.session ?? newSession }); }
        const a = m.message;
        const reported = a?.role === 'assistant' && typeof a.provider === 'string' && a.provider && typeof a.model === 'string' && a.model ? `${a.provider}/${a.model}` : undefined;
        if (spec.mode !== 'image' && reported && reported !== chatModel && (m.type === 'message_start' || m.type === 'message_end')) out.push({ t: 'model', model: chatModel = reported });
        if (m.type === 'message_update' && m.assistantMessageEvent?.type === 'text_delta') {
          text += m.assistantMessageEvent.delta; out.push({ t: 'text', delta: m.assistantMessageEvent.delta });
        } else if (m.type === 'tool_execution_start') {
          if (spec.mode !== 'image') last = '';
          out.push({ t: 'tool', name: m.toolName, detail: toolDetail(m.args) });
        } else if (m.type === 'message_end' && a?.role === 'assistant') {
          const u = a.usage ?? {};
          model = reported ?? model;
          const tokens = { input: u.input ?? 0, cacheRead: u.cacheRead ?? 0, output: u.output ?? 0,
            cacheWrite1h: u.cacheWrite1h ?? 0, cacheWrite5m: (u.cacheWrite ?? 0) - (u.cacheWrite1h ?? 0) };
          sum.input += tokens.input; sum.cacheRead += tokens.cacheRead; sum.output += tokens.output;
          sum.cacheWrite1h += tokens.cacheWrite1h; sum.cacheWrite5m += tokens.cacheWrite5m;
          const costUsd = u.cost?.total || undefined; // Pi는 가격 미상도 0으로 내므로, 그때는 기존 단가를 찾는다.
          cost += costUsd ?? 0;
          const interrupted = a.stopReason === 'error' || a.stopReason === 'aborted';
          const observed = interrupted ? Object.values(tokens).some((n) => n > 0) : hasTokenCounts(u, 'input', 'cacheRead', 'cacheWrite', 'output');
          measured ||= observed || costUsd !== undefined;
          out.push({ t: 'usage-part', at: Date.now(), model, tokens: observed ? tokens : null, costUsd });
          context = u.totalTokens || context;
          const answer = (a.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
          last = spec.mode !== 'image' ? answer : answer || last;
          error = a.stopReason === 'error' || a.stopReason === 'aborted' ? a.errorMessage ?? a.stopReason : undefined;
          if (text && !text.endsWith('\n\n')) { text += '\n\n'; out.push({ t: 'text', delta: '\n\n' }); }
        } else if (m.type === 'agent_end') {
          done = true;
          if (measured) out.push({ t: 'usage', cumulative: false, tokens: { ...sum }, costUsd: cost || undefined, context: context || undefined, model });
        }
        return out;
      },
      result: () => ({ text: spec.mode !== 'image' ? last : last || text.trim(), error, done }),
    };
  },
};

const agy: Adapter = {
  id: 'agy', label: 'Antigravity',
  launch(spec, { access }) {
    rejectReadOnlyCli(spec);
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (spec.session) args.push('--conversation', spec.session);
    if (spec.model) args.push('--model', spec.model);
    if (spec.effort) args.push('--effort', spec.effort);
    if (spec.mode === 'image') args.push('--mode', 'accept-edits', '--sandbox', '--disable-slash-commands', '--no-server');
    else if (access === 'read') args.push('--mode', 'plan', '--sandbox');
    else if (access === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--mode', 'auto');
    return { args, stdin: JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: inline(spec) }] } }) + '\n' };
  },
  parser(spec) {
    let text = '', last = '', error: string | undefined, done = false, context = 0, measured = false;
    const sum = noTokens();
    return {
      line(m) {
        const out: RunEvent[] = [];
        if (m.event === 'init') {
          out.push({ t: 'session', id: m.conversation_id, model: spec.model });
          if (spec.mode !== 'image' && typeof m.model === 'string' && m.model) out.push({ t: 'model', model: m.model });
        } else if (m.event === 'step_update') {
          const s = m.step_update ?? {};
          if (s.step_type === 'agent_response') {
            if (s.text_delta) { last += s.text_delta; text += s.text_delta; out.push({ t: 'text', delta: s.text_delta }); }
            const u = s.usage;
            if (hasTokenCounts(u, 'input_tokens', 'cache_read_tokens', 'output_tokens')) {
              measured = true;
              const tokens = { ...noTokens(), input: u.input_tokens ?? 0, cacheRead: u.cache_read_tokens ?? 0, output: u.output_tokens ?? 0 };
              sum.input += tokens.input; sum.cacheRead += tokens.cacheRead; sum.output += tokens.output;
              context = tokens.input + tokens.cacheRead + tokens.output;
              out.push({ t: 'usage-part', at: Date.now(), model: spec.model, tokens });
            }
          } else if (s.step_type === 'tool' && s.state === 'ACTIVE') {
            last = '';
            out.push({ t: 'tool', name: s.tool_name ?? 'tool', detail: toolDetail(Object.values(s.tool_info?.parameters ?? {})[0] ?? '') });
          }
        } else if (m.event === 'result') {
          done = true;
          const r = m.result ?? {};
          // result의 usage는 대화 누적이라 단계별 값의 합을 쓴다.
          if (r.status !== 'SUCCESS') {
            error = r.error || r.status;
            out.push({ t: 'usage-part', at: Date.now(), model: spec.model, tokens: null });
          }
          if (measured) out.push({ t: 'usage', cumulative: false, model: spec.model, tokens: { ...sum }, context: context || undefined });
        }
        return out;
      },
      result: () => ({ text: (spec.mode !== 'image' ? last : last || text).trim(), error, done }),
    };
  },
};

export const ADAPTERS: Record<CliId, Adapter> = { claude, codex, pi, agy };
