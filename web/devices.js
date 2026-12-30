import { ACCESS, api, attempt, Confirm, copy, device, Dialog, duration, Field, go, html, Icon, Limits, toast, useBusy, useData, useEffect, useNow, useState, when } from '/lib.js';
import { CLAUDE_UPDATE, ClaudePermissionSelect, FolderDialog } from '/folders.js';
import { Lan } from '/lan.js';
import { Tailnet } from '/settings.js';

const PLATFORM = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

export function Devices({ state }) {
  const limits = useData('/limits'), [pairing, setPairing] = useState(false);
  const force = () => attempt(async () => { await api('GET', '/limits?force=1'); await limits.reload(); });
  return html`<main class="page"><header class="top"><button class="ghost only-small" aria-label="프로젝트 목록" onClick=${() => go('/')}><${Icon} name="back" /></button><h1>기기</h1>
      <div class="buttons"><button onClick=${force}><${Icon} name="refresh" />사용량 새로 읽기</button><button class="primary" onClick=${() => setPairing(true)}><${Icon} name="plus" />기기 추가</button></div></header>
    <div class="scroll"><div class="wide stack">
      ${state.devices.map((d) => html`<${DeviceCard} key=${d.id} d=${d} hub=${state.version} limits=${limits.data?.filter((l) => l.device === d.id)} />`)}
    </div></div>
    ${pairing && html`<${Dialog} title="기기 추가" onClose=${() => setPairing(false)}>${state.urls.length > 1 ? html`<${PairSteps} state=${state} onAdded=${() => setPairing(false)} />` : html`<p>다른 컴퓨터가 접속할 수 있게 먼저 tailnet이나 LAN에 여세요.</p><${Tailnet} state=${state} /><h3>Tailscale이 없다면</h3><${Lan} state=${state} />`}<//>`}</main>`;
}

function DeviceCard({ d, hub, limits }) {
  const [adding, setAdding] = useState(false), [name, setName] = useState(null), [keyFor, setKeyFor] = useState(null);
  const rename = () => { const v = name; setName(null); if (v !== null && v.trim() && v !== d.name) attempt(() => device(d.id, 'device.rename', { name: v })); };
  return html`<section class=${'device' + (d.online ? '' : ' off')}><header><${Icon} name="device" />
      <input class="title" aria-label="기기 이름" disabled=${!d.online} value=${name ?? d.name} onInput=${(e) => setName(e.target.value)} onBlur=${rename} onKeyDown=${(e) => { if (e.key === 'Enter') e.target.blur(); }} />
      <small>${PLATFORM[d.platform] ?? d.platform}${d.self ? ', 이 허브' : ''}${d.online ? '' : `, 꺼짐 (${when(d.lastSeen)})`}</small>
      ${d.online && html`<button class="ghost" title="설치된 도구 다시 찾기" aria-label="설치된 도구 다시 찾기" onClick=${() => attempt(() => device(d.id, 'device.refresh'), '다시 찾았습니다')}><${Icon} name="refresh" /></button>`}
      ${!d.self && html`<${Confirm} label="기기 빼기" again="정말 빼기" onConfirm=${() => attempt(() => api('DELETE', `/devices/${d.id}`), '기기를 뺐습니다')} />`}</header>
    ${!d.self && d.version !== hub && html`<${Update} d=${d} hub=${hub} />`}
    <div class="backends">${d.backends.map((b) => { const l = limits?.find((x) => x.backend === b.id); return html`<div key=${b.id} class=${b.ready ? '' : 'off'}><div class="row"><b>${b.label}</b><small>${b.ready ? b.detail : b.kind === 'api' ? '키 없음' : '설치 안 됨'}</small></div>
        ${l && html`${l.windows.length > 0 && html`<${Limits} list=${l.windows} />`}${l.note && html`<small>${l.note}</small>`}${l.error && html`<small class="bad-text">${l.error}</small>`}`}
        ${b.ready && d.online && !l && html`<small class="dim">사용량을 읽는 중</small>`}
        ${b.kind === 'api' && d.online && html`<button class="quiet small" onClick=${() => setKeyFor(b)}>${b.ready ? '키 바꾸기' : '키 넣기'}</button>`}</div>`; })}</div>
    <h3>접근할 수 있는 폴더</h3>
    ${d.folders.length === 0 && html`<p class="dim">등록한 폴더가 없습니다. 등록한 폴더에서만 작업을 실행합니다.</p>`}
    <${FolderList} d=${d} />
    ${d.online && html`<button onClick=${() => setAdding(true)}><${Icon} name="plus" />폴더 등록</button>`}
    ${adding && html`<${FolderDialog} d=${d} onClose=${() => setAdding(false)} />`}${keyFor && html`<${KeyDialog} d=${d} backend=${keyFor} onClose=${() => setKeyFor(null)} />`}</section>`;
}

/** 허브와 버전이 다른 기기에 보여 준다. 기기의 데몬은 그 컴퓨터에서만 새로 받을 수 있다. */
function Update({ d, hub }) {
  const win = d.platform === 'win32', known = d.root ?? d.folders.find((f) => /[\\/]agent-office-zeta$/.test(f.path))?.path, at = known ? `"${known}"` : win ? '"$HOME\\agent-office-zeta"' : '~/agent-office-zeta';
  const text = win ? `git -C ${at} pull --no-rebase --ff-only; powershell -ExecutionPolicy Bypass -File ${at.slice(0, -1)}\\install.ps1"` : `git -C ${at} pull && sh ${at}/install.sh`;
  return html`<details class="update"><summary>버전이 다릅니다: 이 기기 ${d.version}, 허브 ${hub}</summary><div class="stack"><p>그 컴퓨터의 ${d.platform === 'win32' ? 'PowerShell' : '터미널'}에서 실행하세요. 연결과 폴더는 그대로 남습니다. 다른 폴더에 받았다면 경로를 바꾸세요.</p>
    <pre class="command">${text}</pre><div class="buttons"><button onClick=${() => copy(text)}>명령 복사</button></div></div></details>`;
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
