import { api, copy, Field, html, Icon, LABEL, Portrait, useBusy, useData, useEffect, useRef, useState } from '/lib.js';
import { composePortraitPrompt, portraitPrompt } from '/prompt.js';

/** 3:4로 자르고 줄인다. 얼굴이 위쪽에 있으므로 세로로 남으면 아래를 자른다. 캐릭터 파일에는 PNG만 넣을 수 있다. */
export async function toPng(blob) {
  const img = await createImageBitmap(blob).catch(() => { throw new Error('읽을 수 없는 사진입니다. PNG, JPEG, WebP를 쓰세요.'); });
  const W = 480, H = 640, scale = Math.max(W / img.width, H / img.height), w = W / scale, hh = H / scale;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  try { g.drawImage(img, (img.width - w) / 2, 0, w, hh, 0, 0, W, H); } finally { img.close(); }
  return new Promise((ok, no) => c.toBlob((b) => b ? ok(b) : no(new Error('사진을 PNG로 바꾸지 못했습니다.')), 'image/png'));
}

/** getRandomValues also works on a private plain-HTTP LAN URL. */
export function newPortraitScope() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

export function PortraitPromptFields({ form, changeExtra }) {
  const text = composePortraitPrompt(form);
  return html`<div class="stack character-prompts">
    <details><summary>기본 이미지 프롬프트 보기</summary><${Field} label="기본 이미지 프롬프트" hint="이름, 역할, 외모와 캐릭터 유형·색상을 수정하면 바로 반영됩니다.">
      <textarea rows="6" readonly value=${portraitPrompt(form)} /><//></details>
    <${Field} label="추가 이미지 프롬프트" hint="캐릭터에 저장되며 기본 프롬프트 뒤에 붙습니다."><textarea rows="3" value=${form.portrait_extra} onInput=${(e) => changeExtra(e.target.value)} placeholder="예: 오후 햇빛, 회청색 재킷" /><//>
    <${Field} label="전체 이미지 프롬프트" hint="아래 내용 그대로 복사하거나 선택한 생성 도구에 전달합니다."><textarea rows="8" readonly value=${text} /><//>
    <div class="buttons"><button type="button" onClick=${() => copy(text)}>전체 프롬프트 복사</button></div>
  </div>`;
}

function useObjectUrl(blob) {
  const [url, set] = useState(null);
  useEffect(() => {
    if (!blob) { set(null); return; }
    const src = URL.createObjectURL(blob); set(src);
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  return url;
}

export function NewPortraitEditor({ scope, ...props }) {
  const path = `/character-previews/${scope}/drafts`;
  const { data, error, refresh } = useData(path, (e) => e.type === 'project' && e.id === scope);
  return html`<${PortraitEditor} ...${props} scope=${scope} path=${path} drafts=${data?.drafts ?? []} refresh=${refresh} draftError=${error} />`;
}

export function PortraitEditor({ character, scope, drafts = [], state, form, selected, onSelect, disabled, draftError, invalid, refresh, path = `/characters/${character?.id}/drafts` }) {
  const file = useRef(null), [upload, setUpload] = useState(null), [busy, run] = useBusy();
  const [maker, setMaker] = useState(''), [model, setModel] = useState(''), [startError, setStartError] = useState('');
  const photo = useObjectUrl(upload), selectedPhoto = useObjectUrl(selected?.blob);
  const makers = state.devices.flatMap((d) => d.online ? d.backends.filter((b) => b.ready && b.image === true && state.imageBackends?.includes(b.id)).map((b) => ({ value: `${d.id} ${b.id}`, device_id: d.id, backend: b.id, label: `${LABEL[b.id] ?? b.label} · ${d.name}` })) : []);
  const active = makers.find((m) => m.value === maker);
  const isApi = active?.backend === 'openrouter';
  const { data: models, error: modelError, refresh: refreshModels } = useData(isApi ? `/character-image-models?device=${encodeURIComponent(active.device_id)}` : null);
  const text = composePortraitPrompt(form), url = (d) => `/api${path}/${d.id}`;
  const drawing = drafts.some((d) => d.status === 'running');
  const tooLong = text.length > 32_000;
  const available = !!active && (!isApi || models?.some((m) => m.id === model));
  const generate = async () => {
    if (!available || drawing || invalid || tooLong) return;
    setStartError('');
    await run(async () => {
      try { await api('POST', path, { device_id: active.device_id, backend: active.backend, ...(isApi ? { model } : {}), prompt: text }); refresh(); }
      catch (e) { setStartError(e.message); }
    });
  };
  const chooseFile = (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    run(async () => {
      if (f.size > 20 * 1024 * 1024) throw new Error('사진 파일은 20MB까지입니다.');
      const b = new Uint8Array(await f.slice(0, 12).arrayBuffer());
      const magic = (offset, s) => [...s].every((c, i) => b[offset + i] === c.charCodeAt(0));
      if (!(magic(0, '\x89PNG\r\n\x1a\n') || magic(0, '\xff\xd8\xff') || (magic(0, 'RIFF') && magic(8, 'WEBP')))) throw new Error('PNG, JPEG, WebP 사진만 쓸 수 있습니다.');
      setUpload(await toPng(f));
    });
  };
  const applyUpload = () => scope ? (onSelect({ blob: upload }), setUpload(null)) : run(async () => {
    await api('PUT', `/characters/${character.id}/avatar`, upload); setUpload(null); refresh();
  }, '사진을 바꿨습니다');
  const applyDraft = (d) => scope ? onSelect({ draft: { scope, id: d.id } }) : run(async () => { await api('POST', `${path}/${d.id}/apply`); refresh(); }, '사진을 바꿨습니다');
  const drop = (d) => run(async () => {
    await api('DELETE', `${path}/${d.id}`);
    if (selected?.draft?.id === d.id) onSelect(null);
    refresh();
  });
  const previewUrl = selectedPhoto ?? (selected?.draft ? url(selected.draft) : null);
  const locked = disabled || busy;
  return html`<div class="stack">
    <div class="portrait-editor">
      ${previewUrl ? html`<img class="portrait large" src=${previewUrl} alt="저장할 사진 미리보기" />` : html`<${Portrait} who=${character} size="large" />`}
      <div class="stack"><p class="dim">${scope ? selected ? '선택한 사진은 캐릭터를 만들 때 적용됩니다.' : '사진을 선택하지 않으면 기본 이미지를 사용합니다.' : '사진을 적용하기 전에는 현재 사진이 바뀌지 않습니다.'}</p>
        <div class="buttons"><button type="button" disabled=${locked} onClick=${() => file.current.click()}>사진 파일 선택</button>
          ${selected && html`<button type="button" class="quiet" disabled=${locked} onClick=${() => onSelect(null)}>선택 해제</button>`}
          ${character?.avatar && html`<button type="button" class="quiet" disabled=${locked} onClick=${() => run(async () => { await api('DELETE', `/characters/${character.id}/avatar`); refresh(); })}>기본 이미지로</button>`}
          <input ref=${file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange=${chooseFile} />
        </div>
      </div>
    </div>
    ${photo && html`<div class="portrait-candidate"><img class="portrait large" src=${photo} alt="올린 사진 미리보기" /><div class="stack"><b>올린 사진</b><div class="buttons">
      <button type="button" disabled=${locked} onClick=${applyUpload}>${scope ? '이 사진 선택' : '이 사진 적용'}</button>
      <button type="button" class="quiet" disabled=${locked} onClick=${() => setUpload(null)}>폐기</button></div></div></div>`}
    <div class="stack portrait-generator"><h3>이미지 시안 생성</h3>
      ${makers.length || maker ? html`<${Field} label="생성 도구와 기기"><select value=${maker} onChange=${(e) => { setMaker(e.target.value); setModel(''); setStartError(''); }}>
        <option value="">도구와 기기를 선택하세요</option>${maker && !active && html`<option value=${maker} disabled>선택한 도구를 지금 쓸 수 없음</option>`}
        ${makers.map((m) => html`<option key=${m.value} value=${m.value}>${m.label}</option>`)}</select><//>` : html`<p class="dim">이미지 생성 기능이 확인된 온라인 기기가 없습니다. 전체 프롬프트 복사와 사진 업로드는 계속 쓸 수 있습니다.</p>`}
      ${isApi && (modelError ? html`<p class="bad-text" role="alert">${modelError} <button type="button" onClick=${refreshModels}>모델 목록 다시 읽기</button></p>`
        : models ? models.length ? html`<${Field} label="이미지 모델"><select value=${model} onChange=${(e) => { setModel(e.target.value); setStartError(''); }}><option value="">모델을 선택하세요</option>${models.map((m) => html`<option key=${m.id} value=${m.id}>${m.name || m.id}</option>`)}</select><//>` : html`<p class="dim">사용할 수 있는 이미지 출력 모델이 없습니다.</p>` : html`<p class="dim" role="status">이미지 모델 목록을 읽고 있습니다.</p>`)}
      ${active && html`<p class="dim">버튼을 누르면 선택한 도구로만 요청합니다. 사용량이 차감되거나 비용이 발생할 수 있습니다.</p>`}
      ${(makers.length > 0 || drawing) && html`<div class="buttons"><button type="button" disabled=${locked || drawing || invalid || tooLong || !available} onClick=${generate}>${drawing ? '시안 생성 중…' : startError ? '다시 시도' : drafts.some((d) => d.status === 'done') ? '새 시안 생성' : drafts.length ? '다시 시도' : '시안 생성'}</button></div>`}
      ${startError && html`<p class="bad-text" role="alert">${startError}</p>`}
      ${invalid && html`<p class="bad-text">정확한 프롬프트를 보내려면 고급 정보의 입력을 확인하세요.</p>`}
      ${tooLong && html`<p class="bad-text">직접 생성은 전체 프롬프트가 32,000자 이하여야 합니다. 더 길면 그대로 복사해 외부에서 사용할 수 있습니다.</p>`}
      ${draftError && html`<p class="bad-text" role="alert">시안 목록: ${draftError} <button type="button" onClick=${refresh}>다시 읽기</button></p>`}
    </div>
    ${drafts.length > 0 && html`<ul class="drafts">${drafts.map((d) => html`<li key=${d.id} class=${selected?.draft?.id === d.id ? 'chosen' : undefined}>
      ${d.status === 'done' ? html`<img src=${url(d)} alt="생성 시안 미리보기" />` : html`<div class=${'blank ' + d.status} role=${d.status === 'running' ? 'status' : undefined}>${d.status === 'running' ? state.devices.some((device) => device.id === d.device_id && !device.online) ? '실행 기기와 연결이 끊겼습니다. 다시 연결되면 상태를 확인합니다.' : '생성 중입니다. 몇 분 걸릴 수 있습니다.' : d.error || (d.status === 'stopped' ? '생성을 중단했습니다.' : '이미지를 만들지 못했습니다.')}</div>`}
      <small>${LABEL[d.backend] ?? d.backend}${d.model ? ` · ${d.model}` : ''}</small>
      <div class="buttons">${d.status === 'done' && html`<button type="button" disabled=${locked || selected?.draft?.id === d.id} onClick=${() => applyDraft(d)}>${scope ? selected?.draft?.id === d.id ? '선택됨' : '이 시안 선택' : '이 시안 적용'}</button>`}
        <button type="button" class="ghost" disabled=${locked} aria-label=${d.status === 'running' ? '생성 중단' : '시안 폐기'} onClick=${() => drop(d)}><${Icon} name=${d.status === 'running' ? 'stop' : 'trash'} /></button></div></li>`)}</ul>`}
  </div>`;
}
