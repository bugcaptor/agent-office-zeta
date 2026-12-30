/** 백엔드마다 고를 수 있는 생각 깊이. 화면과 허브가 함께 쓴다. */
export const EFFORTS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['minimal', 'low', 'medium', 'high', 'xhigh'], pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['low', 'medium', 'high'], openrouter: ['minimal', 'low', 'medium', 'high'],
};
/** 맡기면 내용을 받게 되는 곳 */
export const RECEIVER = { claude: 'Anthropic', codex: 'OpenAI', pi: 'Pi에 연결한 제공자', agy: 'Google', openrouter: 'OpenRouter와 그 모델의 제공자' };
