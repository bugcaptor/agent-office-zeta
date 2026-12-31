/** Wire format: no file paths, configuration, or skill body. IDs select a file revision, not a permission. */
export const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_ID = /^[a-f0-9]{48}$/;
export const SKILL_PAGE = 16;
export const SKILL_QUERY_LIMIT = 120;
export const SKILL_SWITCH_DENIED = '스킬을 지정한 작업은 다른 CLI/API로 바꿀 수 없습니다. 새 실행 대상을 확인한 뒤 별도 작업을 만드세요';

export const SKILL_ISSUES = ['link-skipped', 'unsupported-source', 'project-not-trusted', 'invalid-metadata', 'limit-reached', 'unreadable'] as const;
export type SkillIssue = typeof SKILL_ISSUES[number];
export type SkillState = 'candidate' | 'disabled' | 'ambiguous';
export interface SkillItem { id?: string; name: string; description?: string; scope: 'user' | 'project'; state: SkillState }

/** Both boundaries project a small, plain routing hint; do not expose markup, paths, or recognizable credentials.
 * Arbitrary prose can still be malicious or contain sensitive information; it is never an instruction. */
export function skillHint(value: string): string {
  return value.slice(0, 1024)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/(?:\b(?:authorization|[\w-]*(?:password|passwd|secret|token|api[-_ ]?key))["']?\s*[:=]\s*(?:["']?bearer\s+)?|\bbearer\s+)(?:"[^"]*"|'[^']*'|[^,;\s]+)/gi, ' [redacted] ')
    .replace(/\b(?:sk[-_][\w-]{6,}|(?:gh[pousr]_|github_pat_|xox[bpaors]-|AKIA)[\w-]{6,}|[\da-z_+=-]{30,})\b/gi, ' [redacted] ')
    .replace(/[^\s<>"'`]*[/\\][^\s<>"'`]*/g, ' [path omitted] ')
    .replace(/<[^>]*>|`[^`]*`/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}\p{Zs}.,!?()·\[\]-]/gu, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 280);
}
