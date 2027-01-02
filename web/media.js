import { createContext, h } from 'preact';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import htm from 'htm';
import { artifactPath, mediaSource } from './media-source.js';

const html = htm.bind(h);
const Context = createContext(null), origins = new WeakMap();
export const useMedia = () => useContext(Context);
const failed = '파일이 없거나 이 브라우저에서 표시할 수 없습니다.';
const labelOf = (item) => item.name || item.label;
/** k는 단위 사이의 배수. 시안은 한도와 같은 십진 단위로 쓴다. */
export const formatSize = (n, k = 1024) => n < k ? `${n} B` : n < k ** 2 ? `${(n / k).toFixed(1)} KB` : k === 1000 && n >= k ** 3 ? `${(n / k ** 3).toFixed(1)} GB` : `${(n / k ** 2).toFixed(1)} MB`;
const sourceLink = (item) => item.link && html`<a class="media-original" href=${item.link} target="_blank" rel="noopener noreferrer">원본 열기</a>`;
export const DownloadLink = ({ item }) => item.download && html`<a class="media-original" href=${item.download} download=${item.name} aria-label=${`${item.name} 원본 다운로드`}>원본 다운로드</a>`;

/** 브라우저에서 바로 보이는 형식인지. 나머지는 이름과 내려받기만 보인다. */
export const isMedia = (item) => item.kind === 'image' || item.kind === 'video' || item.kind === 'audio';
/** 형식과 관계없이 이 프로젝트의 시안 주소를 읽는다. 주소는 읽은 값으로 다시 만든다. */
export function artifactRef(href, pid) {
  const m = href.length <= 2048 && /^\/api\/projects\/(prj_[a-f0-9]{12})\/artifacts\/([a-f0-9]{32})\/([^/?#\s\\<>]+)$/.exec(href);
  if (!m || m[1] !== pid) return null;
  let name;
  try { name = decodeURIComponent(m[3]); } catch { return null; }
  if (/[\p{C}/\\]/u.test(name) || name === '.' || name === '..') return null;
  const url = artifactPath(pid, m[2], name);
  return { url, name, kind: 'file', artifact: m[2], download: `${url}?download=1` };
}
/** 미리 볼 수 있으면 미디어로, 아니면 일반 파일로 */
export const sharedSource = (href, pid) => { const media = mediaSource(href, pid, true); return media && isMedia(media) ? media : artifactRef(href, pid); };
export const FileIcon = () => html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h8l4 4v14H6zM14 3v4h4" /></svg>`;

const AGAIN = ' 필요하면 대화에서 다시 만들어 달라고 하세요.';
const GONE = { 404: `정리했거나 찾을 수 없는 시안입니다.${AGAIN}`, 410: `보관 기간이 끝났거나 용량을 비우려고 정리한 시안입니다.${AGAIN}` };
const FILE_GONE = '보관 기간이 끝났거나 정리되어 찾을 수 없는 파일입니다. 필요하면 다시 올리거나 만들어 달라고 하세요.';
const AWAY = '시안 저장 위치에 연결되어 있지 않습니다. 드라이브를 연결한 뒤 다시 여세요.';
/** 표시하지 못한 까닭. 시안은 만료나 정리로 사라질 수 있으므로 서버에 확인해 깨진 파일 대신 안내한다. */
export function useFailure(item) {
  const [failure, set] = useState(null), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const explain = (status) => {
    const text = item.artifact && ((GONE[status] && !isMedia(item) ? FILE_GONE : GONE[status]) ?? (status === 503 && AWAY));
    if (text && alive.current) set({ text, gone: status !== 503 });
    return !!text;
  };
  const ask = () => fetch(item.url, { method: 'HEAD', cache: 'no-store' }).then((r) => explain(r.status), () => false);
  const fail = async () => {
    if (!item.artifact) return set({ text: item.failed ?? failed });
    // 이미 사라졌다고 확인한 뒤에 늦게 온 오류는 안내를 되돌리지 않는다.
    const settle = (text) => { if (alive.current) set((f) => (f?.gone ? f : { text })); };
    settle('시안을 확인하는 중입니다.');
    if (!await ask()) settle(failed);
  };
  return { failure, fail, ask, explain };
}
/** 누르면 상세 보기를 여는 버튼. 상세 보기에서 앞뒤로 넘기는 순서에도 들어간다. */
export function OpenButton({ item, children, ...rest }) {
  const { open } = useMedia();
  return html`<button type="button" ...${rest} ref=${(node) => { if (node) origins.set(node, item); }} data-media-open="" onClick=${(e) => open(e.currentTarget, item)}>${children}</button>`;
}

/** 모달을 열었을 때 로드된, 접혀 있지 않은 미디어의 순서를 고정한다. 새 대화가 들어와도 선택을 바꾸지 않는다. detail은 상세 보기에 시안의 보관 정보를 그리는 컴포넌트다. */
export function MediaScope({ pid, className, fallback, detail, children }) {
  const scope = useRef(null), [selection, set] = useState(null);
  const open = useCallback((trigger, item) => {
    const nodes = [...scope.current.querySelectorAll('[data-media-open]')]
      .filter((n) => origins.has(n) && !n.closest('details:not([open])') && n.getClientRects().length);
    const index = nodes.indexOf(trigger), entries = index < 0 ? [item] : nodes.map((n) => origins.get(n));
    for (const player of scope.current.querySelectorAll('audio, video')) if (!player.paused) player.pause();
    set({ entries, index: Math.max(0, index), trigger });
  }, []);
  const context = useMemo(() => ({ pid, open, detail }), [pid, open, detail]);
  return html`<${Context.Provider} value=${context}><div ref=${scope} class=${className} tabindex=${fallback ? undefined : -1}>${children}</div>
    ${selection && html`<${Viewer} ...${selection} onClose=${() => set(null)} fallback=${fallback ?? scope} />`}<//>`;
}

/** 비디오는 뷰포트에 가까워져야 메타데이터를 읽고 오디오는 재생 요청 전까지 읽지 않는다. */
function useNear(needed, ref) {
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!needed || near || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) { setNear(true); observer.disconnect(); } }, { rootMargin: '240px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [needed, near]);
  return near;
}

function FilePreview({ item }) {
  const box = useRef(null), { failure, explain } = useFailure(item), [size, setSize] = useState(item.size);
  const near = useNear(size == null, box), dot = item.name.lastIndexOf('.'), ext = dot > 0 ? item.name.slice(dot + 1) : '';
  // 목록 밖에서는 크기와 남아 있는지를 모르므로 보일 때 묻는다.
  useEffect(() => {
    if (!near) return;
    const controller = new AbortController();
    fetch(item.url, { method: 'HEAD', cache: 'no-store', signal: controller.signal })
      .then((r) => { if (r.ok) setSize(Number(r.headers.get('content-length')) || undefined); else explain(r.status); }, () => {});
    return () => controller.abort();
  }, [near]);
  return html`<span class="media-preview file-preview" ref=${box}><${FileIcon} /><span><b>${item.label || item.name}</b>
    ${failure ? html`<small role="note">${failure.text}</small>` : html`<small>${[ext && ext.length <= 8 ? `${ext.toUpperCase()} 파일` : '파일', size != null && formatSize(size, 1000)].filter(Boolean).join(' · ')}</small>`}
    ${!failure?.gone && html`<a class="media-original" href=${item.download ?? `${item.url}?download=1`} download=${item.name} aria-label=${`${item.name} 다운로드`}>다운로드</a>`}</span></span>`;
}

export const MediaPreview = ({ item }) => (isMedia(item) ? html`<${PlayerPreview} item=${item} />` : html`<${FilePreview} item=${item} />`);

function PlayerPreview({ item }) {
  const box = useRef(null), { failure, fail, ask } = useFailure(item);
  const near = useNear(item.kind === 'video' || (item.kind === 'audio' && !!item.artifact), box);
  useEffect(() => {
    const player = box.current?.querySelector('video, audio');
    return () => player?.pause();
  }, []);
  // 오디오는 재생하기 전까지 읽지 않으므로 사라진 시안인지 따로 묻는다.
  useEffect(() => { if (near && item.kind === 'audio') ask(); }, [near]);
  const name = labelOf(item);
  if (failure?.gone) return html`<span class="media-preview"><span class=${`media-fallback media-gone dim ${item.kind}`} role="note">${failure.text}</span><span class="media-caption"><span>${item.label}</span></span></span>`;
  if (item.kind === 'image') return html`<span class="media-preview media-picture">
    <${OpenButton} item=${item} class="media-thumb" aria-label=${`${name}: 자세히 보기`}>
      ${failure ? html`<span class="dim">${failure.text}</span>` : html`<img src=${item.url} alt=${item.label} loading="lazy" decoding="async" onError=${fail} />`}<//>
    <span class="media-caption"><span>${item.label}</span>${failure && sourceLink(item)}<${DownloadLink} item=${item} /></span></span>`;
  return html`<span class="media-preview" ref=${box}>
    ${failure ? html`<span class=${`media-fallback dim ${item.kind}`}>${failure.text} ${sourceLink(item)}</span>`
      : item.kind === 'video' ? html`<video src=${near ? item.url : undefined} controls playsinline preload="metadata" aria-label=${name} onError=${fail} />`
      : html`<audio src=${item.url} controls preload="none" aria-label=${name} onError=${fail} />`}
    <span class="media-caption"><span>${item.label}</span><${DownloadLink} item=${item} /><${OpenButton} item=${item} class="small">${item.kind === 'video' ? '크게 보기' : '자세히 보기'}<//></span></span>`;
}

function Viewer({ entries, index: initial, trigger, onClose, fallback }) {
  const dialog = useRef(null), close = useRef(null), imageControl = useRef(null), [index, setIndex] = useState(initial);
  const item = entries[index], move = (step) => setIndex((i) => Math.max(0, Math.min(i + step, entries.length - 1)));
  useLayoutEffect(() => {
    const el = dialog.current;
    el.showModal(); close.current.focus({ preventScroll: true });
    return () => {
      el.close();
      if (trigger.isConnected && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
      else fallback.current?.focus({ preventScroll: true });
    };
  }, []);
  const key = (e) => {
    if (e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented || e.target.closest?.('audio, video')) return;
    imageControl.current?.(e);
    if (!e.defaultPrevented && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); move(e.key === 'ArrowLeft' ? -1 : 1); }
  };
  return html`<dialog ref=${dialog} class="media-dialog" aria-label="미디어 상세 보기" onKeyDown=${key}
    onCancel=${(e) => { e.preventDefault(); onClose(); }} onClick=${(e) => { if (e.target === dialog.current) onClose(); }}>
    <div class="media-modal"><header><div><h2>미디어 상세 보기</h2><p class="dim" aria-live="polite">${index + 1} / ${entries.length} · ${labelOf(item)}</p></div>
      <button type="button" ref=${close} onClick=${onClose}>닫기</button></header>
      <${ViewerContent} key=${index} item=${item} imageControl=${imageControl} />
      ${entries.length > 1 && html`<nav class="media-nav" aria-label="미디어 이동">
        <button type="button" aria-disabled=${index === 0} onClick=${() => move(-1)}>이전</button>
        <button type="button" aria-disabled=${index === entries.length - 1} onClick=${() => move(1)}>다음</button></nav>`}
    </div></dialog>`;
}

/** 미디어 하나와 확대·이동 도구. MediaScope 밖에서도 쓸 수 있다. */
export function ViewerContent({ item, imageControl }) {
  const image = item.kind === 'image', video = item.kind === 'video', stage = useRef(null), player = useRef(null), drag = useRef(null), pending = useRef(null);
  const { detail: Detail, pid } = useMedia() ?? {}, { failure: error, fail, explain } = useFailure(item), [dims, setDims] = useState(null), [duration, setDuration] = useState(null);
  const [file, setFile] = useState({ size: item.size, mime: item.mime }), [viewport, setViewport] = useState([0, 0]);
  const [zoom, setZoom] = useState(null);
  useEffect(() => {
    if (!item.head) return;
    const controller = new AbortController();
    fetch(item.url, { method: 'HEAD', signal: controller.signal }).then((r) => {
      if (!r.ok) { explain(r.status); return; }
      setFile({ size: Number(r.headers.get('content-length')) || undefined, mime: r.headers.get('content-type') || item.mime });
    }).catch(() => {});
    return () => controller.abort();
  }, [item]);
  useEffect(() => {
    const element = player.current;
    return () => element?.pause();
  }, []);
  useLayoutEffect(() => {
    if (!image) return;
    const el = stage.current, measure = () => setViewport([el.clientWidth, el.clientHeight]);
    const observer = new ResizeObserver(measure);
    measure(); observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fit = dims ? Math.min(1, viewport[0] / dims[0], viewport[1] / dims[1]) || 1 : 1;
  const scale = zoom ?? fit, min = fit / 2, max = 4;
  const overflowing = image && dims && (dims[0] * scale > viewport[0] + 1 || dims[1] * scale > viewport[1] + 1);
  const changeZoom = (v) => {
    if (!dims || error) return;
    const el = stage.current, next = v === null ? fit : Math.min(max, Math.max(min, v));
    if (next !== scale) pending.current = v === null ? null : [
      (el.scrollLeft + el.clientWidth / 2 - Math.max(0, (el.clientWidth - dims[0] * scale) / 2)) * next / scale,
      (el.scrollTop + el.clientHeight / 2 - Math.max(0, (el.clientHeight - dims[1] * scale) / 2)) * next / scale,
    ];
    setZoom(v === null ? null : next);
  };
  useLayoutEffect(() => {
    const pos = pending.current;
    pending.current = null;
    if (pos) stage.current.scrollTo(pos[0] - stage.current.clientWidth / 2, pos[1] - stage.current.clientHeight / 2);
  }, [scale]);
  const imageKeys = (e) => {
    if (e.key === '+' || e.key === '=') changeZoom(scale * 1.25);
    else if (e.key === '-') changeZoom(scale / 1.25);
    else if (e.key === '0') changeZoom(1);
    else if (e.key.toLowerCase() === 'f' && !e.repeat) changeZoom(null);
    else if (e.shiftKey && e.key.startsWith('Arrow')) stage.current.scrollBy(e.key === 'ArrowLeft' ? -70 : e.key === 'ArrowRight' ? 70 : 0, e.key === 'ArrowUp' ? -70 : e.key === 'ArrowDown' ? 70 : 0);
    else return;
    e.preventDefault();
  };
  useLayoutEffect(() => {
    imageControl.current = image && !error ? imageKeys : null;
    return () => { imageControl.current = null; };
  });
  const pointerDown = (e) => {
    if (!overflowing || e.button !== 0 || e.pointerType === 'touch' || e.target.tagName !== 'IMG') return;
    const el = e.currentTarget;
    drag.current = [e.clientX, e.clientY, el.scrollLeft, el.scrollTop];
    el.setPointerCapture(e.pointerId);
  };
  const pointerMove = (e) => {
    const start = drag.current;
    if (start) e.currentTarget.scrollTo(start[2] + start[0] - e.clientX, start[3] + start[1] - e.clientY);
  };
  const mediaMetadata = (e) => {
    const el = e.currentTarget;
    if (el.videoWidth && el.videoHeight) setDims([el.videoWidth, el.videoHeight]);
    if (Number.isFinite(el.duration)) setDuration(el.duration);
  };
  const info = [file.mime, file.size != null && formatSize(file.size, item.artifact ? 1000 : 1024), dims && `${dims[0]} × ${dims[1]} px`, duration != null && `${duration.toFixed(1)}초`].filter(Boolean).join(' · ');
  return html`<div class="media-content">
    <div ref=${stage} class=${`media-stage ${overflowing ? 'pan' : ''}`} tabindex=${image ? 0 : undefined}
      role=${image ? 'region' : undefined} aria-label=${image ? '이미지 표시 영역' : undefined} onPointerDown=${pointerDown}
      onPointerMove=${pointerMove} onLostPointerCapture=${() => { drag.current = null; }}>
      ${error ? html`<p class="dim" role="status">${error.text}</p>` : image ? html`<img src=${item.url} alt=${item.label} draggable="false" decoding="async"
        style=${dims && (zoom !== null || viewport.every(Boolean)) ? { width: `${dims[0] * scale}px`, height: `${dims[1] * scale}px` } : undefined}
        onError=${fail} onLoad=${(e) => setDims([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])} />`
        : video ? html`<video ref=${player} src=${item.url} aria-label=${labelOf(item)} controls playsinline preload="metadata" onLoadedMetadata=${mediaMetadata} onError=${fail} />`
        : html`<audio ref=${player} src=${item.url} aria-label=${labelOf(item)} controls preload="metadata" onLoadedMetadata=${mediaMetadata} onError=${fail} />`}
    </div>
    ${image && !error && html`<div class="media-tools"><div class="buttons" aria-label="이미지 크기 조절" role="group">
      <button type="button" disabled=${!dims} aria-pressed=${zoom === null} onClick=${() => changeZoom(null)}>화면 맞춤</button>
      <button type="button" disabled=${!dims} aria-pressed=${zoom === 1} onClick=${() => changeZoom(1)}>원본 크기</button>
      <button type="button" disabled=${!dims || scale <= min} aria-label="축소" onClick=${() => changeZoom(scale / 1.25)}>−</button>
      <button type="button" disabled=${!dims || scale >= max} aria-label="확대" onClick=${() => changeZoom(scale * 1.25)}>+</button>
      ${dims && html`<output aria-live="polite">${Math.max(1, Math.round(scale * 100))}%</output>`}</div>
      <small class="media-shortcuts">F: 맞춤 · 0: 원본 · +/−: 확대/축소 · Shift+방향키/끌기: 이동</small></div>`}
    ${!error?.gone && html`<div class="media-info"><span class="dim">${info || '확인된 파일 정보 없음'}</span><span class="media-links">${sourceLink(item)}<${DownloadLink} item=${item} /></span></div>
      ${item.artifact && Detail && html`<${Detail} pid=${pid} artifact=${item.artifact} />`}`}
  </div>`;
}
