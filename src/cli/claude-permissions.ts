import { clip } from '../util.ts';
import type { Access, ClaudeFullPermissionMode, ClaudePermissionMode, PermissionDenial } from './types.ts';

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

/** 새 세션과 --resume에 똑같이 적용한다. 설정이나 세션의 기본 모드에 맡기지 않는다. */
export function claudePermissions(access: Access, choice?: ClaudeFullPermissionMode): { permissionMode: ClaudePermissionMode; args: string[] } {
  const permissionMode = access === 'full' && choice === 'bypassPermissions' ? choice : access === 'full' || access === 'work' ? 'auto' : 'dontAsk';
  const args = ['--permission-mode', permissionMode, '--permission-prompts', 'none'];
  if (permissionMode === 'dontAsk') {
    const tools = [...READ_TOOLS].join(',');
    // --allowedTools는 승인 규칙일 뿐이다. 도구 목록과 실행 통로도 별도로 닫는다.
    args.push('--tools', tools, '--allowedTools', tools, '--setting-sources', '', '--restricted', '--safe-mode',
      '--strict-mcp-config', '--disable-slash-commands', '--no-chrome');
  } else {
    // full의 기본 auto와 work는 같은 인자를 쓴다. AOZ는 새 허용 규칙을 넣지 않는다.
    args.push('--setting-sources', 'user,project,local');
    if (permissionMode === 'bypassPermissions') args.push('--allow-dangerously-skip-permissions');
  }
  return { permissionMode, args };
}

interface Call { order: number; parent: string | null; name: string; input: unknown }
// CLI의 분류값만 남긴다. 원문 거부 메시지, 명령과 파일 내용은 다시 저장하지 않는다.
const tag = (v: unknown): string | undefined => typeof v === 'string' && /^[\w.-]{1,80}$/.test(v) ? v : undefined;
const key = ({ name, input, parent }: Call): string => JSON.stringify([parent, name, input], (_k, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);

/** CLI가 성공으로 끝나도 도구는 거부됐을 수 있다. 같은 호출이 나중에 성공한 경우만 복구로 본다. */
export class ClaudeDenials {
  private calls = new Map<string, Call>();
  private successes = new Set<string>();
  private refusals = new Map<string, PermissionDenial>();
  private readOnly: boolean;

  constructor(readOnly: boolean) { this.readOnly = readOnly; }

  observe(m: any): void {
    if (m.type !== 'assistant' && m.type !== 'user') return;
    const content = Array.isArray(m.message?.content) ? m.message.content : [];
    if (m.type === 'assistant') {
      for (const b of content) {
        if (b?.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string' || this.calls.has(b.id)) continue;
        this.calls.set(b.id, { order: this.calls.size, parent: m.parent_tool_use_id ?? null, name: b.name, input: b.input });
        // 도구 목록에서 빠진 호출은 CLI의 permission_denials에 들어가지 않는다.
        if (this.readOnly && !READ_TOOLS.has(b.name)) this.refusals.set(b.id, { tool: clip(b.name, 100), category: 'read_only' });
      }
      return;
    }
    for (const b of content) if (b?.type === 'tool_result' && !b.is_error && this.calls.has(b.tool_use_id)) this.successes.add(b.tool_use_id);
    if (!Array.isArray(m.tool_result_meta)) return;
    for (const info of m.tool_result_meta) {
      const call = this.calls.get(info?.id);
      if (!call || this.refusals.get(info.id)?.category === 'read_only') continue;
      const decision = info.permission_decision;
      let category = tag(info.non_execution_kind);
      if (decision?.decision !== 'reject' && category !== 'permission-rule') {
        // 도구 전체가 거부되면 2.1.358은 이 오류만 보낸다. 단순히 없는 도구라면 권한 거부로 보지 않는다.
        const disabled = info.call_ended === 'target_unavailable' && content.some((b: any) => b?.type === 'tool_result'
          && b.tool_use_id === info.id && b.is_error === true && typeof b.content === 'string'
          && b.content.includes(`No such tool available: ${call.name}. ${call.name} is disabled for this session`));
        if (!disabled) continue;
        category = 'tool_disabled';
      }
      const source = tag(decision?.source), reason = tag(decision?.reason_type), refusedBy = tag(info.refused_by);
      this.refusals.set(info.id, { tool: clip(call.name, 100), ...(category ? { category } : {}), ...(source ? { source } : {}),
        ...(reason ? { reason } : {}), ...(refusedBy ? { refusedBy } : {}) });
    }
  }

  unresolved(denials: unknown): PermissionDenial[] {
    const details = new Map<string, PermissionDenial>();
    const add = (d: PermissionDenial): void => { if (details.size < 20) details.set(JSON.stringify(d), d); };
    const refusals = new Map(this.refusals);
    if (Array.isArray(denials)) for (const d of denials) {
      const id = d?.tool_use_id, call = this.calls.get(id);
      const detail = { tool: clip(call?.name ?? (typeof d?.tool_name === 'string' ? d.tool_name : '(알 수 없는 도구)'), 100) };
      if (!call) add(detail);
      else if (!refusals.has(id)) refusals.set(id, detail);
    }
    if (!refusals.size) return [...details.values()];
    const deniedNames = new Set([...refusals.keys()].map((id) => this.calls.get(id)!.name));
    const successes = new Map<string, number>();
    for (const id of this.successes) {
      const call = this.calls.get(id)!;
      if (!deniedNames.has(call.name)) continue;
      const k = key(call);
      successes.set(k, Math.max(successes.get(k) ?? -1, call.order));
    }
    for (const [id, detail] of refusals) {
      const call = this.calls.get(id)!;
      if (detail.category !== 'read_only' && (successes.get(key(call)) ?? -1) > call.order) continue;
      add(detail);
    }
    return [...details.values()];
  }
}
