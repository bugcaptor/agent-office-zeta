import { html, Icon, useEffect, useLayoutEffect, useRef, useState } from '/lib.js';
import { lastId } from '/chat-history.js';
import { exposed, many, present, readAll, useUnread } from '/unread.js';

const rowOf = (s, id) => s.querySelector(`[data-message-id="${id}"]`);

/**
 * mark: '여기부터 새 메시지'를 둘 줄. 돌아왔을 때의 첫 새 메시지에 두고, 읽어 내려가도 옮기지 않는다.
 * 맨 아래를 보고 있는 동안 온 말은 바로 읽으므로 선을 긋지 않는다.
 * bar: 읽지 않은 첫 메시지가 화면 밖에 있으면 그쪽을 가리키는 안내.
 */
export function useChatUnread(pid, history, scroller, stick) {
  const news = useUnread(pid), [mark, setMark] = useState(null), [bar, setBar] = useState(null);
  const open = useRef(false), met = useRef(false), started = useRef(0);
  const look = () => {
    const s = scroller.current;
    if (!s || !news) return;
    const first = news.first;
    let line = mark;
    if (!first) open.current = false;
    else if (!open.current && !(met.current && present() && stick.current)) { open.current = true; line = first; setMark(first); }
    met.current = true;
    const target = first ?? (line && started.current < line ? line : null);
    let next = null;
    if (target) {
      const row = rowOf(s, target), top = s.getBoundingClientRect().top;
      let way = '';
      if (row) {
        const box = row.getBoundingClientRect();
        if (present() && exposed(row, 'top')) started.current = Math.max(started.current, target);
        if (box.bottom <= top + 8 || (box.top < top && started.current < target)) way = 'up';
        else if (box.top >= top + s.clientHeight - 24) way = 'down';
      } else way = target > lastId(history.shown) ? 'down' : 'up';
      // 보고 있는 바로 아래에 온 말은 화면이 따라가는 사이에 안내하지 않는다.
      if (way && (open.current || !first)) next = { id: target, way, count: news.count };
    }
    setBar((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
  };
  const latest = useRef(look);
  latest.current = look;
  useLayoutEffect(look, [news, history, mark]);
  useEffect(() => {
    const check = () => latest.current(), s = scroller.current, timer = setInterval(check, 250);
    s.addEventListener('scroll', check, { passive: true });
    return () => { clearInterval(timer); s.removeEventListener('scroll', check); };
  }, []);
  return {
    mark, bar,
    /** 다 읽었거나 답을 보냈으면 선을 거둔다. 아직 읽지 않은 것이 있으면 둔다. */
    clear: () => { if (!news?.count) setMark(null); },
    skip: () => { if (news?.count) readAll([pid], 'messages'); started.current = Math.max(started.current, bar.id); setBar(null); },
  };
}

export const UnreadDivider = () => html`<div class="chat-unread-divider" role="separator" tabindex="-1" aria-label="여기부터 새 메시지"><span>여기부터 새 메시지</span></div>`;

/** 대화를 밀지 않게 위에 겹친다. */
export function UnreadBar({ bar, busy, onJump, onSkip }) {
  if (!bar) return null;
  const { count, way } = bar;
  return html`<div class="unread-bar"><div role="group" aria-label="읽지 않은 메시지">
    <button type="button" class="primary" disabled=${busy} onClick=${() => onJump(bar.id)}><span class=${way}><${Icon} name="up" /></span>${count ? `새 메시지 ${many(count)}개 보기` : '새 메시지 시작으로'}</button>
    <button type="button" disabled=${busy} onClick=${onSkip}>${count ? '모두 읽음' : '닫기'}</button></div></div>`;
}
