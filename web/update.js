import { api, Dialog, Field, html, Icon, useBusy, useState, when } from '/lib.js';

const PHASE = { unchecked: '아직 확인하지 않음', approval: '별도 승인 필요', checking: '확인 중', 'no-release': '서명된 릴리스 없음', current: '새 업데이트 없음', available: '업데이트 가능',
  waiting: '유휴 상태 대기', preparing: '업데이트 준비 중', restarting: '재시작 및 상태 확인 중', updated: '업데이트 완료', 'rolled-back': '이전 버전으로 복구', error: '업데이트 오류' };
const GIT_CODE_ARGS = { 'git-config': ' <공급원> <브랜치 또는 -> <정책> <확인 주기(분)>', 'git-apply': ' <전체 SHA>', 'git-cancel': '' };
const MODE = { manual: '수동 확인 및 적용', notify: '알림만 (주기적 확인)', idle: '유휴 시 자동 적용' };
const describe = (p) => PHASE[p] ?? '';
const changing = (p) => ['checking', 'preparing', 'restarting'].includes(p);

export function Update({ d, here, linked }) {
  const u = d.update, git = u?.git, local = d.self && here;
  const signed = u?.managed && !git;
  return html`<details class="update"><summary>현재 ${d.version ?? '알 수 없음'}${u?.latest && signed ? ` · 확인된 안정 ${u.latest.version}` : ''}${signed ? ` · ${u.phase === 'current' ? '새 안정 버전 없음' : describe(u.phase)}` : ''}${git?.latest ? ` · Git ${git.latest.version} (${git.latest.sha.slice(0, 12)})` : ''}${git ? ` · ${describe(git.phase)}` : ''}${u?.managed ? '' : u?.once ? ' · 대화로 업데이트' : ' · 자동 업데이트 없음'}</summary>
    ${!u?.managed ? html`<div class="stack"><p class="dim">허브와 버전이 다르다고 새 공식 릴리스가 있는 것은 아닙니다. ${d.self ? '대화로 요청하는 업데이트의 기준 저장소는 설정의 데몬 업데이트에서 정합니다. ' : ''}주기적으로 확인하는 자동 업데이트를 쓰려면 기기 소유자가 <code>aoz update --help</code>의 관리형 설치 전환 절차를 직접 따라야 합니다.</p></div>` : git ? html`<${GitUpdate} d=${d} local=${local} linked=${linked} />` : html`<${SignedUpdate} d=${d} local=${local} linked=${linked} />`}</details>`;
}

function Status({ update: u }) {
  return html`${u.detail && html`<p role="status" class=${u.phase === 'error' ? 'bad-text' : 'dim'}>${u.detail}</p>`}
    ${u.lastResult && u.lastResult.detail !== u.detail && html`<small>${describe(u.lastResult.phase)}: ${u.lastResult.detail}</small>`}`;
}

function SignedUpdate({ d, local, linked }) {
  const u = d.update, [asking, ask] = useState(null), [busy, run] = useBusy();
  const canApply = local && !linked, switching = changing(u.phase);
  const check = () => run(() => d.self ? api('POST', '/update', { action: 'check' }) : api('POST', `/devices/${encodeURIComponent(d.id)}/update-check`, {}));
  return html`<section class="stack" aria-label="서명 릴리스 업데이트">
    <p>자동 업데이트: ${u.policy === 'idle' ? '유휴 시 적용' : '꺼짐'}${u.checkedAt ? ` · 확인 ${when(u.checkedAt)}` : ''}</p>
    <${Status} update=${u} />
    ${!d.online && html`<small>오프라인: 마지막 연결 때 읽은 상태입니다.</small>`}
    ${!canApply && html`<small>${local && linked ? '다른 허브에 연결된 기기는 원격 작업 보호를 위해 적용을 보류합니다.' : '예약과 정책 변경은 관리 프로그램이 실행 중인 기기의 localhost에서 승인해야 합니다.'}</small>`}
    <div class="buttons"><button disabled=${busy || !d.online || switching} onClick=${check}><${Icon} name="refresh" />업데이트 확인</button>
      ${canApply && html`
        ${u.latest && u.latest.version !== d.version && !u.scheduled && html`<button class="primary" disabled=${switching} onClick=${() => ask({ action: 'apply', ...u.latest })}>유휴 시 적용 예약</button>`}
        ${u.scheduled && html`<button disabled=${switching} onClick=${() => ask({ action: 'cancel' })}>수동 예약 취소</button>`}
        <button disabled=${switching} onClick=${() => ask({ action: 'policy', policy: u.policy === 'idle' ? 'manual' : 'idle' })}>${u.policy === 'idle' ? '자동 업데이트 끄기' : '자동 업데이트 켜기'}</button>`}</div>
    ${canApply && asking && html`<${Approval} request=${asking} onClose=${() => ask(null)}>
      ${asking.action === 'apply' && html`<p>대상: AOZ ${asking.version}. 작업과 대화가 끝나면 데몬이 잠시 끊겼다가 다시 연결됩니다.</p>`}
      ${asking.policy === 'idle' && html`<p>이 기기는 앞으로 새로 확인한 서명 릴리스를 유휴 시 자동 적용합니다.</p>`}<//>`}</section>`;
}

function GitUpdate({ d, local, linked }) {
  const g = d.update.git, [asking, ask] = useState(null), [busy, run] = useBusy();
  const switching = changing(g.phase), canApply = local && !linked;
  const candidate = g.latest && (g.currentSha !== g.latest.sha || g.approvalRequired) ? g.latest : null;
  const configKey = JSON.stringify([g.source, g.branch, g.mode, g.intervalMinutes]);
  return html`<section class="stack" aria-label="Git 원격 업데이트">
    <h4>Git 원격 업데이트</h4>
    <dl class="facts">
      <dt>설치 커밋</dt><dd><code>${g.currentSha ?? '확인되지 않음'}</code></dd>
      <dt>최신 커밋</dt><dd>${g.latest ? html`AOZ ${g.latest.version} · <code>${g.latest.sha}</code>` : '아직 확인되지 않음'}</dd>
      ${local && g.remote && html`<dt>신뢰한 원격</dt><dd><code>${g.remote}</code></dd>`}
      ${local && g.tracking && html`<dt>추적 브랜치</dt><dd><code>${g.tracking}</code></dd>`}
      <dt>정책 / 확인 주기</dt><dd>${MODE[g.mode]} · ${g.intervalMinutes}분</dd>
      <dt>마지막 확인</dt><dd>${g.checkedAt ? when(g.checkedAt) : '아직 확인하지 않음'}</dd>
      ${g.scheduled && html`<dt>예약된 커밋</dt><dd>AOZ ${g.scheduled.version} · <code>${g.scheduled.sha}</code></dd>`}
    </dl>
    ${g.approvalRequired && html`<p class="dim">이 커밋을 적용하려면 기기 소유자의 별도 승인이 필요합니다.</p>`}
    ${local && html`<${Status} update=${g} />`}
    ${!d.online && html`<small>오프라인: 마지막 연결 때 읽은 상태입니다.</small>`}
    ${!local ? html`<small>Git 확인·설정·적용은 이 기기의 localhost에서만 할 수 있습니다.</small>` : html`
      ${linked && html`<small>다른 허브에 연결된 기기는 원격 작업 보호를 위해 적용을 보류합니다.</small>`}
      <${GitSettings} key=${configKey} config=${g} disabled=${busy || switching || !d.online} onConfirm=${ask} />
      <div class="buttons">
        <button disabled=${busy || !d.online || switching || !g.source} onClick=${() => run(() => api('POST', '/update', { action: 'git-check' }))}><${Icon} name="refresh" />Git 연결 및 최신 확인</button>
        ${canApply && candidate && !g.scheduled && html`<button class="primary" disabled=${switching || !d.online} onClick=${() => ask({ action: 'git-apply', sha: candidate.sha })}>Git 커밋 유휴 시 적용 예약</button>`}
        ${canApply && g.scheduled && html`<button disabled=${switching || !d.online} onClick=${() => ask({ action: 'git-cancel' })}>Git 예약 취소</button>`}
      </div>`}
    ${local && asking && (canApply || asking.action === 'git-config') && html`<${Approval} request=${asking} onClose=${() => ask(null)} git=${true}>
      ${asking.action === 'git-config' && html`
        <p>원격 코드는 이 기기의 사용자 권한으로 실행됩니다. 본인이 통제하거나 신뢰하는 저장소만 승인하세요. 아래 값이 의도한 설정과 같은지 대조하고, 명령의 각 인자로 입력하세요.</p>
        <dl class="facts"><dt>공급원</dt><dd><code>${asking.source}</code></dd><dt>브랜치</dt><dd><code>${asking.branch || '-'}</code></dd>
          <dt>정책</dt><dd><code>${asking.mode}</code></dd><dt>확인 주기(분)</dt><dd><code>${asking.intervalMinutes}</code></dd></dl>`}
      ${asking.action === 'git-apply' && html`<p>대상 커밋: <code class="print">${asking.sha}</code>. 이 전체 SHA를 명령의 마지막 인자로 입력하세요. 업데이트는 유휴 상태에서 시작합니다.</p>`}<//>`}</section>`;
}

function GitSettings({ config, disabled, onConfirm }) {
  const [source, setSource] = useState(config.source ?? ''), [branch, setBranch] = useState(config.branch ?? ''),
    [mode, setMode] = useState(config.mode), [interval, setMinutes] = useState(String(config.intervalMinutes));
  const src = source.trim(), ref = branch.trim(), minutes = Number(interval);
  const changed = src !== (config.source ?? '') || ref !== (config.branch ?? '') || mode !== config.mode || minutes !== config.intervalMinutes;
  const ready = !disabled && changed && src && Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440;
  return html`<form class="stack" onSubmit=${(e) => { e.preventDefault(); if (ready) onConfirm({ action: 'git-config', source: src, branch: ref, mode, intervalMinutes: minutes }); }}>
    <${Field} label="Git 저장소 URL 또는 로컬 경로" hint="로컬 저장소는 해당 저장소의 origin을 추적합니다. 주소에 비밀번호나 토큰을 넣지 마세요."><input value=${source} disabled=${disabled} placeholder="https://… / ssh://… / 절대 경로" required maxlength="2048" autocomplete="off" autocapitalize="off" spellcheck=${false} onInput=${(e) => setSource(e.target.value)} /><//>
    <${Field} label="Git 브랜치" hint="비워 두면 원격의 기본 브랜치를 사용합니다."><input value=${branch} disabled=${disabled} placeholder="자동 감지" maxlength="256" autocomplete="off" autocapitalize="off" spellcheck=${false} onInput=${(e) => setBranch(e.target.value)} /><//>
    <${Field} label="Git 업데이트 정책"><select value=${mode} disabled=${disabled} onChange=${(e) => setMode(e.target.value)}>${Object.entries(MODE).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
    <${Field} label="Git 확인 주기 (분)"><input type="number" min="1" max="1440" step="1" required value=${interval} disabled=${disabled} onInput=${(e) => setMinutes(e.target.value)} /><//>
    <div class="buttons"><button disabled=${!ready}>Git 설정 저장</button></div>
  </form>`;
}

function Approval({ request, onClose, git, children }) {
  const [code, setCode] = useState(''), [busy, run] = useBusy();
  const submit = () => run(() => api('POST', '/update', { ...request, code: code.trim() })).then((ok) => { if (ok) onClose(); });
  return html`<${Dialog} title="업데이트 승인" onClose=${onClose}><form class="stack" onSubmit=${(e) => { e.preventDefault(); submit(); }}>
    ${git ? html`<p>이 기기의 관리자 터미널에서 다음 형식으로 이 요청에 묶인 일회용 코드를 만든 뒤 입력하세요. 관리형 경로는 설치 루트입니다.</p>
      <pre class="command">${`aoz update code <관리형 경로> ${request.action}${GIT_CODE_ARGS[request.action]}`}</pre>` : html`
      <p>이 기기의 관리 프로그램 터미널에서 <code>update-code ${request.action}</code>를 입력하고 표시된 일회용 코드를 넣으세요.</p>`}
    ${children}
    <${Field} label="일회용 승인 코드"><input type="password" value=${code} onInput=${(e) => setCode(e.target.value)} autocomplete="off" /><//>
    <div class="buttons"><button class="primary" disabled=${busy || !code.trim()}>승인</button></div></form><//>`;
}
