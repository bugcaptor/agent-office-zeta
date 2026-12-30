import { useMemo } from 'preact/hooks';
import { html, Markdown, Portrait, useBus, useLayoutEffect, useRef, useState, visible } from '/lib.js';
import { applyDelta } from '/chat-history.js';

// SSE fragments update a buffer; only the live reply subscribes and paints once per frame.
export function LiveReply({ pid, run, lead, hidden, refresh }) {
  const current = useRef({ id: run?.id, text: run?.text ?? '' }), pending = useRef(null), requested = useRef(null), frame = useRef(0);
  const [painted, paint] = useState(current.current);
  const schedule = () => {
    if (frame.current || hidden || painted === current.current) return;
    frame.current = requestAnimationFrame(() => { frame.current = 0; paint(current.current); });
  };
  const absorb = () => {
    const tail = pending.current;
    if (!tail || tail.runId !== current.current.id) return;
    const text = applyDelta(current.current.text, tail);
    if (text === null) return;
    current.current = { id: tail.runId, text }; pending.current = requested.current = null;
  };
  const recover = (id) => {
    if (requested.current === id) return;
    requested.current = id; refresh();
  };
  useLayoutEffect(() => {
    const id = run?.id, old = current.current, text = run?.text ?? '';
    if (old.id !== id || old.text.length < text.length) current.current = { id, text };
    const tail = pending.current;
    if (tail && ((tail.runId === old.id && old.id !== id) || (tail.runId === id && text.length >= tail.at + tail.text.length))) pending.current = null;
    requested.current = null;
    absorb();
    if (id && pending.current?.runId === id) recover(id);
    schedule();
  }, [run, hidden]);
  useLayoutEffect(() => () => cancelAnimationFrame(frame.current), []);
  useBus((e) => {
    if (e.type !== 'delta' || e.projectId !== pid) return;
    const old = current.current, text = old.id === e.runId ? applyDelta(old.text, e) : null;
    if (text !== null) {
      if (text !== old.text) current.current = { id: old.id, text };
      absorb(); schedule();
    } else {
      const tail = pending.current;
      const joined = tail?.runId === e.runId && e.at >= tail.at ? applyDelta(tail.text, { at: e.at - tail.at, text: e.text }) : null;
      pending.current = joined === null ? e : { ...tail, text: joined };
      recover(e.runId);
    }
  });
  const raw = painted.id === run?.id && painted.text.length >= (run?.text.length ?? 0) ? painted.text : run?.text ?? '';
  const text = useMemo(() => !hidden && raw ? visible(raw) : '', [raw, hidden]);
  if (!run || hidden) return null;
  return html`<article class="msg live-reply"><${Portrait} who=${lead} size="small" /><div class="said">${text ? html`<${Markdown} text=${text} previews=${false} />` : html`<p class="waiting">답을 준비하고 있습니다</p>`}</div></article>`;
}
