import { api, Dialog, Field, html, toast, useBusy, useData, useEffect, useState, when } from '/lib.js';

const PHASE = {
  preparing: '실행할 사본을 준비하는 중', draining: '하던 일이 끝나기를 기다리는 중', switching: '데몬을 옮겨 다시 켜는 중',
  trial: '새 데몬을 시험하는 중', rollback: '이전 상태로 되돌리는 중', 'rolled-back': '업데이트하지 못해 이전 상태로 되돌렸습니다', error: '업데이트하지 못했습니다', failed: '등록하지 못했습니다', done: '등록했습니다',
};
const Sha = ({ of }) => html`<code title=${of}>${of.slice(0, 10)}</code>`;

/** 업데이트의 기준 저장소를 정하고, 현재 커밋과 최신 커밋을 견준다. */
export function DaemonUpdate({ state }) {
  const { data: v, error, reload } = useData('/daemon-update', (e) => e.type === 'devices');
  const [editing, edit] = useState(false), [asking, ask] = useState(null), [busy, run] = useBusy();
  const running = !!v?.job?.running;
  // 데몬이 다시 켜지는 동안에는 이벤트가 오지 않는다.
  useEffect(() => { if (!running) return; const t = setInterval(reload, 2000); return () => clearInterval(t); }, [running, reload]);
  if (!v) return html`<p class=${error ? 'bad-text' : 'dim'}>${error ?? '불러오는 중'}</p>`;
  const { current, latest, job } = v, registered = v.state === 'registered', open = v.state === 'ready' || registered;
  const newer = latest?.status === 'newer';
  const check = () => run(async () => { await api('POST', '/daemon-update/check', {}); await reload(); });
  const update = () => run(async () => { await api('POST', '/control', { op: 'daemon update', params: { sha: latest.sha, confirmed: true } }); await reload(); });
  return html`<div class="stack">
    <p class="dim">${registered ? '프로젝트 대화에서 "데몬 업데이트해 줘"라고 말하면 아래 기준의 최신 커밋으로 업데이트합니다. 하던 일은 끝까지 마치고, 새 데몬이 켜지지 않으면 이전 상태로 되돌립니다.'
      : '업데이트를 받을 저장소를 등록하면, 다음부터 프로젝트 대화에서 "데몬 업데이트해 줘"라고 말해 업데이트할 수 있습니다.'}</p>
    <dl class="facts">
      ${v.remote && html`<dt>${registered ? '기준 저장소' : '설치한 저장소'}</dt><dd><code>${v.remote}</code></dd><dt>브랜치</dt><dd><code>${v.branch}</code></dd>`}
      <dt>현재 커밋</dt><dd>${current.sha ? html`<${Sha} of=${current.sha} />` : '알 수 없음'} (${current.version})${current.dirty ? ' · 커밋하지 않은 변경 있음' : ''}</dd>
      ${v.remote && html`<dt>최신 커밋</dt><dd>${latest ? html`<${Sha} of=${latest.sha} /> (${latest.version}) · ${latest.status === 'current' ? '최신입니다' : newer ? '새 커밋이 있습니다' : '업데이트할 수 없습니다'} · ${when(latest.at)} 확인` : '아직 확인하지 않았습니다'}</dd>`}
    </dl>
    ${latest?.detail && html`<p class="bad-text">${latest.detail}</p>`}
    ${job && html`<p role="status" class=${job.failed ? 'bad-text' : ''}>${job.running && html`<i class="dot running" />`}${job.running && job.detail ? job.detail : `${PHASE[job.phase] ?? ''}${job.detail ? `: ${job.detail}` : ''}`}</p>`}
    ${running && error && html`<p class="dim">데몬이 다시 켜지는 중입니다. 1분쯤 걸립니다.</p>`}
    ${v.reason && html`<p class="dim">${v.reason}</p>`}
    ${open && !running && html`<div class="buttons">
      ${v.remote && html`<button disabled=${busy} onClick=${check}>${busy ? '확인하는 중' : '최신 커밋 확인'}</button>`}
      ${registered && newer && state.here && html`<button class="primary" disabled=${busy} onClick=${update}>지금 업데이트</button>`}
      ${state.here && !editing && html`<button class=${registered ? '' : 'primary'} disabled=${busy} onClick=${() => edit(true)}>${registered ? '기준 바꾸기' : '기준 저장소 등록'}</button>`}
      ${!state.here && html`<small>등록과 변경은 이 데몬이 있는 컴퓨터의 화면에서만 할 수 있습니다.</small>`}</div>`}
    ${job?.cancellable && state.here && html`<div class="buttons"><button class="quiet" disabled=${busy} onClick=${() => run(async () => { await api('POST', '/daemon-update/cancel'); await reload(); })}>등록 취소</button></div>`}
    ${open && !running && editing && state.here && html`<${Source} view=${v} onClose=${() => edit(false)} onFound=${ask} />`}
    ${asking && html`<${Approve} ask=${asking} registered=${registered} hub=${state.link.url} onClose=${() => ask(null)} onDone=${async () => { ask(null); edit(false); await reload(); }} />`}</div>`;
}

function Source({ view, onClose, onFound }) {
  const [source, setSource] = useState(view.source ?? ''), [branch, setBranch] = useState(view.branch ?? 'main'), [busy, run] = useBusy();
  const plain = { autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', required: true };
  const find = (e) => {
    e.preventDefault();
    run(async () => { const tip = await api('POST', '/daemon-update/check', { source, branch }); if (tip.status === 'blocked') throw new Error(tip.detail); onFound({ source: source.trim(), tip }); });
  };
  return html`<form class="stack enroll" onSubmit=${find}>
    <${Field} label="저장소 주소 또는 폴더" hint="폴더를 적으면 그 폴더의 origin 저장소에서 받습니다. 주소에 비밀번호나 토큰을 넣지 마세요."><input ...${plain} maxlength="2048" placeholder="ssh://git@example.com/me/agent-office-zeta.git" value=${source} onInput=${(e) => setSource(e.target.value)} /><//>
    <${Field} label="브랜치"><input ...${plain} maxlength="200" value=${branch} onInput=${(e) => setBranch(e.target.value)} /><//>
    <div class="buttons"><button class="primary" disabled=${busy}>${busy ? '커밋을 확인하는 중' : '커밋 확인'}</button><button type="button" class="quiet" disabled=${busy} onClick=${onClose}>취소</button></div></form>`;
}

function Approve({ ask, registered, hub, onClose, onDone }) {
  const { source, tip } = ask, [busy, run] = useBusy();
  const go = () => run(async () => { await api('PUT', '/daemon-update', { source, branch: tip.branch, sha: tip.sha }); if (registered) toast('기준을 바꿨습니다'); await onDone(); });
  return html`<${Dialog} title=${registered ? '업데이트 기준 바꾸기' : '업데이트 기준 등록'} onClose=${onClose}><div class="stack">
    <dl class="facts"><dt>저장소</dt><dd><code>${tip.remote}</code></dd><dt>브랜치</dt><dd><code>${tip.branch}</code></dd><dt>최신 커밋</dt><dd><code>${tip.sha}</code> (${tip.version})</dd></dl>
    <p>이 저장소의 코드가 이 컴퓨터에서 내 권한으로 실행됩니다. 내가 관리하거나 믿는 저장소인지 확인하세요.</p>
    ${!registered && html`<p>등록하면 이 커밋으로 데몬을 옮기고, 로그인할 때 켜는 명령도 바꿉니다. 하던 일이 끝나기를 기다린 뒤 1분쯤 끊깁니다. 대화와 설정은 그대로이고, 실패하면 이전 데몬을 다시 켭니다.</p>`}
    ${!registered && hub && html`<p>이 컴퓨터는 허브(${hub})에 연결되어 있습니다. 등록하면 그 허브의 대화에서도 이 컴퓨터의 데몬 업데이트를 요청할 수 있습니다. 허브는 여기서 정한 저장소와 브랜치를 바꾸지 못합니다.</p>`}
    <div class="buttons"><button class="primary" disabled=${busy} onClick=${go}>${registered ? '바꾸기' : '등록'}</button><button class="quiet" disabled=${busy} onClick=${onClose}>취소</button></div></div><//>`;
}
