import type { CacheProfile } from '../usage/pricing.ts';

/** 한 대화가 앞으로 몇 턴 더 쓰일지. 기존 Agent Office 기록의 평균(272턴, 대화 81개)에서 왔다. */
const TURNS_AHEAD = 4;
export const DEFAULT_OPEN_TOKENS = 6_000;
const MIN = 60_000;

export interface State {
  /** 지금 문맥 토큰 */
  tokens: number;
  /** 새로 열 때 드는 토큰. 직전에 열었을 때의 실측값 */
  openTokens: number;
  /** 이번에 보낼 입력의 어림 토큰 */
  incoming: number;
  idleMs: number;
  /** 지금까지의 대화를 요약이 모두 덮었는지 */
  summarized: boolean;
  /** 요약이 덮지 않은 대화가 새 세션에 원문으로 다 실리는지 */
  complete: boolean;
  /** 이 지점의 요약에 실패했는지. 새 말이 오가기 전에는 거듭하지 않는다. */
  failed: boolean;
  /** 거듭 실패해 요약을 포기했는지 */
  gaveUp: boolean;
  /** 프로젝트의 상한과 모델 한도 가운데 작은 쪽 */
  maxContext: number;
  /** 모델의 문맥 한도. 모르면 null */
  window: number | null;
  cache: CacheProfile;
}

/** 모델 한도에서 답과 요약이 쓸 자리를 남긴다. */
export const roomIn = (window: number): number => Math.floor(window * 0.8);
/** 보내기 전의 어림. 한글은 한 글자가 3바이트에 1토큰 안팎이다. */
export const guessTokens = (bytes: number): number => Math.ceil(bytes / 3);

export const hitChance = (c: CacheProfile, idleMs: number): number => (idleMs < c.sureMs ? 1 : idleMs < c.maybeMs ? c.maybe : 0);

/** 이어 가는 비용과 새로 여는 비용을 견준다. 단위는 캐시 안 된 입력 토큰. */
export function costs(s: State): { resume: number; fresh: number } {
  const p = hitChance(s.cache, s.idleMs), later = s.cache.read * (TURNS_AHEAD - 1);
  return { resume: s.tokens * (p * s.cache.read + (1 - p) * s.cache.write + later), fresh: s.openTokens * (s.cache.write + later) };
}

export interface Choice { fresh: boolean; compact?: boolean; reason: string }

/** 요약이 덮지 않은 앞 내용은 스스로 버리지 않는다. 먼저 요약하거나 이어 간다. */
export function decide(s: State): Choice {
  const hot = hitChance(s.cache, s.idleMs) === 1, safe = s.summarized || s.complete || s.gaveUp;
  // 연 지 얼마 안 된 세션은 새로 열어도 줄지 않는다.
  const grown = s.tokens >= s.openTokens * 1.25;
  const tight = s.window !== null && s.tokens + s.incoming > s.window * 0.9;
  if (grown && (tight || s.tokens >= s.maxContext)) {
    const reason = tight ? '모델의 문맥 한도에 가까움' : '문맥 상한을 넘음';
    if (s.summarized || s.gaveUp || (s.complete && !hot)) return { fresh: true, reason };
    if (!s.failed) return { fresh: false, compact: true, reason: `${reason}, 먼저 요약함` };
    return tight ? { fresh: true, reason } : { fresh: false, reason: '요약하지 못해 이어 감' };
  }
  if (s.summarized && grown && s.tokens >= s.maxContext * 0.75) return { fresh: true, reason: '요약을 마친 긴 대화' };
  // 캐시가 살아 있으면 상한까지는 원문을 그대로 들고 간다. 조금 싸지자고 대화 중에 앞 내용을 버리지 않는다.
  if (hot) return { fresh: false, reason: '캐시로 이어 감' };
  const c = costs(s);
  if (c.resume <= c.fresh) return { fresh: false, reason: '짧아서 이어 감' };
  return safe ? { fresh: true, reason: '캐시가 식음' } : { fresh: false, reason: '요약하지 못한 내용이 있어 이어 감' };
}

/** 캐시가 살아 있을 때 미리 요약한다. 식은 뒤의 요약은 전체를 다시 읽는 값을 낸다. */
export function compactDue(s: State): boolean {
  if (s.summarized || s.failed || s.idleMs >= s.cache.sureMs * 0.9) return false;
  if (s.tokens >= s.maxContext * 0.75 && s.idleMs >= Math.min(MIN, s.cache.sureMs / 5)) return true;
  return s.tokens > s.openTokens * 1.5 && s.tokens - s.openTokens > 4_000 && s.idleMs >= (s.cache.sureMs * 2) / 3;
}
