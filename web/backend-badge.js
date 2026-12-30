import { html, LABEL } from '/lib.js';

// 모델 ID나 제공자가 아니라 실제 실행 백엔드 ID로 고른다. OpenRouter는 CLI가 아닌 API다.
const MARK = { claude: 'CC', codex: 'CX', agy: 'AG', pi: 'Pi', openrouter: 'OR' };

/** 항상 백엔드 이름 옆에 둔다. 그 텍스트가 접근성 이름을 전달하므로 배지는 다시 읽지 않는다. */
export function BackendBadge({ backend }) {
  if (!Object.hasOwn(MARK, backend)) return null;
  return html`<span class="backend-badge" data-mark=${MARK[backend]} title=${LABEL[backend]} aria-hidden="true" />`;
}
