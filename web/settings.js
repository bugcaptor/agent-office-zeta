import { api, attempt, Confirm, copy, Field, go, html, Icon, toast, useBusy, useData, useState } from '/lib.js';
import { Lan } from '/lan.js';

const TAILSCALE = {
  missing: 'Tailscale이 설치되어 있지 않습니다. tailscale.com에서 설치하고 로그인한 뒤 다시 확인하세요.',
  stopped: 'Tailscale이 꺼져 있습니다. 켠 뒤 다시 확인하세요.', login: 'Tailscale에 로그인한 뒤 다시 확인하세요.',
};

/** tailnet에 여는 일. 처음 설정과 설정 화면이 함께 쓴다. */
export function Tailnet({ state }) {
  const { data: a, error, reload } = useData('/access', (e) => e.type === 'devices'), [busy, run] = useBusy();
  const others = state.devices.filter((d) => !d.self && d.online).length;
  const set = (open) => run(async () => { await api('PUT', '/access', { open }); await reload(); }, open ? undefined : 'tailnet에서 닫았습니다');
  if (!a) return html`<p class=${error ? 'bad-text' : 'dim'}>${error ?? 'Tailscale을 확인하는 중'}</p>`;
  return html`<div class="tailnet">
    ${a.open && a.url && !a.error ? html`<p><i class="dot done" />내 Tailscale 기기에서 이 주소로 열 수 있습니다.</p><div class="address"><code>${a.url}</code><button onClick=${() => copy(a.url)}>주소 복사</button></div>
        ${a.https === 'pending' && html`<p class="dim">HTTPS 인증서를 받는 중입니다. 처음에는 1분쯤 걸리고, 받으면 주소가 https로 바뀝니다.</p>`}
        ${a.httpsError && html`<p class="bad-text">${a.httpsError}</p><p class="dim">그때까지는 http로 열립니다. Tailscale이 기기 사이의 통신을 암호화하므로 내용은 보호됩니다.</p>`}`
      : a.open ? html`<p class="bad-text">${a.error ?? TAILSCALE[a.state]}</p>`
      : html`<p><i class="dot queued" />tailnet에는 열려 있지 않습니다.</p>${a.state === 'ready' ? html`<p class="dim">tailnet에 열어도 같은 Tailscale 사용자로 로그인한 내 기기만 들어올 수 있습니다. 인터넷에는 열리지 않습니다. HTTPS 인증서를 받으면서 이 컴퓨터의 tailnet 이름이 공개 인증서 기록에 남습니다.</p>` : html`<p class="dim">${TAILSCALE[a.state]}</p>`}`}
    <div class="buttons">${!a.open && a.state === 'ready' && html`<button class="primary" disabled=${busy} onClick=${() => set(true)}>tailnet에 열기</button>`}
      ${(a.state !== 'ready' || a.error || a.httpsError) && html`<button disabled=${busy} onClick=${() => run(async () => { await api('GET', '/access?retry=1'); await reload(); })}>다시 확인</button>`}
      ${a.open && state.here && html`<${Confirm} label="tailnet에서 닫기" again=${others ? `연결된 기기 ${others}대와 끊고 닫기` : '정말 닫기'} onConfirm=${() => set(false)} />`}
      ${a.open && !state.here && html`<small>닫는 것은 이 데몬이 있는 컴퓨터의 화면에서만 할 수 있습니다.</small>`}</div></div>`;
}

/** 허브에서 복사한 글을 통째로 붙여 넣으면 주소와 코드를 나눠 채운다. */
export function LinkForm({ onDone }) {
  const [url, setUrl] = useState(''), [code, setCode] = useState(''), [busy, run] = useBusy();
  const paste = (v) => { const m = /(https?:\/\/\S+|\S+:\d+)\s+(?:--code\s+)?(\d{8})\b/.exec(v); if (m) { setUrl(m[1]); setCode(m[2]); } else setUrl(v); };
  return html`<form class="stack" onSubmit=${async (e) => { e.preventDefault(); if (await run(() => api('POST', '/link', { url, code }), '허브에 연결했습니다')) onDone?.(); }}>
    <${Field} label="허브 주소" hint="허브에서 복사한 주소와 코드를 여기에 한 번에 붙여 넣어도 됩니다."><input required autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://컴퓨터이름.tailnet이름.ts.net:7790" value=${url} onInput=${(e) => paste(e.target.value)} /><//>
    <${Field} label="코드"><input required inputmode="numeric" autocomplete="off" value=${code} onInput=${(e) => setCode(e.target.value)} /><//>
    <div class="buttons"><button class="primary" disabled=${busy}>연결</button></div></form>`;
}

export function Settings({ state }) {
  const { link } = state, [linking, setLinking] = useState(false);
  const node = `node ${/[^\w/.\\:-]/.test(state.entry) ? `"${state.entry}"` : state.entry}`;
  const ask = `Agent Office Zeta 데몬을 관리해 줘. 먼저 \`${node} guide\`를 실행해 사용법을 읽고, 내가 시키는 일을 그 명령으로 해 줘.\n\n할 일: `;
  return html`<main class="page"><header class="top"><button class="ghost only-small" aria-label="프로젝트 목록" onClick=${() => go('/')}><${Icon} name="back" /></button><h1>설정</h1></header>
    <div class="scroll"><div class="wide narrow stack">
      <section><h2>Tailscale로 접속</h2><${Tailnet} state=${state} /></section>
      <section><h2>LAN에서 접속</h2><${Lan} state=${state} /></section>
      <section><h2>다른 허브에 연결</h2>
        ${link.url ? html`<p><i class=${'dot ' + (link.state === 'online' ? 'done' : 'running')} />${link.url}에 ${link.state === 'online' ? '연결되어 있습니다.' : '연결하는 중입니다.'} 그 허브에서 이 컴퓨터의 폴더로 작업을 보낼 수 있습니다.</p>
          ${link.error && html`<p class="bad-text">${link.error}</p>`}<${Confirm} label="연결 끊기" again="정말 끊기" onConfirm=${() => attempt(() => api('DELETE', '/link'))} />`
        : html`${link.error && html`<p class="bad-text">${link.error}</p>`}<p class="dim">이 컴퓨터를 다른 컴퓨터의 Zeta 화면에서 쓰려면 연결하세요. 허브는 이 컴퓨터의 폴더 등록과 작업 실행을 모두 할 수 있으므로 자기 컴퓨터에만 연결하세요.</p>
          ${linking ? html`<${LinkForm} onDone=${() => setLinking(false)} />` : html`<button onClick=${() => setLinking(true)}>허브에 연결</button>`}`}</section>
      <section><h2>AI에게 관리 맡기기</h2><p class="dim">Claude Code나 Codex 같은 에이전트가 명령으로 프로젝트, 세션, 캐릭터, 폴더, 기기를 관리할 수 있습니다. 아래 글을 복사해 할 일을 덧붙이세요.</p>
        <pre class="command">${ask}</pre><button onClick=${() => copy(ask)}>복사</button></section>
      <section><h2>이 데몬</h2><dl class="facts"><dt>버전</dt><dd>${state.version}</dd><dt>데이터 폴더</dt><dd><code>${state.dataDir}</code></dd></dl><button onClick=${() => go('/setup')}>처음 설정 다시 보기</button></section>
    </div></div></main>`;
}
