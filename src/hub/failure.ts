/** CLI와 API가 돌려준 오류 문구에서 세션을 더 쓸 수 없는 경우를 가려낸다. */

const LOST = /no (conversation|session) found|session found in different project|session.{0,40}not found|not found.{0,40}(session|thread|conversation)|no rollout found|(thread|conversation).{0,80}not found/i;
const OVERFLOW = [
  /prompt is too long|input (is|was) too long|input length and .{0,20}max_tokens.{0,20} exceed/i, // Anthropic, claude
  /maximum context length|context.length.exceeded|exceeds? (the|your|this model'?s?)?.{0,30}context (window|length|limit|size)/i, // OpenAI, OpenRouter
  /ran out of room in the model'?s context window|input exceeds the maximum length/i, // codex
  /input token count.{0,40}exceeds|exceeds the maximum number of (input )?tokens/i, // Gemini, agy
  /too many tokens in|context (window|size).{0,30}(exceeded|too small|full)|request_too_large|^OpenRouter 413:/i, // 로컬 서버 등
];
/** 분당 토큰 제한도 "too large"라고 말하지만 기다리면 풀린다. */
const RATE = /per (min|day|hour)|rate.?limit|\bTPM\b|quota/i;

/** overflow: 문맥 한도를 넘음. lost: 세션이 없음. 둘 다 같은 세션으로는 다시 보내도 실패한다. */
export function broken(error: string | null | undefined): 'overflow' | 'lost' | null {
  if (!error) return null;
  if (!RATE.test(error) && OVERFLOW.some((r) => r.test(error))) return 'overflow';
  return LOST.test(error) ? 'lost' : null;
}

/** 초과 오류가 알려 준 모델 한도 */
export function windowIn(error: string): number | null {
  const m = /maximum context length (?:is|of) ([\d,]+)|> ([\d,]+)(?: maximum)?|(?:maximum number of (?:input )?tokens allowed|context (?:window|size)(?: of| is)?)\D{0,4}([\d,]+)/i.exec(error);
  const n = Number((m?.[1] ?? m?.[2] ?? m?.[3] ?? '').replace(/,/g, ''));
  return n >= 2_000 ? n : null;
}
