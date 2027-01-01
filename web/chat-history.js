// Only the displayed window and the current 50-message tail live in the browser.
export const PAGE = 50;
export const lastId = (rows) => rows.at(-1)?.id ?? 0;

export function initialHistory({ messages, more }) {
  return { latest: messages, latestOlder: more, shown: messages, older: more, budget: PAGE, newer: false, knownNewerAfter: null };
}

function applyStates(rows, states) {
  let next = rows;
  rows.forEach((m, i) => {
    const state = states.get(m.id);
    if (state === undefined || state === m.state) return;
    if (next === rows) next = rows.slice();
    next[i] = { ...m, state };
  });
  return next;
}

export function updateHistory(prev, page, stateRows, canTrim) {
  const states = new Map(stateRows.map(({ id, state }) => [id, state]));
  const tip = lastId(prev.latest), shownTip = lastId(prev.shown);
  const added = page.messages.filter((m) => m.id > tip);
  // A burst or reconnect can advance by more than one page. Do not splice across the missing range.
  const gap = page.more && page.messages[0]?.id > tip;
  const tail = gap ? added : prev.latest.concat(added), latest = applyStates(added.length ? tail.slice(-PAGE) : prev.latest, states);
  const latestOlder = prev.latestOlder || gap || tail.length > PAGE;
  const incoming = added.filter((m) => m.id > shownTip);
  let shown = applyStates(prev.shown, states), older = prev.older;
  if (incoming.length && shownTip >= tip && (!gap || page.messages[0].id <= shownTip)) {
    const count = shown.length + incoming.length;
    const trim = Math.max(0, count - prev.budget);
    if (trim && trim < shown.length && canTrim(shown[trim - 1].id)) {
      shown = shown.slice(trim).concat(incoming); older = true;
    } else if (count <= prev.budget + PAGE) {
      // Keep what the reader sees (or has selected/playing). Further arrivals will wait behind the newer buttons.
      shown = shown.concat(incoming);
    }
  }
  const newer = lastId(latest) > lastId(shown) || prev.knownNewerAfter === lastId(shown);
  if (latest === prev.latest && shown === prev.shown && newer === prev.newer) return prev;
  return { ...prev, latest, latestOlder, shown, older, newer };
}

export function extendHistory(prev, page, direction) {
  const first = prev.shown[0]?.id ?? Infinity, last = lastId(prev.shown);
  const rows = page.messages.filter(({ id }) => direction === 'before' ? id < first : id > last);
  const before = direction === 'before', shown = before ? rows.concat(prev.shown) : prev.shown.concat(rows);
  const knownNewerAfter = before ? prev.knownNewerAfter : page.more ? lastId(shown) : null;
  return { ...prev, shown, budget: Math.max(prev.budget + rows.length, shown.length), older: before ? page.more : prev.older,
    knownNewerAfter, newer: knownNewerAfter === lastId(shown) || lastId(prev.latest) > lastId(shown) };
}

/** 읽지 않은 첫 메시지의 앞뒤 한 쪽씩으로 창을 옮긴다. */
export function openHistory(prev, before, after) {
  const shown = before.messages.concat(after.messages), knownNewerAfter = after.more ? lastId(shown) : null;
  return { ...prev, shown, older: before.more, budget: Math.max(PAGE, shown.length), knownNewerAfter, newer: !!knownNewerAfter || lastId(prev.latest) > lastId(shown) };
}

export function followLatest(prev) { return initialHistory({ messages: prev.latest, more: prev.latestOlder }); }

/** The daemon appends at UTF-16 offsets. An HTTP snapshot can overlap any queued SSE fragment. */
export function applyDelta(text, { at, text: delta }) {
  if (at > text.length) return null;
  const overlap = Math.min(text.length - at, delta.length);
  if (text.slice(at, at + overlap) !== delta.slice(0, overlap)) return null;
  return text + delta.slice(overlap);
}
