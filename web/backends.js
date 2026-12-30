/** 백엔드마다 고를 수 있는 생각 깊이. 화면과 허브가 함께 쓴다. */
export const EFFORTS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['minimal', 'low', 'medium', 'high', 'xhigh'], pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['low', 'medium', 'high'], openrouter: ['minimal', 'low', 'medium', 'high'],
};
// Antigravity CLI 1.6.6의 모델 ID ↔ Effort 변형. 별도 --effort 선택지와는 다르다.
const AGY_VARIANTS = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'], 'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-helium': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-argon': ['low', 'medium', 'high'], 'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-3.1-pro': ['low', 'high'], 'gemini-3-1-pro': ['low', 'high'], 'gemini-3.5-flash': ['extra-low', 'low'],
  'gemini-3.6-flash': ['low', 'medium', 'high'], 'gemini-3.7-flash': ['low', 'medium', 'high'], 'gemini-3.8-flash': ['low', 'medium', 'high'],
  'claude-opus-5-5': ['low', 'medium', 'high', 'max'], 'claude-sonnet-5-5': ['low', 'medium', 'high', 'max'],
};
const AGY_MODEL_EFFORT = new Map(Object.entries(AGY_VARIANTS).flatMap(([id, efforts]) => efforts.map((e) => [`${id}-${e}`, e])));
export const encodedEffort = (backend, model) => backend === 'agy' ? AGY_MODEL_EFFORT.get(model) ?? null : null;
/** 표시용으로 확인된 값. 설정 화면과 실행 옵션 검증은 기존 EFFORTS를 사용한다. */
export const namedEffort = (backend, effort) => (EFFORTS[backend]?.includes(effort) || (backend === 'agy' && ['none', 'xhigh', 'max'].includes(effort))) ? effort : null;

/** 맡기면 내용을 받게 되는 곳 */
export const RECEIVER = { claude: 'Anthropic', codex: 'OpenAI', pi: 'Pi에 연결한 제공자', agy: 'Google', openrouter: 'OpenRouter와 그 모델의 제공자' };
