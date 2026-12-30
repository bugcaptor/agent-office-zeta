import { api, Dialog, Field, html, Icon, LABEL, RECEIVER, toast, useData, useState, when } from '/lib.js';
import { BackendBadge } from '/backend-badge.js';
import { brainName } from '/fallback.js';
import { backendName, defaultModelName } from '/model-label.js';

export function ExecutionEditor({ task: t, online, onSaved }) {
  const [open, setOpen] = useState(false), edit = t.executionEdit;
  if (!edit) return null;
  const why = edit.mode === 'locked' ? '이어서 하는 작업입니다. 기존 세션과 모델의 호환성을 확인할 수 없어 실행 설정을 바꿀 수 없습니다.' :
    !online ? '실행 기기가 오프라인입니다. 연결되면 실행 설정을 바꿀 수 있습니다.' :
    !edit.backends.length ? '이 기기와 폴더에서 선택할 수 있는 CLI/API가 없습니다.' : '';
  return html`<div class="stack" data-row="execution-settings"><div class="buttons"><button type="button" disabled=${!!why} onClick=${() => setOpen(true)}><${Icon} name="settings" />실행 설정 변경</button>${why && html`<small class="dim">${why}</small>`}</div>
    ${open && !why && html`<${ExecutionDialog} task=${t} onClose=${() => setOpen(false)} onSaved=${() => { setOpen(false); onSaved(); }} />`}</div>`;
}

function ExecutionDialog({ task: t, onClose, onSaved }) {
  const { mode, backends, pin: pinSet, revision } = t.executionEdit;
  const [backend, setBackend] = useState(backends.some((b) => b.id === t.backend) ? t.backend : backends[0].id);
  const [model, setModel] = useState(backend === t.backend ? t.model ?? '' : ''), [effort, setEffort] = useState(backend === t.backend ? t.effort ?? '' : '');
  const [pin, setPin] = useState(''), [confirmed, confirm] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const { data, error: listError, reload } = useData(`/tasks/${t.id}/execution?backend=${encodeURIComponent(backend)}`);
  const picked = data?.models.find((m) => m.id === model), efforts = picked?.efforts ?? [];
  const valid = !!picked || (!model && data?.defaultModel), effortValid = !effort || efforts.includes(effort);
  const outside = backend !== t.backend || (['pi', 'openrouter'].includes(backend) && (model || null) !== t.model);
  const dirty = backend !== t.backend || (model || null) !== t.model || (effort || null) !== t.effort;
  const ready = !busy && !listError && valid && effortValid && dirty && (!outside || (pinSet && pin && confirmed));
  const reset = () => { setError(''); setPin(''); confirm(false); };
  const close = () => { if (!busy) onClose(); };
  const save = async (e) => {
    e.preventDefault(); if (!ready) return;
    setBusy(true);
    try {
      await api('POST', `/tasks/${t.id}/execution`, { backend, model: model || null, effort: effort || null, revision, ...(outside ? { pin, confirmed } : {}) });
      toast('이 작업의 실행 설정을 변경했습니다'); onSaved();
    } catch (err) { setError(err.message); setPin(''); confirm(false); }
    finally { setBusy(false); }
  };
  return html`<${Dialog} title="실행 설정 변경" onClose=${close}><form class="stack" onSubmit=${save}>
    <p>${mode === 'effort' ? '이어서 하는 작업입니다. CLI와 모델은 그대로 두고 현재 세션의 effort만 바꿀 수 있습니다.' : '이 작업에만 적용됩니다. 지시, 폴더, 대기 순서는 그대로입니다.'}</p>
    <${Field} label="CLI / API"><select value=${backend} disabled=${busy || mode === 'effort'} onChange=${(e) => { setBackend(e.target.value); setModel(''); setEffort(''); reset(); }}>
      ${backends.map((b) => html`<option key=${b.id} value=${b.id}>${b.label || LABEL[b.id]}</option>`)}</select><//>
    <${Field} label="모델"><select value=${model} disabled=${busy || !data || !!listError || mode === 'effort'} onChange=${(e) => { setModel(e.target.value); setEffort(''); reset(); }}>
      ${!picked && model && html`<option value=${model} disabled>${model} (선택할 수 없음)</option>`}
      ${(data?.defaultModel || !model) && html`<option value="" disabled=${!data?.defaultModel}>${data?.defaultModel ? 'CLI 기본 모델' : '모델을 고르세요'}</option>`}
      ${data?.models.map((m) => html`<option key=${m.id} value=${m.id}>${m.id}</option>`)}</select><//>
    ${listError ? html`<div class="buttons"><small class="bad-text" role="alert">${listError}</small><button type="button" onClick=${reload}>다시 읽기</button></div>` : !data && html`<small class="dim" role="status">실행 기기에서 모델을 읽는 중입니다…</small>`}
    <${Field} label="Effort (생각 깊이)" hint=${data && !efforts.length ? '선택한 모델에서 확인된 effort가 없어 기본값만 저장할 수 있습니다.' : ''}>
      <select value=${effort} disabled=${busy || !valid || !!listError} onChange=${(e) => { setEffort(e.target.value); setError(''); }}>
        <option value="">기본값</option>${effort && !effortValid && html`<option value=${effort} disabled>${effort} (지원 확인 안 됨)</option>`}${efforts.map((e) => html`<option key=${e} value=${e}>${e}</option>`)}</select><//>
    ${outside && html`<div class="outside stack"><p>저장하면 이 작업의 제목과 지시, 작업 중 읽는 폴더의 내용이 <b>${RECEIVER[backend]}</b>(으)로 전달될 수 있습니다. 폴더 권한은 바뀌지 않습니다.${backend === 'openrouter' ? ' 사용량에 따라 비용이 청구됩니다.' : ''}</p>
      ${pinSet ? html`<label class="check"><input type="checkbox" checked=${confirmed} disabled=${busy} onChange=${(e) => confirm(e.target.checked)} /> 이 작업의 내용 전달에 동의합니다</label>
        <${Field} label="대체 AI 승인 암호"><input type="password" autocomplete="off" value=${pin} disabled=${busy} onInput=${(e) => setPin(e.target.value)} /><//>` : html`<p class="dim">다른 서비스에 맡기려면 먼저 설정 > 대체 AI 서비스에서 승인 암호를 정하세요.</p>`}</div>`}
    ${error && html`<p class="bad-text" role="alert">${error}</p>`}
    <div class="buttons"><button class="primary" disabled=${!ready}>저장</button><button type="button" class="quiet" disabled=${busy} onClick=${close}>취소</button></div>
    <small class="dim">저장하면 새 설정으로 구독 한도를 다시 확인합니다. 실행 조건이 맞으면 바로 시작할 수 있습니다.</small>
  </form><//>`;
}

export function ExecutionLog({ body }) {
  const { from, to } = JSON.parse(body);
  return html`<p><b>실행 설정 변경:</b> ${brainName(from)} → ${brainName(to)}</p>`;
}

const effortText = {
  auto: '자동 (기본값)', unsupported: '미지원', unknown: '미확인', model: '모델명에 포함',
};

export function TaskModel({ execution: x, detail = false }) {
  const model = x.model ?? (x.source === 'next' ? `(${defaultModelName(x.backend)})` : '(모델 기록 없음)');
  const effort = x.effortState === 'configured' ? x.effort : effortText[x.effortState];
  const hint = x.effortState === 'configured' ? '실행 옵션으로 지정한 강도' : x.effort ?? effort;
  return html`<span class="task-model"><${BackendBadge} backend=${x.backend} />${backendName(x.backend)} ${model}${(detail || x.effortState !== 'model') && html`<span class="task-effort" title=${hint}> · ${detail || x.effortState !== 'configured' ? 'Effort: ' : ''}${effort}</span>`}</span>`;
}

export function ExecutionInfo({ task: t }) {
  const x = t.execution, queued = x.source === 'next', previous = queued && t.lastExecution;
  const label = queued ? '다음 실행' : x.source === 'none' ? '작업 설정 (실행 기록 없음)' : `${t.status === 'running' ? '현재 실행' : '최근 실행'} (${when(x.startedAt)})`;
  return html`<p class="task-meta"><span>${label}: <${TaskModel} execution=${x} detail /></span></p>
    ${previous && html`<p class="dim task-meta"><span>이전 실행 (${when(previous.startedAt)}): <${TaskModel} execution=${previous} detail /></span></p>`}`;
}
