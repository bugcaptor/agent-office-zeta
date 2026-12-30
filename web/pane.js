import { html, useLayoutEffect, useRef } from '/lib.js';

// 화면마다 마지막으로 읽던 자리. 자리만 기억하고 DOM은 남기지 않으며, 오래 안 본 화면부터 잊는다.
const LIMIT = 100, places = new Map();
function remember(id, at) {
  places.delete(id);
  if (at) places.set(id, at);
  if (places.size > LIMIT) places.delete(places.keys().next().value);
}

const edgeOf = (el) => el.getBoundingClientRect().top + el.clientTop;

/** 맨 위에 걸친 줄과 그 줄이 밀려 올라간 정도. 첫 줄보다 위를 보고 있으면 거리만 적는다. 맨 위는 기억할 것이 없다. */
function placeOf(el) {
  const top = el.scrollTop, edge = edgeOf(el), rows = el.querySelectorAll('[data-row]');
  if (top <= 0) return null;
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid].getBoundingClientRect().bottom > edge) hi = mid; else lo = mid + 1; }
  const offset = rows[lo]?.getBoundingClientRect().top - edge;
  return rows[lo] && (lo > 0 || offset <= 0) ? { top, row: rows[lo].dataset.row, offset } : { top };
}

/** 그 자리의 scrollTop. 줄이 아직 없으면 null, 기억한 줄만 사라졌으면 번호가 가장 가까운 줄. */
function topOf(el, at) {
  if (at.row === undefined) return at.top;
  const rows = [...el.querySelectorAll('[data-row]')];
  if (!rows.length) return null;
  let row = rows.find((r) => r.dataset.row === at.row), offset = at.offset;
  if (!row) {
    const far = (r) => { const d = Math.abs(r.dataset.row - at.row); return Number.isNaN(d) ? Infinity : d; };
    row = rows.reduce((a, b) => (far(b) < far(a) ? b : a)); offset = 0;
    if (far(row) === Infinity) return at.top;
  }
  const box = row.getBoundingClientRect();
  return el.scrollTop + box.top - edgeOf(el) - Math.max(offset, -box.height);
}

/**
 * 자리를 `id`별로 따로 기억하는 스크롤 창. id가 바뀌면 key도 바꿔 새로 만들어야 한다.
 * 내용은 `data-row`가 붙은 줄을 기준으로 붙잡으므로 늦게 온 데이터, 위쪽 줄의 증감, 폭 변화에도 읽던 줄이 그대로 있다.
 */
export function Pane({ id, children }) {
  const ref = useRef(null), at = useRef(places.get(id) ?? null);
  const seen = useRef(0); // 우리가 마지막으로 본 scrollTop. 숨은 동안은 null
  const capture = (el) => { seen.current = el.scrollTop; at.current = placeOf(el); remember(id, at.current); };
  const hold = () => {
    const el = ref.current;
    if (!el.clientHeight) { seen.current = null; return; }
    // 스크롤 이벤트보다 먼저 불렸으면 사람이나 브라우저가 옮긴 자리를 따른다. 내용이 짧아져 밀린 것은 옮긴 것이 아니다.
    const max = el.scrollHeight - el.clientHeight, clamped = seen.current > max && el.scrollTop >= max - 1;
    if (seen.current !== null && el.scrollTop !== seen.current && !clamped) { capture(el); return; }
    const top = at.current && topOf(el, at.current);
    if (top !== null && Math.abs(top - el.scrollTop) >= 1) el.scrollTop = top;
    seen.current = el.scrollTop;
  };
  const onScroll = () => {
    const el = ref.current;
    if (!el?.clientHeight) return; // 떼어 낸 뒤에도 밀린 스크롤 이벤트가 온다.
    if (seen.current === null) hold(); else if (el.scrollTop !== seen.current) capture(el);
  };
  // 만지기 시작하면 다 채우지 못한 옛 자리 대신 지금 보이는 자리를 기준으로 삼는다.
  const settle = () => { if (at.current && seen.current !== null && topOf(ref.current, at.current) !== null) capture(ref.current); };
  useLayoutEffect(hold);
  useLayoutEffect(() => {
    const el = ref.current, observer = new ResizeObserver(hold);
    remember(id, at.current);
    observer.observe(el); observer.observe(el.firstElementChild);
    return () => { observer.disconnect(); if (el.clientHeight && seen.current !== null && el.scrollTop !== seen.current) capture(el); };
  }, []);
  return html`<div class="scroll" ref=${ref} onScroll=${onScroll} onPointerDown=${settle} onKeyDown=${settle}><div>${children}</div></div>`;
}
