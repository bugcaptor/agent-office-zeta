import { createContext, h } from 'preact';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import htm from 'htm';

const html = htm.bind(h);
const Context = createContext(null), origins = new WeakMap();
export const useMedia = () => useContext(Context);
const failed = '파일이 없거나 이 브라우저에서 표시할 수 없습니다.';
const labelOf = (item) => item.name || item.label;
const formatSize = (n) => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
const sourceLink = (item) => item.link && html`<a class="media-original" href=${item.link} target="_blank" rel="noopener noreferrer">원본 열기</a>`;

/** 모달을 열었을 때 로드된, 접혀 있지 않은 미디어의 순서를 고정한다. 새 대화가 들어와도 선택을 바꾸지 않는다. */
export function MediaScope({ pid, className, fallback, children }) {
  const scope = useRef(null), [selection, set] = useState(null);
  const open = useCallback((trigger, item) => {
    const nodes = [...scope.current.querySelectorAll('[data-media-open]')]
      .filter((n) => origins.has(n) && !n.closest('details:not([open])') && n.getClientRects().length);
    const index = nodes.indexOf(trigger), entries = index < 0 ? [item] : nodes.map((n) => origins.get(n));
    for (const player of scope.current.querySelectorAll('audio, video')) if (!player.paused) player.pause();
    set({ entries, index: Math.max(0, index), trigger });
  }, []);
  const context = useMemo(() => ({ pid, open }), [pid, open]);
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

export function MediaPreview({ item }) {
  const { open } = useMedia();
  const box = useRef(null), [error, setError] = useState(false);
  const near = useNear(item.kind === 'video', box);
  useEffect(() => {
    const player = box.current?.querySelector('video, audio');
    return () => player?.pause();
  }, []);
  const name = labelOf(item), show = (e) => open(e.currentTarget, item);
  const register = (node) => { if (node) origins.set(node, item); };
  if (item.kind === 'image') return html`<span class="media-preview media-picture">
    <button type="button" class="media-thumb" ref=${register} data-media-open="" aria-label=${`${name}: 자세히 보기`} onClick=${show}>
      ${error ? html`<span class="dim">${failed}</span>` : html`<img src=${item.url} alt=${item.label} loading="lazy" decoding="async" onError=${() => setError(true)} />`}</button>
    <span class="media-caption"><span>${item.label}</span>${error && sourceLink(item)}</span></span>`;
  return html`<span class="media-preview" ref=${box}>
    ${error ? html`<span class=${`media-fallback dim ${item.kind}`}>${failed} ${sourceLink(item)}</span>`
      : item.kind === 'video' ? html`<video src=${near ? item.url : undefined} controls playsinline preload="metadata" aria-label=${name} onError=${() => setError(true)} />`
      : html`<audio src=${item.url} controls preload="none" aria-label=${name} onError=${() => setError(true)} />`}
    <span class="media-caption"><span>${item.label}</span><button type="button" class="small" ref=${register} data-media-open="" onClick=${show}>${item.kind === 'video' ? '크게 보기' : '자세히 보기'}</button></span></span>`;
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

function ViewerContent({ item, imageControl }) {
  const image = item.kind === 'image', video = item.kind === 'video', stage = useRef(null), player = useRef(null), drag = useRef(null), pending = useRef(null);
  const [error, setError] = useState(false), [dims, setDims] = useState(null), [duration, setDuration] = useState(null);
  const [file, setFile] = useState({ size: item.size, mime: item.mime }), [viewport, setViewport] = useState([0, 0]);
  const [zoom, setZoom] = useState(null);
  useEffect(() => {
    if (!item.head) return;
    const controller = new AbortController();
    fetch(item.url, { method: 'HEAD', signal: controller.signal }).then((r) => {
      if (!r.ok) return;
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
  const info = [file.mime, file.size != null && formatSize(file.size), dims && `${dims[0]} × ${dims[1]} px`, duration != null && `${duration.toFixed(1)}초`].filter(Boolean).join(' · ');
  return html`<div class="media-content">
    <div ref=${stage} class=${`media-stage ${overflowing ? 'pan' : ''}`} tabindex=${image ? 0 : undefined}
      role=${image ? 'region' : undefined} aria-label=${image ? '이미지 표시 영역' : undefined} onPointerDown=${pointerDown}
      onPointerMove=${pointerMove} onLostPointerCapture=${() => { drag.current = null; }}>
      ${error ? html`<p class="dim" role="status">${failed}</p>` : image ? html`<img src=${item.url} alt=${item.label} draggable="false" decoding="async"
        style=${dims && (zoom !== null || viewport.every(Boolean)) ? { width: `${dims[0] * scale}px`, height: `${dims[1] * scale}px` } : undefined}
        onError=${() => setError(true)} onLoad=${(e) => setDims([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])} />`
        : video ? html`<video ref=${player} src=${item.url} aria-label=${labelOf(item)} controls playsinline preload="metadata" onLoadedMetadata=${mediaMetadata} onError=${() => setError(true)} />`
        : html`<audio ref=${player} src=${item.url} aria-label=${labelOf(item)} controls preload="metadata" onLoadedMetadata=${mediaMetadata} onError=${() => setError(true)} />`}
    </div>
    ${image && !error && html`<div class="media-tools"><div class="buttons" aria-label="이미지 크기 조절" role="group">
      <button type="button" disabled=${!dims} aria-pressed=${zoom === null} onClick=${() => changeZoom(null)}>화면 맞춤</button>
      <button type="button" disabled=${!dims} aria-pressed=${zoom === 1} onClick=${() => changeZoom(1)}>원본 크기</button>
      <button type="button" disabled=${!dims || scale <= min} aria-label="축소" onClick=${() => changeZoom(scale / 1.25)}>−</button>
      <button type="button" disabled=${!dims || scale >= max} aria-label="확대" onClick=${() => changeZoom(scale * 1.25)}>+</button>
      ${dims && html`<output aria-live="polite">${Math.max(1, Math.round(scale * 100))}%</output>`}</div>
      <small class="media-shortcuts">F: 맞춤 · 0: 원본 · +/−: 확대/축소 · Shift+방향키/끌기: 이동</small></div>`}
    <div class="media-info"><span class="dim">${info || '확인된 파일 정보 없음'}</span>${sourceLink(item)}</div>
  </div>`;
}
