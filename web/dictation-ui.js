import { dictationIssue, startDictation } from '/dictation.js';
import { html, Icon, useLayoutEffect, useRef, useRoute, useState } from '/lib.js';

const NOTICED = 'aoz.dictation.noticed';
let noticed = false;
try { noticed = localStorage.getItem(NOTICED) === '1'; } catch { /* 저장 공간이 없으면 탭마다 한 번 안내한다 */ }

// 조합 중인 입력칸에 글을 끼워 넣으면 한글 조합이 깨진다.
let composing = null;
document.addEventListener('compositionstart', (e) => { composing = e.target; }, true);
document.addEventListener('compositionend', () => { composing = null; }, true);

/** 커서 자리에 넣을 글. 앞뒤 글과 붙으면 띄어 쓴다. */
function spaced(value, at, text) {
  const before = value.slice(0, at), after = value.slice(at);
  const lead = before && !/[\s([{"'“‘]$/.test(before) && !/^[.,!?…)\]}]/.test(text) ? ' ' : '';
  return lead + text + (after && !/^[\s.,!?…:;)\]}"'”’]/.test(after) ? ' ' : '');
}
/** 직접 입력한 것과 같은 길로 반영한다. 골라 둔 글은 지우지 않고 그 뒤에 넣는다. */
function insert(box, text) {
  const at = box.selectionEnd;
  box.setRangeText(spaced(box.value, at, text), at, at, 'end');
  box.dispatchEvent(new Event('input', { bubbles: true }));
}

const RUNNING = { starting: '마이크를 준비하는 중', listening: '듣는 중', stopping: '마무리하는 중', waiting: '입력 중인 글자를 마치면 넣습니다' };

/**
 * 입력칸 하나의 받아쓰기. 인식한 글은 따로 보여 주다가 끝날 때 확정된 것만 입력칸에 넣고, 보내지는 않는다.
 * `active`인 동안에는 전송을 막아야 한다. 입력칸을 그리는 컴포넌트에서 불러야 사라질 때도 그 초안에 남는다.
 */
export function useDictation(box) {
  const [view, show] = useState(null), live = useRef(null), mic = useRef(null), panel = useRef(null);
  const path = useRoute().join('/');

  /** 누른 버튼이 사라지거나 꺼져도 초점을 잃지 않게 한다. 터치에서는 키보드를 띄우지 않는다. */
  const refocus = () => {
    const at = document.activeElement, fine = matchMedia('(pointer: fine)').matches;
    if (panel.current?.contains(at) || (fine && at === document.body)) (fine ? box : mic).current?.focus({ preventScroll: true });
  };
  const close = (next = null) => { live.current = null; show(next); refocus(); };
  const message = (text, bad = false, lost = '') => ({ phase: 'message', text, bad, lost });
  /** 확정된 글을 넣고 남길 안내를 돌려준다. 확정되지 않은 말은 넣지 않고 안내에 보여 준다. */
  const settle = (s, text, bad) => {
    const final = s.final.trim();
    if (final) insert(box.current, final);
    return text ? message(final ? `${text} 확정된 글은 입력창에 넣었습니다.` : text, bad, s.interim.trim()) : final ? null : message('인식된 말이 없습니다.');
  };
  const end = (s, error) => {
    if (live.current !== s) return;
    s.control = null;
    if (s.final.trim() && composing === box.current) {
      show((v) => ({ ...v, phase: 'waiting', interim: '' }));
      // 다음 글자의 조합이 바로 이어질 수 있으므로 한 박자 뒤에 다시 본다.
      box.current.addEventListener('compositionend', () => setTimeout(() => end(s, error)), { once: true });
    } else close(settle(s, error, true));
  };
  const start = () => {
    const issue = dictationIssue();
    if (issue) return show(message(issue, true));
    if (!noticed) return show({ phase: 'ask' });
    const s = live.current = { final: '', interim: '', control: null };
    show({ phase: 'starting', final: '', interim: '' });
    const control = startDictation({
      onStart: () => { if (live.current === s) show((v) => ({ ...v, phase: 'listening' })); },
      onText: (final, interim) => { if (live.current === s) { Object.assign(s, { final, interim }); show((v) => ({ ...v, final, interim })); } },
      onEnd: (error) => end(s, error),
    });
    if (live.current === s) s.control = control; // 시작하지 못하면 돌아오기 전에 끝날 수 있다.
  };
  const agree = () => {
    noticed = true;
    try { localStorage.setItem(NOTICED, '1'); } catch { /* 이 탭에서는 다시 묻지 않는다 */ }
    close(); start();
  };
  const finish = () => {
    if (view?.phase !== 'listening') return;
    show({ ...view, phase: 'stopping' }); refocus();
    live.current.control.stop();
  };
  const cancel = () => { live.current?.control?.abort(); close(); };

  // 화면을 옮기거나 탭을 숨기거나 입력칸이 사라지면 마이크를 놓는다.
  useLayoutEffect(() => {
    const leave = () => {
      const s = live.current;
      if (!s) return;
      s.control?.abort();
      live.current = null;
      show(settle(s, '화면을 벗어나 받아쓰기를 멈췄습니다.'));
    };
    const hidden = () => { if (document.hidden) leave(); };
    document.addEventListener('visibilitychange', hidden);
    addEventListener('pagehide', leave);
    return () => { document.removeEventListener('visibilitychange', hidden); removeEventListener('pagehide', leave); leave(); };
  }, [path]);

  const active = Boolean(view && RUNNING[view.phase]);
  return { view, active, mic, panel, start, agree, finish, cancel };
}

/** 듣는 중에 다시 누르면 마친다. */
export function DictationButton({ of: d, disabled }) {
  return html`<button type="button" class="ghost dictation-mic" ref=${d.mic} title=${d.active ? '받아쓰기 마치기' : '음성으로 입력'} aria-label="음성으로 입력" aria-pressed=${d.active}
    disabled=${disabled && !d.active} onClick=${d.active ? d.finish : d.start}><${Icon} name="mic" /></button>`;
}

export function DictationPanel({ of: d }) {
  const { view } = d, heard = useRef(null), height = useRef(0);
  useLayoutEffect(() => {
    if (heard.current) heard.current.scrollTop = heard.current.scrollHeight;
    // 글이 늘어 커졌을 때만 따라간다. 그 밖에는 사람이 옮긴 스크롤을 건드리지 않는다.
    const now = d.panel.current?.offsetHeight ?? 0;
    if (now > height.current) d.panel.current.scrollIntoView({ block: 'nearest' });
    height.current = now;
  }, [view]);
  if (!view) return null;
  const { phase, final, interim } = view, button = (label, onClick, rest) => html`<button type="button" class="small" onClick=${onClick} ...${rest}>${label}</button>`;
  return html`<section class="dictation" ref=${d.panel} aria-label="받아쓰기">
    ${phase === 'ask' ? html`<p>받아쓰는 동안 브라우저가 음성을 외부 인식 서비스로 보낼 수 있습니다. 민감한 내용은 말하지 마세요. 이 안내는 처음 한 번만 나옵니다.</p>
      <div class="buttons">${button('듣기 시작', d.agree, { class: 'small primary' })}${button('닫기', d.cancel)}</div>`
    : phase === 'message' ? html`<div class="dictation-row"><p key=${view.text} role=${view.bad ? 'alert' : 'status'} class=${view.bad ? 'bad-text' : 'dim'}>${view.text}</p>${button('닫기', d.cancel)}</div>${view.lost && html`<p class="dictation-text"><span class="dim">확정되지 않은 말:</span> ${view.lost}</p>`}`
    : html`<div class="dictation-row"><span class="dictation-state" role="status"><i class=${`dot ${phase === 'listening' ? 'running' : 'queued'}`} aria-hidden="true" />${RUNNING[phase]}</span>
        <div class="buttons">${button('마치기', d.finish, { class: 'small primary', disabled: phase !== 'listening' })}${button('취소', d.cancel)}</div></div>
      <p class="dictation-text" ref=${heard}>${final || interim ? html`${final}${final && interim && !/\s$/.test(final) && !/^\s/.test(interim) ? ' ' : ''}<span class="dim">${interim}</span>` : html`<span class="dim">마치면 입력창에 넣습니다. 자동으로 보내지 않습니다.</span>`}</p>`}</section>`;
}
