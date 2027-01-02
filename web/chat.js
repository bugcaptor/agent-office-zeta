import { Component } from 'preact';
import { useMemo } from 'preact/hooks';
import { api, attempt, Bar, canSwitch, duration, faceOf, go, holdLimit, html, Icon, LABEL, Link, Markdown, OUTCOME, Portrait, STATUS, taskDeviceName, toast, tokens, useData, useEffect, useLayoutEffect, useNow, useRef, useState, when } from '/lib.js';
import { ArtifactDetail } from '/artifacts.js';
import { chatDivider } from '/chat-divider.js';
import { PAGE } from '/chat-history.js';
import { LiveReply } from '/chat-live.js';
import { ChatModel } from '/chat-model.js';
import { UnreadBar, UnreadDivider, useChatUnread } from '/chat-unread.js';
import { useChatWindow } from '/chat-window.js';
import { dailyCostText, localDay } from '/daily-cost.js';
import { DictationButton, DictationPanel, useDictation } from '/dictation-ui.js';
import { AttachButton, Attachments, addFiles, attachments, detach, FileList, holdReason, LinkedFiles, splitFiles, useAttachments, useFileDrop, withFiles } from '/file-upload.js';
import { MediaScope } from '/media.js';
import { MAX_MEDIA, MEDIA_ACCEPT } from '/media-source.js';
import { TaskCheckout } from '/task-checkout.js';
import { actionText, hostText, taskNumber } from '/task-number.js';
import { ListButton, NewResults, resultLabel, useUnread } from '/unread.js';

const DID = { 'task.start': '작업 시작', 'task.send': '작업에 이어서 지시', 'task.stop': '작업 중단', 'task.read': '작업 결과 읽기', 'memory.save': '기억함', 'memory.read': '기억 읽기', 'memory.forget': '기억 지움', 'log.search': '지난 대화 찾기', 'log.read': '지난 대화 읽기', aoz: '데몬 명령' };
const did = (action) => { const a = actionText(action), i = a.indexOf(' '); const k = i < 0 ? a : a.slice(0, i); return `${DID[k] ?? k}${i < 0 ? '' : `: ${a.slice(i + 1)}`}`; };

const sameFace = (a, b) => a?.id === b?.id && a?.avatar === b?.avatar && a?.name === b?.name;
const memoRows = (render, same) => class extends Component {
  shouldComponentUpdate(next) { return !same(this.props, next); }
  render(props) { return render(props); }
};
const Message = memoRows(({ m, lead, worker, pid }) => {
  if (m.role === 'user') {
    const { text, files } = splitFiles(m.body, pid);
    return html`<article class="msg user" data-message-id=${m.id}><div class="bubble">${text && html`<${Markdown} text=${text} plain />`}<${FileList} files=${files} /></div>
    <footer>${m.state === 0 ? '전달 대기 중' : m.state === 2 ? '답을 받지 못함' : when(m.created_at)}</footer></article>`;
  }
  if (m.role === 'assistant') return html`<article class="msg" data-message-id=${m.id} data-counted=${m.body.trim() ? '' : undefined}><${Portrait} who=${lead} size="small" /><div class="said">${m.body && html`<${Markdown} text=${m.body} /><${LinkedFiles} text=${m.body} pid=${pid} />`}
    ${m.meta.actions?.length > 0 && html`<ul class="did">${m.meta.actions.map((a) => html`<li>${did(a)}</li>`)}</ul>`}<footer>${when(m.created_at)}</footer></div></article>`;
  if (m.role === 'notice') return html`<article class="notice" data-message-id=${m.id} data-counted=${m.meta.quiet ? undefined : ''}><${Markdown} text=${m.body} />${m.meta.retry && html`<button onClick=${() => attempt(() => api('POST', `/projects/${pid}/retry`))}>다시 시도</button>`}</article>`;
  if (m.meta.kind === 'task') {
    const [head, ...rest] = m.body.split('\n'), title = /"(.*)" \(/.exec(head)?.[1] ?? '';
    // 0.11.0까지는 통합하지 못한 것도 통합 대기와 같은 상태로 적었다.
    const status = m.meta.status === 'integration' && /\) not integrated \(/.test(head) ? 'review' : m.meta.status;
    return html`<details class="event" data-message-id=${m.id} data-result=${m.meta.result ? `${m.meta.taskId}:${m.meta.result}` : undefined}><summary>${worker && html`<${Portrait} who=${worker} size="tiny" />`}<i class=${'dot ' + (status === 'success' ? 'done' : STATUS[status] ? status : 'blocked')} />${worker ? `${worker.name}, ` : ''}작업 ${taskNumber(m.meta.taskId)} ${STATUS[status] ?? OUTCOME[status] ?? '확인 필요'}${title && `: ${title}`}</summary>
      <${Markdown} text=${hostText(rest.join('\n'))} /><${LinkedFiles} text=${rest.join('\n')} pid=${pid} /><${Link} to=${`/p/${pid}/tasks/${m.meta.taskId}`}>작업 기록 보기<//></details>`;
  }
  return html`<details class="event" data-message-id=${m.id}><summary>${m.meta.kind === 'message' ? `온 메시지: ${hostText(m.meta.from)}` : m.meta.kind === 'error' ? '명령을 처리하지 못해 다시 알림' : '찾아본 내용'}</summary>
    ${m.meta.kind === 'message' ? html`<${Markdown} text=${hostText(m.body)} plain />` : html`<pre>${hostText(m.body)}</pre>`}</details>`;
}, (a, b) => a.m === b.m && a.pid === b.pid && sameFace(a.lead, b.lead) && sameFace(a.worker, b.worker));

function TimeDivider({ divider }) {
  return html`<div class="chat-time-divider">${divider.dateTime
    ? html`<time datetime=${divider.dateTime}>${divider.label}</time>` : html`<bdi>${divider.label}</bdi>`}</div>`;
}

const Rows = memoRows(({ messages, divide, mark, lead, workers, pid }) => {
  return messages.flatMap((m, i) => {
    const divider = divide(messages[i - 1]?.created_at, m.created_at);
    const row = html`<${Message} key=${m.id} m=${m} lead=${m.role === 'assistant' ? lead : undefined} worker=${workers.get(m.meta.taskId)} pid=${pid} />`;
    return [divider && html`<${TimeDivider} key=${`divider:${m.id}`} divider=${divider} />`, m.id === mark && html`<${UnreadDivider} key="unread" />`, row].filter(Boolean);
  });
}, (a, b) => a.pid === b.pid && a.messages === b.messages && a.divide === b.divide && a.mark === b.mark && sameFace(a.lead, b.lead) && (a.workers === b.workers ||
  (a.workers.size === b.workers.size && [...a.workers].every(([id, face]) => sameFace(face, b.workers.get(id))))));

function useTodayCost(pid) {
  const [since, setSince] = useState(() => localDay().since);
  useEffect(() => {
    let timer;
    const sync = () => {
      const { since, next } = localDay();
      setSince(since);
      clearTimeout(timer);
      timer = setTimeout(sync, Math.max(0, next - Date.now()));
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', sync); window.removeEventListener('focus', sync); };
  }, []);
  const { data, error } = useData(`/projects/${pid}/today-cost?since=${since}`, (e) => e.type === 'usage' && e.projectId === pid, 800);
  const scope = '브라우저 현지 시간 오늘 00:00부터 집계한 이 프로젝트의 대화와 작업 비용입니다. USD API 단가 추정치이며 실제 청구액이 아닙니다.';
  const note = error ? '사용량을 읽지 못했습니다.' : data?.incomplete ? '진행 중이거나 단가·사용량을 확인하지 못한 실행, 또는 자정을 걸쳐 나눌 수 없는 실행은 일부 빠질 수 있습니다.' : '';
  const label = `오늘 ${dailyCostText(data, error)}`, hint = [scope, note].filter(Boolean).join('\n');
  return html`<span class="today-cost" title=${hint} aria-description=${hint}>${label}</span>`;
}

function Gauge({ status, project }) {
  const now = useNow(10000), s = status.session;
  const running = status.running?.kind === 'compact';
  const cost = useTodayCost(project.id);
  if (!s) return html`<div class="gauge"><div class="row"><small>다음 말부터 새 대화로 엽니다${status.summary ? '. 요약과 최근 대화를 이어받습니다' : ''}</small>${cost}</div></div>`;
  const left = s.warmUntil - now, whole = Math.max(1, s.warmUntil - s.lastUsedAt);
  const warm = left > 0 ? `캐시 ${duration(left)} 남음` : s.next.fresh ? '캐시가 식어 새로 엽니다' : '캐시가 남아 있을 수 있음';
  return html`<div class="gauge" title=${`이 대화 ${s.turns}턴\n다음 말: ${s.next.reason}${s.summarized ? '\n요약해 둠' : ''}`}>
    <div class="row"><span>문맥 ${tokens(s.tokens)} / ${tokens(s.maxContext)} <span aria-hidden="true">·</span> ${cost}</span><span class=${left > 0 ? 'warmth' : 'dim'}>${running ? '대화를 정리하는 중' : warm}</span></div>
    <${Bar} value=${(left / whole) * 100} tone="warm" /></div>`;
}

function TaskSummary({ pid, tasks, devices }) {
  const running = tasks.filter((t) => t.status === 'running'), held = tasks.filter((t) => t.hold), queued = tasks.filter((t) => t.status === 'queued').length - held.length;
  if (!running.length && !queued && !held.length) return null;
  const shown = running.slice(0, 2), extra = running.length - shown.length;
  const counts = `진행 중 ${running.length} · 대기 ${queued}${held.length ? ` · 사용량 회복 대기 ${held.length}` : ''}`, url = `/p/${pid}/tasks`;
  return html`<nav class="task-summary" aria-label="현재 프로젝트 작업">
    <${Link} class="task-summary-count" to=${url} aria-label=${`${counts}${extra ? ` · 실행 작업 ${extra}개 더 있음` : ''}. 작업 탭 열기`}>${counts}${extra > 0 && html`<small>+${extra}개</small>`}<//>
    ${shown.length > 0 && html`<${RunningTasks} tasks=${shown} devices=${devices} url=${url} />`}
    ${held.length > 0 && html`<${HeldTask} key=${held[0].id} task=${held[0]} devices=${devices} url=${url} />`}
  </nav>`;
}

function RunningTasks({ tasks, devices, url }) {
  const now = useNow(30_000);
  return html`<ul>${tasks.map((t) => {
    const meta = [taskDeviceName(t, devices), t.startedAt != null && `${duration(now - t.startedAt)} 경과`].filter(Boolean).join(' · ');
    return html`<li class="task-checkout-row" key=${t.id}><${Link} class="task-summary-item" to=${`${url}#task-${t.id}`} aria-description="작업 목록에서 보기"><i class="dot running" aria-hidden="true" /><span class="task-number">${taskNumber(t.id)}</span><span title=${t.title}>${t.title}</span>${meta && html`<small>${meta}</small>`}<//><${TaskCheckout} task=${t} devices=${devices} surface="summary" /></li>`;
  })}</ul>`;
}

/** 대기열 맨 앞의 회복 대기 작업 하나만 보인다. 나머지는 수로 알 수 있다. */
function HeldTask({ task: t, devices, url }) {
  const now = useNow(30_000), text = t.hold.windows.map((w) => holdLimit(w, now)).join(', ') + canSwitch(t);
  return html`<div class="task-checkout-row"><${Link} class="task-summary-item held" to=${`${url}/${t.id}`} title=${`${t.title}\n${text}`}><i class="dot held" aria-hidden="true" /><span class="task-number">${taskNumber(t.id)}</span><span>${t.title}</span><small>${text}</small><//><${TaskCheckout} task=${t} devices=${devices} surface="summary" /></div>`;
}

export function Chat({ pid, view, state, historyRequest, refresh, onPanel }) {
  const { project, status } = view, lead = faceOf(state, project), run = status.running;
  const talking = run && run.kind !== 'compact';
  const workers = useMemo(() => {
    const faces = new Map(state.characters.map((c) => [c.id, c]));
    return new Map(view.tasks.filter((t) => t.character_id).map((t) => [t.id, faces.get(t.character_id)]));
  }, [view.tasks, state.characters]);
  const { history, paging, scroller, stick, onScroll, loadPage, latest, jump } = useChatWindow(pid, view, historyRequest, refresh);
  const unread = useChatUnread(pid, history, scroller, stick), results = useUnread(pid)?.tasks ?? [];
  const messages = history.shown, locale = document.documentElement.lang || navigator.language;
  const divide = useMemo(() => chatDivider(locale), [locale]);
  const liveDivider = talking && !history.newer && divide(messages.at(-1)?.created_at, run.startedAt);
  const area = useRef(null), over = useFileDrop(area, (files) => addFiles(pid, files));
  return html`<main class="chat" ref=${area}>
    <header class="top"><${ListButton} except=${pid} />
      <button class="face" title=${project.solo ? '캐릭터' : '총괄 캐릭터'} aria-label=${project.solo ? '캐릭터 보기' : '총괄 캐릭터 고르기'} onClick=${() => go(!project.solo ? `/p/${pid}/character` : lead ? `/characters/${lead.id}` : '/characters')}><${Portrait} who=${lead} /></button><div class="who"><h1>${project.name}</h1><small>${[project.solo ? '' : lead?.name, lead?.role].filter(Boolean).join(', ') || LABEL[project.backend]}</small></div>
      <${Gauge} status=${status} project=${project} /><button class="ghost only-medium" aria-label=${[project.solo ? '기억과 설정' : '작업과 설정', results.length && resultLabel(results)].filter(Boolean).join(', ')} onClick=${onPanel}><${Icon} name="panel" />${results.length > 0 && html`<${NewResults} tasks=${results} />`}</button></header>
    <${UnreadBar} bar=${unread.bar} busy=${paging} onJump=${jump} onSkip=${unread.skip} />
    <div class="scroll" ref=${scroller} tabindex="-1" onScroll=${onScroll}>
      <${MediaScope} pid=${pid} className="thread" fallback=${scroller} detail=${ArtifactDetail}>
        ${history.older && html`<button class="quiet center history-older" type="button" disabled=${paging} onClick=${() => loadPage('before')}>↑ 이전 대화 ${PAGE}개 더 보기</button>`}
        ${messages.length === 0 && html`<div class="empty"><${Portrait} who=${lead} size="large" /><p>${project.solo ? '무엇이든 이야기해 보세요. 이 대화는 계속 이어지고, 오래 지킬 것은 스스로 기억합니다.' : '무엇을 할지 말해 보세요. 폴더에서 할 일은 작업으로 나눠 맡깁니다.'}</p>
          ${!project.solo && view.folders.length === 0 && html`<p class="dim">아직 연결한 폴더가 없습니다. 설정에서 폴더를 고르면 그 안에서 일할 수 있습니다.</p>`}
          ${!lead && !project.solo && html`<button onClick=${() => go(`/p/${pid}/character`)}>총괄 캐릭터 고르기</button>`}</div>`}
        <${Rows} messages=${messages} divide=${divide} mark=${unread.mark} lead=${lead} workers=${workers} pid=${pid} />
        ${liveDivider && html`<${TimeDivider} divider=${liveDivider} />`}
        <${LiveReply} pid=${pid} run=${talking ? run : null} lead=${lead} hidden=${history.newer} refresh=${refresh} />
        ${history.newer && html`<nav class="buttons center" aria-label="새 대화">
          <button class="quiet" type="button" disabled=${paging} onClick=${() => loadPage('after')}>↓ 다음 대화 ${PAGE}개 더 보기</button>
          <button class="quiet" type="button" disabled=${paging} onClick=${latest}>최신 대화로 이동</button></nav>`}
        ${!project.solo && html`<${TaskSummary} pid=${pid} tasks=${view.tasks} devices=${state.devices} />`}
      <//>
    </div>
    <${Composer} pid=${pid} running=${talking} offline=${status.waitingForDevice} project=${project} execution=${status.orchestrator} onSent=${unread.clear} />
    ${over && html`<div class="drop-hint" aria-hidden="true"><p>여기에 놓으면 메시지에 첨부합니다</p></div>`}
  </main>`;
}

function Composer({ pid, running, offline, project, execution, onSent }) {
  const key = `draft:${pid}`, box = useRef(null), picker = useRef(null), composing = useRef(false);
  const [text, set] = useState(''), [busy, setBusy] = useState(false), dictation = useDictation(box);
  const files = useAttachments(pid), hold = holdReason(files), shown = useRef(pid);
  shown.current = pid;
  // 화면에 나온 입력창은 이미 초안을 담고 있어야 바로 넣은 글이 초안을 덮지 않는다.
  useLayoutEffect(() => { set(localStorage.getItem(key) ?? ''); }, [pid]);
  const resize = () => {
    const b = box.current, top = b.scrollTop;
    b.style.height = 'auto'; b.style.height = `${b.scrollHeight}px`;
    if (top) b.scrollTop = top;
  };
  useLayoutEffect(resize, [text]);
  useLayoutEffect(() => {
    // Rotation and the appearance of a stop button can rewrap unchanged text.
    let width;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      resize();
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  const usingMouse = () => matchMedia('(pointer: fine)').matches;
  const change = (v) => { set(v); try { v ? localStorage.setItem(key, v) : localStorage.removeItem(key); } catch { /* 저장 공간이 없어도 보낼 수는 있다 */ } };
  const send = async () => {
    const files = attachments(pid), hold = holdReason(files);
    if ((!text.trim() && !files.length) || busy || composing.current || dictation.active) return;
    if (hold) { toast(hold, true); return; }
    setBusy(true);
    if (await attempt(() => api('POST', `/projects/${pid}/messages`, { text: withFiles(text, files) }))) {
      detach(pid, files.map((x) => x.id));
      // 보내는 사이 다른 프로젝트로 옮겼으면 그쪽의 초안을 건드리지 않는다.
      if (shown.current === pid) { change(''); onSent(); } else localStorage.removeItem(key);
    }
    setBusy(false); if (usingMouse()) box.current?.focus();
  };
  const sendFile = async (e) => {
    const f = e.currentTarget.files[0];
    e.currentTarget.value = '';
    if (!f || busy) return;
    if (f.size > MAX_MEDIA) return toast('미디어는 파일당 100MB까지 보낼 수 있습니다', true);
    setBusy(true);
    await attempt(() => api('POST', `/projects/${pid}/media?name=${encodeURIComponent(f.name)}`, f));
    setBusy(false); if (usingMouse()) box.current?.focus();
  };
  return html`<form class="composer" onSubmit=${(e) => { e.preventDefault(); send(); }}>
    ${offline && html`<p class="dim">대화를 맡은 기기가 꺼져 있습니다. 보낸 말은 다시 연결되면 전달됩니다.</p>`}
    <${ChatModel} project=${project} execution=${execution} />
    <${DictationPanel} of=${dictation} disabled=${busy} />
    <${Attachments} pid=${pid} items=${files} locked=${busy} onEmpty=${() => box.current.focus({ preventScroll: true })} />
    <div class="inputbox"><textarea ref=${box} rows="1" aria-label="메시지" placeholder="메시지 입력" value=${text} onInput=${(e) => change(e.target.value)}
      onCompositionStart=${() => { composing.current = true; }} onCompositionEnd=${() => { composing.current = false; }}
      onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey && !composing.current && !e.isComposing && e.keyCode !== 229 && usingMouse()) { e.preventDefault(); send(); } }} />
      <${DictationButton} of=${dictation} disabled=${busy} />
      <button type="button" class="ghost" title="미디어 보내기" aria-label="미디어 보내기" disabled=${busy} onClick=${() => picker.current.click()}><${Icon} name="plus" /></button>
      <input type="file" hidden ref=${picker} accept=${MEDIA_ACCEPT} onChange=${sendFile} />
      <${AttachButton} pid=${pid} />
      ${running && html`<button type="button" class="ghost" aria-label="답변 멈추기" onClick=${() => attempt(() => api('POST', `/projects/${pid}/stop`))}><${Icon} name="stop" /></button>`}
      <button class="primary round" aria-label="보내기" title=${dictation.active ? '받아쓰기를 마친 뒤 보낼 수 있습니다' : hold || undefined} disabled=${(!text.trim() && !files.length) || !!hold || busy || dictation.active}><${Icon} name="send" /></button></div></form>`;
}
