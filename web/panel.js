import { ACCESS, api, attempt, canSwitch, Confirm, device, duration, EFFORTS, faceOf, Field, go, hitRate, holdLimit, html, Icon, LABEL, Link, Markdown, money, OUTCOME as outcome, Portrait, taskDeviceName, toast, tokens, useBusy, useData, useEffect, useLayoutEffect, useNow, useRef, useState, when } from '/lib.js';
import { ArtifactDetail, ArtifactsTab } from '/artifacts.js';
import { LeadTab } from '/character.js';
import { DictationButton, DictationPanel, useDictation } from '/dictation-ui.js';
import { brainName, ProjectFallback, SwitchCard, SwitchLog } from '/fallback.js';
import { LinkedFiles } from '/file-upload.js';
import { findLink } from '/folders.js';
import { INTEGRATION } from '/integration.js';
import { IssuesTab } from '/issues.js';
import { MediaScope } from '/media.js';
import { Pane } from '/pane.js';
import { TaskCheckout } from '/task-checkout.js';
import { ExecutionEditor, ExecutionInfo, ExecutionLog, TaskModel } from '/task-execution.js';
import { actionText, hostText, taskNumber } from '/task-number.js';
import { KIND, many, NewResults, PanelClose, present, readAll, useUnread } from '/unread.js';
import { integrating, TaskWorktree, taskDot, taskPhase, WorktreePolicy, worktreeLabel, worktreeStatus } from '/worktree.js';

export function Panel({ pid, tab, taskId, taskAnchor, issue, view, state, onClose }) {
  const go2 = (t) => go(`/p/${pid}/${t}`);
  const active = view.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length, news = useUnread(pid);
  return html`<aside class="panel"><nav class="tabs" role="tablist">
      ${(view.project.solo ? [['memory', '기억'], ['artifacts', '시안'], ['settings', '설정']] : [['tasks', `작업${active ? ` ${active}` : ''}`], ['issues', '이슈'], ['artifacts', '시안'], ['memory', '기억'], ['character', '캐릭터'], ['settings', '설정']]).map(([k, label]) => html`<button role="tab" aria-selected=${tab === k} onClick=${() => go2(k)}>${label}${k === 'tasks' && tab !== k && news?.tasks.length > 0 && html` <${NewResults} tasks=${news.tasks} />`}</button>`)}
      <${PanelClose} pid=${pid} onClose=${onClose} /></nav>
    ${tab === 'issues' && !view.project.solo ? html`<${IssuesTab} pid=${pid} sub=${issue} view=${view} />` : !['artifacts', 'memory', 'character', 'settings'].includes(tab) ? (taskId ? html`<${TaskView} key=${`${pid}/${taskId}`} pid=${pid} id=${taskId} state=${state} tasks=${view.tasks} />` : html`<${TaskList} key=${pid} pid=${pid} taskAnchor=${taskAnchor} view=${view} state=${state} />`)
      : html`<div class="scroll" key=${`${pid}/${tab}`}>${tab === 'artifacts' ? html`<${ArtifactsTab} pid=${pid} />` : tab === 'memory' ? html`<${MemoryTab} pid=${pid} />` : tab === 'character' ? html`<${LeadTab} project=${view.project} state=${state} />` : html`<${Settings} view=${view} state=${state} />`}</div>`}</aside>`;
}

function TaskMachine({ task, devices }) {
  const name = taskDeviceName(task, devices) || '기기 확인 불가';
  return html`<span class="task-machine" title=${name}><${Icon} name="device" /><span>${name}</span></span>`;
}

/** 통합을 기다리거나 마치지 못한 까닭은 작업의 결과보다 Worktree의 기록이 정확하다. */
const waitReason = (t) => t.queueWait ?? (integrating(t)?.reason || t.goal?.reason);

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

/** 확인하지 않은 결과. 본 뒤에도 자리를 비울 때까지는 표시를 남겨, 무엇이 새로 왔는지 훑어볼 수 있게 한다. */
function useNewResults(pid) {
  const news = useUnread(pid)?.tasks ?? [], kept = useRef(new Map()), [, draw] = useState(0);
  useEffect(() => {
    const leave = () => { if (!present() && kept.current.size) { kept.current.clear(); draw((n) => n + 1); } };
    for (const type of ['blur', 'visibilitychange']) addEventListener(type, leave, true);
    return () => { for (const type of ['blur', 'visibilitychange']) removeEventListener(type, leave, true); };
  }, []);
  for (const t of news) kept.current.set(t.id, t);
  return { news, marked: kept.current, waiting: new Map(news.map((t) => [t.id, t.result])) };
}

/** 최근 목록에 없는 결과는 번호로라도 갈 수 있게 한다. */
function NewResultsBar({ pid, news, tasks }) {
  if (!news.length) return null;
  const listed = new Set(tasks.map((t) => t.id)), older = news.filter((t) => !listed.has(t.id));
  return html`<div class="pad buttons new-results"><b role="status">확인하지 않은 결과 ${many(news.length)}개</b><button type="button" class="small" onClick=${() => readAll([pid], 'tasks')}>모두 확인함</button>
    ${older.length > 0 && html`<small>최근 목록에 없는 작업: ${older.slice(0, 20).map((t) => html`<${Link} key=${t.id} to=${`/p/${pid}/tasks/${t.id}`}>${taskNumber(t.id)}<//> `)}${older.length > 20 ? `외 ${older.length - 20}개` : ''}</small>`}</div>`;
}

function TaskList({ pid, taskAnchor, view, state }) {
  const now = useNow(60_000), pending = [], ended = [], { news, marked, waiting } = useNewResults(pid);
  // 다시 돌거나 대기하는 작업의 앞 결과는 이제 결과가 아니다.
  const fresh = (t) => (t.status === 'running' || t.status === 'queued' ? undefined : marked.get(t.id));
  const target = taskAnchor ? view.tasks.find((t) => taskAnchor === `task-${t.id}`)?.id : undefined;
  useLayoutEffect(() => {
    if (target == null) return;
    const link = document.getElementById(`task-${target}`);
    if (!link) return;
    link.focus({ preventScroll: true });
    link.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [target]);
  // 서버가 정한 실행·대기 순서를 유지하고, 종료 이력 앞에만 구분선을 둔다. blocked는 대기열도 종료 이력도 아니다.
  for (const t of view.tasks) (['done', 'failed', 'expired', 'stopped'].includes(t.status) ? ended : pending).push(t);
  const divider = pending.length ? ended[0]?.id : undefined;
  return html`<${Pane} id=${`${pid}/tasks`}><${QueuePause} /><${NewResultsBar} pid=${pid} news=${news} tasks=${view.tasks} />${!view.tasks.length ? html`<div class="pad dim"><p>아직 맡긴 작업이 없습니다. 대화에서 폴더에 할 일을 말하면 여기에 나타납니다.</p></div>` : html`<ul class="list tasks">${[...pending, ...ended].map((t) => { const who = faceOf(state, t); return html`<li key=${t.id} data-row=${t.id} class=${[t.id === divider && 'task-divider', fresh(t) && 'task-new'].filter(Boolean).join(' ') || undefined}><div class="task-checkout-row" data-result=${fresh(t) && waiting.has(t.id) ? `${t.id}:${waiting.get(t.id)}` : undefined}><${Link} id=${`task-${t.id}`} to=${`/p/${pid}/tasks/${t.id}`} class=${t.id === target ? 'task-target' : t.status === 'done' || t.status === 'stopped' ? 'task-muted' : undefined}><${Portrait} who=${who} /><div><b><span class="task-number">${taskNumber(t.id)}</span> ${t.title}</b>
    <small>${fresh(t) && html`<span class=${`task-news ${fresh(t).kind}`}>${KIND[fresh(t).kind]}</span>`}<i class=${taskDot(t)} />${who ? `${who.name}, ` : ''}${t.status === 'expired' ? '만료' : taskPhase(t)} ${when(t.updated_at)}</small>${t.queuePosition != null && html`<small>기기·폴더 대기열 ${t.queuePosition}번 (실행 검토)</small>`}${t.hold && html`<small class="held-text">${t.hold.windows.map((w) => holdLimit(w, now)).join(', ')}${canSwitch(t)}</small>`}<small class="task-meta"><span>${t.label}, <${TaskModel} execution=${t.execution} />${t.requested ? ` (요청은 ${LABEL[t.requested.backend]})` : ''}</span><${TaskMachine} task=${t} devices=${state.devices} /></small>
    ${waitReason(t) && html`<small>${waitReason(t)}</small>`}
    ${t.worktree && !integrating(t) && html`<small>${worktreeLabel(t.worktree)} · ${worktreeStatus(t.worktree)}${t.status === 'queued' && !t.hold && !t.queueWait && t.worktree.reason ? ` · ${t.worktree.reason}` : ''}</small>`}</div><//><${TaskCheckout} task=${t} devices=${state.devices} surface="list" /></div></li>`; })}</ul>`}<//>`;
}

function QueueDetails({ task: t, pid, tasks, reload }) {
  const [busy, run] = useBusy(), [move, setMove] = useState('first'), [anchor, setAnchor] = useState('');
  const post = async (op, body) => { if (await run(() => api('POST', `/tasks/${t.id}/${op}`, body))) { reload(); return true; } };
  const anchors = tasks.filter((q) => q.status === 'queued' && q.id !== t.id && q.device_id === t.device_id && q.folder_id === t.folder_id);
  const relative = move === 'before' || move === 'after', anchorId = Number(anchor);
  return html`<section class="stack" aria-label="작업 대기열 정보">
    ${t.queueWait && html`<p><b>대기 사유:</b> ${t.queueWait}</p>`}${t.held && t.status !== 'queued' && html`<p>다음 배정 보류: ${t.held.reason}</p>`}
    ${t.goal?.reason && !integrating(t) && html`<p><b>목표 결과:</b> ${t.goal.reason}</p>`}
    ${t.dependencies?.length > 0 && html`<div><b>선행 작업</b><ul>${t.dependencies.map((d) => html`<li key=${d.id}><${Link} to=${`/p/${pid}/tasks/${d.id}`}>${taskNumber(d.id)}<//> · ${INTEGRATION[d.integration] ?? outcome[d.status] ?? d.status}${d.ok ? '' : ' (아직 충족하지 않음)'}</li>`)}</ul></div>`}
    ${t.goal?.decision && html`<p><b>완료로 정한 까닭:</b> ${t.goal.decision.reason} <small>(${when(t.goal.decision.at)})</small></p>`}
    ${t.status === 'queued' && html`<form class="buttons" onSubmit=${(e) => { e.preventDefault(); post('move', { [move]: relative ? anchorId : true }); }}>
      <small>기기·폴더 대기열 ${t.queuePosition}번</small><select aria-label="대기열 이동 위치" value=${move} onChange=${(e) => setMove(e.target.value)}><option value="first">맨 앞으로</option><option value="last">맨 뒤로</option><option value="before">작업 앞으로</option><option value="after">작업 뒤로</option></select>
      ${relative && html`<select aria-label="대기열 이동 기준 작업" value=${anchor} onChange=${(e) => setAnchor(e.target.value)}><option value="">기준 작업 선택</option>${anchors.map((a) => html`<option key=${a.id} value=${a.id}>${taskNumber(a.id)} ${a.title}</option>`)}</select>`}<button disabled=${busy || (relative ? !anchors.some((q) => q.id === anchorId) : !anchors.length)}>대기열 이동</button></form>`}
    ${(t.held || ['queued', 'running'].includes(t.status)) && html`<div class="buttons"><button type="button" disabled=${busy} onClick=${() => post(t.held ? 'resume' : 'hold', {})}>${t.held ? '작업 보류 해제' : '작업 보류'}</button></div>`}
    ${['blocked', 'failed', 'stopped'].includes(t.status) && !t.worktree?.canIntegrate && !t.worktree?.integration && html`<div class="buttons"><button type="button" disabled=${busy} onClick=${() => post('done', {})}>완료로 정하기</button></div>`}
  </section>`;
}

function TaskView({ pid, id, state, tasks }) {
  const { data, error, reload } = useData(`/tasks/${id}`, (e) => e.type === 'devices' || e.type === 'task-queue' || (e.type === 'task' && e.projectId === pid));
  const [text, set] = useState(''), [busy, run] = useBusy(), box = useRef(null), dictation = useDictation(box);
  const news = useUnread(pid)?.tasks.find((x) => x.id === Number(id));
  const pane = (body) => html`<${Pane} id=${`${pid}/tasks/${id}`}>${body}<//>`;
  if (!data) return pane(html`<p class=${'pad ' + (error ? 'bad-text' : 'dim')}>${error ?? '불러오는 중'}</p>`);
  const { task: t, log, usage: u } = data, queued = t.status === 'queued', active = t.status === 'running' || queued;
  const online = state.devices.find((d) => d.id === t.device_id)?.online ?? false;
  const last = log.findLast((l) => l.kind === 'text');
  const result = news && !active ? `${t.id}:${news.result}` : undefined; // 제목의 상태나 마지막 보고의 끝이 보이면 확인한 것이다.
  const send = (e) => { e.preventDefault(); if (dictation.active) return; run(() => api('POST', `/tasks/${id}/send`, { text })).then((ok) => { if (ok) { set(''); reload(); } }); };
  return pane(html`<div class="pad stack"><${Link} class="backlink" to=${`/p/${pid}/tasks`}><${Icon} name="back" />모든 작업<//>
    <div class="lead"><${Portrait} who=${faceOf(state, t)} size="medium" /><div><div class="task-checkout-row"><h2><span class="task-number">${taskNumber(t.id)}</span> ${t.title}</h2><${TaskCheckout} task=${t} devices=${state.devices} surface="detail" /></div><p class="dim task-meta" data-result=${result}><span><i class=${taskDot(t)} />${taskPhase(t)}, ${t.label}</span><${TaskMachine} task=${t} devices=${state.devices} /></p>
      <${ExecutionInfo} task=${t} />
      ${t.editPaths && html`<p class="dim">등록한 수정 경로: ${t.editPaths.join(', ')}</p>`}
      ${t.requested && html`<p class="requested">요청한 AI: ${brainName(t.requested)}</p>`}
      ${t.requestedPermissionMode && html`<p class="dim">${t.status === 'queued' ? '이전 실행 ' : ''}Claude 권한: 요청 ${t.requestedPermissionMode} · 보고 ${t.permissionMode ?? '확인되지 않음'}</p>`}
      ${u.runs > 0 && html`<p class="dim">토큰 ${tokens(u.input + u.cache_read + u.cache_write)} 읽음 (캐시 ${hitRate(u)}%), ${tokens(u.output)} 씀, ${u.unpriced ? '비용 알 수 없음' : `약 ${money(u.cost)}`}</p>`}
      ${state.characters.length > 0 && html`<select class="bare" aria-label="이 작업의 얼굴" value=${t.character_id ?? ''} onChange=${(e) => attempt(() => api('PATCH', `/tasks/${id}`, { character_id: e.target.value || null }))}><option value="">얼굴 없음</option>${state.characters.map((c) => html`<option value=${c.id}>${c.name}</option>`)}</select>`}</div></div>
    <${QueueDetails} task=${t} pid=${pid} tasks=${tasks} reload=${reload} />
    ${queued && html`<${ExecutionEditor} key=${JSON.stringify([t.executionEdit?.revision, t.backend, t.model, t.effort])} task=${t} online=${online} onSaved=${reload} />`}
    ${t.hold && html`<${HoldNote} task=${t} />`}
    ${t.worktree && html`<${TaskWorktree} id=${id} worktree=${t.worktree} note=${integrating(t) && t.goal?.reason} reload=${reload} />`}
    <${MediaScope} pid=${pid} className="stack" detail=${ArtifactDetail}>
      <ol class="log">${log.map((l) => html`<li key=${l.id} data-row=${l.id} data-long data-result=${l === last ? result : undefined} class=${l.kind}>${l.kind === 'text' || l.kind === 'user' ? html`<${Markdown} text=${l.body} plain=${l.kind === 'user'} /><${LinkedFiles} text=${l.body} pid=${pid} />` : l.kind === 'switch' ? html`<${SwitchLog} body=${l.body} />` : l.kind === 'execution' ? html`<${ExecutionLog} body=${l.body} />` : l.kind === 'queue-event' ? html`<${QueueLog} body=${l.body} />` : l.kind === 'tool' ? html`<code>${actionText(l.body)}</code>` : html`<p>${l.kind === 'host' ? hostText(l.body) : l.body}</p>`}</li>`)}
        ${t.status === 'running' && html`<li class="waiting">일하고 있습니다</li>`}</ol>
      ${!active && t.result && !log.some((l) => l.kind === 'text' && l.body.trim() === t.result.trim()) && html`<details data-row="result"><summary>작업 결과</summary><${Markdown} text=${t.result} /><${LinkedFiles} text=${t.result} pid=${pid} /></details>`}
    <//>
    <form class="stack" data-row="reply" onSubmit=${send}><textarea ref=${box} rows="3" aria-label="이 작업에 이어서 지시" placeholder="이 작업에 이어서 지시" value=${text} onInput=${(e) => set(e.target.value)} />
      <${DictationPanel} of=${dictation} disabled=${busy} />
      <div class="buttons"><button class="primary" title=${dictation.active ? '받아쓰기를 마친 뒤 지시할 수 있습니다' : undefined} disabled=${!text.trim() || busy || dictation.active || t.worktree?.status === 'integrating'}>${active ? '지시하기' : '이어서 지시'}</button>${(active || t.status === 'blocked' || t.status === 'integration') && t.worktree?.status !== 'integrating' && html`<button type="button" class="quiet" onClick=${() => attempt(() => api('POST', `/tasks/${id}/stop`))}>작업 중단</button>`}<${DictationButton} of=${dictation} disabled=${busy} /></div></form></div>`);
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
  </form>`;
}

/**
 * 저장 전인 폴더 변경. 목록을 통째로 저장하므로 화면의 목록을 보내지 않고, 하나씩 방금 읽은 목록에 변경만 얹어 보낸다.
 * 화면을 떠나도 저장을 마치고, 실패하면 변경을 남겨 다시 저장할 수 있게 프로젝트마다 모듈에 둔다.
 */
const folderEdits = new Map();
const sameFolder = (a, b) => a.device_id === b.device_id && a.folder_id === b.folder_id;
/** 같은 변경을 두 번 얹어도 결과가 같다. 그사이 이름이 바뀌었어도 같은 연결을 찾는다. 아직 이름을 받지 못한 연결은 늘 끝에 있다. */
const applyEdit = (list, e) => {
  if (e.add) return list.some((l) => sameFolder(l, e.add)) ? list : [...list, e.add];
  if (e.remove) { const gone = findLink(list, e.remove); return list.filter((l) => l !== gone); }
  if (e.order) { const order = e.order.map((o) => findLink(list, o)), rank = (l) => (order.includes(l) ? order.indexOf(l) : order.length); return [...list].sort((a, b) => rank(a) - rank(b)); }
  const own = findLink(list, e.link);
  return list.map((l) => (l === own ? { ...l, note: e.note } : l));
};
async function saveFolders(pid, s) {
  if (s.saving) return;
  s.saving = true; s.error = null; s.draw();
  try {
    while (s.edits.some((e) => !e.saved)) {
      const { folders } = await api('GET', `/projects/${pid}`), todo = s.edits.filter((e) => !e.saved);
      await api('PUT', `/projects/${pid}/folders`, { folders: todo.reduce(applyEdit, folders).map(({ device_id, folder_id, label, note }) => ({ device_id, folder_id, label, note })) });
      for (const e of todo) e.saved = true;
      s.saves++; s.draw();
    }
  } catch (e) { s.error = e.message; toast(e.message, true); }
  s.saving = false; s.draw();
}
function useFolders(pid, linked) {
  if (!folderEdits.has(pid)) folderEdits.set(pid, { edits: [], saving: false, error: null, saves: 0, draw() {} });
  const s = folderEdits.get(pid), [, tick] = useState(0), [before] = useState(s.saves), seen = useRef(null);
  useEffect(() => { const draw = s.draw = () => tick((n) => n + 1); return () => { if (s.draw === draw) s.draw = () => {}; }; }, [s]);
  // 저장한 변경은 저장 뒤에 시작한 읽기가 끝나야 내려놓는다. 그 전의 옛 목록이 와도 화면 순서가 되돌아가지 않는다.
  const { data, refresh } = useData(`/projects/${pid}`, undefined, 0, async (path) => {
    const done = s.edits.filter((e) => e.saved), { folders } = await api('GET', path);
    s.edits = s.edits.filter((e) => !done.includes(e));
    return folders;
  });
  const version = JSON.stringify([s.saves, linked]);
  useEffect(() => { if (seen.current !== null && seen.current !== version) refresh(); seen.current = version; }, [version]);
  return {
    list: s.edits.reduce(applyEdit, data ?? linked), saving: s.saving, saved: s.saves > before, error: s.error,
    edit: (e) => { s.edits = [...s.edits, e]; saveFolders(pid, s); },
    retry: () => saveFolders(pid, s),
    discard: () => { s.edits = s.edits.filter((e) => e.saved); s.error = null; s.draw(); },
  };
}

function LinkedFolder({ link: l, folder: f, rank, last, edit, move }) {
  // 쓰던 설명은 목록이 다시 그려지거나 줄이 옮겨져도 남고, 화면을 떠나면 저장한다.
  const [draft, setDraft] = useState(null), typed = useRef(null);
  const write = (v) => { typed.current = v; setDraft(v); };
  const commit = () => { const note = typed.current; if (note === null) return; write(null); if (note !== l.note) edit({ link: l, note }); };
  const leave = useRef(commit);
  leave.current = commit;
  useEffect(() => () => leave.current(), []);
  const device = f && `${f.device.name}${f.device.online ? '' : ' (꺼짐)'}`, name = l.label ?? f?.name ?? '폴더';
  const arrow = (to, label, off) => html`<button type="button" class=${`ghost ${to}`} data-move=${to} aria-label=${`${name} ${label}`} title=${label} aria-disabled=${off} onClick=${() => { if (!off) move(l, to); }}><${Icon} name="up" /></button>`;
  return html`<li data-label=${l.label}><span class="rank">${rank}순위</span>
    <div class="linked-name"><b>${name}</b>${f && html`<span class="task-machine"><${Icon} name="device" /><span>${device}</span></span>`}</div>
    ${l.label && html`<div class="linked-actions">${arrow('up', '위로', rank === 1)}${arrow('down', '아래로', last)}<button type="button" class="ghost" aria-label=${`${name} 연결 풀기`} title="연결 풀기" onClick=${() => edit({ remove: l })}><${Icon} name="close" /></button></div>`}
    <small>${f ? `${f.path}, ${ACCESS[f.access]}` : '기기에서 등록이 풀린 폴더'}</small>
    ${l.label ? html`<input aria-label=${`${name} 설명`} placeholder="무엇이 있는 폴더인지 (선택)" maxlength="300" value=${draft ?? l.note} onInput=${(e) => write(e.target.value)} onChange=${(e) => { write(e.target.value); commit(); }} />` : html`<small>아직 저장되지 않았습니다.</small>`}</li>`;
}

function Folders({ pid, linked: initial, state }) {
  const { list, saving, saved, error, edit, retry, discard } = useFolders(pid, initial);
  const linked = list.map((l) => ({ ...l, alias: list.filter((x) => sameFolder(x, l)).length > 1 }));
  const [moved, setMoved] = useState(null), rows = useRef(null);
  const all = state.devices.flatMap((d) => d.folders.map((f) => ({ ...f, device: d })));
  // 이름이 바뀌어도 쓰던 설명과 초점이 남게 한다.
  const linkKey = (l) => `${l.device_id} ${l.folder_id}${l.alias ? ` ${l.label}` : ''}`;
  const find = (l) => all.find((f) => f.id === l.folder_id && f.device.id === l.device_id);
  const groups = state.devices.map((device) => ({
    device,
    folders: device.folders.filter((f) => !linked.some((l) => l.device_id === device.id && l.folder_id === f.id)),
  })).filter((group) => group.folders.length);
  const add = (key) => {
    const [device_id, folder_id] = key.split(' ');
    if (groups.some((g) => g.device.id === device_id && g.folders.some((f) => f.id === folder_id)))
      edit({ add: { device_id, folder_id } });
  };
  const named = linked.filter((l) => l.label);
  const move = (link, to) => {
    const order = [...named], from = order.indexOf(link), at = from + (to === 'up' ? -1 : 1);
    if (from < 0 || at < 0 || at >= order.length) return;
    [order[from], order[at]] = [order[at], order[from]];
    setMoved({ link, to, text: `${link.label}: ${linked.length}개 중 ${at + 1}순위로 옮김` });
    edit({ order });
  };
  // 줄이 옮겨지면 브라우저가 초점을 잃을 수 있다. 같은 버튼으로 이어서 옮길 수 있게 따라간다.
  useLayoutEffect(() => {
    const row = moved && rows.current.children[linked.indexOf(findLink(linked, moved.link))], button = row?.querySelector(`[data-move=${moved.to}]`);
    if (!button) return;
    button.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }, [moved]);
  return html`<fieldset><legend>폴더</legend>
    ${linked.length === 0 ? html`<p class="dim">연결한 폴더가 없으면 대화만 할 수 있습니다.</p>`
      : html`<p class="dim">새 작업은 쓸 수 있는 저장소 가운데 순위가 높은 곳에 먼저 맡깁니다. 저장소를 직접 지정한 작업과 이미 있는 작업은 그대로입니다. 대화를 실행할 기기는 이 순서와 별개입니다.</p>`}
    <ol class="linked" aria-label="연결된 폴더 순위" ref=${rows}>${linked.map((l, i) => html`<${LinkedFolder} key=${linkKey(l)} link=${l} folder=${find(l)} rank=${i + 1} last=${i >= named.length - 1} edit=${edit} move=${move} />`)}</ol>
    ${linked.length > 0 && html`<p class="dim linked-status" role="status">${[moved?.text, saving ? '저장하는 중' : error ? '저장하지 못함' : saved && '저장함'].filter(Boolean).join(' · ')}</p>`}
    ${error && !saving && html`<div class="buttons"><p class="bad-text">폴더 변경을 저장하지 못했습니다: ${error}</p><button type="button" onClick=${retry}>폴더 변경 다시 저장</button><button type="button" class="quiet" onClick=${() => { setMoved(null); discard(); }}>폴더 변경 되돌리기</button></div>`}
    ${groups.length > 0 && html`<select aria-label="폴더 연결" value="" onChange=${(e) => { add(e.target.value); e.target.value = ''; }}>
      <option value="">폴더 연결하기</option>
      ${groups.map(({ device, folders }) => html`<optgroup key=${device.id} label=${device.name + (device.online ? '' : ' (꺼짐)')}>
        ${folders.map((f) => html`<option key=${f.id} value=${`${device.id} ${f.id}`}>${f.name} (${f.path})</option>`)}
      </optgroup>`)}
    </select>`}
    <p class="dim">여기에 없는 폴더는 <${Link} to="/devices">기기<//>에서 먼저 등록하세요.</p></fieldset>`;
}
