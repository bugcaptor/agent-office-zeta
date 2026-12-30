function revealField() {
  const field = document.activeElement;
  if (!field?.matches('input, textarea, select, [contenteditable]')) return;
  const pane = field.closest('.scroll, .setup, dialog[open], #app > .welcome');
  if (!pane || pane.clientHeight >= pane.scrollHeight) return;
  const box = field.getBoundingClientRect(), view = pane.getBoundingClientRect();
  const top = view.top + pane.clientTop + 4, bottom = top + pane.clientHeight - 8;
  if (box.top < top || box.height > bottom - top) pane.scrollTop += box.top - top;
  else if (box.bottom > bottom) pane.scrollTop += box.bottom - bottom;
}

// Some mobile browsers resize only the visual viewport for the software keyboard.
// Fit the app to it at normal scale; at a pinched scale let the browser pan/zoom as usual.
export function fitMobileViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const mobile = matchMedia('(max-width: 720px), (pointer: coarse)');
  const root = document.documentElement;
  let frame = 0, previous = '', previousHeight = 0;
  const sync = () => {
    frame = 0;
    const layout = root.clientHeight;
    const height = Math.floor(vv.height);
    const fit = mobile.matches && Math.abs(vv.scale - 1) < 0.001 && height > 0 && layout - height > 1;
    const top = fit ? Math.min(layout - height, Math.max(0, Math.round(vv.offsetTop))) : 0;
    const next = fit ? `${height}:${top}:${layout}` : '';
    if (next === previous) return;
    previous = next;
    // When interactive-widget=resizes-content works, CSS's dynamic viewport is enough.
    for (const [key, value] of [['height', height], ['top', top], ['bottom', layout - height - top]]) {
      if (fit) root.style.setProperty(`--visible-${key}`, `${value}px`);
      else root.style.removeProperty(`--visible-${key}`);
    }
    // The browser can focus a field before our scroll pane shrinks. Reveal it in that pane,
    // not by scrolling the entire document or by refocusing it during an IME composition.
    if (fit && height !== previousHeight) revealField();
    previousHeight = fit ? height : 0;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
  vv.addEventListener('resize', schedule);
  vv.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('pageshow', schedule);
  mobile.addEventListener('change', schedule);
  sync();
}
