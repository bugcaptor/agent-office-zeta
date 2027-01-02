import type { Goal } from './task-goals.ts';

/** 화면이 브라우저 알림으로 띄울 일. 글이나 경로, 오류는 싣지 않는다. 화면이 번호로 찾아 읽는다. */
export interface Notification {
  type: 'notification';
  /** 같은 일이면 같고, 실행이 다르면 다르다. 여러 화면이 한 번만 띄우는 데 쓴다. */
  id: string;
  projectId: string;
  kind: 'reply' | 'task-done' | 'task-failed' | 'task-review';
  taskId?: number;
}

export const replyNotice = (projectId: string, runId: string): Notification => ({ type: 'notification', id: `${runId}:reply`, projectId, kind: 'reply' });

/** 끝난 작업의 알림. 아직 끝나지 않았거나 멈춘 작업, 문제없이 통합을 기다리는 작업은 알리지 않는다. ref: 이 결과를 낳은 실행 */
export function taskNotice(t: { id: number; project_id: string }, goal: Goal | null, ref: string): Notification | null {
  if (!goal || goal.outcome === 'stopped' || goal.outcome === 'integration') return null;
  const kind = goal.outcome === 'success' ? 'task-done' : goal.outcome === 'failed' ? 'task-failed' : 'task-review';
  return { type: 'notification', id: `${ref}:${kind}`, projectId: t.project_id, kind, taskId: t.id };
}
