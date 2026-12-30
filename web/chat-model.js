import { EFFORTS, html, LABEL, useBus, useState } from '/lib.js';
import { BackendBadge } from '/backend-badge.js';

const effortOf = (backend, effort) => EFFORTS[backend]?.includes(effort) ? effort : null;
const shortModel = (id) => id.split('/').at(-1) || id;
function modelEffort(backend, model) {
  const suffix = model && /(?:[:\s-]([a-z]+)|\(([a-z]+)\)|\[([a-z]+)\])$/i.exec(shortModel(model));
  return suffix ? effortOf(backend, (suffix[1] ?? suffix[2] ?? suffix[3]).toLowerCase()) : null;
}
const backendName = (backend) => LABEL[backend] ?? backend;
const unnamed = (backend) => backend === 'openrouter' ? '모델 미지정' : '기본 모델';
const full = (backend, model, effort) => `${backendName(backend)} · ${model ?? unnamed(backend)}${effort && effort !== modelEffort(backend, model) ? ` · ${effort}` : ''}`;

/** 모델만 바뀌는 스트림 이벤트는 대화 기록을 다시 읽거나 그리지 않는다. */
export function ChatModel({ project: p, execution }) {
  const [latest, setLatest] = useState(null);
  useBus((e) => { if (e.type === 'chat-model' && e.projectId === p.id) setLatest(e); });
  const runId = execution?.runId;
  const snapshot = execution?.reported;
  const reported = runId && latest?.runId === runId && latest.reported.seq > (snapshot?.seq ?? 0) ? latest.reported : snapshot;
  const { backend, model: requested, effort: requestedEffort } = execution ?? p;
  const model = reported?.id ?? requested;
  const embedded = modelEffort(backend, model), effort = effortOf(backend, requestedEffort);
  const settingEffort = effortOf(p.backend, p.effort) ?? modelEffort(p.backend, p.model);
  const different = execution && (backend !== p.backend || requested !== p.model ||
    (p.model && reported && model !== p.model) || (requestedEffort !== undefined && requestedEffort !== p.effort) ||
    (reported && embedded && settingEffort && embedded !== settingEffort));
  const label = p.solo ? '대화 모델' : '오케스트레이터';
  const source = execution ? reported ? (runId ? '실행 보고' : '최근 보고') : (runId ? '실행 요청' : '최근 요청') : '설정';
  const lines = [
    reported && { label: source, backend, text: full(backend, model, null) },
    execution && { label: reported ? (runId ? '실행 요청' : '최근 요청') : source, backend, text: full(backend, requested, effort) },
    { label: '설정', backend: p.backend, text: full(p.backend, p.model, effortOf(p.backend, p.effort)) },
  ].filter(Boolean);
  return html`<details class="chat-model">
    <summary title=${[label, ...lines.map((line) => `${line.label}: ${line.text}`)].join('\n')}>
      <span>${label}</span><${BackendBadge} backend=${backend} /><span class="chat-model-name">${backendName(backend)} · ${model ? shortModel(model) : unnamed(backend)}</span>
      ${effort && !embedded && html`<span>· ${effort}${reported ? ' 요청' : ''}</span>`}
      <span class="chat-model-source">${source}${different ? ' · 설정과 다름' : ''}</span>
    </summary>
    <div class="chat-model-details">${lines.map((line) => html`<div key=${line.label}>${line.label}: <${BackendBadge} backend=${line.backend} />${line.text}</div>`)}</div>
  </details>`;
}
