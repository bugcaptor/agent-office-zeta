import { useMemo } from 'preact/hooks';
import { Marked } from 'marked';
import { api, html, Icon, toast, useEffect, useLayoutEffect, useRef, useState } from '/lib.js';
import { artifactRef, FileIcon, formatSize, MediaPreview, sharedSource } from '/media.js';
import { mediaSource } from '/media-source.js';

/** 한 메시지에 붙일 수 있는 수와 한꺼번에 올리는 수 */
const MAX_FILES = 50, LANES = 3;

// ── 프로젝트마다 따로 두는 첨부. 화면을 옮겨도 올리기는 이어지고, 다른 프로젝트의 입력창에 섞이지 않는다.
// 이름이 같아도 id로 가려 서로 덮지 않는다.
const rooms = new Map(), active = new Map(), watchers = new Set();
let serial = 0;
const storage = (pid) => `attachments:${pid}`;
const pending = (x) => x.state === 'queued' || x.state === 'uploading';
const warn = (e) => e.preventDefault();

/** 서버의 답이나 저장해 둔 값에서 이 프로젝트의 시안만 받아들인다. */
function accepted(pid, a) {
  const ref = typeof a?.url === 'string' ? artifactRef(a.url, pid) : null;
  return ref && ref.artifact === a.key ? { key: a.key, name: ref.name, mime: String(a.mime ?? ''), size: Number(a.size) || 0, url: ref.url, expiresAt: a.expiresAt ?? null } : null;
}
const done = (artifact) => ({ id: ++serial, name: artifact.name, size: artifact.size, state: 'done', artifact });

export function attachments(pid) {
  if (!rooms.has(pid)) {
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem(storage(pid)) ?? '[]').map((a) => accepted(pid, a)).filter((a) => a && (a.expiresAt === null || a.expiresAt > Date.now())); } catch { /* 읽을 수 없으면 빈 채로 시작한다 */ }
    rooms.set(pid, saved.map(done));
  }
  return rooms.get(pid);
}
function update(pid, items) {
  rooms.set(pid, items);
  const kept = items.filter((x) => x.state === 'done').map((x) => x.artifact);
  try { kept.length ? localStorage.setItem(storage(pid), JSON.stringify(kept)) : localStorage.removeItem(storage(pid)); } catch { /* 저장 공간이 없어도 보낼 수는 있다 */ }
  // 올리는 중에 창을 닫거나 새로 고치면 파일을 잃으므로 브라우저가 한 번 묻게 한다.
  if ([...rooms.values()].some((list) => list.some(pending))) addEventListener('beforeunload', warn); else removeEventListener('beforeunload', warn);
  for (const f of watchers) f(pid);
}
const patch = (pid, id, change) => update(pid, attachments(pid).map((x) => (x.id === id ? { ...x, ...change } : x)));

export function useAttachments(pid) {
  const [, tick] = useState(0);
  useLayoutEffect(() => {
    const f = (changed) => { if (changed === pid) tick((n) => n + 1); };
    watchers.add(f);
    return () => { watchers.delete(f); };
  }, [pid]);
  return attachments(pid);
}

/** 서버가 큰 파일을 받기 전에 끊으면 브라우저는 까닭을 알려 주지 않는다. */
async function reason(file) {
  const max = await api('GET', '/artifacts/settings').then((s) => s.fileMaxBytes, () => null);
  return max && file.size > max ? `파일당 ${formatSize(max, 1000)}까지 올릴 수 있습니다` : '연결이 끊겨 올리지 못했습니다';
}
function start(pid, { id, file }) {
  const xhr = new XMLHttpRequest(); // fetch는 올린 양을 알려 주지 않는다
  const settle = (change) => { if (active.get(id) !== xhr) return; active.delete(id); patch(pid, id, change); pump(); };
  const fail = (error) => settle({ state: 'failed', error });
  active.set(id, xhr);
  patch(pid, id, { state: 'uploading', progress: 0, error: '' });
  let shown = 0;
  xhr.upload.onprogress = (e) => {
    const progress = e.lengthComputable && e.total ? Math.floor(e.loaded / e.total * 100) : shown;
    if (progress !== shown && active.get(id) === xhr) patch(pid, id, { progress: shown = progress });
  };
  xhr.onload = () => {
    let body = null;
    try { body = JSON.parse(xhr.responseText); } catch { /* 아래에서 알린다 */ }
    if (xhr.status < 200 || xhr.status > 299) return fail(typeof body?.error === 'string' ? body.error : `올리지 못했습니다 (${xhr.status})`);
    const artifact = accepted(pid, body);
    if (artifact) settle({ state: 'done', artifact, name: artifact.name, size: artifact.size, file: undefined }); else fail('서버의 답을 확인할 수 없습니다');
  };
  xhr.onerror = async () => fail(await reason(file));
  xhr.open('POST', `/api/projects/${pid}/artifacts?name=${encodeURIComponent(file.name.replace(/\p{Surrogate}/gu, '_'))}`);
  xhr.setRequestHeader('x-aoz', '1');
  xhr.send(file);
}
function pump() {
  for (const [pid, items] of [...rooms]) for (const x of items) {
    if (active.size >= LANES) return;
    if (x.state === 'queued') start(pid, x);
  }
}

export function addFiles(pid, files) {
  const now = attachments(pid), room = Math.max(0, MAX_FILES - now.length);
  if (files.length > room) toast(`한 번에 ${MAX_FILES}개까지 첨부할 수 있습니다`, true);
  if (!files.length || !room) return;
  update(pid, [...now, ...files.slice(0, room).map((file) => ({ id: ++serial, name: file.name, size: file.size, file, progress: 0, ...(file.size ? { state: 'queued' } : { state: 'failed', error: '빈 파일은 올릴 수 없습니다', empty: true }) }))]);
  pump();
}
/** 이미 올라가 있는 시안을 다시 붙인다. */
export function attachArtifact(pid, a) {
  const now = attachments(pid), artifact = accepted(pid, a);
  if (!artifact) return toast('첨부할 수 없는 파일입니다', true);
  if (now.some((x) => x.artifact?.key === artifact.key)) return;
  if (now.length >= MAX_FILES) return toast(`한 번에 ${MAX_FILES}개까지 첨부할 수 있습니다`, true);
  update(pid, [...now, done(artifact)]);
  toast('메시지 입력창에 첨부했습니다');
}
export function detach(pid, ids) {
  for (const id of ids) { const xhr = active.get(id); active.delete(id); xhr?.abort(); }
  update(pid, attachments(pid).filter((x) => !ids.includes(x.id)));
  pump();
}
const retry = (pid, id) => { patch(pid, id, { state: 'queued', progress: 0, error: '' }); pump(); };

// ── 메시지

/** 지금 보내면 빠지는 파일이 있는 까닭. 보내도 되면 빈 글 */
export const holdReason = (items) => (items.some(pending) ? '파일을 모두 올린 뒤 보낼 수 있습니다' : items.some((x) => x.state === 'failed') ? '올리지 못한 파일을 다시 올리거나 빼야 보낼 수 있습니다' : '');
/** artifact list가 주는 마크다운과 같은 모양. 주소 안의 32자리가 시안의 id라 어느 기기의 세션에서나 artifact get으로 가져온다. */
const linkOf = (a) => `${a.mime.startsWith('image/') ? '!' : ''}[${a.name.replace(/[[\]\\]/g, '_')}](<${a.url}>)`;
export const withFiles = (text, items) => [text.trimEnd(), items.map((x) => linkOf(x.artifact)).join('\n')].filter(Boolean).join('\n\n');

const LINE = /^!?\[([^\]\n]*)\]\(<(\/api\/[^<>\s]+)>\)$/;
/** 메시지 끝에 붙은 첨부를 본문에서 떼어 낸다. 사람이 쓴 본문은 첨부가 있어도 쓴 그대로 보인다. */
export function splitFiles(body, pid) {
  const lines = body.split('\n'), files = [];
  while (lines.length) {
    const m = LINE.exec(lines.at(-1)), source = m && sharedSource(m[2], pid);
    if (!source?.artifact) break;
    files.unshift({ ...source, label: m[1] || source.name });
    lines.pop();
  }
  return { text: files.length ? lines.join('\n').trimEnd() : body, files };
}

const marked = new Marked({ gfm: true });
/** 답과 보고가 링크한 일반 파일. 미디어는 본문에서 바로 보이므로 뺀다. */
function linked(text, pid) {
  const files = new Map();
  if (text?.includes('/artifacts/')) marked.walkTokens(marked.lexer(text), (t) => {
    if ((t.type !== 'link' && t.type !== 'image') || mediaSource(t.href, pid, false)) return;
    const file = artifactRef(t.href, pid);
    if (file) files.set(file.artifact, { ...file, label: file.name });
  });
  return [...files.values()];
}
export const FileList = ({ files }) => files.length > 0 && html`<ul class="shared-files" aria-label="파일">${files.map((item) => html`<li key=${item.artifact}><${MediaPreview} item=${item} /></li>`)}</ul>`;
export function LinkedFiles({ text, pid }) {
  const files = useMemo(() => linked(text, pid), [text, pid]);
  return html`<${FileList} files=${files} />`;
}

// ── 화면

const note = (x) => (x.state === 'queued' ? '올리기를 기다리는 중' : x.state === 'uploading' ? (x.progress >= 100 ? '저장하는 중' : `올리는 중 ${x.progress}%`) : x.state === 'failed' ? x.error : '첨부됨');
export function Attachments({ pid, items, locked, onEmpty }) {
  if (!items.length) return null;
  const moving = items.filter(pending).length, failed = items.filter((x) => x.state === 'failed').length;
  const drop = (e, id) => {
    const row = e.currentTarget.closest('li'), next = row.nextElementSibling ?? row.previousElementSibling;
    if (next) next.querySelector('.attachment-remove').focus(); else onEmpty();
    detach(pid, [id]);
  };
  return html`<section class="attachments" aria-label="첨부 파일">
    <small role="status">${[`첨부 ${items.length}개`, moving && `올리는 중 ${moving}개`, failed && `실패 ${failed}개`].filter(Boolean).join(' · ')}</small>
    <ul>${items.map((x) => html`<li key=${x.id} data-state=${x.state}><${FileIcon} />
      <div><span class="attachment-name" title=${x.name}>${x.name}</span><small class=${x.state === 'failed' ? 'bad-text' : undefined}>${formatSize(x.size, 1000)} · ${note(x)}</small>
        ${x.state === 'uploading' && html`<progress max="100" value=${x.progress} aria-label=${`${x.name} 올리기`} />`}</div>
      ${x.state === 'failed' && !x.empty && html`<button type="button" class="small" aria-label=${`${x.name} 다시 시도`} onClick=${() => retry(pid, x.id)}>다시 시도</button>`}
      <button type="button" class="ghost attachment-remove" title=${x.state === 'done' ? '메시지에서만 뺍니다. 올린 파일은 시안 목록에 남습니다' : undefined} aria-label=${`${x.name} 첨부 빼기`} disabled=${locked} onClick=${(e) => drop(e, x.id)}><${Icon} name="close" /></button></li>`)}</ul></section>`;
}

export function AttachButton({ pid }) {
  const picker = useRef(null);
  return html`<button type="button" class="ghost" title="파일 첨부 (여러 개를 고르거나 대화에 끌어다 놓을 수 있습니다)" aria-label="파일 첨부" onClick=${() => picker.current.click()}><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7" /></svg></button>
    <input type="file" hidden multiple ref=${picker} onChange=${(e) => { const files = [...e.currentTarget.files]; e.currentTarget.value = ''; addFiles(pid, files); }} />`;
}

function dropped(data) {
  const entries = [...data.items].filter((i) => i.kind === 'file'), files = [];
  let folder = false;
  for (const i of entries) {
    if (i.webkitGetAsEntry?.()?.isDirectory) { folder = true; continue; }
    const file = i.getAsFile();
    if (file) files.push(file);
  }
  if (folder) toast('폴더는 첨부할 수 없습니다. 안의 파일을 골라 주세요', true);
  return files;
}
/** area 위로 끌어온 파일을 받는다. 다른 곳에 놓아도 브라우저가 그 파일을 열며 화면을 떠나지 않게 막는다. */
export function useFileDrop(area, onFiles) {
  const [over, setOver] = useState(false), take = useRef(onFiles);
  take.current = onFiles;
  useEffect(() => {
    let inner = false; // 화면 안의 그림을 끄는 것도 파일로 보인다
    const within = (e) => area.current?.contains(e.target) && !e.target.closest?.('dialog');
    const ours = (e) => !inner && !!e.dataTransfer?.types.includes('Files');
    const on = {
      dragstart: () => { inner = true; },
      dragend: () => { inner = false; },
      pointermove: () => { inner = false; }, // 끌던 그림이 사라지면 dragend가 오지 않는다. 끄는 동안에는 이 이벤트가 없다.
      dragover: (e) => {
        if (!ours(e)) return;
        const here = within(e);
        e.preventDefault();
        e.dataTransfer.dropEffect = here ? 'copy' : 'none';
        setOver(!!here);
      },
      dragleave: (e) => { if (!e.relatedTarget) setOver(false); },
      drop: (e) => {
        setOver(false);
        if (!ours(e)) return;
        e.preventDefault();
        if (within(e)) take.current(dropped(e.dataTransfer));
      },
    };
    for (const [type, f] of Object.entries(on)) addEventListener(type, f);
    return () => { for (const [type, f] of Object.entries(on)) removeEventListener(type, f); };
  }, []);
  return over;
}
