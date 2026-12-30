import type { Tokens } from '../cli/types.ts';
import { RUN_END, type Store } from '../hub/store.ts';
import { costOf } from './pricing.ts';

export interface DailyCost { costUsd: number | null; incomplete: boolean }

/** 보고된 금액이 우선이다. 토큰까지 못 받은 응답은 0으로 추정하지 않는다. */
export function usageCost(model: string | null, tokens: Tokens | null, reported: number | null): number | null {
  if (reported !== null && Number.isFinite(reported) && reported >= 0) return reported;
  if (!tokens) return null;
  return Object.values(tokens).every((n) => n === 0) ? 0 : costOf(model, tokens);
}

/** 브라우저가 계산한 현지 자정부터 허브의 현재 시각까지. 작업 목록이 아닌 runs의 프로젝트 범위를 쓴다. */
export function projectDailyCost(store: Store, projectId: string, since: number, now: number): DailyCost {
  const { n, priced, cost } = store.one<{ n: number; priced: number; cost: number }>(`
    WITH day(since, now) AS (VALUES (?, ?)),
    relevant AS (
      SELECT r.id, r.started_at, r.ended_at, r.usage_at, r.cost_usd,
        r.input+r.cache_read+r.cache_write_5m+r.cache_write_1h+r.output>0 OR r.cost_usd>0 AS legacy_measured,
        EXISTS(SELECT 1 FROM usage_parts WHERE run_id=r.id) AS sampled
      FROM day CROSS JOIN runs r
      WHERE r.project_id=? AND ${RUN_END}>=day.since AND r.started_at<=day.now
    ), entries(cost) AS (
      SELECT p.cost_usd FROM relevant r JOIN usage_parts p ON p.run_id=r.id CROSS JOIN day
      WHERE p.at BETWEEN day.since AND day.now
      UNION ALL
      SELECT CASE WHEN NOT r.sampled AND r.started_at>=day.since AND (
        r.usage_at IS NOT NULL OR r.legacy_measured
      ) THEN r.cost_usd END
      FROM relevant r CROSS JOIN day
      -- 합계만 있는 자정 경과 실행은 나눌 근거가 없다. 개별 응답을 이미 셌다면 합계를 더하지 않는다.
      WHERE (NOT r.sampled AND coalesce(r.usage_at, r.ended_at, day.now) BETWEEN day.since AND day.now)
         OR (r.sampled AND r.usage_at IS NULL)
    )
    SELECT count(*) AS n, count(cost) AS priced, coalesce(sum(cost),0) AS cost FROM entries`, since, now, projectId)!;
  return { costUsd: n && !priced ? null : cost, incomplete: n !== priced };
}
