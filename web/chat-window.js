import { api, attempt, useLayoutEffect, useRef, useState } from '/lib.js';
import { extendHistory, followLatest, initialHistory, lastId, openHistory, updateHistory } from '/chat-history.js';

const nearBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

// Only allow automatic eviction above the viewport and never remove interactive content underneath a reader.
function canRemoveThrough(s, id) {
  const last = s.querySelector(`[data-message-id="${id}"]`);
  if (!last || last.getBoundingClientRect().bottom > s.getBoundingClientRect().top) return false;
  const row = (node) => node?.closest?.('[data-message-id]');
  const removed = (el) => el && s.contains(el) && Number(el.dataset.messageId) <= id;
  if (removed(row(document.activeElement)) || s.querySelector('.media-dialog[open]')) return false;
  for (const el of s.querySelectorAll('details[open], audio, video')) {
    if ((el.open || !el.paused || (el.currentTime > 0 && !el.ended)) && removed(row(el))) return false;
  }
  const selection = window.getSelection();
  if (selection?.rangeCount && !selection.isCollapsed) {
    // The first retained row also loses its divider when its predecessor is evicted.
    const dividers = '.chat-time-divider, .chat-unread-divider', next = last.nextElementSibling, range = selection.getRangeAt(0);
    for (let el = next?.matches(dividers) ? next : last; el?.matches(`[data-message-id], ${dividers}`); el = el.previousElementSibling) {
      if (range.intersectsNode(el)) return false;
    }
  }
  return true;
}

export function useChatWindow(pid, view, historyRequest, refresh) {
  const [history, setHistory] = useState(() => initialHistory(view.history));
  const model = useRef(history), scroller = useRef(null), stick = useRef(true), anchor = useRef(null), goal = useRef(null), pageBusy = useRef(false);
  const [paging, setPaging] = useState(false);
  function commit(next) {
    if (next !== model.current || historyRequest.current.after === undefined) {
      model.current = next;
      const watch = new Set();
      for (const list of [next.shown, next.latest]) for (const m of list) if (m.role === 'user' && m.state !== 1) watch.add(m.id);
      historyRequest.current = { after: lastId(next.latest), watch: [...watch] };
      setHistory(next);
    }
  }
  useLayoutEffect(() => {
    const s = scroller.current;
    commit(updateHistory(model.current, view.history, view.states, (id) => !pageBusy.current && stick.current && nearBottom(s) && canRemoveThrough(s, id)));
  }, [view.history]);
  useLayoutEffect(() => {
    const s = scroller.current;
    const bottom = () => {
      if (stick.current && s.scrollHeight - s.scrollTop - s.clientHeight >= 1) s.scrollTop = s.scrollHeight;
    };
    const observer = new ResizeObserver(bottom);
    observer.observe(s); observer.observe(s.querySelector('.thread'));
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const saved = anchor.current;
    anchor.current = null;
    if (saved?.el.isConnected) scroller.current.scrollTop += saved.el.getBoundingClientRect().top - saved.top;
    if (goal.current && reach(goal.current)) goal.current = null;
  }, [history]);
  useLayoutEffect(() => {
    // Replacing the first row with a same-height last row need not resize the thread.
    // Do this in the commit, before native scroll anchoring can report the old row's position as a user scroll.
    if (stick.current) { const s = scroller.current; s.scrollTop = s.scrollHeight; }
  }, [lastId(history.shown)]);
  /** 그 메시지를 화면 위쪽에 둔다. 앞에 구분선이 있으면 선부터 보인다. */
  const reach = (id) => {
    const s = scroller.current, row = s.querySelector(`[data-message-id="${id}"]`);
    if (!row) return false;
    const divider = row.previousElementSibling?.matches('.chat-unread-divider') ? row.previousElementSibling : null;
    stick.current = false;
    s.scrollTop += (divider ?? row).getBoundingClientRect().top - s.getBoundingClientRect().top - 12;
    (divider ?? s).focus({ preventScroll: true });
    return true;
  };
  const jump = async (id) => {
    if (pageBusy.current || reach(id)) return;
    pageBusy.current = true; setPaging(true);
    await attempt(async () => {
      const [before, after] = await Promise.all([`before=${id}`, `after=${id - 1}`].map((at) => api('GET', `/projects/${pid}/messages?page=1&${at}`)));
      if (!scroller.current) return;
      stick.current = false; goal.current = id;
      commit(openHistory(model.current, before, after));
      refresh();
    });
    pageBusy.current = false; if (scroller.current) setPaging(false);
  };
  const loadPage = async (direction) => {
    if (pageBusy.current) return;
    const rows = model.current.shown, cursor = direction === 'before' ? rows[0]?.id : lastId(rows);
    if (!cursor) return;
    pageBusy.current = true; setPaging(true);
    await attempt(async () => {
      const page = await api('GET', `/projects/${pid}/messages?page=1&${direction}=${cursor}`);
      const s = scroller.current;
      if (!s) return;
      stick.current = false;
      if (direction === 'before') {
        const el = s.querySelector('[data-message-id]');
        if (el && page.messages.length) anchor.current = { el, top: el.getBoundingClientRect().top };
      }
      commit(extendHistory(model.current, page, direction));
      // A pending row first seen in this page might have completed during the request.
      if (direction === 'after' || page.messages.some((m) => m.role === 'user' && m.state !== 1)) refresh();
    });
    pageBusy.current = false; if (scroller.current) setPaging(false);
  };
  const latest = async () => {
    if (pageBusy.current) return;
    pageBusy.current = true; setPaging(true);
    await attempt(async () => {
      const page = await api('GET', `/projects/${pid}/messages?page=1`);
      if (!scroller.current) return;
      stick.current = true;
      const current = model.current;
      commit(lastId(page.messages) > lastId(current.latest) ? initialHistory(page) : followLatest(current));
      refresh();
    });
    pageBusy.current = false; if (scroller.current) setPaging(false);
  };
  return { history, paging, loadPage, latest, jump, scroller, stick, onScroll: (e) => { stick.current = nearBottom(e.currentTarget); } };
}
