import { api, attempt, Confirm, device, Dialog, Field, html, Icon, Link, useBusy, useEffect, useRef, useState, when } from '/lib.js';

const HOURS = [6, 12, 24, 72, 168], span = (h) => (h % 24 ? `${h}시간` : `${h / 24}일`);

const METHOD = { native: '공식 설치 프로그램', brew: 'Homebrew', homebrew: 'Homebrew', winget: 'WinGet', system: '운영체제 패키지', unknown: '설치 방식 모름', none: '설치 안 됨' };
/** 기기는 `방식:채널`로 보낸다. 기본 채널은 적지 않는다. */
const methodOf = (v) => { const [kind, ...rest] = v.method.split(':'), channel = rest.join(':'); return (METHOD[kind] ?? kind) + (channel && channel !== 'latest' ? ` (${channel})` : ''); };
const STATUS = { current: '최신', available: '업데이트 가능', manual: '수동 업데이트', unknown: '최신 버전 조회 실패' };
const labelOf = (d, id) => d.backends.find((b) => b.id === id)?.label ?? id;
/** 버전 비교와 예약을 아는 데몬인지. 예전 기기는 더 쓸 수 없게 된 Claude Code만 업데이트할 수 있다. */
const compares = (h) => typeof h?.autoInstall === 'boolean' || Object.values(h?.clis ?? {}).some((c) => c.versionInfo);
const updatable = (c) => c?.versionInfo?.status === 'available' || c?.update === 'available-here';
/** 지금 업데이트를 맡길 수 있는 CLI. 예약했거나 업데이트하는 중인 것은 뺀다. */
export const updates = (d) => (d.online ? Object.keys(d.health?.clis ?? {}).filter((id) => updatable(d.health.clis[id]) && !d.health.clis[id].pending && d.health.updating !== id) : []);

/** 도구 이름 옆의 버전. 새 버전이 있으면 둘을 나란히 보인다. */
export function Version({ d, b }) {
  const v = d.health?.clis[b.id]?.versionInfo;
  if (!v) return html`<small>${b.ready ? b.detail : b.kind === 'api' ? '키 없음' : '설치 안 됨'}</small>`;
  const newer = v.latest && v.latest !== v.current;
  return html`<small class="cli-version" role="img" aria-label=${`현재 ${v.current || '버전 모름'}${v.latest ? `, 최신 ${v.latest}` : ''}`}>${v.current || '버전 모름'}${newer && html` → <b>${v.latest}</b>`}</small>`;
}

/** 기기 카드의 도구 하나에 붙는 버전 상태, 문제, 업데이트 단추. 단추는 상태가 바뀌어도 같은 것이라 초점이 남는다. */
export function Cli({ d, id }) {
  const h = d.health, c = h?.clis[id], v = c?.versionInfo, [busy, run] = useBusy(), sending = useRef(false), name = labelOf(d, id);
  if (!c) return null;
  const now = h.updating === id, can = updatable(c);
  // 두 번 누른 것이 또 보내거나, 그사이 예약 취소로 바뀐 단추에 닿지 않게 잠깐 막아 둔다.
  const act = async (method) => {
    if (sending.current || now) return;
    sending.current = true;
    await run(async () => { await device(d.id, method, { backend: id }); await new Promise((ok) => setTimeout(ok, 400)); });
    sending.current = false;
  };
  const text = now ? (d.online ? '업데이트하는 중' : '업데이트하던 중에 꺼져 지금 상태를 알 수 없음') : c.pending ? '업데이트 예약됨, 이 CLI로 하던 일이 끝나면 시작' : null;
  return html`${v && html`<small class="cli-state"><span class=${`cli-${v.status}`}>${STATUS[v.status] ?? STATUS.unknown}</span> · ${methodOf(v)}</small>`}
    ${v?.detail && v.status !== 'current' && html`<small>${v.detail}</small>`}
    ${c.problem && html`<small class="bad-text">${c.problem}</small>`}
    ${c.updateError && !now && html`<small class="bad-text">업데이트 실패: ${c.updateError}</small>`}
    <small role="status" class="cli-progress">${text}</small>
    ${d.online && (now || c.pending || can) && html`<button class="small" aria-disabled=${busy || now} aria-label=${`${name} ${now ? '업데이트 중' : c.pending ? '업데이트 예약 취소' : c.updateError ? '업데이트 다시 시도' : '업데이트'}`}
      onClick=${() => act(c.pending ? 'health.cancel' : 'health.update')}>${now ? '업데이트 중' : c.pending ? '예약 취소' : c.updateError ? '다시 시도' : '업데이트'}</button>`}`;
}

// ── 온라인 기기 전체의 일괄 업데이트. 화면을 옮겨 다녀도 이어지고, 새로 고치면 아직 보내지 않은 것은 보내지 않는다.
const IDLE = 10_000, LOST = 30_000, watchers = new Set();
let latest = null, batch = null, timer = null;
const show = () => { for (const f of watchers) f({}); };
const unsent = (x) => x.state === 'wait', open = (x) => unsent(x) || x.state === 'sent';
function settle(x, state, detail) { x.state = state; x.detail = detail; x.idle = x.lost = undefined; }

/** 보낸 업데이트가 어떻게 되었는지 기기 상태로 본다. 늦게 온 이전 상태를 결과로 여기지 않는다. */
function look(x, d, now) {
  if (!d?.online) {
    x.lost ??= now;
    if (x.state === 'sent' && now - x.lost >= LOST) settle(x, 'failed', '연결이 끊겨 결과를 확인하지 못했습니다');
    return;
  }
  x.lost = undefined;
  const h = d.health, c = h?.clis[x.cli];
  if (h?.updating === x.cli) { x.state = 'sent'; x.idle = undefined; return; }
  if (c?.pending) { x.idle = undefined; if (!h.updating) x.state = 'reserved'; return; }
  if (h?.updating || h?.busy) { x.idle = undefined; return; }
  const moved = c?.versionInfo?.current !== x.before.current, fresh = c?.at !== x.before.at || moved || (c?.updateError && c.updateError !== x.before.error);
  x.idle ??= now;
  if (!fresh && now - x.idle < IDLE) return;
  if (c?.updateError) settle(x, 'failed', c.updateError);
  else if (c && (moved || !updatable(c))) settle(x, 'done', c.versionInfo?.current);
  else if (x.state === 'reserved') settle(x, 'cancelled', '예약이 취소되었습니다');
  else settle(x, 'failed', '업데이트한 뒤에도 버전이 그대로입니다');
}
async function send(x, d) {
  const c = d.health.clis[x.cli];
  Object.assign(x, { state: 'sent', calling: true, before: { at: c.at, current: c.versionInfo?.current, error: c.updateError } });
  try { await device(d.id, 'health.update', { backend: x.cli }); } catch (e) { settle(x, 'failed', e.message); }
  x.calling = false;
  advance();
}
/** 기기마다 하나씩 보내고, 기기끼리는 기다리지 않는다. 실패하거나 예약된 것은 두고 다음으로 간다. */
function advance() {
  if (!batch) return;
  const now = Date.now();
  for (const items of Map.groupBy(batch, (x) => x.device).values()) {
    const d = latest?.devices.find((y) => y.id === items[0].device);
    for (const x of items) if (!x.calling && (x.state === 'sent' || x.state === 'reserved')) look(x, d, now);
    while (!items.some((x) => x.state === 'sent')) {
      const x = items.find(unsent);
      if (!x) break;
      if (!d?.online) settle(x, 'failed', '기기가 꺼져 있어 시작하지 못했습니다');
      else if (!updates(d).includes(x.cli)) {
        const c = d.health?.clis[x.cli]; // 차례를 기다리는 사이에 따로 눌렀거나 이미 끝났다
        if (d.health?.updating === x.cli || c?.pending) Object.assign(x, { state: 'sent', before: { at: c.at, current: c.versionInfo?.current, error: c.updateError } });
        else settle(x, 'done', c?.versionInfo?.current);
        if (x.state === 'sent') look(x, d, now);
      } else void send(x, d);
    }
  }
  // 알림을 놓치거나 끊긴 동안의 옛 상태로 판단하지 않게, 끝나지 않은 것이 있으면 직접 다시 읽는다.
  if (!timer && batch.some((x) => open(x) || x.idle)) timer = setTimeout(() => { api('GET', '/state').then((s) => { latest = s; }, () => null).then((failed) => { timer = null; if (failed === null) { for (const x of batch ?? []) x.idle = x.lost = undefined; } advance(); }); }, 2000);
  show();
}
function startAll(state) {
  latest = state; // 화면이 막 열려 아직 기기 상태를 받아 두지 않았을 수 있다
  batch = state.devices.flatMap((d) => updates(d).map((cli) => ({ device: d.id, name: d.name, cli, label: labelOf(d, cli), state: 'wait' })));
  advance();
}
function cancelAll() {
  for (const x of batch) {
    if (unsent(x)) settle(x, 'cancelled', '시작하지 않았습니다');
    else if (x.state === 'reserved') void attempt(() => device(x.device, 'health.cancel', { backend: x.cli })).then((ok) => { if (ok && x.state === 'reserved') { settle(x, 'cancelled', '예약을 취소했습니다'); show(); } });
  }
  advance();
}
// 아직 보내지 않은 것은 이 페이지에만 있다. 이미 보냈거나 예약한 것은 기기가 이어서 한다.
addEventListener('beforeunload', (e) => { if (batch?.some(unsent)) e.preventDefault(); });
const SAY = { wait: '대기', sent: '업데이트하는 중', reserved: '예약됨', done: '완료', failed: '실패', cancelled: '취소' };

export function UpdateAll({ state }) {
  const [, draw] = useState({}), targets = state.devices.map((d) => updates(d).length).filter(Boolean), total = targets.reduce((a, b) => a + b, 0);
  useEffect(() => { watchers.add(draw); return () => watchers.delete(draw); }, []);
  const going = batch?.some(open), count = (s) => batch.filter((x) => x.state === s).length;
  if (!batch && !total) return null;
  return html`<section class="cli-all" aria-label="AI CLI 일괄 업데이트">
    ${!going && total > 0 && html`<div class="row"><span>업데이트할 수 있는 AI CLI ${total}개, 기기 ${targets.length}대</span><${Confirm} label="모두 업데이트" again=${`${total}개 업데이트 시작`} onConfirm=${() => startAll(state)} /></div>`}
    ${batch && html`<div class="row"><b role="status">${going ? '일괄 업데이트 중' : count('reserved') ? '일괄 업데이트 예약 남음' : '일괄 업데이트 끝'}: ${Object.keys(SAY).filter(count).map((s) => `${SAY[s]} ${count(s)}`).join(', ')}</b>
        ${(count('wait') > 0 || count('reserved') > 0) && html`<button onClick=${cancelAll}>남은 업데이트 취소</button>`}
        ${!going && html`<button class="quiet" onClick=${() => { batch = null; show(); }}>결과 닫기</button>`}</div>
      <ul>${[...Map.groupBy(batch, (x) => x.device)].map(([id, items]) => html`<li key=${id}><b>${items[0].name}</b>${items.map((x) => html`<span key=${x.cli} class=${x.state === 'failed' ? 'bad-text' : ''}>${x.label} ${SAY[x.state]}${x.detail && ` (${x.detail})`}</span>`)}</li>`)}</ul>
      ${count('wait') > 0 && html`<small>페이지를 새로 고치거나 닫으면 대기 중인 업데이트는 시작하지 않습니다. 이미 시작했거나 예약된 것은 기기에서 이어집니다.</small>`}`}</section>`;
}

export function HealthRow({ d }) {
  const h = d.health, [open, set] = useState(false);
  if (!h) return html`<small>이 기기의 데몬이 예전 버전이라 AI CLI를 점검하거나 업데이트할 수 없습니다.</small>`;
  return html`<div class="row health"><small>${h.busy && d.online ? 'AI CLI를 점검하는 중' : `AI CLI 점검: ${h.at ? when(h.at) : '아직 안 함'}${h.on ? (h.next ? `, 다음 ${when(h.next)}` : '') : ', 정기 점검 꺼짐'}${d.online ? '' : ', 기기가 꺼져 있어 마지막으로 받은 결과'}`}${!compares(h) && html`<br />이 기기의 데몬을 업데이트하면 CLI의 최신 버전을 비교하고 업데이트할 수 있습니다.`}</small>
    ${d.online && html`<span class="buttons"><button class="quiet small" aria-disabled=${h.busy} onClick=${() => { if (!h.busy) attempt(() => device(d.id, 'health.check')); }}>지금 점검</button><button class="quiet small" onClick=${() => set(true)}>점검 설정</button></span>`}
    ${open && html`<${Settings} d=${d} onClose=${() => set(false)} />`}</div>`;
}

function Settings({ d, onClose }) {
  const installs = compares(d.health), [form, set] = useState({ on: d.health.on, hours: d.health.hours, autoUpdate: d.health.autoUpdate, ...(installs && { autoInstall: d.health.autoInstall === true }) }), [busy, run] = useBusy();
  const save = (e) => { e.preventDefault(); run(() => device(d.id, 'health.set', form), '저장했습니다').then((ok) => ok && onClose()); };
  return html`<${Dialog} title=${`${d.name}의 AI CLI 점검`} onClose=${onClose}><form class="stack" onSubmit=${save}>
    <p class="dim">설치와 로그인 상태를 이 기기의 명령으로만 확인합니다. AI를 부르지 않아 사용량이 들지 않습니다. 로그인이 풀린 것처럼 실행할 수 없는 것이 확실하면 그 도구의 새 작업을 세워 두고, 고치면 이어서 시작합니다.</p>
    <label class="check"><input type="checkbox" checked=${form.on} onChange=${(e) => set({ ...form, on: e.target.checked })} />데몬이 켜질 때와 정한 간격마다 점검</label>
    <${Field} label="간격" hint="문제가 있으면 30분마다 다시 봅니다."><select disabled=${!form.on} value=${form.hours} onChange=${(e) => set({ ...form, hours: Number(e.target.value) })}>${[...new Set([...HOURS, form.hours])].sort((a, b) => a - b).map((n) => html`<option value=${n}>${span(n)}</option>`)}</select><//>
    ${d.platform !== 'win32' && html`<label class="check"><input type="checkbox" disabled=${!form.on} checked=${form.autoUpdate} onChange=${(e) => set({ ...form, autoUpdate: e.target.checked })} />Claude Code가 더 쓸 수 없는 버전이 되면 자동으로 업데이트</label>
      <small class="dim">공식 설치 프로그램으로 받은 Claude Code만, 쓰지 않을 때 업데이트합니다.</small>`}
    ${installs && html`<label class="check"><input type="checkbox" disabled=${!form.on} checked=${form.autoInstall} onChange=${(e) => set({ ...form, autoInstall: e.target.checked })} />새 버전이 나오면 자동으로 설치</label>
      <small class="dim">점검에서 업데이트 가능으로 나온 CLI를, 쓰지 않을 때 설치합니다. 이 기기에만 적용됩니다.</small>`}
    <div class="buttons"><button class="primary" disabled=${busy}>저장</button></div></form><//>`;
}

const KEY = 'aoz.health.hidden', read = () => { try { return JSON.parse(localStorage.getItem(KEY)) ?? []; } catch { return []; } };
/** 프로젝트가 쓰고 있는 도구의 문제. 쓰지 않는 도구는 기기 화면에서만 보인다. */
export function troubles(state) {
  const used = new Set(state.projects.filter((p) => !p.archived).flatMap((p) => [p.backend, p.work_backend]));
  return state.devices.filter((d) => d.online && d.health?.on).flatMap((d) => d.backends.filter((b) => used.has(b.id) && d.health.clis[b.id]?.problem)
    .map((b) => ({ device: d.id, key: `${d.id} ${b.id} ${d.health.clis[b.id].since}`, text: `${d.name}의 ${b.label}: ${d.health.clis[b.id].problem}` })));
}
/** 쓰고 있는 도구에 문제가 생기면 어느 화면에서든 한 번 알린다. 닫으면 같은 문제로는 다시 띄우지 않는다. */
export function HealthNotice({ state }) {
  useEffect(() => { latest = state; advance(); }, [state]);
  const [hidden, hide] = useState(read), list = troubles(state).filter((x) => !hidden.includes(x.key));
  if (!list.length) return null;
  const close = () => { const next = [...hidden, ...list.map((x) => x.key)].slice(-50); try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* 이번에만 닫는다 */ } hide(next); };
  return html`<div class="health-notice" role="status"><div>${list.map((x) => html`<p key=${x.key}>${x.text}</p>`)}</div><${Link} to="/devices" class="button">기기 보기<//><button class="ghost" aria-label="알림 닫기" onClick=${close}><${Icon} name="close" /></button></div>`;
}
