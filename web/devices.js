import { ACCESS, api, attempt, Bar, Confirm, copy, device, Dialog, duration, Field, html, Icon, Limits, Link, toast, useBusy, useData, useEffect, useLayoutEffect, useNow, useRef, useState, when } from '/lib.js';
import { line, unmeasured, useLoads } from '/bars.js';
import { CLAUDE_UPDATE, ClaudePermissionSelect, FolderDialog } from '/folders.js';
import { Cli, HealthRow, UpdateAll, updates, Version } from '/health.js';
import { Lan } from '/lan.js';
import { BAD, stats, WARN, worst } from '/machine-stats.js';
import { ScreenButton } from '/screen.js';
import { Tailnet } from '/settings.js';
import { ListButton } from '/unread.js';

const PLATFORM = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

export function Devices({ state }) {
  const limits = useData('/limits'), loads = useLoads(), [pairing, setPairing] = useState(false);
  const force = () => attempt(async () => { await api('GET', '/limits?force=1'); await limits.reload(); });
  return html`<main class="page"><header class="top"><${ListButton} /><h1>기기</h1>
      <div class="buttons"><button onClick=${force}><${Icon} name="refresh" />사용량 새로 읽기</button><button class="primary" onClick=${() => setPairing(true)}><${Icon} name="plus" />기기 추가</button></div></header>
    <div class="scroll"><div class="wide stack devices">
      <${UpdateAll} state=${state} />
      ${state.devices.map((d) => html`<${DeviceCard} key=${d.id} d=${d} limits=${limits.data?.filter((l) => l.device === d.id)} load=${loads[d.id]} hub=${state.version} />`)}
    </div></div>
    ${pairing && html`<${Dialog} title="기기 추가" onClose=${() => setPairing(false)}>${state.urls.length > 1 ? html`<${PairSteps} state=${state} onAdded=${() => setPairing(false)} />` : html`<p>다른 컴퓨터가 접속할 수 있게 먼저 tailnet이나 LAN에 여세요.</p><${Tailnet} state=${state} /><h3>Tailscale이 없다면</h3><${Lan} state=${state} />`}<//>`}</main>`;
}

const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0);
/** 허브가 아는 작업 상태. 꺼진 기기에서 돌던 작업은 지금도 도는지 알 수 없고, 대기는 허브의 기록이라 꺼져 있어도 맞다. */
function work(d) {
  const running = count(d.runningTasks), queued = count(d.queuedTasks);
  return [
    d.online && Number.isFinite(d.holding) && { icon: 'refresh', label: '데몬을 업데이트하려고 새 작업을 받지 않음' },
    running > 0 && (d.online ? { icon: 'run', n: running, label: `진행 중인 작업 ${running}개` } : { icon: 'unknown', n: running, label: `진행 중이던 작업 ${running}개, 꺼져 있어 지금 상태를 알 수 없음` }),
    queued > 0 && { icon: 'queue', n: queued, label: `대기 중인 작업 ${queued}개` },
    d.online && !running && !queued && { icon: 'idle', label: '유휴, 진행 중이거나 대기 중인 작업 없음' },
  ].filter(Boolean);
}
const link = (d) => (d.online ? { icon: 'online', label: '온라인' } : { icon: 'offline', label: `오프라인, 마지막 연결 ${when(d.lastSeen)}` });
const Mark = ({ icon, label, n }) => html`<span class=${`device-mark mark-${icon}`} role="img" aria-label=${label} title=${label}><${Icon} name=${icon} />${n}</span>`;

/** 한 줄 요약과 기능 단추. 단추마다 따로 펼친다. 상태가 바뀌어도 펼침, 입력, 초점은 그대로다. */
function DeviceCard({ d, limits, load, hub }) {
  const [open, set] = useState({}), card = useRef(null), was = useRef(d.online);
  const list = d.online ? stats(load, d.platform) : null, level = worst(list), old = d.online && d.version !== hub;
  const ill = d.backends.filter((b) => d.health?.clis[b.id]?.problem).length, fresh = updates(d).length;
  // 기기가 꺼지면 쓸 수 없게 된 것이 초점을 놓는다. 그 칸을 펼친 단추로 옮겨 보던 자리를 지킨다.
  const held = card.current?.contains(document.activeElement) ? document.activeElement : null, place = held?.closest('.device-panel')?.dataset.panel;
  useLayoutEffect(() => {
    const off = was.current && !d.online;
    was.current = d.online;
    if (!place || (held.isConnected && !(off && held.disabled)) || ![held, document.body].includes(document.activeElement)) return;
    card.current.querySelector(`[data-opens="${place}"]`)?.focus({ preventScroll: true });
  });
  /** say: 개수를 읽어 줄 말. note: 접혀 있어도 알아야 할 일. 기호와 함께 이름과 툴팁으로도 알린다. */
  const toggle = (id, icon, label, { n, say = `${n}개`, note } = {}) => html`<button key=${id} type="button" data-opens=${id} aria-expanded=${!!open[id]} aria-controls=${open[id] ? `device-${d.id}-${id}` : undefined}
    aria-label=${[`${d.name} ${label}`, n > 0 && say, note].filter(Boolean).join(', ')} title=${note || (n > 0 && say !== `${n}개` ? say : undefined)} onClick=${() => set((o) => ({ ...o, [id]: !o[id] }))}>
    <${Icon} name=${icon} />${label}${n > 0 && html`<small>${n}</small>`}${note && html`<b class="device-alert">!</b>`}<${Icon} name="caret" /></button>`;
  const panel = (id, label, body) => open[id] && html`<div key=${`panel-${id}`} class="device-panel" id=${`device-${d.id}-${id}`} data-panel=${id} role="group" aria-label=${`${d.name} ${label}`}><h3>${label}</h3>${body()}</div>`;
  return html`<section ref=${card} class=${'device' + (d.online ? '' : ' off')} aria-label=${d.name}>
    <header><${Mark} ...${link(d)} /><h2 title=${d.name}>${d.name}</h2>${d.self && html`<small>허브</small>`}<span class="device-work">${work(d).map((m) => html`<${Mark} key=${m.icon} ...${m} />`)}</span></header>
    <div class="device-actions" role="group" aria-label=${`${d.name} 기능`}>
      ${toggle('folders', 'folder', '폴더 설정', { n: d.folders.length })}
      ${toggle('load', 'chart', '시스템 리소스', { note: level >= WARN && list.filter((s) => s.level === level).map((s) => line(s, load)).join(', ') })}
      <${ScreenButton} d=${d} />
      ${toggle('ai', 'chip', 'AI 도구', { n: ill ? 0 : fresh, say: `업데이트 가능 ${fresh}개`, note: ill > 0 && [`확인 필요 ${ill}개`, fresh > 0 && `업데이트 가능 ${fresh}개`].filter(Boolean).join(', ') })}
      ${toggle('manage', 'settings', '기기 관리', { note: old && `허브(${hub})와 버전이 다름` })}</div>
    ${panel('folders', '폴더 설정', () => html`<${Folders} d=${d} />`)}
    ${panel('load', '시스템 리소스', () => html`<${Resources} d=${d} load=${load} list=${list} />`)}
    ${panel('ai', 'AI 도구', () => html`<${Tools} d=${d} limits=${limits} />`)}
    ${panel('manage', '기기 관리', () => html`<${Manage} d=${d} hub=${hub} old=${old} />`)}</section>`;
}

function Folders({ d }) {
  const [adding, setAdding] = useState(false);
  return html`${d.folders.length === 0 && html`<p class="dim">등록한 폴더가 없습니다. 등록한 폴더에서만 작업을 실행합니다.</p>`}
    <${FolderList} d=${d} />
    ${d.online ? html`<div class="buttons"><button onClick=${() => setAdding(true)}><${Icon} name="plus" />폴더 등록</button></div>` : html`<p class="dim">기기가 꺼져 있어 바꿀 수 없습니다.</p>`}
    ${adding && html`<${FolderDialog} d=${d} onClose=${() => setAdding(false)} />`}`;
}

/** 상단 바와 달리 여유 있는 지표도 모두, 늘 같은 차례로 보인다. */
const Resources = ({ d, load, list }) => (list ? html`<ul class="resources">${list.map((s) => html`<li key=${s.key}><span>${line(s, load)}</span>${s.percent !== null && html`<${Bar} value=${s.percent} tone=${s.level === BAD ? 'bad' : s.level === WARN ? 'warn' : ''} />`}</li>`)}</ul>`
  : html`<p class="dim">${unmeasured(d, load)}</p>`);

function Tools({ d, limits }) {
  const [keyFor, setKeyFor] = useState(null);
  return html`<div class="backends">${d.backends.map((b) => { const l = limits?.find((x) => x.backend === b.id); return html`<div key=${b.id} class=${b.ready ? '' : 'off'}><div class="row"><b>${b.label}</b><${Version} d=${d} b=${b} /></div>
        ${l && html`${l.windows.length > 0 && html`<${Limits} list=${l.windows} />`}${l.note && html`<small>${l.note}</small>`}${l.error && html`<small class="bad-text">${l.error}</small>`}`}
        <${Cli} d=${d} id=${b.id} />
        ${b.ready && d.online && !l && html`<small class="dim">사용량을 읽는 중</small>`}
        ${b.kind === 'api' && d.online && html`<button class="quiet small" onClick=${() => setKeyFor(b)}>${b.ready ? '키 바꾸기' : '키 넣기'}</button>`}</div>`; })}</div>
    <${HealthRow} d=${d} />
    ${d.online && html`<div class="buttons"><button class="quiet small" onClick=${() => attempt(() => device(d.id, 'device.refresh'), '다시 찾았습니다')}><${Icon} name="refresh" />설치된 도구 다시 찾기</button></div>`}
    ${keyFor && html`<${KeyDialog} d=${d} backend=${keyFor} onClose=${() => setKeyFor(null)} />`}`;
}

function Manage({ d, hub, old }) {
  const [name, setName] = useState(null);
  // 저장하지 못했거나 기기가 꺼져 있으면 쓰던 이름을 남긴다.
  const rename = async () => {
    const v = name;
    if (v === null || !d.online) return;
    if (!v.trim() || v === d.name || await attempt(() => device(d.id, 'device.rename', { name: v }))) setName((now) => (now === v ? null : now));
  };
  return html`<${Field} label="기기 이름" hint=${d.online ? 'Enter를 누르거나 입력창을 벗어나면 저장합니다.' : '기기가 꺼져 있어 바꿀 수 없습니다.'}><input class="title" readonly=${!d.online} value=${name ?? d.name} onInput=${(e) => setName(e.target.value)} onBlur=${rename} onKeyDown=${(e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) e.target.blur(); }} /><//>
    <dl class="facts"><dt>상태</dt><dd>${[link(d), ...work(d)].map((m) => m.label).join(' · ')}</dd>
      <dt>운영체제</dt><dd>${PLATFORM[d.platform] ?? d.platform}</dd>
      <dt>데몬</dt><dd>${[d.version, d.self && '이 허브', d.update?.once && '대화로 업데이트 가능'].filter(Boolean).join(', ')}${old && html` <span class="device-old">허브(${hub})와 버전이 다릅니다</span>`}</dd></dl>
    ${d.self ? html`<p><${Link} to="/settings">설정에서 데몬 업데이트 보기<//></p>`
      : html`<div class="buttons"><${Confirm} label="기기 빼기" again="정말 빼기" onConfirm=${() => attempt(() => api('DELETE', `/devices/${d.id}`), '기기를 뺐습니다')} /></div>`}`;
}

export const FolderList = ({ d }) => html`<ul class="folders">${d.folders.map((f) => {
  const update = (patch) => attempt(() => device(d.id, 'folders.update', { id: f.id, ...patch }));
  return html`<li key=${f.id}><${Icon} name="folder" /><div><b>${f.name}</b><small>${f.path}</small></div>
    <div class="folder-access">
      <select aria-label=${`${f.name} 권한`} disabled=${!d.online} value=${f.access} onChange=${(e) => update({ access: e.target.value })}>${Object.entries(ACCESS).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select>
      ${f.access === 'full' && (d.claudeFolderPermissions === true
        ? html`<${ClaudePermissionSelect} label=${`${f.name} Claude 권한 모드`} value=${f.claudePermissionMode ?? 'auto'} disabled=${!d.online} onChange=${(claudePermissionMode) => update({ claudePermissionMode })} />`
        : html`<small>${CLAUDE_UPDATE}</small>`)}
    </div>
    ${d.online && html`<${Confirm} label="빼기" again="정말 빼기" onConfirm=${() => attempt(() => device(d.id, 'folders.remove', { id: f.id }))} />`}</li>`;
})}</ul>`;

export function KeyDialog({ d, backend, onClose }) {
  const [key, set] = useState(''), [busy, run] = useBusy();
  const save = (value) => run(() => device(d.id, 'secrets.set', { backend: backend.id, key: value }), value ? '키를 저장했습니다' : '저장한 키를 지웠습니다').then((ok) => ok && onClose());
  return html`<${Dialog} title=${`${backend.label} 키`} onClose=${onClose}><form class="stack" onSubmit=${(e) => { e.preventDefault(); save(key.trim()); }}>
    <p class="dim">${d.name}에만 저장하고 화면에 다시 보여 주지 않습니다.${backend.detail ? ` 지금은 ${backend.detail}를 씁니다.` : ''}</p>
    <${Field} label="API 키"><input type="password" autocomplete="off" value=${key} onInput=${(e) => set(e.target.value)} /><//>
    <div class="buttons"><button class="primary" disabled=${!key.trim() || busy}>저장</button>${backend.detail === '저장된 키' && html`<button type="button" class="quiet" onClick=${() => save('')}>저장한 키 지우기</button>`}</div></form><//>`;
}

/** 다른 컴퓨터를 붙이는 순서. 붙으면 onAdded를 부른다. */
export function PairSteps({ state, onAdded }) {
  const { devices, repo } = state, [code, set] = useState(null), [windows, setWindows] = useState(false), [via, setVia] = useState(0), now = useNow(1000), [known] = useState(() => new Set(devices.filter((d) => d.online).map((d) => d.id)));
  const renew = () => attempt(async () => set(await api('POST', '/pair-code')));
  useEffect(() => { renew(); }, []);
  const added = devices.find((d) => d.online && !known.has(d.id));
  useEffect(() => { if (added) { toast(`${added.name}이(가) 연결되었습니다`); onAdded(); } }, [added?.id]);
  if (!code) return html`<p class="dim">코드를 만드는 중</p>`;
  const hub = code.hubs[via] ?? code.hubs[0], url = hub.url, source = repo ?? '<저장소 주소>', pair = `--hub ${url} --code ${code.code}`;
  const install = windows ? `git clone ${source} "$HOME\\agent-office-zeta"; powershell -ExecutionPolicy Bypass -File "$HOME\\agent-office-zeta\\install.ps1" ${pair}`
    : `git clone ${source} ~/agent-office-zeta && sh ~/agent-office-zeta/install.sh ${pair}`;
  if (code.until <= now) return html`<div class="stack"><p>코드가 만료되었습니다.</p><div class="buttons"><button class="primary" onClick=${renew}>새 코드 만들기</button></div></div>`;
  return html`<div class="stack">
    <p>연결할 컴퓨터에도 Node.js 22.18 이상, Git${hub.kind === 'tailnet' ? ', Tailscale' : ''}이 있어야 합니다. 그 컴퓨터의 ${windows ? 'PowerShell' : '터미널'}에서 실행하세요.</p>
    ${/^ssh:|@/.test(source) && html`<p class="dim">저장소를 SSH로 받으므로 그 컴퓨터의 SSH 키가 저장소 서버에 등록되어 있어야 합니다.</p>`}
    <${Field} label="연결할 컴퓨터"><select value=${windows ? 'windows' : 'unix'} onChange=${(e) => setWindows(e.target.value === 'windows')}><option value="unix">macOS, Linux</option><option value="windows">Windows</option></select><//>
    ${code.hubs.length > 1 && html`<${Field} label="연결할 길"><select value=${via} onChange=${(e) => setVia(Number(e.target.value))}>${code.hubs.map((h, i) => html`<option value=${i}>${h.kind === 'tailnet' ? 'tailnet' : `LAN (${new URL(h.url).hostname})`}</option>`)}</select><//>`}
    <pre class="command">${install}</pre><div class="buttons"><button onClick=${() => copy(install)}>명령 복사</button></div>
    <p>이미 Zeta를 설치했다면 그 컴퓨터의 설정에서 허브에 연결을 눌러 주소와 코드를 넣으세요.</p>
    <div class="address"><code>${url}</code><b class="code">${code.code}</b><button onClick=${() => copy(`${url} ${code.code}`)}>주소와 코드 복사</button></div>
    <p class="dim">코드는 ${duration(code.until - now)} 동안 한 번만 쓸 수 있습니다. 연결되면 여기에 바로 나타납니다.</p></div>`;
}
