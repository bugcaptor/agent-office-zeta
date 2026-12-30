import { Field, html, toast } from '/lib.js';

const LEGACY = [
  ['seed', '시드'], ['archetype', '종족 / 캐릭터 유형'], ['colors', '색상 팔레트'],
  ['appearance', '레거시 외모 힌트'], ['personalityPrompt', '성격 프롬프트'],
  ['keyboardSound', '키보드 소리'], ['note', '메모'],
  ['spriteRequest', '스프라이트 프롬프트'], ['minimiRequest', '미니미 프롬프트'],
];
const CORE_LIMITS = { name: 100, role: 100, look: 2000 };
const profileKeys = new Set(['name', 'role', 'portraitRequest', ...LEGACY.map(([key]) => key)]);
const extensionKeys = new Set(['kind', 'schemaVersion', 'profile', 'portraitPngBase64', 'spritePngBase64', 'minimiPngBase64']);
const EXTRA_KEY = 'aozPortraitExtra';
const own = (o, key) => Object.hasOwn(o, key);
const pretty = (value) => JSON.stringify(value, null, 2);
const structured = (key, value) => key === 'colors' || (value !== undefined && typeof value !== 'string');
const initialText = (key, value) => value === undefined ? '' : structured(key, value) ? pretty(value) : value;

function readObject(text, reserved) {
  const value = JSON.parse(text || '{}');
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON 객체({ ... })를 입력하세요.');
  const key = Object.keys(value).find((k) => reserved.has(k));
  if (key !== undefined) throw new Error(`${key}은(는) 이 영역에서 바꿀 수 없습니다.`);
  return value;
}

export function characterForm(data, edits) {
  const profile = data?.profile ?? {}, extensions = data?.extensions ?? {};
  const form = Object.fromEntries(['name', 'role', 'look', 'portrait_extra'].map((key) => [key, edits[key] ?? (key === 'portrait_extra' ? data?.portrait_extra : data?.character[key]) ?? '']));
  const body = Object.fromEntries(Object.keys(form).filter((key) => own(edits, key)).map((key) => [key, form[key]]));
  const errors = {};
  for (const [key, limit] of Object.entries(CORE_LIMITS)) {
    if (own(edits, key) && form[key] !== data?.character[key] && [...form[key].trim()].length > limit) errors[key] = `${limit.toLocaleString('ko-KR')}자 이하로 입력하세요.`;
  }
  const profileText = Object.fromEntries(LEGACY.map(([key]) => [key, edits.profile?.[key] ?? initialText(key, profile[key])]));
  const profileJson = edits.profileJson ?? pretty(Object.fromEntries(Object.entries(profile).filter(([key]) => !profileKeys.has(key))));
  const extensionsJson = edits.extensionsJson ?? pretty(extensions);
  form.profile = { ...profile };
  if (own(edits, 'profileJson')) {
    try {
      form.profile = { ...Object.fromEntries(Object.entries(profile).filter(([key]) => profileKeys.has(key))), ...readObject(profileJson, profileKeys) };
    } catch (e) { errors.profileJson = e instanceof SyntaxError ? 'JSON 형식을 확인하세요.' : e.message; }
  }
  for (const [key, text] of Object.entries(edits.profile ?? {})) {
    if (structured(key, profile[key])) {
      try { if (text.trim()) form.profile[key] = JSON.parse(text); else delete form.profile[key]; }
      catch { errors[key] = 'JSON 형식을 확인하세요.'; }
    } else form.profile[key] = text;
  }
  if ((own(edits, 'profileJson') || own(edits, 'profile')) && !errors.profileJson) body.profile = form.profile;
  if (own(edits, 'extensionsJson')) {
    try {
      body.extensions = readObject(extensionsJson, extensionKeys);
      if (typeof body.extensions[EXTRA_KEY] === 'string') errors.extensionsJson = '추가 이미지 프롬프트는 별도 입력란에서 수정하세요.';
    } catch (e) { errors.extensionsJson = e instanceof SyntaxError ? 'JSON 형식을 확인하세요.' : e.message; }
  }
  if (form.portrait_extra && own(body.extensions ?? extensions, EXTRA_KEY)) errors.extensionsJson = `${EXTRA_KEY} 확장값과 추가 이미지 프롬프트를 함께 쓸 수 없습니다.`;
  if (own(edits, 'assets')) body.assets = edits.assets;
  return { form, body, errors, profileText, profileJson, extensionsJson };
}

export function BasicFields({ form, errors, set }) {
  const bind = (key) => ({ value: form[key], 'aria-invalid': errors[key] ? 'true' : undefined, onInput: (e) => set({ [key]: e.target.value }) });
  const error = (key) => errors[key] && html`<small class="bad-text" role="alert">${errors[key]}</small>`;
  return html`<div class="two character-basic"><${Field} label="이름"><input required ...${bind('name')} />${error('name')}<//>
      <${Field} label="역할"><input ...${bind('role')} placeholder="예: 게임 프로그래머" />${error('role')}<//></div>
    <${Field} label="외모" hint="기본 초상화 프롬프트에 반영됩니다."><textarea rows="3" ...${bind('look')} placeholder="예: 짧은 청록색 머리, 둥근 안경" />${error('look')}<//>`;
}

export function AdvancedFields({ data, parsed, edits, set, busy }) {
  const { errors, profileText, profileJson, extensionsJson } = parsed;
  const jsonField = (label, key, value, hint) => html`<${Field} label=${label} hint=${hint}>
    <textarea class="character-json" rows="4" value=${value} aria-invalid=${errors[key] ? 'true' : undefined} onInput=${(e) => set({ [key]: e.target.value })} spellcheck="false" />
    ${errors[key] && html`<small class="bad-text" role="alert">${errors[key]}</small>`}<//>`;
  return html`<details class="character-advanced"><summary>고급 정보 · Agent Office 호환</summary><div class="stack">
    <p class="dim">성격, 메모, 키보드 소리, 스프라이트와 미니미 설정은 호환 파일에 보존되지만 AOZ 대화나 작업에는 적용하지 않습니다.</p>
    <div class="character-legacy">${LEGACY.map(([key, label]) => {
      const json = structured(key, data?.profile?.[key]);
      const attr = { value: profileText[key], onInput: (e) => set({ profile: { ...edits.profile, [key]: e.target.value } }), 'aria-invalid': errors[key] ? 'true' : undefined };
      return html`<${Field} key=${key} label=${label} hint=${key === 'colors' ? '예: {"hair":"#3366aa"} · 기존 형식은 JSON으로 수정합니다.' : json ? '기존 자료의 형식을 유지하려면 JSON으로 수정하세요.' : key === 'appearance' ? '이전 파일과의 호환용입니다. 초상화를 바꾸려면 위의 외모를 수정하세요.' : undefined}>
        ${json || ['appearance', 'note', 'personalityPrompt', 'spriteRequest', 'minimiRequest'].includes(key) ? html`<textarea rows="3" class=${json ? 'character-json' : undefined} ...${attr} />` : html`<input ...${attr} />`}
        ${errors[key] && html`<small class="bad-text" role="alert">${errors[key]}</small>`}<//>`;
    })}</div>
    <div class="character-legacy">${[['sprite', '스프라이트'], ['minimi', '미니미']].map(([key, label]) => html`<${LegacyImage} key=${key} label=${label} field=${key} data=${data} edits=${edits} set=${set} busy=${busy} />`)}</div>
    ${jsonField('기타 프로필 필드 (JSON)', 'profileJson', profileJson, '파일 profile 안의 기타 필드입니다. 입력하지 않은 값은 가져온 그대로 유지됩니다.')}
    ${jsonField('파일 확장 필드 (JSON)', 'extensionsJson', extensionsJson, '파일 최상위의 기타 필드입니다. 내보낼 때 포함됩니다.')}
  </div></details>`;
}

function LegacyImage({ label, field, data, edits, set, busy }) {
  const changed = own(edits.assets ?? {}, field);
  const value = edits.assets?.[field];
  const present = changed ? !!value : !!data?.assets?.[field];
  const src = `data:image/png;base64,${changed ? value : data?.assets?.[field]}`;
  const update = (val) => set((prev) => ({ assets: { ...prev.assets, [field]: val } }));
  const choose = async (e) => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    if (file.size > 1024 * 1024) { toast('호환 이미지는 1MB 이하 PNG만 쓸 수 있습니다.', true); return; }
    try {
      const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
      if (![137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)) throw new Error();
      const image = await createImageBitmap(file); image.close();
      update(await imageBase64(file));
    } catch { toast('읽을 수 없는 PNG입니다.', true); }
  };
  return html`<div class="stack legacy-image">${present && html`<img src=${src} alt=${`${label} 미리보기`} />`}
    <${Field} label=${label} hint="PNG · 최대 1MB"><input type="file" accept="image/png,.png" disabled=${busy} onChange=${choose} /><//>
    ${present && html`<div class="buttons"><button type="button" class="quiet" disabled=${busy} onClick=${() => update(null)}>${label} 빼기</button></div>`}</div>`;
}

export const imageBase64 = (blob) => new Promise((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1));
  r.onerror = () => no(new Error('사진을 읽을 수 없습니다.'));
  r.readAsDataURL(blob);
});
