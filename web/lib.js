import { h, render } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import htm from 'htm';
import { blocks } from './blocks.js';

export const html = htm.bind(h);
export { render, useCallback, useEffect, useLayoutEffect, useRef, useState };
export { Markdown } from './markdown.js';
export { EFFORTS, RECEIVER } from './backends.js';

const DOWN = '데몬에 연결하지 못했습니다. 켜져 있는지 확인하세요.';
async function request(method, path, body, more) {
  const raw = body instanceof Blob;
  const r = await fetch('/api' + path, { ...more, method, headers: { 'x-aoz': '1', ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw ? body : body === undefined ? undefined : JSON.stringify(body) })
    .catch(() => { throw new Error(DOWN); });
  if (r.ok) return r;
  const v = await r.json().catch(() => ({}));
  throw Object.assign(new Error(v.error || `요청이 실패했습니다 (${r.status})`), { status: r.status });
}
export const api = async (method, path, body) => (await request(method, path, body)).json().catch(() => ({}));
/** 기기의 현재 화면을 새로 찍어 받는다. 브라우저에도 남기지 않는다. */
export async function screenshot(id, signal) {
  const r = await request('POST', `/devices/${id}/screenshot`, {}, { signal, cache: 'no-store' });
  const blob = await r.blob().catch(() => { throw new Error(DOWN); });
  if (!/^image\/(png|jpeg)$/.test(blob.type) || !blob.size) throw new Error('받은 화면이 올바른 이미지가 아닙니다. 다시 시도하세요.');
  return blob;
}
export const device = (id, method, params) => api('POST', `/devices/${id}/call`, { method, params });

// ── 서버가 보내는 변화
const listeners = new Set();
let source, online = true, met = false;
function connect() {
  source = new EventSource('/api/events');
  source.onmessage = (m) => { const e = JSON.parse(m.data); for (const f of listeners) f(e); };
  source.onopen = () => { online = met = true; for (const f of listeners) f({ type: 'open' }); };
  source.onerror = () => {
    if (online) { online = false; for (const f of listeners) f({ type: 'closed' }); }
    if (source.readyState !== EventSource.CLOSED) return;
    // LAN에서 등록하지 않은 브라우저면 다시 붙지 않는다. 쓰던 중에 해제되었으면 등록 화면으로 간다.
    fetch('/api/state').then((r) => r.status, () => 0).then((s) => { if (s !== 401) setTimeout(connect, 3000); else if (met) location.reload(); });
  };
}
connect();
export function useBus(fn) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => { const f = (e) => ref.current(e); listeners.add(f); return () => listeners.delete(f); }, []);
}

/** 서버 값을 읽고, `match`가 참인 변화가 오면 다시 읽는다. 늦게 온 옛 응답은 버린다. */
export function useData(path, match = () => false, delay = 120, request = (p) => api('GET', p)) {
  const [state, set] = useState({ path: null, data: null, error: null });
  const turn = useRef(0), timer = useRef(null), read = useRef(request), active = useRef(0), queued = useRef(false);
  read.current = request;
  const load = useCallback(async function load() {
    if (!path) return;
    const n = active.current = ++turn.current;
    try { const data = await read.current(path); if (n === turn.current) set({ path, data, error: null }); }
    catch (e) { if (n === turn.current) set((s) => ({ path, data: s.path === path ? s.data : null, error: e.message, status: e.status })); }
    finally {
      if (active.current === n) {
        active.current = 0;
        if (queued.current) { queued.current = false; refreshAfterRender(); }
      }
    }
  }, [path, delay]);
  // Give the accepted response a chance to commit (including any new cursor) before the trailing request.
  const refreshAfterRender = () => {
    if (timer.current) return;
    timer.current = setTimeout(() => { timer.current = null; if (active.current) queued.current = true; else load(); }, delay);
  };
  useEffect(() => { load(); return () => { turn.current++; active.current = 0; queued.current = false; clearTimeout(timer.current); timer.current = null; }; }, [load]);
  const refresh = useCallback(refreshAfterRender, [load, delay]);
  useBus((e) => { if (e.type === 'open' || match(e)) refresh(); });
  return { data: state.path === path ? state.data : null, error: state.path === path ? state.error : null, status: state.path === path ? state.status : undefined, reload: load, refresh };
}

// ── 주소
const routers = new Set();
const here = () => location.pathname + location.hash;
export function go(path) { if (path !== here()) history.pushState(null, '', path); for (const f of routers) f(); }
addEventListener('popstate', () => { for (const f of routers) f(); });
export function useRoute() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); routers.add(f); return () => routers.delete(f); }, []);
  return location.pathname.split('/').filter(Boolean).map(decodeURIComponent);
}
export const Link = ({ to, children, ...rest }) => html`<a href=${to} ...${rest} onClick=${(e) => {
  // 같은 앵커를 다시 누르면 브라우저가 그 위치에 다시 스크롤하고 초점을 준다.
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (location.hash && to === here())) return;
  e.preventDefault(); go(to);
}}>${children}</a>`;

// ── 알림
let showToast = () => {};
export function Toasts() {
  const [list, set] = useState([]);
  showToast = (text, bad) => {
    const id = Math.random();
    set((l) => [...l, { id, text, bad }]);
    setTimeout(() => set((l) => l.filter((t) => t.id !== id)), bad ? 7000 : 3000);
  };
  return html`<div class="toasts" role="status">${list.map((t) => html`<div key=${t.id} class=${t.bad ? 'toast bad' : 'toast'}>${t.text}</div>`)}</div>`;
}
export const toast = (text, bad = false) => showToast(text, bad);
/** 실패를 화면에 알리는 실행. 성공하면 true. */
export async function attempt(fn, done) {
  try { await fn(); if (done) toast(done); return true; } catch (e) { toast(e.message, true); return false; }
}
/** http로 연 tailnet 주소에서는 클립보드 API를 쓸 수 없다. */
export async function copy(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const box = document.createElement('textarea'), home = document.querySelector('dialog[open]') ?? document.body;
    box.value = text; box.style.cssText = 'position:fixed;opacity:0';
    home.append(box); box.select();
    const ok = document.execCommand('copy');
    box.remove();
    if (!ok) { toast('복사하지 못했습니다. 직접 골라 복사하세요.', true); return; }
  }
  toast('복사했습니다');
}
export function useBusy() {
  const [busy, set] = useState(false);
  return [busy, async (fn, done) => { set(true); try { return await attempt(fn, done); } finally { set(false); } }];
}

// ── 표시
/** 답을 받는 도중의 글에서 명령 블록을 가린다. 마지막 줄이 막 시작한 블록일 수 있으면 그 줄도 가린다. */
export function visible(t) {
  const cut = t.lastIndexOf('\n'), head = t.slice(0, Math.max(0, cut));
  if (/^`{1,3}[a-z]{0,7}$/.test(t.slice(cut + 1)) && !blocks(head).open) t = head;
  return blocks(t).parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n').trim();
}

export const LABEL = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi', agy: 'Antigravity', openrouter: 'OpenRouter API' };
export const STATUS = { queued: '대기', running: '진행 중', done: '완료', failed: '실패', blocked: '확인 필요', stopped: '중단', integration: '통합 대기' };
/** 작업의 결과. 상태보다 자세하다. */
export const OUTCOME = { success: '완료', review: '총괄 판단 대기', partial: '부분 완료', failed: '실패', stopped: '중단', integration: '통합 대기', running: '진행 중', queued: '대기', missing: '없음' };
/** 구독 사용량이 회복되기를 기다리는 작업은 순서를 기다리는 작업과 나눠 보인다. */
export const taskStatus = (t) => (t.hold ? '사용량 회복 대기' : STATUS[t.status]);
export const ACCESS = { read: '읽기만', work: '읽고 고치기', full: '제한 없음' };
export const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0));
export const money = (n) => (n == null ? '알 수 없음' : n === 0 ? '$0' : n < 0.01 ? '$' + n.toFixed(4) : '$' + n.toFixed(2));
export const hitRate = (u) => { const all = u.input + u.cache_read + u.cache_write; return all ? Math.round((u.cache_read / all) * 100) : 0; };
export function duration(ms) {
  const m = Math.round(ms / 60000);
  return m < 1 ? '1분 미만' : m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ''}` : `${Math.floor(m / 1440)}일${Math.floor((m % 1440) / 60) ? ` ${Math.floor((m % 1440) / 60)}시간` : ''}`;
}
export function when(ms) {
  const d = new Date(ms), now = new Date(), time = d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? time : `${d.getMonth() + 1}월 ${d.getDate()}일 ${time}`;
}
export function useNow(ms = 15000) { const [, t] = useState(0); useEffect(() => { const i = setInterval(() => t((n) => n + 1), ms); return () => clearInterval(i); }, [ms]); return Date.now(); }

/** 기다리게 한 한도. 예상 필요량은 실측 자료로 어림했을 때만 있다. */
export const holdLimit = (w, now) => [`${w.name} ${w.left}% 남음`, w.resetsAt && (w.resetsAt > now ? `${duration(w.resetsAt - now)} 뒤 초기화` : '초기화됨'), w.need && `예상 필요량 ${w.need.percent ? `약 ${w.need.percent}%` : '1% 미만'}`].filter(Boolean).join(' · ');

/** 다른 AI로 바꿀 수 있는데 사람의 허용을 기다리는지 */
export const canSwitch = (t) => (t.alternatives?.ready.length && !t.alternatives.waiting ? ` · ${LABEL[t.alternatives.ready[0]]}(으)로 바꿀 수 있음, 확인 필요` : '');

const PATHS = {
  online: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 12.3l2.8 2.8L16 9.6', offline: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM5.7 5.7l12.6 12.6', unknown: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.6 9.6a2.4 2.4 0 1 1 3.4 2.2c-.7.3-1 .8-1 1.6M12 16.5v.1',
  run: 'M7 4l13 8-13 8z', queue: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5h4', idle: 'M19.5 14.5A8 8 0 1 1 9.5 4.5a6.5 6.5 0 0 0 10 10z', chip: 'M7 7h10v10H7zM10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5', caret: 'M7 10l5 5 5-5',
  worktree: 'M7 8v8M17 8c0 4-2 5-5 5H7M7 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM17 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM7 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  plus: 'M12 5v14M5 12h14', back: 'M15 5l-7 7 7 7', close: 'M6 6l12 12M18 6L6 18', send: 'M12 19V5M6 11l6-6 6 6', stop: 'M7 7h10v10H7z', device: 'M4 5h16v11H4zM9 20h6M12 16v4',
  chart: 'M5 20v-7M12 20V5M19 20v-11', panel: 'M4 5h16v14H4zM14 5v14', folder: 'M3 7h6l2 2h10v10H3z', refresh: 'M20 11a8 8 0 1 0-2 6M20 5v6h-6', trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13', up: 'M12 19V5M5 12l7-7 7 7', down: 'M12 5v14M5 12l7 7 7-7', grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01', order: 'M8 19V5M4.5 8.5L8 5l3.5 3.5M16 5v14M12.5 15.5L16 19l3.5-3.5', mic: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6', person: 'M12 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM5 20c.6-3.6 3.4-5.5 7-5.5s6.4 1.9 7 5.5', settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 4.5v5M9 14.5v5',
};
export const Icon = ({ name }) => html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d=${PATHS[name]} /></svg>`;

/** who: 캐릭터. 없거나 사진이 없으면 기본 이미지 */
export const Portrait = ({ who, size = '' }) => html`<img class=${'portrait ' + size} src=${who?.avatar ? `/api/characters/${who.id}/avatar?v=${who.avatar}` : '/default-avatar.jpg'} alt="" />`;
export const faceOf = (state, x) => state.characters.find((c) => c.id === x?.character_id);
export function taskDeviceName(task, devices) {
  const target = task.executionDevice;
  const registered = target && devices.find((d) => d.id === target.id)?.name;
  return target?.nameAtRun || (typeof registered === 'string' ? registered.trim() : '');
}

export function Dialog({ title, onClose, children }) {
  const ref = useRef(null);
  // DOM에서 빠지기 전에 닫아야 브라우저가 창을 연 단추로 초점을 돌려준다.
  useLayoutEffect(() => { const d = ref.current; d.showModal(); return () => d.close(); }, []);
  return html`<dialog ref=${ref} aria-label=${title} onCancel=${(e) => { e.preventDefault(); onClose(); }} onMouseDown=${(e) => { if (e.target === ref.current) onClose(); }}>
    <div class="dialog"><header><h2>${title}</h2><button class="ghost" aria-label="닫기" onClick=${onClose}><${Icon} name="close" /></button></header>${children}</div></dialog>`;
}
/** 되돌릴 수 없는 일은 한 번 더 누르게 한다. */
export function Confirm({ label, again, onConfirm, ...rest }) {
  const [armed, arm] = useState(false);
  useEffect(() => { if (!armed) return; const t = setTimeout(() => arm(false), 4000); return () => clearTimeout(t); }, [armed]);
  return html`<button ...${rest} class=${armed ? 'danger' : 'quiet'} onClick=${() => { if (armed) { arm(false); onConfirm(); } else arm(true); }}>${armed ? again : label}</button>`;
}
export const Field = ({ label, hint, children }) => html`<label class="field"><span>${label}</span>${children}${hint && html`<small>${hint}</small>`}</label>`;

export function Bar({ value, tone = '' }) { return html`<div class="bar"><i class=${tone} style=${{ width: `${Math.min(100, Math.max(0, value))}%` }} /></div>`; }
export function Limits({ list }) {
  const now = useNow(60000);
  return html`<div class="limits">${list.map((w) => html`<div key=${w.name}><div class="row"><span>${w.name}</span><b>${w.usedPercent}%</b></div>
    <${Bar} value=${w.usedPercent} tone=${w.usedPercent >= 90 ? 'bad' : w.usedPercent >= 75 ? 'warn' : ''} />
    ${w.resetsAt && html`<small>${w.resetsAt > now ? `${duration(w.resetsAt - now)} 뒤 초기화` : '초기화됨'}</small>`}</div>`)}</div>`;
}
