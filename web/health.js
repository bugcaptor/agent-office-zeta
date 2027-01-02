import { device, attempt, Dialog, Field, html, Icon, Link, useBusy, useState, when } from '/lib.js';

const HOURS = [6, 12, 24, 72, 168], span = (h) => (h % 24 ? `${h}시간` : `${h / 24}일`);

/** 기기 카드의 도구 하나에 붙는 문제와 고치는 버튼 */
export function Trouble({ d, id }) {
  const h = d.health, c = h?.clis[id], [busy, run] = useBusy();
  if (!c?.problem) return null;
  if (h.updating === id) return html`<small role="status">업데이트하는 중</small>`;
  return html`<small class="bad-text">${c.problem}</small>
    ${d.online && c.update === 'available-here' && html`<button class="quiet small" disabled=${busy} onClick=${() => run(() => device(d.id, 'health.update', { backend: id }))}>지금 업데이트</button>`}`;
}

export function HealthRow({ d }) {
  const h = d.health, [open, set] = useState(false);
  if (!h) return null;
  return html`<div class="row health"><small>${h.busy ? 'AI CLI를 점검하는 중' : `AI CLI 점검: ${h.at ? when(h.at) : '아직 안 함'}${h.on ? (h.next ? `, 다음 ${when(h.next)}` : '') : ', 정기 점검 꺼짐'}`}</small>
    ${d.online && html`<span class="buttons"><button class="quiet small" aria-disabled=${h.busy} onClick=${() => { if (!h.busy) attempt(() => device(d.id, 'health.check')); }}>지금 점검</button><button class="quiet small" onClick=${() => set(true)}>점검 설정</button></span>`}
    ${open && html`<${Settings} d=${d} onClose=${() => set(false)} />`}</div>`;
}

function Settings({ d, onClose }) {
  const [form, set] = useState({ on: d.health.on, hours: d.health.hours, autoUpdate: d.health.autoUpdate }), [busy, run] = useBusy();
  const save = (e) => { e.preventDefault(); run(() => device(d.id, 'health.set', form), '저장했습니다').then((ok) => ok && onClose()); };
  return html`<${Dialog} title=${`${d.name}의 AI CLI 점검`} onClose=${onClose}><form class="stack" onSubmit=${save}>
    <p class="dim">설치와 로그인 상태를 이 기기의 명령으로만 확인합니다. AI를 부르지 않아 사용량이 들지 않습니다. 로그인이 풀린 것처럼 실행할 수 없는 것이 확실하면 그 도구의 새 작업을 세워 두고, 고치면 이어서 시작합니다.</p>
    <label class="check"><input type="checkbox" checked=${form.on} onChange=${(e) => set({ ...form, on: e.target.checked })} />데몬이 켜질 때와 정한 간격마다 점검</label>
    <${Field} label="간격" hint="문제가 있으면 30분마다 다시 봅니다."><select disabled=${!form.on} value=${form.hours} onChange=${(e) => set({ ...form, hours: Number(e.target.value) })}>${[...new Set([...HOURS, form.hours])].sort((a, b) => a - b).map((n) => html`<option value=${n}>${span(n)}</option>`)}</select><//>
    ${d.platform !== 'win32' && html`<label class="check"><input type="checkbox" disabled=${!form.on} checked=${form.autoUpdate} onChange=${(e) => set({ ...form, autoUpdate: e.target.checked })} />Claude Code가 더 쓸 수 없는 버전이 되면 자동으로 업데이트</label>
      <small class="dim">공식 설치 프로그램으로 받은 Claude Code만, 쓰지 않을 때 업데이트합니다.</small>`}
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
  const [hidden, hide] = useState(read), list = troubles(state).filter((x) => !hidden.includes(x.key));
  if (!list.length) return null;
  const close = () => { const next = [...hidden, ...list.map((x) => x.key)].slice(-50); try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* 이번에만 닫는다 */ } hide(next); };
  return html`<div class="health-notice" role="status"><div>${list.map((x) => html`<p key=${x.key}>${x.text}</p>`)}</div><${Link} to="/devices" class="button">기기 보기<//><button class="ghost" aria-label="알림 닫기" onClick=${close}><${Icon} name="close" /></button></div>`;
}
