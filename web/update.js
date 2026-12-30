import { api, Dialog, Field, html, Icon, useBusy, useState, when } from '/lib.js';

const PHASE = { unchecked: '아직 확인하지 않음', 'no-release': '서명된 릴리스 없음', current: '새 안정 버전 없음', available: '업데이트 가능',
  waiting: '유휴 상태 대기', preparing: '업데이트 준비 중', restarting: '재시작 및 상태 확인 중', updated: '업데이트 완료', 'rolled-back': '이전 버전으로 복구', error: '업데이트 오류' };

export function Update({ d, here, linked }) {
  const u = d.update, [asking, ask] = useState(null), [code, setCode] = useState(''), [busy, run] = useBusy();
  const local = d.self && here && !linked;
  const switching = u?.phase === 'preparing' || u?.phase === 'restarting';
  const post = (b) => api('POST', '/update', b);
  const check = () => run(() => d.self ? post({ action: 'check' }) : api('POST', `/devices/${encodeURIComponent(d.id)}/update-check`, {}));
  const approve = (action) => { setCode(''); ask(action); };
  const submit = () => run(() => post({ ...asking, code: code.trim() })).then((ok) => { if (ok) { setCode(''); ask(null); } });
  return html`<details class="update"><summary>현재 ${d.version ?? '알 수 없음'}${u?.latest ? ` · 확인된 안정 ${u.latest.version}` : ''}${u?.managed ? ` · ${PHASE[u.phase] ?? ''}` : ' · 관리형 업데이트 미지원'}</summary>
    <div class="stack">${!u?.managed ? html`<p class="dim">기존 체크아웃이나 로그인 서비스는 자동으로 변경하지 않습니다. 허브와 버전이 다르다고 새 공식 릴리스가 있는 것은 아닙니다.</p>` : html`
      <p>자동 업데이트: ${u.policy === 'idle' ? '유휴 시 적용' : '꺼짐'}${u.checkedAt ? ` · 확인 ${when(u.checkedAt)}` : ''}</p>
      ${u.detail && html`<p role="status" class=${u.phase === 'error' ? 'bad-text' : 'dim'}>${u.detail}</p>`}
      ${u.lastResult && u.lastResult.detail !== u.detail && html`<small>${PHASE[u.lastResult.phase]}: ${u.lastResult.detail}</small>`}
      ${!d.online && html`<small>오프라인: 마지막 연결 때 읽은 상태입니다.</small>`}
      ${!local && html`<small>${d.self && linked ? '다른 허브에 연결된 기기는 원격 작업 보호를 위해 적용을 보류합니다.' : '예약과 정책 변경은 관리 프로그램이 실행 중인 기기의 localhost에서 승인해야 합니다.'}</small>`}
      <div class="buttons"><button disabled=${busy || !d.online || switching} onClick=${check}><${Icon} name="refresh" />업데이트 확인</button>
        ${local && html`
          ${u.latest && u.latest.version !== d.version && !u.scheduled && html`<button class="primary" disabled=${switching} onClick=${() => approve({ action: 'apply', ...u.latest })}>유휴 시 적용 예약</button>`}
          ${u.scheduled && html`<button disabled=${switching} onClick=${() => approve({ action: 'cancel' })}>수동 예약 취소</button>`}
          <button disabled=${switching} onClick=${() => approve({ action: 'policy', policy: u.policy === 'idle' ? 'manual' : 'idle' })}>${u.policy === 'idle' ? '자동 업데이트 끄기' : '자동 업데이트 켜기'}</button>`}</div>`}</div>
    ${asking && html`<${Dialog} title="업데이트 승인" onClose=${() => ask(null)}><form class="stack" onSubmit=${(e) => { e.preventDefault(); submit(); }}>
      <p>이 기기의 관리 프로그램 터미널에서 <code>update-code ${asking.action}</code>를 입력하고 표시된 일회용 코드를 넣으세요.</p>
      ${asking.action === 'apply' && html`<p>대상: AOZ ${asking.version}. 작업과 대화가 끝나면 데몬이 잠시 끊겼다가 다시 연결됩니다.</p>`}
      ${asking.policy === 'idle' && html`<p>이 기기는 앞으로 새로 확인한 서명 릴리스를 유휴 시 자동 적용합니다.</p>`}
      <${Field} label="일회용 승인 코드"><input type="password" value=${code} onInput=${(e) => setCode(e.target.value)} autocomplete="off" /><//>
      <div class="buttons"><button class="primary" disabled=${busy || !code.trim()}>승인</button></div></form><//>`}
    </details>`;
}
