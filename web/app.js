import { api, Confirm, Dialog, faceOf, go, html, Icon, Link, Portrait, render, Toasts, useBus, useData, useRef, useRoute, useState } from '/lib.js';
import { Chat } from '/chat.js';
import { Panel } from '/panel.js';
import { Machines, Quota } from '/bars.js';
import { Characters, ChatStart } from '/character.js';
import { Devices } from '/devices.js';
import { HealthNotice, troubles } from '/health.js';
import { Login } from '/lan.js';
import { Usage } from '/usage.js';
import { useNotifications } from '/notifications.js';
import { OrderBar, OrderList, useProjectOrder } from '/project-order.js';
import { Settings } from '/settings.js';
import { ProjectForm, Setup } from '/setup.js';
import { News, readAll, useTitle, useUnread, useUnreadSync } from '/unread.js';
import { fitMobileViewport } from '/viewport.js';

function App() {
  const [section, id, tab, sub] = useRoute(), [online, setOnline] = useState(true);
  const { data: state, error, status, reload } = useData('/state', (e) => e.type === 'project' || e.type === 'devices' || e.type === 'task');
  useBus((e) => { if (e.type === 'open') setOnline(true); if (e.type === 'closed') setOnline(false); });
  useNotifications(state?.projects);
  useUnreadSync(state);
  useTitle(section === 'p' && state?.projects.find((p) => p.id === id)?.name);
  if (status === 401) return html`<${Login} /><${Toasts} />`;
  if (!state) return html`<div class="splash">${error ?? '불러오는 중'}</div>`;
  if (section === 'setup' || !state.setup) return html`<${Setup} state=${state} kind=${section === 'setup' ? id : undefined} step=${tab} /><${Toasts} />`;
  return html`<div class=${'app ' + (section ? 'in' : 'home')}>
    <${Machines} state=${state} /><${Sidebar} state=${state} section=${section} current=${id} reload=${reload} />
    ${section === 'devices' ? html`<${Devices} state=${state} />` : section === 'usage' ? html`<${Usage} state=${state} />` : section === 'settings' ? html`<${Settings} state=${state} />`
      : section === 'characters' ? html`<${Characters} state=${state} id=${id} />`
      : section === 'p' && id ? html`<${ProjectView} key=${id} pid=${id} tab=${tab} sub=${sub} state=${state} />`
      : html`<main class="page welcome"><div class="empty"><${Portrait} size="large" /><h1>${state.projects.length ? '프로젝트나 대화를 고르세요' : '첫 프로젝트를 만들어 보세요'}</h1><p class="dim">프로젝트마다 하나의 긴 대화가 이어집니다. 연결한 기기의 폴더에서 할 일을 맡길 수 있습니다. 프로젝트 없이 캐릭터와 이야기만 할 수도 있습니다.</p></div></main>`}
    <${HealthNotice} state=${state} /><${Quota} state=${state} />${!online && html`<div class="offline" role="status">데몬과 연결이 끊겼습니다. 다시 연결하는 중입니다.</div>`}<${Toasts} /></div>`;
}

const plain = (t) => t.replace(/[*_`#>|]+|:?-{3,}:?/g, '').replace(/\s+/g, ' ').trim();
function ProjectCounts({ running, queued }) {
  const runningLabel = `진행 중 ${running}개`, queuedLabel = `대기 ${queued}개`;
  return html`<span class="project-counts">
    ${running > 0 && html`<span class="project-count running" role="img" aria-label=${runningLabel}><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4l13 8-13 8z" /></svg>${running}</span>`}
    ${queued > 0 && html`<span class="project-count queued" role="img" aria-label=${queuedLabel}><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5h4" /></svg>${queued}</span>`}
    <span class="project-count-tip" aria-hidden="true">${[running > 0 && runningLabel, queued > 0 && queuedLabel].filter(Boolean).join(' · ')}</span>
  </span>`;
}

function Sidebar({ state, section, current, reload }) {
  const [creating, create] = useState(false), [starting, start] = useState(false), open = state.projects.filter((p) => !p.archived), stored = state.projects.filter((p) => p.archived);
  const shown = open.filter((p) => !p.solo), chats = open.filter((p) => p.solo).sort((a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0));
  const order = useProjectOrder(shown, reload);
  const unread = useUnread() ?? {}, fresh = Object.keys(unread), storedNews = stored.filter((p) => unread[p.id]).length;
  const down = state.devices.filter((d) => !d.online).length, ill = new Set(troubles(state).map((x) => x.device)).size;
  const card = (p) => {
    const hasTasks = p.runningTasks > 0 || p.queuedTasks > 0;
    const subtitle = p.busy ? '답하는 중' : !hasTasks && ((p.last && plain(p.last.body)) || '아직 대화가 없습니다');
    const news = unread[p.id];
    return html`<li key=${p.id} class=${news ? 'has-news' : undefined}><${Link} to=${`/p/${p.id}`} aria-current=${section === 'p' && current === p.id ? 'page' : undefined}>
      <${Portrait} who=${faceOf(state, p)} /><div><b>${p.name}</b>${subtitle && html`<small>${subtitle}</small>`}</div>
      <span class="card-side">${news && html`<${News} of=${news} />`}${hasTasks ? html`<${ProjectCounts} running=${p.runningTasks} queued=${p.queuedTasks} />` : p.busy && html`<i class="dot running" aria-hidden="true" />`}</span>
    <//></li>`;
  };
  return html`<nav class=${'side' + (order.edit ? ' ordering' : '')} aria-label="프로젝트와 대화">${order.edit && html`<${OrderBar} ...${order} />`}<div class="scroll">${order.edit ? html`<${OrderList} state=${state} projects=${shown} ...${order} />` : html`<header><h2>프로젝트</h2>${fresh.length > 0 && html`<${Confirm} label="모두 읽음" again="모두 읽음으로 둘까요?" onConfirm=${() => readAll(fresh)} />`}${shown.length > 1 && html`<button ref=${order.entry} class="ghost order-entry" aria-label="프로젝트 순서 편집" title="순서 편집" onClick=${order.start}><${Icon} name="order" /></button>`}<button class="ghost" aria-label="새 프로젝트" title="새 프로젝트" onClick=${() => create(true)}><${Icon} name="plus" /></button></header><ul class="projects">${shown.map(card)}</ul>${shown.length === 0 && html`<div class="pad"><button class="primary" onClick=${() => create(true)}>새 프로젝트</button></div>`}`}
      <header><h2>대화</h2><button class="ghost" aria-label="새 대화" title="캐릭터와 새 대화" onClick=${() => start(true)}><${Icon} name="plus" /></button></header>
      ${chats.length ? html`<ul class="projects">${chats.map(card)}</ul>` : html`<p class="hint">캐릭터를 골라 프로젝트 없이 이야기합니다.</p>`}
      ${stored.length > 0 && html`<details class="stored"><summary>보관함 ${stored.length}${storedNews > 0 && html` <b class="stored-news">새 소식 ${storedNews}</b>`}</summary><ul class="projects">${stored.map(card)}</ul></details>`}</div>
    <footer><${Link} to="/characters" aria-current=${section === 'characters' ? 'page' : undefined}><${Icon} name="person" />캐릭터<small>${state.characters.length || ''}</small><//>
      <${Link} to="/devices" aria-current=${section === 'devices' ? 'page' : undefined}><${Icon} name="device" />기기<small>${ill ? `${ill}대 확인 필요` : down ? `${down}대 꺼짐` : `${state.devices.length}대`}</small><//>
      <${Link} to="/usage" aria-current=${section === 'usage' ? 'page' : undefined}><${Icon} name="chart" />사용량<//>
      <${Link} to="/settings" aria-current=${section === 'settings' ? 'page' : undefined}><${Icon} name="settings" />설정<//></footer>
    ${starting && html`<${Dialog} title="누구와 이야기할까요?" onClose=${() => start(false)}><${ChatStart} state=${state} onDone=${() => start(false)} /><//>`}
    ${creating && html`<${Create} state=${state} onClose=${() => create(false)} />`}</nav>`;
}

const Create = ({ state, onClose }) => html`<${Dialog} title="새 프로젝트" onClose=${onClose}><${ProjectForm} self=${state.devices.find((d) => d.self)} devices=${state.devices} state=${state} onDone=${onClose} /><//>`;

function ProjectView({ pid, tab, sub, state }) {
  const history = useRef({});
  const { data: view, error, refresh } = useData(`/projects/${pid}/chat-view`, (e) => e.type === 'task-queue' || e.type === 'devices' || (e.type === 'project' && e.id === pid) || (e.type === 'task' && e.projectId === pid),
    120, (path) => api('POST', path, history.current));
  // 좁은 화면에서는 주소에 탭이 있을 때만 옆 패널이 대화를 덮는다.
  if (!view) return html`<main class="page"><div class="empty"><p>${error ?? '불러오는 중'}</p></div></main>`;
  return html`<div class=${'project' + (tab ? ' open' : '')} data-project=${pid}><${Chat} pid=${pid} view=${view} state=${state} historyRequest=${history} refresh=${refresh} onPanel=${() => go(`/p/${pid}/${view.project.solo ? 'memory' : 'tasks'}`)} />
    <${Panel} pid=${pid} tab=${tab ?? (view.project.solo ? 'memory' : 'tasks')} taskId=${tab === 'tasks' ? sub : undefined} taskAnchor=${tab === 'tasks' && !sub ? location.hash.slice(1) : undefined} issue=${tab === 'issues' ? sub : undefined} view=${view} state=${state} onClose=${() => go(`/p/${pid}`)} /></div>`;
}

fitMobileViewport();
render(html`<${App} />`, document.getElementById('app'));
