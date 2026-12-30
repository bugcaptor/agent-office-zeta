import { encodedEffort, namedEffort } from '../../web/backends.js';
import type { BackendId } from '../cli/types.ts';
import type { RunRow, Task } from './store.ts';

/** 목록에서도 실행의 긴 프롬프트나 권한 기록을 읽지 않는다. JSON null(기본값)은 키 없음(미확인)과 다르다. */
export const RUN_DISPLAY = `r.backend AS runBackend, r.started_at AS runStartedAt, r.status AS runStatus,
  coalesce(json_extract(r.meta,'$.taskModel.id'), nullif(r.model,'')) AS runModel,
  json_type(r.meta,'$.taskModel.id')='text' AS modelReported,
  coalesce(r.meta -> '$.effort', r.meta -> '$.quota.effort') AS runEffort`;
export interface RunDisplay {
  runBackend: BackendId | null; runStartedAt: number | null; runStatus: RunRow['status'] | null;
  runModel: string | null; modelReported: number | null; runEffort: string | null;
}

type EffortState = 'configured' | 'model' | 'auto' | 'unsupported' | 'unknown';
function effortView(backend: BackendId, model: string | null, value: unknown, reported = false): { effort: string | null; effortState: EffortState } {
  const embedded = encodedEffort(backend, model), effort = typeof value === 'string' && value.trim() ? value.trim() : null;
  if (embedded && (reported || !effort || effort === embedded)) return { effort: embedded, effortState: 'model' };
  // AGY의 이미지 전용 모델에는 별도 추론 강도 선택이 없다. 모르는 모델을 미지원으로 단정하지 않는다.
  if (backend === 'agy' && model === 'gemini-3-pro-image') return { effort: null, effortState: 'unsupported' };
  if (effort) {
    // 실행에 넘긴 값과 공급자가 적용한 값은 다를 수 있다. 일반 설정 목록에 없다고 추측해서 숨기지 않는다.
    return { effort, effortState: backend === 'agy' && !namedEffort(backend, effort) ? 'unsupported' : 'configured' };
  }
  return { effort: null, effortState: value === null || value === '' ? 'auto' : 'unknown' };
}

export function lastTaskExecution(run: RunDisplay | null) {
  if (!run?.runBackend || run.runStartedAt === null || !run.runStatus) return null;
  const { runBackend: backend, runModel: model, runStartedAt: startedAt, runStatus: status } = run;
  return { backend, model, ...effortView(backend, model, run.runEffort === null ? undefined : JSON.parse(run.runEffort), !!run.modelReported), startedAt, status };
}

export function taskDisplay(t: Pick<Task, 'status' | 'backend' | 'model' | 'effort'>, last: ReturnType<typeof lastTaskExecution>) {
  const { backend } = t, model = t.model || null;
  if (t.status === 'queued') return { source: 'next' as const, backend, model, ...effortView(backend, model, t.effort) };
  if (last) return { source: 'last' as const, ...last };
  // 실행이 없으면 작업에 저장된 CLI/모델 설정만 보여 준다. 설정을 과거 실행의 강도로 표시하지 않는다.
  return { source: 'none' as const, backend, model, effort: null, effortState: 'unknown' as const };
}
