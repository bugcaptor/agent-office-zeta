import { attempt, go, html, toast, useBus, useBusy, useEffect, useLayoutEffect, useState } from '/lib.js';
import { taskNumber } from '/task-number.js';

// 설정과 이미 처리한 id는 이 브라우저에만 있고 같은 주소의 탭이 함께 쓴다.
const KEY = 'aoz.notifications', SEEN = 'aoz.notifications.seen', VIEW = 'aoz.view ', WORKER = '/notification-worker.js';
const PATH = /^\/(?:settings|p\/[\w-]+(?:\/tasks\/\d+)?)$/;
const TYPES = [['reply', '새 답변'], ['done', '작업 완료'], ['attention', '작업 실패와 확인 필요']];
const KINDS = { reply: ['reply', '새 답변'], 'task-done': ['done', '완료'], 'task-failed': ['attention', '실패'], 'task-review': ['attention', '확인 필요'] };

const stored = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const read = () => ({ on: false, reply: true, done: true, attention: true, ...stored(KEY) });
function save(change) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...read(), ...change })); }
  catch { throw new Error('브라우저 저장 공간에 쓰지 못해 알림 설정을 바꾸지 못했습니다.'); }
  changed();
}
/** 권한은 브라우저가 언제든 바꿀 수 있으므로 쓸 때마다 읽는다. */
const support = () => (!isSecureContext ? 'insecure' : !('Notification' in window) || !navigator.locks ? 'unsupported' : Notification.permission);
const enabled = () => support() === 'granted' && read().on === true;

// ── 지금 보고 있는 화면
const narrow = matchMedia('(max-width: 720px)'); // 이 폭부터 옆 패널이 대화를 덮는다.
function shown() {
  const [section, pid, tab, task] = location.pathname.split('/').slice(1), chat = `/p/${pid}`;
  if (section !== 'p' || !pid) return [location.pathname];
  return [...(tab && narrow.matches ? [] : [chat]), ...(tab === 'tasks' && task ? [`${chat}/tasks/${task}`] : [])];
}
const looking = () => document.visibilityState === 'visible' && document.hasFocus();
// 보는 동안 그 이름의 잠금을 쥐어 다른 탭에 알린다. 탭이 닫히거나 죽으면 브라우저가 풀어 준다.
let held = '', release = () => {};
function present() {
  const next = enabled() && looking() ? shown().join(' ') : '';
  if (next === held) return;
  release();
  held = next;
  const left = new Promise((ok) => { release = ok; });
  if (next) navigator.locks.request(VIEW + next, { mode: 'shared' }, () => left).catch(() => {});
}
async function watched(path) {
  if (looking() && shown().includes(path)) return true;
  const { held: locks } = await navigator.locks.query();
  return locks.some((l) => l.name.startsWith(VIEW) && l.name.slice(VIEW.length).split(' ').includes(path));
}

const watchers = new Set();
function changed() { present(); for (const f of watchers) f(); }
for (const type of ['focus', 'blur', 'pageshow']) addEventListener(type, changed);
document.addEventListener('visibilitychange', changed);
narrow.addEventListener('change', changed);
addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) changed(); });
navigator.permissions?.query({ name: 'notifications' }).then((s) => { s.onchange = changed; changed(); }, () => {});

// ── 알림을 눌렀을 때
// 대화 입력은 프로젝트마다 저장되지만 다른 입력은 화면을 옮기면 사라진다. 처음 값과 달라진 입력이 남아 있으면 옮기지 않는다.
const before = new WeakMap(), typed = new WeakSet();
const valueOf = (el) => (el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value);
document.addEventListener('focusin', ({ target: el }) => { if (el.matches('input, textarea, select') && !before.has(el)) before.set(el, valueOf(el)); });
document.addEventListener('input', (e) => { if (!e.target.closest('.composer, [data-autosave]')) typed.add(e.target); }, true);
function writing() {
  if (document.querySelector('dialog[open], .savebar')) return true;
  for (const el of document.querySelectorAll('input, textarea, select')) {
    if (typed.has(el) && valueOf(el) !== (before.get(el) ?? '')) return true;
  }
  return false;
}
function arrive(path) {
  if (!PATH.test(path) || shown().includes(path)) return;
  if (writing()) toast('작성 중인 내용이 있어 화면을 옮기지 않았습니다.', true); else go(path);
}
navigator.serviceWorker?.addEventListener('message', ({ data, ports }) => {
  if (data?.type === 'notification-ask') ports[0].postMessage(shown().includes(data.path) ? 'here' : writing() ? 'busy' : 'free');
  if (data?.type === 'notification-open') arrive(data.path);
});
navigator.serviceWorker?.startMessages?.();

// ── 띄우기
async function worker() {
  if (!navigator.serviceWorker) throw new Error('서비스 워커를 쓸 수 없습니다');
  const reg = await navigator.serviceWorker.register(WORKER), next = reg.installing ?? reg.waiting;
  if (reg.active) return reg;
  return new Promise((ok, no) => {
    const check = () => { if (reg.active) ok(reg); else if (next?.state === 'redundant') no(new Error('서비스 워커를 시작하지 못했습니다')); };
    next?.addEventListener('statechange', check);
    setTimeout(() => no(new Error('서비스 워커가 시작되지 않습니다')), 5000);
    check();
  });
}
// 같은 주소의 모든 탭에서 등록과 해제를 직렬화한다. 등록을 기다리는 사이에도 사용자가 끌 수 있다.
const workerLock = (fn) => navigator.locks.request(KEY + '.worker', fn);
function withWorker(use) {
  return workerLock(async () => {
    if (!enabled()) return;
    const reg = await worker().catch(() => null);
    if (enabled()) return use(reg);
  });
}
function show(title, body, id, path) {
  const options = { body, tag: `aoz:${id}`, icon: '/default-avatar.jpg', lang: 'ko', data: { path } };
  return withWorker((reg) => {
    if (reg) return reg.showNotification(title, options);
    const n = new Notification(title, options);
    n.onclick = () => {
      n.close(); window.focus();
      if (writing() && !shown().includes(path)) window.open(path, '_blank', 'noopener'); else arrive(path);
    };
  });
}
/** 모든 탭이 같은 이벤트를 받는다. 먼저 잠금을 얻은 탭만 id를 적고 띄울지 정한다. */
async function receive({ id, projectId, kind, taskId }, projects) {
  const [type, label] = (Object.hasOwn(KINDS, kind) && KINDS[kind]) || [], task = kind !== 'reply' && Number.isSafeInteger(taskId) && taskId > 0;
  const path = `/p/${projectId}${task ? `/tasks/${taskId}` : ''}`;
  if (!type || typeof id !== 'string' || !id || typeof projectId !== 'string' || !PATH.test(path)) return;
  const wanted = () => enabled() && read()[type];
  if (!wanted()) return;
  const first = await navigator.locks.request(KEY, async () => {
    const seen = stored(SEEN) ?? [];
    if (!wanted() || seen.includes(id)) return false;
    try { localStorage.setItem(SEEN, JSON.stringify([...seen, id].slice(-300))); } catch { /* 같은 tag의 알림은 브라우저가 하나로 합친다 */ }
    return !(await watched(path));
  });
  if (first) await show(projects?.find((p) => p.id === projectId)?.name ?? 'Agent Office Zeta', kind === 'reply' ? label : `작업 ${task ? `${taskNumber(taskId)} ` : ''}${label}`, id, path);
}

/** 앱이 열린 동안 서버가 보내는 알림을 받는다. 지난 기록은 읽지 않으므로 처음 열거나 다시 연결해도 옛 일은 알리지 않는다. */
export function useNotifications(projects) {
  useBus((e) => { if (e.type === 'notification') receive(e, projects).catch((err) => toast(`알림을 띄우지 못했습니다: ${err.message}`, true)); });
  useEffect(present);
}

// ── 설정
async function enable() {
  // 권한 창은 누른 직후에만 뜬다. 다른 일을 기다리지 않고 바로 묻는다.
  const answer = await Notification.requestPermission();
  if (answer === 'granted') save({ on: true });
  changed();
  return answer;
}
async function disable() {
  save({ on: false });
  await workerLock(async () => {
    if (read().on) return;
    const reg = await navigator.serviceWorker?.getRegistration(WORKER);
    const script = (reg?.active ?? reg?.waiting ?? reg?.installing)?.scriptURL;
    if (!script || new URL(script).pathname !== WORKER) return;
    try { for (const n of await reg.getNotifications()) n.close(); }
    finally { await reg.unregister(); }
  });
}
const apple = /iPhone|iPad/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const BLOCKED = {
  insecure: '암호화하지 않은 http 주소에서는 브라우저가 알림을 허용하지 않습니다. https 주소로 열거나, 데몬이 있는 컴퓨터에서 localhost 주소로 여세요.',
  unsupported: apple ? 'iPhone과 iPad에서는 공유 메뉴의 ‘홈 화면에 추가’로 추가한 아이콘으로 열어야 알림을 켤 수 있습니다. iOS 16.4 이상이 필요합니다.' : '이 브라우저는 알림을 지원하지 않습니다. 최신 Chrome, Edge, Firefox, Safari로 여세요. 다른 앱 안에서 열었다면 브라우저로 직접 여세요.',
  denied: '이 브라우저가 이 주소의 알림을 막고 있습니다. 주소창 옆의 사이트 설정에서 알림을 허용한 뒤 다시 켜세요.',
};

export function NotificationSettings() {
  const [, draw] = useState(0), [busy, run] = useBusy(), [asked, setAsked] = useState(null), [direct, setDirect] = useState(false);
  useLayoutEffect(() => { const f = () => draw((n) => n + 1); watchers.add(f); return () => watchers.delete(f); }, []);
  const can = support(), prefs = read(), on = enabled();
  useEffect(() => {
    if (!on) return;
    let here = true;
    withWorker((reg) => here && setDirect(!reg)).catch(() => here && setDirect(true));
    return () => { here = false; };
  }, [on]);
  const toggle = (e) => {
    if (!e.target.checked) { setAsked(null); return run(disable, '이 브라우저의 알림을 껐습니다'); }
    setAsked('asking');
    run(async () => { try { setAsked(await enable()); } catch (err) { setAsked(null); throw err; } });
  };
  const test = () => run(() => show('Agent Office Zeta', '테스트 알림', `test-${Date.now()}`, '/settings'), '테스트 알림을 보냈습니다');
  return html`<div class="stack" data-autosave>
    <label class="check"><input type="checkbox" checked=${on} disabled=${busy || can === 'insecure' || can === 'unsupported'} onChange=${toggle} />이 브라우저에서 알림 받기</label>
    <div role="status">${BLOCKED[can] ? html`<p class="bad-text">${BLOCKED[can]}</p>`
      : asked === 'asking' ? html`<p>브라우저가 묻는 창에서 ‘허용’을 누르세요. 창이 보이지 않으면 주소창의 알림 아이콘을 누르세요.</p>`
      : asked === 'default' && can === 'default' ? html`<p class="bad-text">권한을 고르지 않아 알림을 켜지 않았습니다. 다시 켜면 한 번 더 묻습니다.</p>`
      : prefs.on && can === 'default' ? html`<p class="bad-text">브라우저의 알림 권한이 초기화되어 알림이 멈췄습니다. 다시 켜세요.</p>` : null}</div>
    ${on && html`<fieldset><legend>받을 알림</legend>${TYPES.map(([k, label]) => html`<label key=${k} class="check"><input type="checkbox" checked=${prefs[k]} onChange=${(e) => attempt(() => save({ [k]: e.target.checked }))} />${label}</label>`)}</fieldset>
      ${direct && html`<p class="bad-text">이 주소에서는 알림용 서비스 워커를 시작하지 못해 탭이 직접 알림을 띄웁니다. 휴대전화에서는 알림이 나오지 않을 수 있습니다. 인증서 경고가 나오는 주소라면 인증서를 먼저 설치하세요.</p>`}
      <div class="buttons"><button type="button" disabled=${busy} onClick=${test}>테스트 알림 보내기</button><small>보이지 않으면 운영체제의 알림 설정과 방해 금지 모드를 확인하세요.</small></div>`}
    <p class="dim">Zeta 탭이 열려 있고 데몬과 연결된 동안만 알립니다. 탭을 닫거나 휴대전화가 탭을 멈추면 알림이 오지 않고, 그동안의 일은 나중에도 알리지 않습니다. 지금 보고 있는 대화와 작업도 알리지 않습니다.</p>
    <p class="dim">알림에는 프로젝트 이름, 종류, 작업 번호만 나옵니다. 설정은 이 브라우저에서 지금 주소로 연 탭에만 적용됩니다.</p></div>`;
}
