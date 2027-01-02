import { api, html, Icon, Portrait, faceOf, toast, useEffect, useLayoutEffect, useRef, useState } from '/lib.js';

const HINT = '손잡이를 끌거나 화살표 단추로 옮기세요.';
const EDGE = 48, SPEED = 900; // 끌다가 목록 끝에 이만큼(px) 다가가면 그쪽으로 스크롤한다. 빠르기는 초당 px
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const names = (list) => `${list.slice(0, 2).join(', ')}${list.length > 2 ? ` 외 ${list.length - 2}개` : ''}`;
function moved(ids, from, to) {
  const next = [...ids];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
/** 고치던 순서를 지금 목록에 맞춘다. 사라진 것은 빼고 새로 생긴 것은 맨 아래에 둔다. */
const fit = (draft, ids) => [...draft.filter((id) => ids.includes(id)), ...ids.filter((id) => !draft.includes(id))];

/** 편집을 시작한 뒤 다른 곳에서 바뀐 것. 저장하기 전에 알아야 한다. */
function changes(base, projects, ids, order) {
  const added = projects.filter((p) => !base.ids.includes(p.id)).map((p) => p.name), gone = base.ids.filter((id) => !ids.includes(id)).map((id) => base.names.get(id));
  const now = ids.filter((id) => base.ids.includes(id)), then = base.ids.filter((id) => ids.includes(id));
  return [added.length > 0 && `새로 생겨 맨 아래에 둔 프로젝트: ${names(added)}`, gone.length > 0 && `목록에서 빠진 프로젝트: ${names(gone)}`,
    !same(now, then) && !same(ids, order) && '다른 화면에서 순서를 바꿨습니다. 저장하면 지금 보이는 순서로 덮어씁니다.'].filter(Boolean);
}

/**
 * 활성 일반 프로젝트의 순서 편집. 상태가 갱신되어도 고치던 순서는 여기 남고, 목록이 달라지면 맞추고 알린다.
 * projects: 허브가 준 순서의 목록. reload: 상태를 다시 읽고 끝나면 이행하는 함수
 */
export function useProjectOrder(projects, reload) {
  const [edit, set] = useState(null), [busy, setBusy] = useState(false), entry = useRef(null), back = useRef(false);
  const ids = projects.map((p) => p.id), order = edit && fit(edit.draft, ids);
  const close = () => { back.current = true; set(null); };
  useLayoutEffect(() => { if (!edit && back.current) { back.current = false; entry.current?.focus(); } }, [edit]);
  return {
    edit, busy, order, entry, close,
    notes: edit ? changes(edit.base, projects, ids, order) : [],
    start: () => set({ base: { ids, names: new Map(projects.map((p) => [p.id, p.name])) }, draft: ids, said: null, error: null }),
    move: (next, id) => {
      const draft = fit(next, ids), at = draft.indexOf(id); // 끄는 사이에 목록이 달라졌을 수 있다. 끌던 것이 사라졌으면 자리를 말하지 않는다.
      set((e) => e && { ...e, draft, error: null, said: at < 0 ? null : `${projects[ids.indexOf(id)].name}: ${draft.length}개 중 ${at + 1}번째` });
    },
    save: async () => {
      if (same(order, ids)) { close(); return; }
      setBusy(true);
      set((e) => ({ ...e, error: null }));
      try {
        await api('PUT', '/projects/order', { ids: order });
        await reload(); // 옛 순서가 잠깐 보이지 않게 새 상태를 받은 뒤에 닫는다.
        close();
        toast('프로젝트 순서를 저장했습니다');
      } catch (e) {
        set((x) => ({ ...x, error: e.message }));
        reload(); // 목록이 달라져 거절됐으면 무엇이 달라졌는지 보인다.
      } finally { setBusy(false); }
    },
  };
}

/** 목록 위에 고정되는 저장과 취소. 긴 목록을 내려도 보인다. */
export function OrderBar({ edit, notes, busy, save, close }) {
  const title = useRef(null);
  useLayoutEffect(() => { title.current.focus(); }, []);
  return html`<div class="order-bar"><header><h2 ref=${title} tabindex="-1">순서 편집</h2><button class="quiet" disabled=${busy} onClick=${close}>취소</button><button class="primary" disabled=${busy} onClick=${save}>${busy ? '저장 중' : '저장'}</button></header>
    <p class="order-said" role="status">${edit.said ?? HINT}</p>
    <div role="status">${notes.map((n) => html`<p key=${n} class="order-note">${n}</p>`)}</div>
    <div role="alert">${edit.error && html`<p class="order-note bad">저장하지 못했습니다. ${edit.error.replace(/\.?$/, '.')} 고친 순서는 그대로 있으니 확인하고 다시 저장하세요.</p>`}</div></div>`;
}

export function OrderList({ state, projects, order, busy, move }) {
  const list = useRef(null), grab = useRef(null), focus = useRef(null), known = useRef(new Map()), [drag, setDrag] = useState(null);
  for (const p of projects) known.current.set(p.id, p);
  // 끄는 동안에는 줄이 생기거나 사라지지 않는다. 그사이 달라진 것은 놓을 때 맞춘다.
  const ids = drag?.ids ?? order;

  const place = (g) => {
    const top = Math.min(g.end - g.height, Math.max(0, g.y - list.current.getBoundingClientRect().top - g.offset)), middle = (r) => r.top + r.height / 2;
    const to = g.from + g.rows.filter((r, i) => i > g.from && top + g.height > middle(r)).length - g.rows.filter((r, i) => i < g.from && top < middle(r)).length;
    return { top, to };
  };
  const scroll = (g, seconds) => {
    const pane = list.current.closest('.scroll'), view = pane.getBoundingClientRect(), box = list.current.getBoundingClientRect();
    const up = g.y < g.startY - 4 ? view.top + EDGE - g.y : 0, down = g.y > g.startY + 4 ? g.y - view.bottom + EDGE : 0;
    const step = (near, room) => Math.min(Math.max(0, room), Math.ceil(Math.min(1, near / EDGE) * SPEED * seconds));
    if (up > 0) pane.scrollTop -= step(up, pane.scrollTop); else if (down > 0) pane.scrollTop += step(down, box.bottom - view.bottom);
  };
  const end = (commit) => {
    const g = grab.current;
    if (!g) return;
    grab.current = null;
    cancelAnimationFrame(g.frame);
    const { to } = place(g);
    setDrag(null);
    if (commit && to !== g.from) move(moved(g.ids, g.from, to), g.ids[g.from]);
  };
  const begin = (e, from) => {
    if (grab.current || busy || e.button !== 0) return;
    const box = list.current.getBoundingClientRect(), rows = [...list.current.children].map((li) => { const r = li.getBoundingClientRect(); return { top: r.top - box.top, height: r.height }; });
    const g = grab.current = { ids, from, rows, pointer: e.pointerId, y: e.clientY, startY: e.clientY, offset: e.clientY - box.top - rows[from].top, height: rows[from].height, end: box.height, frame: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
    let last = performance.now();
    const tick = (now) => {
      scroll(g, Math.min(0.05, Math.max(0, now - last) / 1000));
      last = now;
      const next = place(g);
      setDrag((d) => (d && d.top === next.top && d.to === next.to ? d : { ids: g.ids, from, height: g.height, start: rows[from].top, ...next }));
      g.frame = requestAnimationFrame(tick);
    };
    g.frame = requestAnimationFrame(tick);
  };
  const mine = (e) => grab.current?.pointer === e.pointerId;
  useEffect(() => {
    const key = (e) => { if (e.key === 'Escape' && grab.current) { e.preventDefault(); end(false); } };
    addEventListener('keydown', key);
    return () => { removeEventListener('keydown', key); cancelAnimationFrame(grab.current?.frame); grab.current = null; };
  }, []);

  const step = (from, to, act) => {
    if (grab.current || busy || to < 0 || to >= ids.length || to === from) return;
    focus.current = { id: ids[from], act };
    move(moved(ids, from, to), ids[from]);
  };
  // 줄을 옮기면 브라우저가 초점을 잃는다. 누르던 단추로 돌리고, 끝에 닿아 꺼졌으면 반대쪽 단추로 간다.
  useLayoutEffect(() => {
    const f = focus.current, row = f && list.current.children[ids.indexOf(f.id)];
    focus.current = null;
    if (row) (row.querySelector(`[data-act=${f.act}]:not(:disabled)`) ?? row.querySelector('[data-act]:not(:disabled):not(.grip)'))?.focus();
  });
  const key = (e, i) => {
    const to = { ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: ids.length - 1 }[e.key];
    if (to === undefined || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    step(i, to, 'grip');
  };
  const shift = (i) => {
    if (!drag) return undefined;
    const y = i === drag.from ? drag.top - drag.start : i > drag.from && i <= drag.to ? -drag.height : i < drag.from && i >= drag.to ? drag.height : 0;
    return { transform: `translateY(${y}px)` };
  };
  return html`<ol ref=${list} class=${'order-list' + (drag ? ' dragging' : '')} aria-label="프로젝트 순서">${ids.map((id, i) => {
    const p = known.current.get(id);
    return html`<li key=${id} class=${drag?.from === i ? 'dragged' : undefined} style=${shift(i)}>
      <button class="ghost grip" data-act="grip" disabled=${busy} aria-label=${`${p.name} 끌어서 옮기기, 위아래 화살표 키로도 옮김`} title="끌어서 옮기기 (키보드: 위아래 화살표)"
        onPointerDown=${(e) => begin(e, i)} onPointerMove=${(e) => { if (mine(e)) grab.current.y = e.clientY; }} onPointerUp=${(e) => { if (mine(e)) { grab.current.y = e.clientY; end(true); } }}
        onPointerCancel=${(e) => { if (mine(e)) end(false); }} onLostPointerCapture=${(e) => { if (mine(e)) end(false); }} onKeyDown=${(e) => key(e, i)}><${Icon} name="grip" /></button>
      <${Portrait} who=${faceOf(state, p)} size="small" /><b title=${p.name}>${p.name}</b>
      <button class="ghost" data-act="up" disabled=${busy || i === 0} aria-label=${`${p.name} 위로`} title="위로" onClick=${() => step(i, i - 1, 'up')}><${Icon} name="up" /></button>
      <button class="ghost" data-act="down" disabled=${busy || i === ids.length - 1} aria-label=${`${p.name} 아래로`} title="아래로" onClick=${() => step(i, i + 1, 'down')}><${Icon} name="down" /></button></li>`;
  })}</ol>`;
}
