import type { IntegrationPhase } from '../../web/integration.js';
import type { TaskStatus } from './store.ts';
import type { Outcome } from './task-goals.ts';
import type { WorktreeRecord } from './worktrees.ts';

export type { IntegrationPhase };

/**
 * 작업을 마친 Worktree가 통합의 어느 단계에 있는지. 정상 대기와 실제 문제를 여기서만 가르고, 화면·CLI·총괄·알림은 모두 이 값을 쓴다.
 * 저장한 상태는 그대로(blocked와 worktree 기록) 두고 읽을 때 정하므로, 전에 저장한 작업과 이전 데몬도 그대로 맞는다.
 * reported: 지금 실행의 결과로 저장한 것. 작업자가 성공하지 않았으면 커밋이 있어도 통합 차례가 아니라 총괄이 정할 일이다.
 */
export function integrationPhase(status: TaskStatus, reported: Outcome | undefined, r: WorktreeRecord | undefined): IntegrationPhase | undefined {
  if (!r?.spec) return;
  if (r.status === 'integrated') return 'integrated';
  if (status !== 'blocked' && status !== 'failed') return;
  if (r.approval) return r.status === 'integrating' ? 'integrating' : 'queued';
  if (r.status === 'ready') return reported === 'integration' ? 'approval' : undefined;
  // 승인 없이 남은 integrating은 기기가 결과를 정하지 못한 통합이다.
  if (r.status === 'conflict' || r.status === 'integrating' || r.unmerged || r.retryIntegration || reported === 'integration') return 'attention';
}
/** 시키지 않아도 끝나는 단계 */
export const advancing = (p: IntegrationPhase | undefined): boolean => p === 'queued' || p === 'integrating';
/** 문제없이 통합만 남은 단계 */
export const awaiting = (p: IntegrationPhase | undefined): boolean => p === 'approval' || advancing(p);
