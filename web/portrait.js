import { api, attempt, Field, html, Icon, LABEL, Portrait, toast, useBusy, useEffect, useRef, useState } from '/lib.js';
import { portraitPrompt } from '/prompt.js';

/** 3:4로 자르고 줄인다. 얼굴이 위쪽에 있으므로 세로로 남으면 아래를 자른다. 캐릭터 파일에는 PNG만 넣을 수 있다. */
export async function toPng(blob) {
  const img = await createImageBitmap(blob).catch(() => { throw new Error('읽을 수 없는 사진입니다. PNG, JPEG, WebP를 쓰세요.'); });
  const W = 480, H = 640, scale = Math.max(W / img.width, H / img.height), w = W / scale, hh = H / scale;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, (img.width - w) / 2, 0, w, hh, 0, 0, W, H);
  return new Promise((ok) => c.toBlob(ok, 'image/png'));
}
const apply = async (cid, blob) => api('PUT', `/characters/${cid}/avatar`, await toPng(blob));

export function PortraitEditor({ character, drafts, state, form }) {
  const file = useRef(null), [busy, run] = useBusy();
  const ready = (d, b) => d.online && d.backends.some((x) => x.id === b && x.ready);
  const makers = state.devices.flatMap((d) => state.imageBackends.filter((b) => ready(d, b)).map((b) => ({ value: `${d.id} ${b}`, label: `${LABEL[b]}${state.devices.length > 1 ? ` (${d.name})` : ''}` })));
  const [maker, setMaker] = useState(makers[0]?.value ?? '');
  const suggested = portraitPrompt({ ...character, ...form });
  const [prompt, setPrompt] = useState(null);
  const text = prompt ?? suggested, url = (d) => `/api/characters/${character.id}/drafts/${d.id}`;
  const drawing = drafts.some((d) => d.status === 'running');
  const draw = () => run(async () => { const [device_id, backend] = maker.split(' '); await api('POST', `/characters/${character.id}/drafts`, { device_id, backend, prompt: text }); }, '시안을 만들기 시작했습니다');
  return html`<div class="portrait-editor">
    <${Portrait} who=${character} size="large" />
    <div class="stack">
      <div class="buttons">
        <button type="button" disabled=${busy} onClick=${() => file.current.click()}>사진 올리기</button>
        ${character.avatar && html`<button type="button" class="quiet" disabled=${busy} onClick=${() => run(() => api('DELETE', `/characters/${character.id}/avatar`))}>기본 이미지로</button>`}
        <input ref=${file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange=${(e) => { const f = e.target.files[0]; e.target.value = ''; if (f) run(() => apply(character.id, f), '사진을 바꿨습니다'); }} />
      </div>
      ${makers.length ? html`<${Field} label="그림 시안"><select aria-label="그릴 도구" value=${maker} onChange=${(e) => setMaker(e.target.value)}>${makers.map((m) => html`<option value=${m.value}>${m.label}</option>`)}</select><//>
        <div class="buttons"><button type="button" disabled=${busy || drawing || !text.trim()} onClick=${draw}>${drawing ? '그리는 중' : '시안 만들기'}</button></div>`
        : html`<p class="dim">Codex나 Antigravity가 설치된 기기가 연결되면 그림 시안을 만들 수 있습니다.</p>`}
    </div>
    ${makers.length > 0 && html`<details><summary>시안 프롬프트 ${prompt === null ? '보기' : '(직접 고침)'}</summary><div class="stack">
      <${Field} label="프롬프트" hint="이름, 역할, 외모를 바꾸면 함께 바뀝니다. 직접 고쳐도 됩니다."><textarea rows="9" value=${text} onInput=${(e) => setPrompt(e.target.value)} /><//>
      ${prompt !== null && html`<div class="buttons"><button type="button" class="quiet" onClick=${() => setPrompt(null)}>기본 프롬프트로</button></div>`}</div></details>`}
    ${drafts.length > 0 && html`<ul class="drafts">${drafts.map((d) => html`<li key=${d.id}>
      ${d.status === 'done' ? html`<img src=${url(d)} alt="시안" />` : html`<div class=${'blank ' + d.status}>${d.status === 'running' ? '1~2분 걸립니다' : d.error}</div>`}
      <div class="buttons">${d.status === 'done' && html`<button type="button" disabled=${busy} onClick=${() => run(async () => apply(character.id, await (await fetch(url(d))).blob()), '사진을 바꿨습니다')}>적용</button>`}
        <button type="button" class="ghost" aria-label=${d.status === 'running' ? '그만 그리기' : '시안 지우기'} onClick=${() => attempt(() => api('DELETE', `/characters/${character.id}/drafts/${d.id}`))}><${Icon} name=${d.status === 'running' ? 'stop' : 'trash'} /></button></div></li>`)}</ul>`}
  </div>`;
}
