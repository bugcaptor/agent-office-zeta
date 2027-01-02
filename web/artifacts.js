import { api, duration, html, useData, useEffect, useLayoutEffect, useNow, useRef, useState } from '/lib.js';
import { attachArtifact, useAttachments } from '/file-upload.js';
import { artifactRef, DownloadLink, formatSize, isMedia, MediaPreview, MediaScope, OpenButton, sharedSource, useFailure } from '/media.js';

const DAY = 86_400_000, MAX_COMPARE = 4, ZOOM = 8;
const dateOf = (ms) => new Date(ms).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' });
export const artifactSize = (n) => formatSize(n, 1000);

/** 같은 시안이 목록, 비교, 상세 보기에 함께 보일 수 있으므로 한곳에서 바꾸면 모두 다시 읽는다. */
const readers = new Set();
function useArtifacts(pid) {
  const all = useData(`/projects/${pid}/artifacts`, (e) => (e.type === 'project' && e.id === pid) || (e.type === 'task' && e.projectId === pid), 400);
  const now = useNow(60_000);
  useEffect(() => { readers.add(all.reload); return () => { readers.delete(all.reload); }; }, [all.reload]);
  return { ...all, data: all.data?.filter((a) => a.expiresAt === null || a.expiresAt > now).sort((a, b) => b.createdAt - a.createdAt) };
}

function Expiry({ a }) {
  const left = a.expiresAt - useNow(60_000);
  return html`<small class="artifact-expiry">${a.pinned || a.expiresAt === null ? html`<b>고정 보관</b> · 만료 없음` : left <= 0 ? '보관 기간 끝남'
    : html`<span>${dateOf(a.expiresAt)} 만료</span> <span>(${left < DAY ? duration(left) : `${Math.floor(left / DAY)}일`} 남음)</span>`}</small>`;
}

/** 모달이 알림을 가리므로 실패는 버튼 옆에 적는다. */
function Pin({ pid, a }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const set = async (pinned) => {
    let failed = '';
    setBusy(true); setError('');
    try { await api('PATCH', `/projects/${pid}/artifacts/${a.key}`, { pinned }); } catch (e) { failed = e.message; }
    await Promise.all([...readers].map((reload) => reload()));
    setBusy(false); setError(failed);
  };
  return html`<button type="button" aria-disabled=${busy} title=${a.pinned ? '해제한 때부터 보존 기간을 다시 셉니다' : '만료일이 지나도 지우지 않습니다'} aria-description=${a.name}
    onClick=${() => { if (!busy) set(!a.pinned); }}>${a.pinned ? '고정 해제' : '고정 보관'}</button>${error && html`<small class="bad-text" role="alert">${error}</small>`}`;
}

/** 대화와 작업 보고의 상세 보기에 붙는 보관 정보 */
export function ArtifactDetail({ pid, artifact }) {
  const { data, error } = useArtifacts(pid), a = data?.find((x) => x.key === artifact);
  if (!a) return error ? html`<small class="bad-text">${error}</small>` : null;
  return html`<div class="media-info artifact-detail"><${Expiry} a=${a} /><span class="buttons"><${Pin} pid=${pid} a=${a} /></span></div>`;
}

export function ArtifactsTab({ pid }) {
  const { data, error } = useArtifacts(pid), [picked, pick] = useState([]), [comparing, compare] = useState(false), opener = useRef(null);
  const [only, show] = useState('all'), attached = new Set(useAttachments(pid).map((x) => x.artifact?.key));
  if (!data) return html`<p class=${'pad ' + (error ? 'bad-text' : 'dim')}>${error ?? '불러오는 중'}</p>`;
  const chosen = picked.map((key) => data.find((a) => a.key === key)).filter(Boolean), full = chosen.length >= MAX_COMPARE;
  const toggle = (key) => pick(chosen.some((a) => a.key === key) ? chosen.map((a) => a.key).filter((k) => k !== key) : [...chosen.map((a) => a.key), key]);
  const pinned = data.filter((a) => a.pinned).length, media = data.filter((a) => { const item = itemOf(a, pid); return item && isMedia(item); }), files = data.filter((a) => !media.includes(a));
  // 한쪽만 있으면 나눌 것이 없으므로 모두 보인다.
  const split = media.length > 0 && files.length > 0, shown = split && only === 'media' ? media : split && only === 'file' ? files : data;
  return html`<${MediaScope} pid=${pid} className="pad stack" detail=${ArtifactDetail}>
      ${error && html`<p class="bad-text" role="alert">${error}</p>`}
      <p class="dim">작업자와 총괄이 만든 그림, 영상, 소리와 대화에 첨부한 파일입니다. 만료일이 지나거나 용량이 모자라면 오래된 것부터 자동으로 지웁니다. 고정 보관한 시안은 해제할 때까지 남깁니다.</p>
      ${!data.length ? html`<p class="dim">아직 시안이 없습니다. 대화에서 시안을 만들어 달라고 하거나 파일을 첨부하면 여기에 모입니다.</p>` : html`
        <div class="row"><b>${files.length ? [media.length && `시안 ${media.length}개`, `파일 ${files.length}개`].filter(Boolean).join(' · ') : `시안 ${data.length}개`}</b><small>${artifactSize(data.reduce((n, a) => n + a.size, 0))}${pinned ? ` · 고정 ${pinned}개` : ''}</small></div>
        ${split && html`<div class="segment artifact-filter" role="group" aria-label="목록 종류">${[['all', '전체'], ['media', '시안'], ['file', '파일']].map(([k, label]) => html`<button type="button" aria-pressed=${only === k} onClick=${() => show(k)}>${label}</button>`)}</div>`}
        <ul class="artifacts">${shown.map((a) => html`<${Card} key=${a.key} pid=${pid} a=${a} picked=${chosen.includes(a)} full=${full} attached=${attached.has(a.key)} onPick=${() => toggle(a.key)} />`)}</ul>
        ${media.length > 0 && html`<div class="artifact-bar"><small role="status">${!chosen.length ? `비교할 시안을 ${MAX_COMPARE}개까지 고르세요.` : `${chosen.length}개 고름${full ? ' (최대)' : chosen.length < 2 ? ' · 하나 더 고르세요' : ''}`}</small>
          ${chosen.length > 0 && html`<button type="button" class="quiet" onClick=${() => pick([])}>선택 해제</button>`}
          <button type="button" class="primary" ref=${opener} disabled=${chosen.length < 2} onClick=${() => compare(true)}>나란히 비교</button></div>`}`}
    <//>${comparing && html`<${Compare} pid=${pid} keys=${picked} list=${data} opener=${opener} onClose=${() => compare(false)} />`}`;
}

/** 확장자가 미디어여도 서버가 일반 파일로 받은 것은 미리 보지 않는다. */
const itemOf = (a, pid) => { const source = (a.mime === 'application/octet-stream' ? artifactRef : sharedSource)(a.url, pid); return source && { ...source, label: a.name, size: a.size }; };

function Card({ pid, a, picked, full, attached, onPick }) {
  const item = itemOf(a, pid), media = item && isMedia(item);
  return html`<li class=${picked ? 'picked' : undefined} data-artifact=${a.key}>
    ${item ? html`<${MediaPreview} item=${item} />` : html`<p class="dim">${a.name} (미리보기 없음)</p>`}
    <small>${item && !media ? '' : `${artifactSize(a.size)} · `}${dateOf(a.createdAt)}</small><${Expiry} a=${a} />
    <div class="buttons"><${Pin} pid=${pid} a=${a} />
      ${item && html`<button type="button" aria-disabled=${attached} title="메시지 입력창에 다시 첨부합니다" aria-description=${a.name} onClick=${() => attachArtifact(pid, a)}>${attached ? '첨부됨' : '대화에 첨부'}</button>`}
      ${media && html`<label class="check"><input type="checkbox" checked=${picked} disabled=${full && !picked} aria-description=${a.name} onChange=${onPick} />비교</label>`}</div></li>`;
}

/** 고른 시안을 한 줄에 놓는다. 확대와 이동은 함께 움직여 같은 자리를 견준다. */
function Compare({ pid, keys, list, opener, onClose }) {
  const dialog = useRef(null), close = useRef(null), lead = useRef(null), center = useRef(null), drag = useRef(null), [zoom, setZoom] = useState(1);
  // 보는 동안 만료되어 목록에서 빠져도 자리를 지키고 안내로 바꾼다.
  const kept = useRef(new Map());
  for (const a of list) if (keys.includes(a.key)) kept.current.set(a.key, a);
  const shown = keys.map((key) => kept.current.get(key)).filter(Boolean).map((a) => ({ a, item: itemOf(a, pid) }));
  const images = shown.some(({ item }) => item.kind === 'image');
  useLayoutEffect(() => {
    const el = dialog.current;
    el.showModal(); close.current.focus({ preventScroll: true });
    return () => { el.close(); opener.current?.focus({ preventScroll: true }); };
  }, []);
  // 닫은 뒤에도 밀린 스크롤 이벤트가 온다.
  const stages = () => [...dialog.current?.querySelectorAll('.compare-stage.image') ?? []];
  const changeZoom = (value) => {
    const next = Math.min(ZOOM, Math.max(1, value)), from = lead.current?.isConnected ? lead.current : stages()[0];
    if (!from || next === zoom) return;
    center.current = [(from.scrollLeft + from.clientWidth / 2) / from.scrollWidth, (from.scrollTop + from.clientHeight / 2) / from.scrollHeight];
    setZoom(next);
  };
  useLayoutEffect(() => {
    const at = center.current;
    center.current = null;
    if (at) for (const el of stages()) el.scrollTo(at[0] * el.scrollWidth - el.clientWidth / 2, at[1] * el.scrollHeight - el.clientHeight / 2);
  }, [zoom]);
  // 사람이 만진 칸만 나머지를 이끈다. 따라 움직인 칸의 스크롤은 되돌려 보내지 않는다.
  const follow = (e) => {
    const el = e.currentTarget, ratio = (at, size, view) => (size > view ? at / (size - view) : 0);
    if (lead.current !== el) return;
    const x = ratio(el.scrollLeft, el.scrollWidth, el.clientWidth), y = ratio(el.scrollTop, el.scrollHeight, el.clientHeight);
    for (const other of stages()) if (other !== el) other.scrollTo(x * (other.scrollWidth - other.clientWidth), y * (other.scrollHeight - other.clientHeight));
  };
  const take = (e) => { lead.current = e.currentTarget; };
  const down = (e) => {
    take(e);
    if (zoom === 1 || e.button !== 0 || e.pointerType === 'touch' || e.target.tagName !== 'IMG') return;
    const el = e.currentTarget;
    drag.current = [e.clientX, e.clientY, el.scrollLeft, el.scrollTop];
    el.setPointerCapture(e.pointerId);
  };
  const move = (e) => { const from = drag.current; if (from) e.currentTarget.scrollTo(from[2] + from[0] - e.clientX, from[3] + from[1] - e.clientY); };
  const hands = { onFocus: take, onWheel: take, onPointerDown: down, onPointerMove: move, onLostPointerCapture: () => { drag.current = null; }, onScroll: follow };
  const key = (e) => {
    if (!images || e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented || e.target.closest('dialog') !== dialog.current || e.target.closest('audio, video')) return;
    if (e.key === '+' || e.key === '=') changeZoom(zoom * 1.25);
    else if (e.key === '-') changeZoom(zoom / 1.25);
    else if (e.key.toLowerCase() === 'f') changeZoom(1);
    else return;
    e.preventDefault();
  };
  return html`<dialog ref=${dialog} class="media-dialog compare-dialog" aria-label="시안 나란히 비교" onKeyDown=${key}
    onCancel=${(e) => { if (e.target !== dialog.current) return; e.preventDefault(); onClose(); }} onClick=${(e) => { if (e.target === dialog.current) onClose(); }}>
    <${MediaScope} pid=${pid} className="media-modal" detail=${ArtifactDetail}><header><div><h2>시안 나란히 비교</h2><p class="dim">${shown.length}개</p></div><button type="button" ref=${close} onClick=${onClose}>닫기</button></header>
      ${images && html`<div class="media-tools"><div class="buttons" role="group" aria-label="함께 확대">
        <button type="button" aria-pressed=${zoom === 1} onClick=${() => changeZoom(1)}>화면 맞춤</button>
        <button type="button" aria-label="축소" disabled=${zoom <= 1} onClick=${() => changeZoom(zoom / 1.25)}>−</button>
        <button type="button" aria-label="확대" disabled=${zoom >= ZOOM} onClick=${() => changeZoom(zoom * 1.25)}>+</button>
        <output aria-live="polite">${Math.round(zoom * 100)}%</output></div><small class="media-shortcuts">F: 맞춤 · +/−: 함께 확대/축소 · 방향키/끌기: 함께 이동</small></div>`}
      <ul class="compare" tabindex="0" aria-label="비교하는 시안">${shown.map(({ a, item }) => html`<${Side} key=${a.key} pid=${pid} a=${a} item=${item} zoom=${zoom} hands=${hands} />`)}</ul>
    <//></dialog>`;
}

function Side({ pid, a, item, zoom, hands }) {
  const { failure, fail, ask } = useFailure(item), image = item.kind === 'image', box = useRef(null);
  useEffect(() => { if (item.kind === 'audio') ask(); const player = box.current?.querySelector('video, audio'); return () => player?.pause(); }, []);
  // 열어 둔 사이 만료되면 이미 그린 그림도 안내로 바꾼다.
  const over = a.expiresAt !== null && a.expiresAt <= useNow(60_000);
  useEffect(() => { if (over) ask(); }, [over]);
  return html`<li data-artifact=${a.key}><b>${a.name}</b>
    <div ref=${box} class=${`media-stage compare-stage ${item.kind} ${image && zoom > 1 ? 'pan' : ''}`} ...${image && !failure ? { ...hands, tabindex: 0, role: 'region', 'aria-label': `${a.name} 표시 영역` } : {}}>
      ${failure ? html`<p class="dim" role="status">${failure.text}</p>` : image ? html`<img src=${item.url} alt=${a.name} draggable="false" decoding="async" style=${{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }} onError=${fail} />`
        : item.kind === 'video' ? html`<video src=${item.url} aria-label=${a.name} controls playsinline preload="metadata" onError=${fail} />`
        : html`<audio src=${item.url} aria-label=${a.name} controls preload="metadata" onError=${fail} />`}</div>
    ${!failure?.gone && html`<small>${artifactSize(a.size)}</small><${Expiry} a=${a} />
      <div class="buttons"><${OpenButton} item=${item} aria-description=${a.name}>크게 보기<//><${Pin} pid=${pid} a=${a} /><${DownloadLink} item=${item} /></div>`}</li>`;
}
