import { api, attempt, Confirm, copy, duration, Field, html, Icon, Portrait, useBusy, useData, useNow, useState, when } from '/lib.js';

/** Tailscale이 없는 LAN에 여는 일. 처음 설정과 설정 화면이 함께 쓴다. */
export function Lan({ state }) {
  const { data: v, error, reload } = useData('/lan', (e) => e.type === 'devices'), [code, setCode] = useState(null), [busy, run] = useBusy();
  if (!v) return html`<p class=${error ? 'bad-text' : 'dim'}>${error ?? '네트워크를 확인하는 중'}</p>`;
  const set = (net, open) => run(async () => { await api('PUT', '/lan', { net, open }); if (!open) setCode(null); await reload(); });
  const open = v.networks.some((n) => n.url);
  return html`<div class="tailnet"><p class="dim">같은 공유기에 있는 기기에서 HTTPS로 엽니다. 등록한 브라우저와 코드로 연결한 컴퓨터만 들어올 수 있고, 고른 네트워크를 벗어나면 닫힙니다.</p>
    ${v.networks.length === 0 && html`<p>지금 연결된 LAN이 없습니다.</p>`}
    ${v.networks.map((n) => html`<div class="lan" key=${n.net}><i class=${'dot ' + (n.url ? 'done' : 'queued')} /><div>${n.url ? html`<code>${n.url}</code>` : html`<b>닫혀 있음</b>`}<small>${n.name}, ${n.net}</small></div>
      ${n.url && html`<button onClick=${() => copy(n.url)}>주소 복사</button>`}
      ${state.here && (n.open ? html`<${Confirm} label="닫기" again="정말 닫기" onConfirm=${() => set(n.net, false)} />` : html`<button disabled=${busy} onClick=${() => set(n.net, true)}>이 LAN에 열기</button>`)}</div>`)}
    ${v.error && html`<p class="bad-text">${v.error}</p>`}
    ${v.away.length > 0 && html`<p class="dim">열기로 했지만 지금은 떨어져 있는 네트워크: ${v.away.join(', ')}${state.here ? html` <button class="quiet small" onClick=${() => attempt(async () => { for (const n of v.away) await api('PUT', '/lan', { net: n, open: false }); await reload(); })}>지우기</button>` : ''}</p>`}
    ${!state.here && html`<small>열고 닫는 것은 이 데몬이 있는 컴퓨터의 화면에서만 할 수 있습니다.</small>`}
    ${open && html`${state.lan ? html`<p class="dim">브라우저 등록과 해제는 이 데몬이 있는 컴퓨터나 tailnet의 화면에서 합니다.</p>` : code ? html`<${Enroll} code=${code} count=${v.browsers.length} onRenew=${setCode} onClose=${() => setCode(null)} />`
        : html`<div class="buttons"><button class="primary" disabled=${busy} onClick=${() => run(async () => setCode({ ...await api('POST', '/lan/code'), had: v.browsers.length }))}><${Icon} name="plus" />브라우저 등록</button></div>`}
      ${v.browsers.length > 0 && html`<ul class="found">${v.browsers.map((b) => html`<li key=${b.id}><b>${b.name}</b><small>${b.last_ip}, 마지막 접속 ${when(b.last_seen)}</small>${!state.lan && html`<${Confirm} label="해제" again="정말 해제" onConfirm=${() => attempt(async () => { await api('DELETE', `/browsers/${b.id}`); await reload(); }, '등록을 해제했습니다')} />`}</li>`)}</ul>`}`}
    ${state.lan && html`<div class="buttons"><button class="quiet" onClick=${() => attempt(async () => { await api('POST', '/logout'); location.reload(); })}>이 브라우저의 등록 풀기</button></div>`}</div>`;
}

function Enroll({ code, count, onRenew, onClose }) {
  const now = useNow(1000), left = code.until - now;
  if (count > code.had) return html`<p><i class="dot done" />브라우저를 등록했습니다. <button class="quiet small" onClick=${onClose}>닫기</button></p>`;
  if (left <= 0) return html`<p>코드가 만료되었습니다. <button onClick=${() => attempt(async () => onRenew({ ...await api('POST', '/lan/code'), had: count }))}>새 코드 만들기</button></p>`;
  return html`<div class="enroll stack"><p>등록할 기기의 브라우저에서 <b>${code.urls[0]}</b>을 열고 이 코드를 넣으세요.${code.urls.length > 1 ? html` 이름으로 열리지 않으면 <b>${code.urls.slice(1).join(' 또는 ')}</b>을 여세요.` : ''}</p><b class="code big">${code.code.slice(0, 4)} ${code.code.slice(4)}</b>
    <p class="dim">${duration(left)} 동안 한 번만 쓸 수 있습니다. 열리지 않으면 이 컴퓨터의 방화벽에서 Node.js를 허용하세요.</p>
    <details open><summary>처음 열 때 나오는 인증서 경고</summary><div class="stack"><p>이 컴퓨터가 직접 만든 인증서라서 브라우저가 경고합니다. 경고 화면에서 인증서를 열어 SHA-256 지문이 아래와 같을 때만 계속하세요. 다르면 다른 기기가 이 컴퓨터인 척하는 것입니다.</p>
      <code class="print">${code.fingerprint}</code>
      <p>경고를 없애려면 <a href="/ca.crt" download="agent-office-zeta-lan.crt">인증서 파일</a>을 받아 그 기기로 옮겨 설치하세요. iPhone과 iPad는 설치한 뒤 설정, 일반, 정보, 인증서 신뢰 설정에서 켜야 합니다. 이 인증서는 LAN 주소에만 통하므로 다른 사이트에는 쓰일 수 없습니다.</p></div></details>
    <div class="buttons"><button class="quiet" onClick=${onClose}>닫기</button></div></div>`;
}

/** LAN에서 처음 연 브라우저 */
export function Login() {
  const [code, set] = useState(''), [busy, run] = useBusy();
  const submit = (e) => { e.preventDefault(); run(async () => { await api('POST', '/login', { code }); location.reload(); }); };
  return html`<main class="page welcome"><div class="empty"><${Portrait} size="large" /><h1>이 브라우저를 등록하세요</h1>
    <p class="dim">Zeta가 켜진 컴퓨터의 설정, LAN에서 접속에서 브라우저 등록을 누르면 코드가 나옵니다. 터미널에서는 aoz lan code를 실행하세요.</p>
    <form class="login" onSubmit=${submit}><${Field} label="등록 코드"><input required autofocus inputmode="numeric" autocomplete="one-time-code" placeholder="1234 5678" value=${code} onInput=${(e) => set(e.target.value)} /><//>
      <button class="primary" disabled=${busy || code.replace(/\D/g, '').length !== 8}>등록하기</button></form></div></main>`;
}
