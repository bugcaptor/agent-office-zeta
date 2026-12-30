import { api, attempt, Bar, duration, faceOf, go, html, Icon, LABEL, Link, Markdown, Portrait, STATUS, taskDeviceName, toast, tokens, useBus, useData, useEffect, useLayoutEffect, useNow, useRef, useState, visible, when } from '/lib.js';
import { dailyCostText, localDay } from '/daily-cost.js';
import { MediaScope } from '/media.js';
import { MAX_MEDIA, MEDIA_ACCEPT } from '/media-source.js';

const DID = { 'task.start': '작업 시작', 'task.send': '작업에 이어서 지시', 'task.stop': '작업 중단', 'task.read': '작업 결과 읽기', 'memory.save': '기억함', 'memory.read': '기억 읽기', 'memory.forget': '기억 지움', 'log.search': '지난 대화 찾기', 'log.read': '지난 대화 읽기', aoz: '데몬 명령' };
const did = (a) => { const i = a.indexOf(' '); const k = i < 0 ? a : a.slice(0, i); return `${DID[k] ?? k}${i < 0 ? '' : `: ${a.slice(i + 1)}`}`; };

function Message({ m, lead, worker, pid }) {
  if (m.role === 'user') return html`<article class="msg user"><div class="bubble"><${Markdown} text=${m.body} plain /></div>
    <footer>${m.state === 0 ? '전달 대기 중' : m.state === 2 ? '답을 받지 못함' : when(m.created_at)}</footer></article>`;
  if (m.role === 'assistant') return html`<article class="msg"><${Portrait} who=${lead} size="small" /><div class="said">${m.body && html`<${Markdown} text=${m.body} />`}
    ${m.meta.actions?.length > 0 && html`<ul class="did">${m.meta.actions.map((a) => html`<li>${did(a)}</li>`)}</ul>`}<footer>${when(m.created_at)}</footer></div></article>`;
  if (m.role === 'notice') return html`<article class="notice"><${Markdown} text=${m.body} />${m.meta.retry && html`<button onClick=${() => attempt(() => api('POST', `/projects/${pid}/retry`))}>다시 시도</button>`}</article>`;
  if (m.meta.kind === 'task') {
    const [head, ...rest] = m.body.split('\n'), title = /"(.*)" \(/.exec(head)?.[1] ?? '';
    return html`<details class="event"><summary>${worker && html`<${Portrait} who=${worker} size="tiny" />`}<i class=${'dot ' + m.meta.status} />${worker ? `${worker.name}, ` : ''}작업 ${m.meta.taskId} ${STATUS[m.meta.status]}: ${title}</summary>
      <${Markdown} text=${rest.join('\n')} /><${Link} to=${`/p/${pid}/tasks/${m.meta.taskId}`}>작업 기록 보기<//></details>`;
  }
  return html`<details class="event"><summary>${m.meta.kind === 'message' ? `온 메시지: ${m.meta.from}` : m.meta.kind === 'error' ? '명령을 처리하지 못해 다시 알림' : '찾아본 내용'}</summary>
    ${m.meta.kind === 'message' ? html`<${Markdown} text=${m.body} plain />` : html`<pre>${m.body}</pre>`}</details>`;
}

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
  return html`<div class="gauge" title=${`${LABEL[s.backend]} ${s.model ?? ''}\n이 대화 ${s.turns}턴\n다음 말: ${s.next.reason}${s.summarized ? '\n요약해 둠' : ''}`}>
    <div class="row"><span>문맥 ${tokens(s.tokens)} / ${tokens(s.maxContext)} <span aria-hidden="true">·</span> ${cost}</span><span class=${left > 0 ? 'warmth' : 'dim'}>${running ? '대화를 정리하는 중' : warm}</span></div>
    <${Bar} value=${(left / whole) * 100} tone="warm" /></div>`;
}

function TaskSummary({ pid, tasks, devices }) {
  const running = tasks.filter((t) => t.status === 'running'), queued = tasks.filter((t) => t.status === 'queued').length;
  if (!running.length && !queued) return null;
  const shown = running.slice(0, 2), extra = running.length - shown.length;
  const counts = `진행 중 ${running.length} · 대기 ${queued}`, url = `/p/${pid}/tasks`;
  return html`<nav class="task-summary" aria-label="현재 프로젝트 작업">
    <${Link} class="task-summary-count" to=${url} aria-label=${`${counts}${extra ? ` · 실행 작업 ${extra}개 더 있음` : ''}. 작업 탭 열기`}>${counts}${extra > 0 && html`<small>+${extra}개</small>`}<//>
    ${shown.length > 0 && html`<${RunningTasks} tasks=${shown} devices=${devices} url=${url} />`}
  </nav>`;
}

function RunningTasks({ tasks, devices, url }) {
  const now = useNow(30_000);
  return html`<ul>${tasks.map((t) => {
    const meta = [taskDeviceName(t, devices), t.startedAt != null && `${duration(now - t.startedAt)} 경과`].filter(Boolean).join(' · ');
    return html`<li key=${t.id}><${Link} class="task-summary-item" to=${`${url}/${t.id}`}><i class="dot running" aria-hidden="true" /><span title=${t.title}>${t.title}</span>${meta && html`<small>${meta}</small>`}<//></li>`;
  })}</ul>`;
}

export function Chat({ pid, view, state, reload, onPanel }) {
  const { project, status } = view, lead = faceOf(state, project);
  const worker = (m) => m.meta.kind === 'task' && faceOf(state, view.tasks.find((t) => t.id === m.meta.taskId));
  const [older, setOlder] = useState([]), [ended, setEnded] = useState(false), [live, setLive] = useState('');
  const scroller = useRef(null), stick = useRef(true), anchor = useRef(null), lastPage = useRef(view.messages);
  const [paging, setPaging] = useState(false), run = status.running, runId = run?.id;
  useEffect(() => { setLive((t) => (run && run.text.length >= t.length ? run.text : run ? t : '')); }, [runId, run?.text]);
  useBus((e) => {
    if (e.type !== 'delta' || e.projectId !== pid) return;
    setLive((t) => { if (e.runId !== runId || e.at > t.length) { reload(); return t; } return t.slice(0, e.at) + e.text; });
  });
  const first = view.messages[0]?.id ?? Infinity;
  // 실시간으로 최신 60개 창이 앞으로 가도, 읽고 있는 메시지와 그 앞에 불러온 페이지를 잇는다.
  const expired = !stick.current || older.length ? lastPage.current.filter((m) => m.id < first) : [];
  const messages = [...older.filter((m) => m.id < first), ...expired, ...view.messages];
  useLayoutEffect(() => {
    lastPage.current = view.messages;
    if (expired.length) setOlder((prev) => [...prev, ...expired]);
    const s = scroller.current;
    if (s && stick.current) s.scrollTop = s.scrollHeight;
  }, [view.messages, live]);
  useLayoutEffect(() => {
    const saved = anchor.current;
    anchor.current = null;
    if (saved?.el.isConnected) scroller.current.scrollTop += saved.el.getBoundingClientRect().top - saved.top;
  }, [older]);
  const more = async () => {
    if (paging) return;
    setPaging(true);
    await attempt(async () => {
      const list = await api('GET', `/projects/${pid}/messages?before=${messages[0].id}`);
      const s = scroller.current;
      if (!s) return;
      const edge = s.getBoundingClientRect().top;
      const el = [...s.querySelector('.thread').children].find((child) => child.tagName !== 'BUTTON' && child.getBoundingClientRect().bottom > edge);
      if (el) anchor.current = { el, top: el.getBoundingClientRect().top };
      if (list.length < 60) setEnded(true);
      setOlder((prev) => [...new Map([...list, ...prev].map((m) => [m.id, m])).values()].sort((a, b) => a.id - b.id));
    });
    setPaging(false);
  };
  const text = visible(live), talking = run && run.kind !== 'compact';
  return html`<main class="chat">
    <header class="top"><button class="ghost only-small" aria-label="프로젝트 목록" onClick=${() => go('/')}><${Icon} name="back" /></button>
      <button class="face" title=${project.solo ? '캐릭터' : '총괄 캐릭터'} aria-label=${project.solo ? '캐릭터 보기' : '총괄 캐릭터 고르기'} onClick=${() => go(!project.solo ? `/p/${pid}/character` : lead ? `/characters/${lead.id}` : '/characters')}><${Portrait} who=${lead} /></button><div class="who"><h1>${project.name}</h1><small>${[project.solo ? '' : lead?.name, lead?.role].filter(Boolean).join(', ') || LABEL[project.backend]}</small></div>
      <${Gauge} status=${status} project=${project} /><button class="ghost only-medium" aria-label=${project.solo ? '기억과 설정' : '작업과 설정'} onClick=${onPanel}><${Icon} name="panel" /></button></header>
    <div class="scroll" ref=${scroller} tabindex="-1" onScroll=${(e) => { const s = e.currentTarget; stick.current = s.scrollHeight - s.scrollTop - s.clientHeight < 80; }}>
      <${MediaScope} pid=${pid} className="thread" fallback=${scroller}>
        ${view.messages.length >= 60 && !ended && html`<button class="quiet center" disabled=${paging} onClick=${more}>이전 대화 더 보기</button>`}
        ${messages.length === 0 && html`<div class="empty"><${Portrait} who=${lead} size="large" /><p>${project.solo ? '무엇이든 이야기해 보세요. 이 대화는 계속 이어지고, 오래 지킬 것은 스스로 기억합니다.' : '무엇을 할지 말해 보세요. 폴더에서 할 일은 작업으로 나눠 맡깁니다.'}</p>
          ${!project.solo && view.folders.length === 0 && html`<p class="dim">아직 연결한 폴더가 없습니다. 설정에서 폴더를 고르면 그 안에서 일할 수 있습니다.</p>`}
          ${!lead && !project.solo && html`<button onClick=${() => go(`/p/${pid}/character`)}>총괄 캐릭터 고르기</button>`}</div>`}
        ${messages.map((m) => html`<${Message} key=${m.id} m=${m} lead=${lead} worker=${worker(m)} pid=${pid} />`)}
        ${talking && html`<article class="msg"><${Portrait} who=${lead} size="small" /><div class="said">${text ? html`<${Markdown} text=${text} previews=${false} />` : html`<p class="waiting">답을 준비하고 있습니다</p>`}</div></article>`}
        ${!project.solo && html`<${TaskSummary} pid=${pid} tasks=${view.tasks} devices=${state.devices} />`}
      <//>
    </div>
    <${Composer} pid=${pid} running=${talking} offline=${status.waitingForDevice} onSend=${() => { stick.current = true; }} />
  </main>`;
}

function Composer({ pid, running, offline, onSend }) {
  const key = `draft:${pid}`, box = useRef(null), picker = useRef(null), [text, set] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => { set(localStorage.getItem(key) ?? ''); }, [pid]);
  useEffect(() => { const b = box.current; b.style.height = 'auto'; b.style.height = `${Math.min(b.scrollHeight, 240)}px`; }, [text]);
  const change = (v) => { set(v); try { v ? localStorage.setItem(key, v) : localStorage.removeItem(key); } catch { /* 저장 공간이 없어도 보낼 수는 있다 */ } };
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true); onSend();
    if (await attempt(() => api('POST', `/projects/${pid}/messages`, { text }))) change('');
    setBusy(false); box.current?.focus();
  };
  const sendFile = async (e) => {
    const f = e.currentTarget.files[0];
    e.currentTarget.value = '';
    if (!f || busy) return;
    if (f.size > MAX_MEDIA) return toast('미디어는 파일당 100MB까지 보낼 수 있습니다', true);
    setBusy(true); onSend();
    await attempt(() => api('POST', `/projects/${pid}/media?name=${encodeURIComponent(f.name)}`, f));
    setBusy(false); box.current?.focus();
  };
  return html`<form class="composer" onSubmit=${(e) => { e.preventDefault(); send(); }}>
    ${offline && html`<p class="dim">대화를 맡은 기기가 꺼져 있습니다. 보낸 말은 다시 연결되면 전달됩니다.</p>`}
    <div class="inputbox"><textarea ref=${box} rows="1" aria-label="메시지" placeholder="메시지 입력" value=${text} onInput=${(e) => change(e.target.value)}
      onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && matchMedia('(pointer: fine)').matches) { e.preventDefault(); send(); } }} />
      <button type="button" class="ghost" title="미디어 보내기" aria-label="미디어 보내기" disabled=${busy} onClick=${() => picker.current.click()}><${Icon} name="plus" /></button>
      <input type="file" hidden ref=${picker} accept=${MEDIA_ACCEPT} onChange=${sendFile} />
      ${running && html`<button type="button" class="ghost" aria-label="답변 멈추기" onClick=${() => attempt(() => api('POST', `/projects/${pid}/stop`))}><${Icon} name="stop" /></button>`}
      <button class="primary round" aria-label="보내기" disabled=${!text.trim() || busy}><${Icon} name="send" /></button></div></form>`;
}
