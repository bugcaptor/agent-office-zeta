import { html, Icon, screenshot, useEffect, useLayoutEffect, useRef, useState } from '/lib.js';
import { ViewerContent } from '/media.js';

const stamp = (at) => at.toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });

export function ScreenButton({ d }) {
  const [open, set] = useState(false), button = useRef(null);
  return html`<button ref=${button} type="button" class="screen-open" aria-haspopup="dialog" aria-disabled=${!d.online} title=${d.online ? '누르면 지금 화면을 한 번 찍습니다' : '기기가 꺼져 있어 화면을 볼 수 없습니다'} aria-label=${`${d.name} 현재 화면 보기`} onClick=${() => { if (d.online) set(true); }}><${Icon} name="device" />현재 화면</button>
    ${open && html`<${ScreenDialog} d=${d} trigger=${button} onClose=${() => set(false)} />`}`;
}

/** 열 때와 새로고침을 누를 때만 화면을 받는다. 받은 이미지는 이 창이 떠 있는 동안만 메모리에 둔다. */
function ScreenDialog({ d, trigger, onClose }) {
  const dialog = useRef(null), close = useRef(null), imageControl = useRef(null), active = useRef(null), url = useRef(null);
  const [shot, setShot] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState(null);
  const release = () => { if (url.current) URL.revokeObjectURL(url.current); url.current = null; };
  const load = async () => {
    if (active.current) return;
    const turn = active.current = new AbortController();
    setBusy(true); setError(null);
    try {
      const blob = await screenshot(d.id, turn.signal);
      if (active.current !== turn) return; // 닫은 뒤에 온 응답
      release();
      url.current = URL.createObjectURL(blob);
      setShot({ url: url.current, at: new Date(), mime: blob.type, size: blob.size });
    } catch (e) { if (active.current === turn) setError(e.message); }
    finally { if (active.current === turn) { active.current = null; setBusy(false); } }
  };
  useLayoutEffect(() => {
    const el = dialog.current;
    el.showModal(); close.current.focus({ preventScroll: true });
    load();
    return () => {
      const turn = active.current;
      active.current = null; turn?.abort(); release();
      el.close(); trigger.current?.focus({ preventScroll: true });
    };
  }, []);
  const key = (e) => { if (!e.altKey && !e.metaKey && !e.ctrlKey && !e.defaultPrevented) imageControl.current?.(e); };
  const title = `${d.name}의 현재 화면`, off = busy || !d.online;
  return html`<dialog ref=${dialog} class="media-dialog screen-dialog" aria-label=${title} onKeyDown=${key}
    onCancel=${(e) => { e.preventDefault(); onClose(); }} onClick=${(e) => { if (e.target === dialog.current) onClose(); }}>
    <div class="media-modal"><header><div><h2>${title}</h2>
        <p class="dim" role="status">${busy ? '화면을 가져오는 중입니다. ' : ''}${shot && html`받은 시각 <time datetime=${shot.at.toISOString()}>${stamp(shot.at)}</time>`}</p></div>
      <div class="buttons"><button type="button" aria-disabled=${off} onClick=${() => { if (!off) load(); }}><${Icon} name="refresh" />새로고침</button>
        <button type="button" ref=${close} onClick=${onClose}>닫기</button></div></header>
      ${error && html`<p class="bad-text" role="alert">${error}${shot ? ' (아래는 이전에 받은 화면)' : ''}</p>`}
      ${!d.online && html`<p class="dim" role="status">기기가 꺼져 있어 새로고침할 수 없습니다.</p>`}
      ${shot ? html`<${ViewerContent} key=${shot.url} imageControl=${imageControl}
          item=${{ kind: 'image', url: shot.url, label: `${title}, ${stamp(shot.at)}에 받음`, mime: shot.mime, size: shot.size, failed: '받은 화면을 표시할 수 없습니다. 새로고침해 보세요.' }} />`
        : html`<div class="screen-empty dim" aria-busy=${busy}>${busy ? '화면을 가져오는 중…' : '표시할 화면이 없습니다.'}</div>`}
    </div></dialog>`;
}
