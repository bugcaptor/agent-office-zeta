import { api, Confirm, Dialog, Field, go, html, Icon, Link, Portrait, toast, useBusy, useData, useRef, useState } from '/lib.js';
import { NewPortraitEditor, newPortraitScope, PortraitEditor, PortraitPromptFields, toPng } from '/portrait.js';
import { AdvancedFields, BasicFields, characterForm, imageBase64 } from '/character-fields.js';

const MAX_PHOTO = 2 * 1024 * 1024;

/** 모든 프로젝트가 함께 쓰는 캐릭터 */
export function Characters({ state, id }) {
  const [busy, run] = useBusy(), list = state.characters;
  if (id === 'new') return html`<${CharacterEditor} key="new" state=${state} />`;
  if (id) return html`<${Editor} key=${id} id=${id} state=${state} />`;
  const leads = (c) => state.projects.filter((p) => p.character_id === c.id && !p.archived && !p.solo).map((p) => p.name);
  return html`<main class="page"><header class="top"><button class="ghost only-small" aria-label="프로젝트 목록" onClick=${() => go('/')}><${Icon} name="back" /></button><h1>캐릭터</h1>
      <div class="buttons"><${ImportButton} state=${state} /><button class="primary" onClick=${() => go('/characters/new')}><${Icon} name="plus" />새 캐릭터</button></div></header>
    <div class="scroll"><div class="wide stack"><p class="dim">모든 프로젝트가 함께 씁니다. 프로젝트마다 한 명이 총괄을 맡아 대화하고, 작업에는 되도록 서로 다른 얼굴이 붙습니다.</p>
      ${list.length ? html`<ul class="cast">${list.map((c) => html`<li key=${c.id}><${Link} to=${`/characters/${c.id}`}><${Portrait} who=${c} size="card" /><b>${c.name}</b><small>${c.role || '역할 없음'}</small>${leads(c).length > 0 && html`<small class="leads">${leads(c).join(', ')} 총괄</small>`}<//></li>`)}</ul>
        <div class="buttons"><button disabled=${busy} onClick=${() => run(() => exportCharacters(list, true))}>모두 내보내기</button></div>`
      : html`<div class="empty"><${Portrait} size="large" /><p>아직 캐릭터가 없습니다. 새로 만들거나 기존 Agent Office에서 내보낸 캐릭터 파일(.aoc.json)이나 묶음 zip을 가져오세요.</p></div>`}</div></div></main>`;
}

const back = () => html`<button class="ghost" aria-label="모든 캐릭터" onClick=${() => go('/characters')}><${Icon} name="back" /></button>`;
function Editor({ id, state }) {
  const { data, error, reload, refresh } = useData(`/characters/${id}`, (e) => e.type === 'project' && e.id === id);
  if (!data) return html`<main class="page"><header class="top">${back()}<h1>캐릭터</h1></header><div class="empty"><p>${error ?? '불러오는 중'}</p></div></main>`;
  return html`<${CharacterEditor} state=${state} data=${data} reload=${reload} refresh=${refresh} />`;
}

function CharacterEditor({ data, state, reload, refresh }) {
  const [edits, setEdits] = useState({}), [busy, run] = useBusy(), [selected, onSelect] = useState(null);
  const c = data?.character, id = c?.id, creating = !c;
  const [scope] = useState(() => creating ? newPortraitScope() : null);
  const set = (o) => setEdits((x) => ({ ...x, ...(typeof o === 'function' ? o(x) : o) }));
  const parsed = characterForm(data, edits), { form, body, errors } = parsed;
  const dirty = Object.keys(edits).length > 0, invalid = !form.name.trim() || Object.keys(errors).length > 0;
  const save = async (e) => {
    e.preventDefault();
    if (busy || invalid || (!creating && !dirty)) return;
    if (creating) return run(async () => {
      const photo = selected?.blob ? { avatarPngBase64: await imageBase64(selected.blob) } : selected?.draft ? { draft: selected.draft } : {};
      const { id: newId } = await api('POST', '/characters', { ...body, ...photo });
      go(`/characters/${newId}`);
    }, '캐릭터를 만들었습니다');
    if (await run(async () => { await api('PATCH', `/characters/${id}`, body); await reload(); }, '캐릭터를 저장했습니다')) setEdits({});
  };
  const leads = creating ? [] : state.projects.filter((p) => p.character_id === id && !p.solo);
  return html`<main class="page"><header class="top character-top">${back()}<h1>${creating ? '새 캐릭터' : c.name}</h1>
    ${!creating && html`<div class="buttons"><button disabled=${busy} onClick=${() => run(() => openChat({ character_id: id }))}>대화하기</button></div>`}</header>
    <div class="scroll"><form class="wide stack settings character-form" onSubmit=${save}>
      <div class="character-columns">
        <div class="stack character-info">
          <fieldset disabled=${busy}><legend>캐릭터 정보</legend><${BasicFields} form=${form} errors=${errors} set=${set} />
            ${leads.length > 0 && html`<p class="dim">총괄을 맡은 프로젝트: ${leads.map((p, i) => html`${i ? ', ' : ''}<${Link} to=${`/p/${p.id}`}>${p.name}<//>`)}</p>`}
            <${AdvancedFields} data=${data} parsed=${parsed} edits=${edits} set=${set} busy=${busy} />
          </fieldset>
          <fieldset disabled=${busy}><legend>이미지 프롬프트</legend><${PortraitPromptFields} form=${form} changeExtra=${(value) => set({ portrait_extra: value })} /></fieldset>
        </div>
        <fieldset class="character-photos"><legend>프로필 사진</legend>
          ${creating ? html`<${NewPortraitEditor} scope=${scope} state=${state} form=${form} selected=${selected} onSelect=${onSelect} disabled=${busy} invalid=${!!(errors.colors || errors.archetype)} />`
            : html`<${PortraitEditor} character=${c} drafts=${data.drafts} state=${state} form=${form} refresh=${refresh} disabled=${busy} invalid=${!!(errors.colors || errors.archetype)} />`}
        </fieldset>
      </div>
      ${!creating && html`<div class="character-file stack">
        <fieldset><legend>캐릭터 파일</legend><p class="dim">기존 Agent Office가 읽는 파일로 내보냅니다. 고급 정보와 확장 필드도 포함합니다.</p>
          <div class="buttons"><button type="button" disabled=${busy || dirty} onClick=${() => run(() => exportCharacters([c], false))}>내보내기</button></div></fieldset>
        <fieldset><legend>캐릭터 지우기</legend><p class="dim">사진과 보관한 값도 지웁니다. 이 얼굴을 쓰던 프로젝트와 작업은 기본 이미지로 돌아갑니다. 나눈 대화는 남습니다.</p>
          <div class="buttons"><${Confirm} type="button" disabled=${busy} label="지우기" again="정말 지우기" onConfirm=${async () => { if (await run(() => api('DELETE', `/characters/${id}`), '캐릭터를 지웠습니다')) go('/characters'); }} /></div></fieldset>
      </div>`}
      ${(creating || dirty) && html`<div class="savebar"><span>${Object.keys(errors).length ? '캐릭터 정보의 입력을 확인하세요' : !form.name.trim() ? '캐릭터 이름을 입력하세요' : creating ? '작성한 정보와 선택한 사진을 저장합니다' : '저장하지 않은 변경이 있습니다'}</span>
        ${!creating && html`<button type="button" disabled=${busy} class="quiet" onClick=${() => setEdits({})}>되돌리기</button>`}
        <button class="primary" disabled=${busy || invalid}>${creating ? '만들기' : '저장'}</button></div>`}
    </form></div></main>`;
}

const openChat = async (body) => go(`/p/${(await api('POST', '/chats', body)).id}`);
/** 프로젝트 없는 대화의 상대를 고른다. 이미 나누던 대화가 있으면 이어 간다. */
export function ChatStart({ state, onDone }) {
  const self = state.devices.find((d) => d.self), ready = self.backends.filter((b) => b.ready), [backend, setBackend] = useState(ready[0]?.id ?? 'claude'), [busy, run] = useBusy();
  if (!state.characters.length) return html`<div class="stack"><p>아직 캐릭터가 없습니다. 먼저 캐릭터를 만들거나 가져오세요.</p><div class="buttons"><button class="primary" onClick=${() => { onDone(); go('/characters'); }}>캐릭터 화면으로</button></div></div>`;
  const has = (c) => state.projects.some((p) => p.solo && p.character_id === c.id);
  return html`<div class="stack"><p class="dim">캐릭터마다 대화 하나가 계속 이어집니다.</p>
    <div class="picks">${state.characters.map((c) => html`<button key=${c.id} disabled=${busy} onClick=${() => run(async () => { await openChat({ character_id: c.id, backend }); onDone(); })}><${Portrait} who=${c} size="card" /><span>${c.name}</span>${has(c) && html`<small>이어 가기</small>`}</button>`)}</div>
    <${Field} label="새 대화를 맡을 AI" hint="대화 설정에서 바꿀 수 있습니다."><select value=${backend} onChange=${(e) => setBackend(e.target.value)}>${self.backends.map((b) => html`<option value=${b.id} disabled=${!b.ready}>${b.label}${b.ready ? '' : ' (쓸 수 없음)'}</option>`)}</select><//></div>`;
}

/** 프로젝트 옆 패널: 총괄을 고른다. */
export function LeadTab({ project, state }) {
  const [busy, run] = useBusy(), now = state.characters.find((c) => c.id === project.character_id);
  const pick = (cid) => cid !== project.character_id && run(() => api('PATCH', `/projects/${project.id}`, { character_id: cid }), cid ? '총괄을 바꿨습니다' : '총괄을 비웠습니다');
  return html`<div class="pad stack settings">
    <div class="lead"><${Portrait} who=${now} size="large" /><div class="stack"><div><h2>${now?.name ?? '총괄 없음'}</h2><p class="dim">${now ? now.role || '역할 없음' : '기본 이미지를 씁니다'}</p></div>
      ${now && html`<div class="buttons"><button onClick=${() => go(`/characters/${now.id}`)}>캐릭터 고치기</button></div>`}</div></div>
    <fieldset><legend>총괄 고르기</legend><p class="dim">이 프로젝트의 대화가 쓰는 얼굴입니다. 다른 프로젝트의 총괄도 고를 수 있습니다. 작업에는 총괄과 다른 얼굴이 붙습니다.</p>
      ${state.characters.length > 0 && html`<div class="picks" role="group" aria-label="총괄">${[...state.characters, null].map((c) => html`<button key=${c?.id ?? ''} disabled=${busy} aria-pressed=${(c?.id ?? null) === project.character_id} onClick=${() => pick(c?.id ?? null)}><${Portrait} who=${c} size="card" /><span>${c?.name ?? '없음'}</span></button>`)}</div>`}
      <p class="dim">${state.characters.length ? '' : '아직 캐릭터가 없습니다. '}<${Link} to="/characters">캐릭터 화면<//>에서 만들거나 가져옵니다.</p></fieldset></div>`;
}

/** 캐릭터 파일이나 묶음 zip을 읽는다. 같은 이름이 있으면 덮어쓸지 고르게 한다. */
function ImportButton({ state }) {
  const input = useRef(null), [list, setList] = useState(null), [busy, run] = useBusy();
  const key = (s) => s.normalize('NFC').trim().toLowerCase();
  const read = (files) => run(async () => {
    const all = [];
    for (const f of files) all.push(...await api('POST', `/character-files/read?name=${encodeURIComponent(f.name)}`, f));
    setList(all.map((x) => { const twin = x.bundle && state.characters.find((c) => key(c.name) === key(x.bundle.profile.name)); return { ...x, twin, to: x.bundle && !twin ? 'new' : '' }; }));
  });
  return html`<button type="button" disabled=${busy} onClick=${() => input.current.click()}>가져오기</button>
    <input ref=${input} type="file" multiple hidden accept=".json,.zip,application/json,application/zip" onChange=${(e) => { const files = [...e.target.files]; e.target.value = ''; if (files.length) read(files); }} />
    ${list && html`<${ImportDialog} list=${list} setList=${setList} onClose=${() => setList(null)} />`}`;
}

function ImportDialog({ list, setList, onClose }) {
  const [busy, run] = useBusy(), chosen = list.filter((x) => x.to);
  const start = async () => {
    const rest = [...chosen];
    const ok = await run(async () => {
      while (rest.length) {
        await api('POST', `/character-files/import${rest[0].to === 'new' ? '' : `?over=${rest[0].to}`}`, rest[0].bundle);
        rest.shift();
      }
    }, `캐릭터 ${chosen.length}명을 가져왔습니다`);
    // 중간에 멈추면 아직 들이지 못한 것만 남긴다.
    if (ok) onClose(); else setList(list.filter((x) => !chosen.includes(x) || rest.includes(x)));
  };
  return html`<${Dialog} title="캐릭터 가져오기" onClose=${onClose}>
    <ul class="imports">${list.map((x) => html`<li key=${x.file}>${x.bundle ? html`<img class="portrait" src=${x.bundle.portraitPngBase64 ? `data:image/png;base64,${x.bundle.portraitPngBase64}` : '/default-avatar.jpg'} alt="" />
        <div><b>${x.bundle.profile.name}</b><small>${x.twin ? '같은 이름이 이미 있습니다' : x.bundle.profile.role || '역할 없음'}</small></div>
        <select aria-label=${`${x.bundle.profile.name} 가져오는 방법`} value=${x.to} onChange=${(e) => setList(list.map((y) => (y === x ? { ...x, to: e.target.value } : y)))}>
          <option value="new">새로 추가</option>${x.twin && html`<option value=${x.twin.id}>있는 것을 바꾸기</option>`}<option value="">가져오지 않음</option></select>`
      : html`<div><b>${x.file}</b><small class="bad-text">${x.error}</small></div>`}</li>`)}</ul>
    ${chosen.some((x) => x.to !== 'new') && html`<p class="dim">바꾸면 캐릭터 정보와 사진이 가져온 파일의 값으로 바뀝니다. 총괄과 작업 배정은 그대로입니다.</p>`}
    <div class="buttons"><button type="button" class="primary" disabled=${!chosen.length || busy} onClick=${start}>${chosen.length ? `${chosen.length}명 가져오기` : '가져올 캐릭터를 고르세요'}</button></div><//>`;
}

/** 파일로 내려받는다. 포맷이 받지 않는 사진은 PNG로 바꿔 넣는다. */
async function exportCharacters(characters, bundle) {
  const items = [];
  for (const { id, avatar } of characters) {
    const photo = avatar && await (await fetch(`/api/characters/${id}/avatar`)).blob();
    items.push({ id, ...(photo && (photo.type !== 'image/png' || photo.size > MAX_PHOTO) ? { portrait: await imageBase64(await toPng(photo)) } : {}) });
  }
  const r = await fetch('/api/character-files/export', { method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: JSON.stringify({ items, bundle }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? '내보내지 못했습니다');
  const a = document.createElement('a'), url = URL.createObjectURL(await r.blob());
  a.href = url; a.download = decodeURIComponent(/filename\*=UTF-8''(.+)$/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? 'character.aoc.json');
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  toast(`${a.download} 파일로 내보냈습니다`);
}
