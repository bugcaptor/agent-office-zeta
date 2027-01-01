import { api, go, html, Icon, useData, useEffect, useLayoutEffect, useState } from '/lib.js';
import { readMessage, readResult, rewind, valid } from '/read-state.js';

// 읽은 자리는 이 브라우저의 지금 주소에만 있고 같은 주소의 탭이 함께 쓴다. 무엇이 새것인지는 허브의 기록과 견주어 정하므로
// 탭을 닫았거나 연결이 끊긴 동안 온 것도 나오고, 브라우저 알림의 설정과 권한은 보지 않는다.
const BASE = 'aoz.read', keyOf = (pid) => `${BASE}:${pid}`;
const memory = new Map(); // 저장 공간을 쓸 수 없으면 이 탭이 열린 동안만 기억한다.
function load(key) {
  if (memory.has(key)) return memory.get(key);
  try { return valid(JSON.parse(localStorage.getItem(key))); } catch { return null; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); memory.delete(key); } catch { memory.set(key, value); }
}

// ── 사람이 보고 있는가
const AWAY = 120_000; // 창이 앞에 있어도 이만큼 아무것도 만지지 않으면 자리를 비운 것으로 본다.
let touched = Date.now();
const touch = () => { touched = Date.now(); };
for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove']) addEventListener(type, touch, { capture: true, passive: true });
addEventListener('focus', touch);
export const present = () => document.visibilityState === 'visible' && document.hasFocus() && Date.now() - touched < AWAY;

/** 그 자리를 눌렀을 때 닿는 것이 이 줄인가. 스크롤 밖, 숨은 화면, 대화상자나 옆 패널에 덮인 줄은 아니다. */
export function exposed(el, edge = 'bottom') {
  const box = el.getBoundingClientRect(), y = edge === 'bottom' ? box.bottom - 3 : box.top + 3;
  return box.height > 0 && [0.5, 0.2, 0.8].some((x) => el.contains(document.elementFromPoint(box.left + box.width * x, y)));
}

// ── 허브와 견주기
let view = null, refresh = () => {};
const watchers = new Set();
async function compare(projects) {
  const base = load(BASE), read = {};
  if (base) for (const { id } of projects) { const at = load(keyOf(id)); if (at) read[id] = at; }
  const now = await api('POST', '/unread', base ? { base, read } : {}), tip = { m: now.m, t: now.t };
  if (!base) { if (!load(BASE)) save(BASE, { ...tip, r: [], s: {} }); } // 처음 쓰는 브라우저는 지금까지를 읽은 것으로 둔다.
  else for (const [key, sent] of [[BASE, base], ...Object.entries(read).map(([id, at]) => [keyOf(id), at])]) {
    const back = rewind(sent, tip);
    if (back !== sent && JSON.stringify(load(key)) === JSON.stringify(sent)) save(key, back);
  }
  return now;
}
function change(pid, edit) {
  const old = load(keyOf(pid)) ?? load(BASE);
  if (!old) return;
  const next = edit(old);
  if (JSON.stringify(next) === JSON.stringify(old)) return;
  save(keyOf(pid), next);
  refresh();
}

/** 화면 전체에서 한 번만 부른다. */
export function useUnreadSync(state) {
  const { data, refresh: again } = useData(state ? '/unread' : null, (e) => e.type === 'project' || e.type === 'task', 250, () => compare(state.projects));
  useLayoutEffect(() => { refresh = again; }, [again]);
  useLayoutEffect(() => { view = data; for (const f of watchers) f(); }, [data]);
  useEffect(() => {
    const other = (e) => { if (e.key === null || e.key.startsWith(BASE)) refresh(); };
    const timer = setInterval(look, TICK);
    addEventListener('storage', other);
    return () => { clearInterval(timer); removeEventListener('storage', other); };
  }, []);
}
const NONE = { count: 0, first: null, tasks: [] };
/** pid의 새 소식. 아직 견주지 못했으면 null. pid가 없으면 프로젝트마다의 새 소식 */
export function useUnread(pid) {
  const [, draw] = useState(0);
  useLayoutEffect(() => { const f = () => draw((n) => n + 1); watchers.add(f); return () => watchers.delete(f); }, []);
  return !view ? null : pid ? view.projects[pid] ?? NONE : view.projects;
}

// ── 읽음 처리
const TICK = 200, DWELL = 4; // 0.8초쯤 이어서 보여야 읽은 것이다. 스쳐 지나간 글은 세지 않는다.
let dwell = new Map();
function look() {
  const next = new Map(), pages = view && present() ? document.querySelectorAll('[data-project]') : [];
  for (const page of pages) {
    const pid = page.dataset.project, news = view.projects[pid];
    if (!news) continue;
    const stays = (key, el, edge) => {
      if (!exposed(el) || (edge && !exposed(el, edge))) return false;
      const n = (dwell.get(key) ?? 0) + 1;
      next.set(key, n);
      return n >= DWELL;
    };
    const messages = [], results = [];
    if (news.count) {
      let prev = null;
      for (const el of page.querySelectorAll('[data-counted]')) {
        const id = Number(el.dataset.messageId);
        // 긴 글은 끝이 보여야 읽은 것이다.
        if (id >= news.first && stays(`${pid} m${id}`, el)) messages.push({ id, prev });
        prev = id;
      }
    }
    if (news.tasks.length) for (const el of page.querySelectorAll('[data-result]')) {
      const [task, result] = el.dataset.result.split(':').map(Number);
      if (news.tasks.some((t) => t.id === task && t.result <= result) && stays(`${pid} t${task}:${result}`, el, el.hasAttribute('data-long') ? undefined : 'top')) results.push({ task, result });
    }
    if (messages.length || results.length) change(pid, (at) => {
      const settled = news.count ? news.first - 1 : view.m;
      return results.reduce(readResult, messages.reduce((a, x) => readMessage(a, x, settled), at));
    });
  }
  dwell = next;
}
/** 지금 센 것까지만 읽음으로 둔다. 누르는 사이에 온 것은 남는다. what: messages, tasks. 없으면 둘 다 */
export function readAll(pids, what) {
  if (!view) return;
  const { m, t } = view;
  for (const pid of pids) change(pid, (at) => ({
    ...at, ...(what !== 'tasks' && m > at.m ? { m, r: at.r.filter(([, b]) => b > m) } : {}),
    ...(what !== 'messages' && t > at.t ? { t, s: Object.fromEntries(Object.entries(at.s).filter(([, n]) => n > t)) } : {}),
  }));
}

// ── 표시
export const many = (n) => (n > 99 ? '99+' : String(n));
export const KIND = { 'task-done': '새 완료', 'task-failed': '새 실패', 'task-review': '새 확인 필요' };
export const urgent = (tasks) => tasks.some((t) => t.kind !== 'task-done');
const sum = (list) => list.reduce((all, x) => ({ count: all.count + x.count, tasks: [...all.tasks, ...x.tasks] }), { count: 0, tasks: [] });
/** 새 메시지와 새 작업 결과는 서로 다른 일이므로 더하지 않고 나란히 둔다. */
export function News({ of: { count, tasks } }) {
  if (!count && !tasks.length) return null;
  return html`<span class="news">
    ${count > 0 && html`<span class="news-messages" role="img" aria-label=${`새 메시지 ${many(count)}개`} title=${`새 메시지 ${many(count)}개`}>${many(count)}</span>`}
    ${tasks.length > 0 && html`<${NewResults} tasks=${tasks} />`}</span>`;
}
export const resultLabel = (tasks) => `새 작업 결과 ${many(tasks.length)}개${urgent(tasks) ? ', 실패나 확인 필요 있음' : ''}`;
export function NewResults({ tasks }) {
  const bad = urgent(tasks), label = resultLabel(tasks);
  return html`<span class=${'news-results' + (bad ? ' bad' : '')} role="img" aria-label=${label} title=${label}><b aria-hidden="true">${bad ? '!' : '✓'}</b>${many(tasks.length)}</span>`;
}
/** 보고 있는 프로젝트를 뺀 모든 새 소식의 수와 읽어 줄 글 */
function elsewhere(except) {
  const { count, tasks } = sum(Object.entries(view?.projects ?? {}).filter(([pid]) => pid !== except).map(([, x]) => x));
  const label = [count && `새 메시지 ${many(count)}개`, tasks.length && resultLabel(tasks)].filter(Boolean).join(', ');
  return { n: count + tasks.length, label: label && `${except ? '다른 프로젝트에 ' : ''}${label}` };
}
const Dot = ({ n }) => n > 0 && html`<span class="news-dot" aria-hidden="true">${many(n)}</span>`;
/** 좁은 화면에서 목록으로 돌아가는 단추. 목록이 닫혀 있어도 새 소식의 수가 보인다. except: 지금 보고 있는 프로젝트 */
export function ListButton({ except }) {
  useUnread();
  const { n, label } = elsewhere(except);
  return html`<button class="ghost only-small" aria-label=${['프로젝트 목록', label].filter(Boolean).join(', ')} onClick=${() => go('/')}><${Icon} name="back" /><${Dot} n=${n} /></button>`;
}
/** 대화를 덮은 옆 패널을 닫는 단추. 덮인 대화와 목록의 새 소식을 함께 알린다. */
export function PanelClose({ pid, onClose }) {
  const { count } = useUnread(pid) ?? NONE, { n, label } = elsewhere(pid);
  return html`<button class="ghost only-medium" aria-label=${['닫기', count && `대화에 새 메시지 ${many(count)}개`, label].filter(Boolean).join(', ')} onClick=${onClose}><${Icon} name="close" /><${Dot} n=${count + n} /></button>`;
}
/** 브라우저의 탭 이름에도 적는다. 보고 있는 글은 곧 읽은 것이 되므로 잠깐 기다렸다가 쓴다. */
export function useTitle(name) {
  const all = useUnread(), { count, tasks } = sum(Object.values(all ?? {})), n = count + tasks.length;
  const [shown, show] = useState(0);
  useEffect(() => {
    if (n <= shown) { show(n); return; }
    const t = setTimeout(() => show(n), 1500);
    return () => clearTimeout(t);
  }, [n]);
  useEffect(() => { document.title = `${shown ? `(${many(shown)}) ` : ''}${name ? `${name} - Zeta` : 'Agent Office Zeta'}`; }, [shown, name]);
}
