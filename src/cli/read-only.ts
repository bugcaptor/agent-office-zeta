import { HttpError } from '../util.ts';
import type { BackendId, RunSpec } from './types.ts';

// Only AOZ's own allowlisted file tools are currently an enforcement boundary.
// CLI permission/plan flags do not attest to the absence of hooks or extensions.
export const READ_ONLY_PROTOCOL = 1;
export const READ_ONLY_BACKEND = 'openrouter' satisfies BackendId;
export const READ_ONLY_SWITCH_DENIED = '읽기 전용 작업은 다른 서비스로 전환할 수 없습니다';
export const READ_ONLY_UPGRADE = '읽기 전용 실행을 지원하는 AOZ로 실행 기기를 업데이트하세요';
export const READ_ONLY_UNSUPPORTED = '이 백엔드는 강제 읽기 전용 실행을 지원하지 않습니다 (지원: OpenRouter)';

export function validateReadOnlyRun(spec: RunSpec): void {
  if (spec.readOnly === undefined || spec.readOnly === false) return;
  if (spec.readOnly !== true || spec.mode !== 'work' || typeof spec.folderId !== 'string' || !spec.folderId || spec.worktree !== undefined || spec.skill !== undefined)
    throw new HttpError(400, '읽기 전용 실행에는 등록된 작업 폴더가 필요하며 Worktree·스킬을 함께 사용할 수 없습니다');
  if (spec.backend !== READ_ONLY_BACKEND) throw new HttpError(409, READ_ONLY_UNSUPPORTED);
  if (typeof spec.model !== 'string' || !spec.model.trim()) throw new HttpError(409, '읽기 전용 OpenRouter 작업에는 모델이 필요합니다');
}
