import { ACCESS, api, attempt, canSwitch, Confirm, device, duration, EFFORTS, faceOf, Field, go, hitRate, holdLimit, html, Icon, LABEL, Link, Markdown, money, Portrait, taskDeviceName, taskStatus, toast, tokens, useBusy, useData, useEffect, useNow, useRef, useState, when } from '/lib.js';
import { LeadTab } from '/character.js';
import { brainName, ProjectFallback, SwitchCard, SwitchLog } from '/fallback.js';
import { MediaScope } from '/media.js';
import { Pane } from '/pane.js';
import { ExecutionEditor, ExecutionInfo, ExecutionLog, TaskModel } from '/task-execution.js';
import { TaskWorktree, WorktreePolicy, worktreeLabel, worktreeStatus } from '/worktree.js';

export function Panel({ pid, tab, taskId, view, state, onClose }) {
  const go2 = (t) => go(`/p/${pid}/${t}`);
  const active = view.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length;
  return html`<aside class="panel"><nav class="tabs" role="tablist">
      ${(view.project.solo ? [['memory', '기억'], ['settings', '설정']] : [['tasks', `작업${active ? ` ${active}` : ''}`], ['memory', '기억'], ['character', '캐릭터'], ['settings', '설정']]).map(([k, label]) => html`<button role="tab" aria-selected=${tab === k} onClick=${() => go2(k)}>${label}</button>`)}
      <button class="ghost only-medium" aria-label="닫기" onClick=${onClose}><${Icon} name="close" /></button></nav>
    ${tab !== 'memory' && tab !== 'character' && tab !== 'settings' ? (taskId ? html`<${TaskView} key=${`${pid}/${taskId}`} pid=${pid} id=${taskId} state=${state} tasks=${view.tasks} />` : html`<${TaskList} key=${pid} pid=${pid} view=${view} state=${state} />`)
      : html`<div class="scroll" key=${`${pid}/${tab}`}>${tab === 'memory' ? html`<${MemoryTab} pid=${pid} />` : tab === 'character' ? html`<${LeadTab} project=${view.project} state=${state} />` : html`<${Settings} view=${view} state=${state} />`}</div>`}</aside>`;
}

function TaskMachine({ task, devices }) {
  const name = taskDeviceName(task, devices) || '기기 확인 불가';
  return html`<span class="task-machine" title=${name}><${Icon} name="device" /><span>${name}</span></span>`;
}

const dot = (t) => `dot ${t.held || t.hold ? 'held' : t.goal?.outcome === 'review' || t.goal?.outcome === 'partial' ? 'blocked' : t.status}`;
const outcome = { success: '완료', review: '확인 필요', partial: '부분 완료', failed: '실패', stopped: '중단', integration: 'Worktree 통합 대기', running: '진행 중', queued: '대기', missing: '없음' };
const worktreeBlocking = (t) => t.status === 'blocked' && t.worktree && (t.goal?.outcome === 'integration' || (t.goal?.legacy && t.worktree.canIntegrate));
const reviewer = { lead: '총괄', user: '사용자' };
const taskPhase = (t) => worktreeBlocking(t) ? `${worktreeLabel(t.worktree)} · ${worktreeStatus(t.worktree)}` :
  t.status === 'queued' && t.held ? '보류' : t.status === 'queued' && t.retry?.nextAt > Date.now() ? '재시도 대기' : outcome[t.goal?.outcome] ?? taskStatus(t);
const retryNote = (r) => r && `자동 재시도 ${r.count}회${r.exhausted ? ' · 한도 초과' : r.nextAt ? ` · 다음 ${new Date(r.nextAt).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}` : ''}`;

function QueuePause() {
  const { data, reload } = useData('/task-queue', (e) => e.type === 'task-queue');
  const [busy, run] = useBusy();
  if (!data) return null;
  return html`<div class="pad buttons"><button type="button" disabled=${busy} onClick=${async () => {
    if (await run(() => api('PUT', '/task-queue', { paused: !data.paused }))) reload();
  }}>${data.paused ? '전체 대기열 재개' : '전체 대기열 일시정지'}</button><small>${data.paused ? '일시정지 중 · ' : ''}이 허브의 모든 프로젝트·기기에서 새 작업 배정만 제어합니다. 진행 중인 작업과 대화는 계속됩니다.</small></div>`;
}
/** 무엇이 모자라 기다리는지. 짐작한 값은 짐작이라고 적는다. */
function HoldNote({ task: t }) {
  const now = useNow(30_000), h = t.hold, [busy, run] = useBusy(), full = h.kind === 'exhausted', need = h.windows.find((w) => w.need)?.need;
  return html`<section class="hold" aria-label="사용량 회복 대기"><b>${full ? '구독 한도를 다 써서 기다립니다' : '구독 사용량이 모자랄 수 있어 기다립니다'}</b>
    <ul>${h.windows.map((w) => html`<li key=${w.name}>${holdLimit(w, now)}${w.resetsAt > now && html` <small>(${when(w.resetsAt)})</small>`}</li>`)}</ul>
    <p class="dim">${full ? '한도가 초기화되어도 다른 대기 조건은 유지됩니다.' : `${h.others ? `같은 구독으로 먼저 시작한 작업 ${h.others}개의 사용량까지 보아, ` : ''}한도마다 ${h.reserve}%를 남겨 둡니다. 다른 조건도 맞으면 회복 후 배정합니다.`}${need ? ` 예상 필요량은 이 프로젝트의 비슷한 실행 ${need.runs}번에서 잰 값입니다.` : ''} ${when(h.read)}에 읽은 한도입니다.</p>
    ${!full && html`<div class="buttons"><button type="button" disabled=${busy} onClick=${() => run(() => api('POST', `/tasks/${t.id}/run`, { revision: h.revision ?? 0 }))}>지금 실행</button><small>이번 한 번만 기다리지 않습니다. 도중에 한도에 닿으면 실패할 수 있습니다.</small></div>`}
    ${t.choices && html`<${SwitchCard} task=${t} />`}</section>`;
}

function LegacyReviewMenu({ pid }) {
  const [open, toggle] = useState(false);
  return html`<details class="pad task-management" onToggle=${(e) => { if (!e.currentTarget.open) toggle(false); }}>
    <summary>작업 관리</summary>
    <div class="pad">${open ? html`<${LegacyReviews} pid=${pid} onClose=${() => toggle(false)} />` : html`<button type="button" onClick=${() => toggle(true)}>과거 결과 검토 위임</button>`}</div>
  </details>`;
}

function LegacyReviews({ pid, onClose }) {
  const [ids, select] = useState([]), [pin, setPin] = useState(''), [busy, run] = useBusy();
  const path = `/projects/${pid}/legacy-reviews`;
  const { data, error, reload } = useData(path, (e) => e.type === 'task' && e.projectId === pid);
  const chosen = (data ?? []).filter((x) => ids.includes(x.id)).map((x) => x.id);
  return html`<section class="stack">
    ${error ? html`<p class="bad-text">${error}</p>` : !data ? html`<p class="dim">불러오는 중</p>` : !data.length ? html`<p class="dim">위임 가능한 과거 결과가 없습니다.</p>` : html`<form class="stack" onSubmit=${async (e) => {
      e.preventDefault();
      if (await run(() => api('POST', path, { tasks: chosen, pin }), '검토만 위임했습니다. 총괄이 결과마다 판단합니다.')) { select([]); setPin(''); reload(); }
    }}><p class="dim">목표 기록이 없던 과거 작업만 선택할 수 있습니다. 위임은 성공, 권한 변경 또는 통합 승인이 아닙니다.</p>
      ${data.map((x) => html`<label key=${x.id}><input type="checkbox" checked=${chosen.includes(x.id)} disabled=${busy} onChange=${(e) => select((all) => e.target.checked ? [...all, x.id] : all.filter((id) => id !== x.id))} /> #${x.id} ${x.title}</label>`)}
      <${Field} label="검토 위임 승인 암호"><input type="password" autocomplete="off" required value=${pin} onInput=${(e) => setPin(e.target.value)} /><//>
      <button type="submit" disabled=${busy || !chosen.length || !pin}>선택한 결과를 총괄에 위임</button></form>`}
    <div><button type="button" class="quiet" disabled=${busy} onClick=${onClose}>입력 취소</button></div>
  </section>`;
}

function TaskList({ pid, view, state }) {
  const now = useNow(60_000), pending = [], ended = [];
  // 서버가 정한 실행·대기 순서를 유지하고, 종료 이력 앞에만 구분선을 둔다. blocked는 대기열도 종료 이력도 아니다.
  for (const t of view.tasks) (['done', 'failed', 'expired', 'stopped'].includes(t.status) && t.goal?.outcome !== 'review' ? ended : pending).push(t);
  const divider = pending.length ? ended[0]?.id : undefined;
  return html`<${Pane} id=${`${pid}/tasks`}><${QueuePause} />${!view.tasks.length ? html`<div class="pad dim"><p>아직 맡긴 작업이 없습니다. 대화에서 폴더에 할 일을 말하면 여기에 나타납니다.</p></div>` : html`<ul class="list tasks">${[...pending, ...ended].map((t) => { const who = faceOf(state, t); return html`<li key=${t.id} data-row=${t.id} class=${t.id === divider ? 'task-divider' : undefined}><${Link} to=${`/p/${pid}/tasks/${t.id}`} class=${t.status === 'done' || t.status === 'stopped' ? 'task-muted' : undefined}><${Portrait} who=${who} /><div><b>${t.title}</b>
    <small><i class=${dot(t)} />${who ? `${who.name}, ` : ''}${t.status === 'expired' ? '만료' : taskPhase(t)} ${when(t.updated_at)}</small>${t.queuePosition != null && html`<small>기기·폴더 대기열 ${t.queuePosition}번 (실행 검토) · 작업 #${t.id}</small>`}${t.hold && html`<small class="held-text">${t.hold.windows.map((w) => holdLimit(w, now)).join(', ')}${canSwitch(t)}</small>`}<small class="task-meta"><span>${t.label}, <${TaskModel} execution=${t.execution} />${t.requested ? ` (요청은 ${LABEL[t.requested.backend]})` : ''}</span><${TaskMachine} task=${t} devices=${state.devices} /></small>
    ${(t.queueWait || t.goal?.reason) && html`<small>${t.queueWait ?? t.goal.reason}</small>`}${t.retry && html`<small>${retryNote(t.retry)}</small>`}
    ${t.readOnly && html`<small>읽기 전용 조사${t.readOnlyWaiting ? ` · ${t.readOnlyWaiting}` : ''}</small>`}
    ${t.worktree && (!worktreeBlocking(t) || t.worktree.branch) && html`<small>${!worktreeBlocking(t) && `${worktreeLabel(t.worktree)} · ${worktreeStatus(t.worktree)}${t.worktree.branch ? ' · ' : ''}`}${t.worktree.branch && html`<code>${t.worktree.branch}</code>`}${t.status === 'queued' && !t.hold && !t.queueWait && t.worktree.reason ? ` · ${t.worktree.reason}` : ''}</small>`}</div><//></li>`; })}</ul>`}<//>`;
}

function QueueDetails({ task: t, pid, tasks, reload }) {
  const [busy, run] = useBusy(), [move, setMove] = useState('first'), [anchor, setAnchor] = useState(''), [pin, setPin] = useState('');
  const post = async (op, body) => { if (await run(() => api('POST', `/tasks/${t.id}/${op}`, body))) { reload(); return true; } };
  const anchors = tasks.filter((q) => q.status === 'queued' && q.id !== t.id && q.device_id === t.device_id && q.folder_id === t.folder_id);
  const relative = move === 'before' || move === 'after', anchorId = Number(anchor);
  const canConfirm = t.canConfirmGoal;
  return html`<section class="stack" aria-label="작업 대기열 정보">
    ${t.queueWait && html`<p><b>대기 사유:</b> ${t.queueWait}</p>`}${t.held && t.status !== 'queued' && html`<p>다음 배정 보류: ${t.held.reason}</p>`}
    ${t.goal?.reason && html`<p><b>목표 결과:</b> ${t.goal.reason}</p>`}${t.retry && html`<p>${retryNote(t.retry)} · ${t.retry.reason}</p>`}
    ${t.dependencies?.length > 0 && html`<div><b>선행 작업</b><ul>${t.dependencies.map((d) => html`<li key=${d.id}><${Link} to=${`/p/${pid}/tasks/${d.id}`}>#${d.id}<//> · ${d.status === 'review' ? '검토 대기' : outcome[d.status] ?? d.status}${d.ok ? '' : ' (아직 충족하지 않음)'}</li>`)}</ul></div>`}
    ${t.goal?.review && html`<p>검토 담당: ${reviewer[t.goal.review]}${t.goal.delegated ? ' (사용자가 위임한 과거 결과)' : ''}</p>`}
    ${t.completion?.review && !t.goal?.legacy && html`<p>완료 조건: ${reviewer[t.completion.review]} 검토</p>`}
    ${t.goal?.decision && html`<p><b>판정 근거:</b> ${t.goal.decision.reason} <small>(${when(t.goal.decision.at)})</small></p>`}
    ${t.completion?.changedPaths && html`<p>커밋 필수 변경: ${t.completion.changedPaths.join(', ')}</p>`}
    ${t.status === 'queued' && html`<form class="buttons" onSubmit=${(e) => { e.preventDefault(); post('move', { [move]: relative ? anchorId : true }); }}>
      <small>기기·폴더 대기열 ${t.queuePosition}번</small><select aria-label="대기열 이동 위치" value=${move} onChange=${(e) => setMove(e.target.value)}><option value="first">맨 앞으로</option><option value="last">맨 뒤로</option><option value="before">작업 앞으로</option><option value="after">작업 뒤로</option></select>
      ${relative && html`<select aria-label="대기열 이동 기준 작업" value=${anchor} onChange=${(e) => setAnchor(e.target.value)}><option value="">기준 작업 선택</option>${anchors.map((a) => html`<option key=${a.id} value=${a.id}>#${a.id} ${a.title}</option>`)}</select>`}<button disabled=${busy || (relative ? !anchors.some((q) => q.id === anchorId) : !anchors.length)}>대기열 이동</button></form>`}
    ${(t.held || ['queued', 'running'].includes(t.status)) && html`<div class="buttons"><button type="button" disabled=${busy} onClick=${() => post(t.held ? 'resume' : 'hold', {})}>${t.held ? '작업 보류 해제' : '작업 보류'}</button></div>`}
    ${canConfirm && html`<form class="stack" onSubmit=${async (e) => { e.preventDefault(); if (await post('confirm', { run: t.goal.runId, pin })) setPin(''); }}>
      <${Field} label="완료 확인 승인 암호" hint=${t.goal.review === 'lead' ? '일반 결과는 총괄이 확인합니다. 직접 검토하여 대신 확인할 때만 입력하세요.' : '이 실행의 실제 목표 달성을 확인한 경우에만 입력하세요. Worktree 통합은 별도입니다.'}><input type="password" required autocomplete="off" value=${pin} onInput=${(e) => setPin(e.target.value)} /><//><div class="buttons"><button disabled=${busy || !pin}>목표 달성 확인</button></div></form>`}
  </section>`;
}

function TaskView({ pid, id, state, tasks }) {
  const { data, error, reload } = useData(`/tasks/${id}`, (e) => e.type === 'devices' || e.type === 'task-queue' || (e.type === 'task' && e.projectId === pid));
  const [text, set] = useState(''), [busy, run] = useBusy();
  const pane = (body) => html`<${Pane} id=${`${pid}/tasks/${id}`}>${body}<//>`;
  if (!data) return pane(html`<p class=${'pad ' + (error ? 'bad-text' : 'dim')}>${error ?? '불러오는 중'}</p>`);
  const { task: t, log, usage: u } = data, queued = t.status === 'queued', active = t.status === 'running' || queued;
  const online = state.devices.find((d) => d.id === t.device_id)?.online ?? false;
  const send = (e) => { e.preventDefault(); run(() => api('POST', `/tasks/${id}/${active ? 'send' : 'resume'}`, { text })).then((ok) => { if (ok) { set(''); reload(); } }); };
  return pane(html`<div class="pad stack"><${Link} class="backlink" to=${`/p/${pid}/tasks`}><${Icon} name="back" />모든 작업<//>
    <div class="lead"><${Portrait} who=${faceOf(state, t)} size="medium" /><div><h2>${t.title}</h2><p class="dim task-meta"><span><i class=${dot(t)} />${taskPhase(t)}, ${t.label}</span><${TaskMachine} task=${t} devices=${state.devices} /></p>
      <${ExecutionInfo} task=${t} />
      ${t.readOnly && html`<p class="dim">읽기 전용 조사 · 현재 작업 폴더${t.readOnlyWaiting ? ` · ${t.readOnlyWaiting}` : ''}</p>`}
      ${t.editPaths && html`<p class="dim">${t.scopedEdit ? '범위 제한 파일 수정 · 셸/Git 실행 없음' : '등록한 수정 경로'}: ${t.editPaths.join(', ')}</p>`}
      ${t.requested && html`<p class="requested">요청한 AI: ${brainName(t.requested)}</p>`}
      ${t.requestedPermissionMode && html`<p class="dim">${t.status === 'queued' ? '이전 실행 ' : ''}Claude 권한: 요청 ${t.requestedPermissionMode} · 보고 ${t.permissionMode ?? '확인되지 않음'}</p>`}
      ${u.runs > 0 && html`<p class="dim">토큰 ${tokens(u.input + u.cache_read + u.cache_write)} 읽음 (캐시 ${hitRate(u)}%), ${tokens(u.output)} 씀, ${u.unpriced ? '비용 알 수 없음' : `약 ${money(u.cost)}`}</p>`}
      ${state.characters.length > 0 && html`<select class="bare" aria-label="이 작업의 얼굴" value=${t.character_id ?? ''} onChange=${(e) => attempt(() => api('PATCH', `/tasks/${id}`, { character_id: e.target.value || null }))}><option value="">얼굴 없음</option>${state.characters.map((c) => html`<option value=${c.id}>${c.name}</option>`)}</select>`}</div></div>
    <${QueueDetails} task=${t} pid=${pid} tasks=${tasks} reload=${reload} />
    ${queued && html`<${ExecutionEditor} key=${JSON.stringify([t.executionEdit?.revision, t.backend, t.model, t.effort])} task=${t} online=${online} onSaved=${reload} />`}
    ${t.hold && html`<${HoldNote} task=${t} />`}
    ${t.worktree && html`<${TaskWorktree} id=${id} worktree=${t.worktree} reload=${reload} />`}
    <${MediaScope} pid=${pid} className="stack">
      <ol class="log">${log.map((l) => html`<li key=${l.id} data-row=${l.id} class=${l.kind}>${l.kind === 'text' || l.kind === 'user' ? html`<${Markdown} text=${l.body} plain=${l.kind === 'user'} />` : l.kind === 'switch' ? html`<${SwitchLog} body=${l.body} />` : l.kind === 'execution' ? html`<${ExecutionLog} body=${l.body} />` : l.kind === 'queue-event' ? html`<${QueueLog} body=${l.body} />` : l.kind === 'tool' ? html`<code>${l.body}</code>` : html`<p>${l.body}</p>`}</li>`)}
        ${t.status === 'running' && html`<li class="waiting">일하고 있습니다</li>`}</ol>
      ${!active && t.result && !log.some((l) => l.kind === 'text' && l.body.trim() === t.result.trim()) && html`<details data-row="result"><summary>작업 결과</summary><${Markdown} text=${t.result} /></details>`}
    <//>
    <form class="stack" data-row="reply" onSubmit=${send}><textarea rows="3" aria-label="이 작업에 이어서 지시" placeholder="이 작업에 이어서 지시" value=${text} onInput=${(e) => set(e.target.value)} />
      <div class="buttons"><button class="primary" disabled=${!text.trim() || busy || t.worktree?.status === 'integrating'}>${active ? '지시하기' : '명시적으로 재개'}</button>${(active || t.status === 'blocked') && t.worktree?.status !== 'integrating' && html`<button type="button" class="quiet" onClick=${() => attempt(() => api('POST', `/tasks/${id}/stop`))}>작업 중단</button>`}</div></form></div>`);
}

function QueueLog({ body }) {
  const { actor, reason, at } = JSON.parse(body);
  return html`<p><small>${when(at)} · ${actor === 'browser' ? '웹 사용자' : actor === 'cli' ? 'CLI' : actor === 'scheduler' ? '스케줄러' : actor === 'worker-host' ? '작업자 호스트' : '프로젝트 총괄'}</small> ${reason}</p>`;
}

const TYPES = { rule: '규칙', decision: '결정', fact: '사실', reference: '참고' };
function MemoryTab({ pid }) {
  const { data, error, reload } = useData(`/projects/${pid}/memory`, (e) => e.type === 'project' && e.id === pid);
  const [edit, setEdit] = useState(null), [busy, run] = useBusy();
  if (!data) return html`<p class="pad dim">${error ?? '불러오는 중'}</p>`;
  if (edit) {
    const set = (k) => (e) => setEdit({ ...edit, [k]: e.target.value });
    const save = async (e) => { e.preventDefault(); const { key, type, description, body } = edit; if (await run(() => api('PUT', `/projects/${pid}/memory/${encodeURIComponent(key.trim())}`, { type, description, body }), '기억을 저장했습니다')) { setEdit(null); reload(); } };
    return html`<form class="pad stack" onSubmit=${save}>
      <${Field} label="이름" hint="글자, 숫자, -, _"><input required disabled=${!edit.isNew} value=${edit.key} onInput=${set('key')} /><//>
      <${Field} label="종류" hint=${edit.type === 'rule' ? '규칙은 전문을 늘 보여 줍니다.' : '설명만 늘 보여 주고 본문은 필요할 때 읽습니다.'}><select value=${edit.type} onChange=${set('type')}>${Object.entries(TYPES).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
      <${Field} label="설명"><input value=${edit.description} onInput=${set('description')} /><//><${Field} label="본문"><textarea required rows="10" value=${edit.body} onInput=${set('body')} /><//>
      <div class="buttons"><button class="primary" disabled=${busy}>저장</button><button type="button" class="quiet" onClick=${() => setEdit(null)}>취소</button>
        ${!edit.isNew && html`<${Confirm} type="button" label="지우기" again="정말 지우기" onConfirm=${async () => { if (await run(() => api('DELETE', `/projects/${pid}/memory/${encodeURIComponent(edit.key)}`))) { setEdit(null); reload(); } }} />`}</div></form>`;
  }
  return html`<div class="pad"><button onClick=${() => setEdit({ isNew: true, key: '', type: 'rule', description: '', body: '' })}><${Icon} name="plus" />기억 추가</button></div>
    ${data.length === 0 ? html`<p class="pad dim">기억이 없습니다. 대화 중에 오래 지킬 것이 나오면 스스로 적습니다.</p>` : html`<ul class="list">${data.map((n) => html`<li key=${n.key}><button class="item" onClick=${() => setEdit({ ...n })}><span class="tag">${TYPES[n.type]}</span><div><b>${n.key}</b><small>${n.description}</small></div></button></li>`)}</ul>`}`;
}

/** 모델 목록은 기기에서 읽는다. 목록에 없는 이름도 직접 쓸 수 있다. */
function ModelInput({ deviceId, backend, value, onInput }) {
  const [list, set] = useState([]), id = `models-${deviceId}-${backend}`;
  useEffect(() => { let on = true; set([]); device(deviceId, 'models.list', { backend }).then((l) => on && set(l), () => {}); return () => { on = false; }; }, [deviceId, backend]);
  return html`<input list=${id} placeholder=${backend === 'openrouter' ? '모델을 고르세요' : '기본 모델'} value=${value ?? ''} onInput=${(e) => onInput(e.target.value)} /><datalist id=${id}>${list.map((m) => html`<option value=${m} />`)}</datalist>`;
}
function Brain({ title, hint, deviceId, state, form, set, prefix }) {
  const b = form[prefix + 'backend'], own = state.devices.find((d) => d.id === deviceId)?.backends ?? [];
  return html`<fieldset><legend>${title}</legend>${hint && html`<p class="dim">${hint}</p>`}
    <${Field} label="백엔드"><select value=${b} onChange=${(e) => set({ [prefix + 'backend']: e.target.value, [prefix + 'model']: '', [prefix + 'effort']: '' })}>${own.map((x) => html`<option value=${x.id}>${x.label}${x.ready ? '' : x.kind === 'api' ? ' (키 없음)' : ' (설치 안 됨)'}</option>`)}</select><//>
    <div class="two"><${Field} label="모델"><${ModelInput} deviceId=${deviceId} backend=${b} value=${form[prefix + 'model']} onInput=${(v) => set({ [prefix + 'model']: v })} /><//>
      <${Field} label="생각 깊이"><select value=${form[prefix + 'effort'] ?? ''} onChange=${(e) => set({ [prefix + 'effort']: e.target.value })}><option value="">기본</option>${EFFORTS[b].map((x) => html`<option>${x}</option>`)}</select><//></div></fieldset>`;
}

const KEYS = ['name', 'instructions', 'device_id', 'backend', 'model', 'effort', 'work_backend', 'work_model', 'work_effort', 'max_context'];
function Settings({ view, state }) {
  const { project: p, folders } = view, pid = p.id;
  const [edits, setEdits] = useState({}), [busy, run] = useBusy();
  const form = { ...Object.fromEntries(KEYS.map((k) => [k, p[k]])), ...edits }, set = (o) => setEdits((e) => ({ ...e, ...o }));
  const bind = (k) => ({ value: form[k] ?? '', onInput: (e) => set({ [k]: e.target.value }) });
  const dirty = KEYS.some((k) => String(form[k] ?? '') !== String(p[k] ?? ''));
  const save = async (e) => { e.preventDefault(); if (await run(() => api('PATCH', `/projects/${pid}`, edits), '설정을 저장했습니다')) setEdits({}); };
  const convo = !!view.status.running;
  return html`<form class="pad stack settings" onSubmit=${save}>
    <fieldset><legend>${p.solo ? '대화' : '프로젝트'}</legend>${!p.solo && html`<${Field} label="프로젝트 이름"><input required ...${bind('name')} /><//>`}
      <${Field} label="지침" hint=${p.solo ? '이 대화에서 늘 지킬 것입니다.' : '이 프로젝트의 모든 대화가 따릅니다.'}><textarea rows="6" ...${bind('instructions')} /><//></fieldset>
    ${!p.solo && html`<${Folders} pid=${pid} linked=${folders} state=${state} />`}
    <${Brain} title=${p.solo ? '맡을 AI' : '대화'} hint=${p.solo ? '' : '사람과 이야기하고 작업을 나눕니다.'} deviceId=${form.device_id} state=${state} form=${form} set=${set} prefix="" />
    ${!p.solo && html`<${Brain} title="작업" hint="폴더 안에서 실제로 일합니다." deviceId=${folders[0]?.device_id ?? form.device_id} state=${state} form=${form} set=${set} prefix="work_" /><${ProjectFallback} pid=${pid} /><${WorktreePolicy} pid=${pid} />`}
    <fieldset><legend>대화 관리</legend>
      ${state.devices.length > 1 && html`<${Field} label="대화를 실행할 기기"><select value=${form.device_id} onChange=${(e) => set({ device_id: e.target.value })}>${state.devices.map((d) => html`<option value=${d.id}>${d.name}${d.online ? '' : ' (꺼짐)'}</option>`)}</select><//>`}
      <${Field} label="문맥 상한 (토큰)" hint="넘으면 요약과 최근 대화만 들고 새로 엽니다."><input type="number" min="20000" max="1000000" step="1000" ...${bind('max_context')} /><//>
      ${view.status.summary && html`<details><summary>지금 요약 (${when(view.status.summary.created_at)})</summary><${Markdown} text=${view.status.summary.body} /></details>`}
      <div class="buttons"><button type="button" disabled=${!view.status.session || convo} onClick=${() => run(() => api('POST', `/projects/${pid}/compact`), '대화를 정리하기 시작했습니다')}>지금 요약하기</button>
        <button type="button" class="quiet" disabled=${!view.status.session || convo} onClick=${() => run(() => api('POST', `/projects/${pid}/fresh`), '다음 말부터 새로 엽니다')}>새로 열기</button></div></fieldset>
    <fieldset><legend>${p.solo ? '대화 정리' : '프로젝트 정리'}</legend><div class="buttons">
      <button type="button" class="quiet" onClick=${() => run(() => api('PATCH', `/projects/${pid}`, { archived: !p.archived }), p.archived ? '다시 꺼냈습니다' : '보관했습니다')}>${p.archived ? '보관 풀기' : '보관하기'}</button>
      <${Confirm} type="button" label=${p.solo ? '대화 지우기' : '프로젝트 지우기'} again="대화와 기억까지 모두 지우기" onConfirm=${async () => { if (await run(() => api('DELETE', `/projects/${pid}`), p.solo ? '대화를 지웠습니다' : '프로젝트를 지웠습니다')) go('/'); }} /></div></fieldset>
    ${dirty && html`<div class="savebar"><span>저장하지 않은 변경이 있습니다</span><button type="button" class="quiet" onClick=${() => setEdits({})}>되돌리기</button><button class="primary" disabled=${busy}>저장</button></div>`}
  </form>${!p.solo && html`<${LegacyReviewMenu} pid=${pid} />`}`;
}

function Folders({ pid, linked, state }) {
  const all = state.devices.flatMap((d) => d.folders.map((f) => ({ ...f, device: d })));
  const find = (l) => all.find((f) => f.id === l.folder_id && f.device.id === l.device_id);
  const free = all.filter((f) => !linked.some((l) => l.folder_id === f.id && l.device_id === f.device.id));
  const put = (folders) => attempt(() => api('PUT', `/projects/${pid}/folders`, { folders }));
  const add = (key) => {
    const f = free.find((x) => `${x.device.id} ${x.id}` === key);
    if (!f) return;
    put([...linked, { device_id: f.device.id, folder_id: f.id }]);
  };
  return html`<fieldset><legend>폴더</legend>
    ${linked.length === 0 && html`<p class="dim">연결한 폴더가 없으면 대화만 할 수 있습니다.</p>`}
    <ul class="linked">${linked.map((l) => { const f = find(l); return html`<li key=${l.label}><${Icon} name="folder" /><div><b>${l.label}</b><small>${f ? `${f.device.name}${f.device.online ? '' : ' (꺼짐)'}, ${f.path}, ${ACCESS[f.access]}` : '기기에서 등록이 풀린 폴더'}</small>
      <input aria-label=${`${l.label} 설명`} placeholder="무엇이 있는 폴더인지 (선택)" value=${l.note} onChange=${(e) => put(linked.map((x) => (x === l ? { ...x, note: e.target.value } : x)))} /></div>
      <button type="button" class="ghost" aria-label=${`${l.label} 연결 풀기`} onClick=${() => put(linked.filter((x) => x !== l))}><${Icon} name="close" /></button></li>`; })}</ul>
    ${free.length > 0 && html`<select aria-label="폴더 연결" value="" onChange=${(e) => { add(e.target.value); e.target.value = ''; }}><option value="">폴더 연결하기</option>${free.map((f) => html`<option value=${`${f.device.id} ${f.id}`}>${f.name} (${f.device.name}, ${f.path})</option>`)}</select>`}
    <p class="dim">여기에 없는 폴더는 <${Link} to="/devices">기기<//>에서 먼저 등록하세요.</p></fieldset>`;
}
