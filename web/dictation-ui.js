import { browserDictationStatus, installBrowserDictation, startDictation } from '/dictation.js';
import { html, Icon, useLayoutEffect, useNow, useRef, useRoute, useState } from '/lib.js';
import { localDictationIssue, startLocalDictation } from '/local-dictation.js';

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

const LIMIT = 120; // 허브가 한 번에 받는 녹음의 길이(초)
const RUNNING = { starting: '마이크를 준비하는 중', listening: '듣는 중', stopping: '마무리하는 중', processing: '허브에서 변환하는 중', waiting: '입력 중인 글자를 마치면 넣습니다' };
const stateOf = (v) => (v.way === 'hub' && v.phase === 'listening' ? '녹음 중' : RUNNING[v.phase]);
const UNKNOWN = '사용할 수 있는지 확인하지 못했습니다. 잠시 뒤 다시 시도하세요.';
const INSTALLING = { issue: '한국어 모델을 설치하는 중입니다.', canInstall: false, downloading: true };

// 마이크는 하나다. 두 방식의 모듈은 서로를 모르므로 여기서 한 번에 하나만 시작한다.
let owner = null;

// 상자를 닫았다 열거나 다른 입력창에서 눌러도 설치는 한 번만 요청한다.
let installing = null;
const unknown = () => ({ issue: UNKNOWN, canInstall: false, downloading: false });
const install = () => (installing ??= installBrowserDictation().catch(unknown).finally(() => { installing = null; }));

/**
 * 입력칸 하나의 받아쓰기. 인식한 글은 따로 보여 주다가 끝날 때 확정된 것만 입력칸에 넣고, 보내지는 않는다.
 * `active`인 동안에는 전송을 막아야 한다. 입력칸을 그리는 컴포넌트에서 불러야 사라질 때도 그 초안에 남는다.
 */
export function useDictation(box) {
  const [view, show] = useState(null), live = useRef(null), asking = useRef(null), mic = useRef(null), panel = useRef(null);
  const path = useRoute().join('/');

  /** 누른 버튼이 사라지거나 꺼져도 초점을 잃지 않게 한다. 터치에서는 키보드를 띄우지 않는다. */
  const refocus = () => {
    const at = document.activeElement, fine = matchMedia('(pointer: fine)').matches;
    if (panel.current?.contains(at) || at === mic.current || (fine && at === document.body)) (fine ? box : mic).current?.focus({ preventScroll: true });
  };
  const release = () => { if (owner === live.current) owner = null; live.current = asking.current = null; };
  const close = (next = null) => { release(); show(next); refocus(); };
  const step = (s, phase, more) => { if (live.current === s) { s.phase = phase; show((v) => ({ ...v, phase, ...more })); } };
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
    if (owner === s) owner = null;
    if (s.final.trim() && composing === box.current) {
      step(s, 'waiting', { interim: '' });
      // 다음 글자의 조합이 바로 이어질 수 있으므로 한 박자 뒤에 다시 본다.
      box.current.addEventListener('compositionend', () => setTimeout(() => end(s, error)), { once: true });
    } else close(settle(s, error, true));
  };

  /** 두 방식을 따로 확인해 먼저 답한 쪽부터 쓸 수 있게 한다. 상자를 닫거나 화면을 옮긴 뒤의 답은 버린다. */
  const open = () => {
    const put = asking.current = (more) => { if (asking.current === put) show((v) => ({ ...v, ...more })); };
    show({ phase: 'choose', device: installing ? INSTALLING : undefined });
    localDictationIssue().catch(() => UNKNOWN).then((hub) => put({ hub }));
    (installing ?? browserDictationStatus().catch(unknown)).then((device) => put({ device }));
  };
  const recheck = () => {
    const put = asking.current;
    put({ device: undefined });
    panel.current.focus({ preventScroll: true });
    browserDictationStatus().catch(unknown).then((device) => put({ device }));
  };
  /** 브라우저는 누른 직후에만 설치를 허용하므로 맨 먼저 부른다. 끝나도 듣기를 시작하지 않는다. */
  const setup = () => {
    const done = install(), put = asking.current;
    put({ device: INSTALLING });
    panel.current.focus({ preventScroll: true }); // 누른 버튼은 사라진다.
    done.then((device) => put({ device }));
  };

  /** 사용자가 고른 방식으로만 시작한다. 실패해도 다른 방식으로 바꾸지 않는다. */
  const start = (way) => {
    if (owner) return close(message('이미 다른 받아쓰기가 진행 중입니다. 먼저 끝낸 뒤 다시 시작하세요.', true));
    asking.current = null;
    const s = owner = live.current = { way, phase: 'starting', final: '', interim: '', control: null };
    show({ phase: 'starting', way, final: '', interim: '' });
    const control = (way === 'hub' ? startLocalDictation : startDictation)({
      onStart: () => step(s, 'listening', { since: Date.now() }),
      onText: (final, interim) => { if (live.current === s) { Object.assign(s, { final, interim }); show((v) => ({ ...v, final, interim })); } },
      onProcessing: () => { step(s, 'processing'); refocus(); }, // 120초가 되어 저절로 마칠 때도 온다.
      onEnd: (error) => end(s, error),
    });
    if (live.current !== s) return; // 시작하지 못하면 돌아오기 전에 끝날 수 있다.
    s.control = control;
    if (panel.current?.contains(document.activeElement)) mic.current?.focus({ preventScroll: true }); // 한 번 더 누르면 마친다.
  };
  const finish = () => {
    const s = live.current;
    if (s?.phase !== 'listening') return;
    step(s, 'stopping'); refocus();
    s.control.stop();
  };
  const cancel = () => { live.current?.control?.abort(); close(); };

  // 화면을 옮기거나 탭을 숨기거나 입력칸이 사라지면 마이크를 놓는다. 허브가 변환하는 동안에는 이미 놓았으므로 탭만 숨겼을 때는 이어 간다.
  useLayoutEffect(() => {
    const leave = () => {
      const s = live.current;
      if (!s) return;
      s.control?.abort();
      release();
      show(settle(s, s.way !== 'hub' || s.phase === 'waiting' ? '화면을 벗어나 받아쓰기를 멈췄습니다.'
        : s.phase === 'processing' ? '화면을 벗어나 허브의 변환을 취소했습니다.' : '화면을 벗어나 녹음을 버렸습니다. 허브로 보내지 않았습니다.'));
    };
    const hidden = () => { if (document.hidden && !(live.current?.way === 'hub' && live.current.phase === 'processing')) leave(); };
    document.addEventListener('visibilitychange', hidden);
    addEventListener('pagehide', leave);
    return () => { document.removeEventListener('visibilitychange', hidden); removeEventListener('pagehide', leave); leave(); asking.current = null; show((v) => (v?.phase === 'choose' ? null : v)); };
  }, [path]);

  const active = Boolean(view && RUNNING[view.phase]);
  return { view, active, mic, panel, open, recheck, setup, start, finish, cancel };
}

/** 듣는 중에 다시 누르면 마친다. */
export function DictationButton({ of: d, disabled }) {
  const choosing = d.view?.phase === 'choose';
  return html`<button type="button" class="ghost dictation-mic" ref=${d.mic} title=${d.active ? '받아쓰기 마치기' : '음성으로 입력'} aria-label="음성으로 입력" aria-pressed=${d.active} aria-expanded=${Boolean(d.view)}
    disabled=${disabled && !d.active} onClick=${d.active ? d.finish : choosing ? d.cancel : d.open}><${Icon} name="mic" /></button>`;
}

const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
function Elapsed({ since }) {
  const now = useNow(1000);
  return html`<span class="dictation-time" role="timer">${clock(Math.min(LIMIT, Math.max(0, Math.floor((now - since) / 1000))))} / ${clock(LIMIT)}</span>`;
}

const Small = ({ label, primary, ...rest }) => html`<button type="button" class=${primary ? 'small primary' : 'small'} ...${rest}>${label}</button>`;

/** 허브가 기본이고, 기기 내 인식은 사용자가 직접 고를 때만 쓴다. */
function Ways({ of: d, disabled }) {
  const { hub, device } = d.view;
  return html`<ul class="dictation-ways">
    <li><div><b>Office 허브에서 변환</b><small role="status">${hub === undefined ? '사용할 수 있는지 확인하는 중' : hub || `마치면 이 Office 허브로 음성을 보내 변환합니다. 그 전에는 보내지 않습니다. ${LIMIT}초가 되면 저절로 마칩니다.`}</small></div>
      ${hub === '' && html`<${Small} key="hub" label="녹음 시작" primary disabled=${disabled} onClick=${() => d.start('hub')} />`}</li>
    <li><div><b>이 기기에서 인식</b><small role="status">${!device ? '사용할 수 있는지 확인하는 중' : device.issue || '브라우저가 이 기기 안에서만 음성을 처리합니다.'}${device?.canInstall && !device.issue.includes('다운로드') && ' 누르면 브라우저가 모델을 다운로드할 수 있습니다.'}</small></div>
      ${device?.issue === '' ? html`<${Small} key="device" label="듣기 시작" disabled=${disabled} onClick=${() => d.start('device')} />`
      : device?.canInstall ? html`<${Small} key="install" label="한국어 모델 설치" onClick=${d.setup} />`
      : device?.downloading && device !== INSTALLING && html`<${Small} key="recheck" label="다시 확인" onClick=${d.recheck} />`}</li></ul>`;
}

const NOTE = {
  hub: '마치면 허브로 보내 변환합니다. 글은 변환이 끝난 뒤 입력창에 들어가고, 메시지로 자동 전송되지 않습니다.',
  processing: '녹음은 끝났습니다. 변환한 글은 이 입력창에 넣습니다. 다른 탭을 봐도 이어지지만, 이 화면을 벗어나면 취소됩니다.',
  device: '마치면 입력창에 넣습니다. 자동으로 보내지 않습니다.',
};
export function DictationPanel({ of: d, disabled }) {
  const { view } = d, heard = useRef(null), height = useRef(0);
  useLayoutEffect(() => {
    if (heard.current) heard.current.scrollTop = heard.current.scrollHeight;
    // 글이 늘어 커졌을 때만 따라간다. 그 밖에는 사람이 옮긴 스크롤을 건드리지 않는다.
    const now = d.panel.current?.offsetHeight ?? 0;
    if (now > height.current) d.panel.current.scrollIntoView({ block: 'nearest' });
    height.current = now;
  }, [view]);
  if (!view) return null;
  const { phase, way, final, interim } = view, recording = way === 'hub' && phase === 'listening';
  return html`<section class=${`dictation ${phase === 'choose' ? 'choose' : ''}`} ref=${d.panel} tabindex="-1" aria-label="받아쓰기">
    ${phase === 'choose' ? html`<div class="dictation-row"><b>음성으로 입력</b><${Small} label="닫기" onClick=${d.cancel} /></div><${Ways} of=${d} disabled=${disabled} />`
    : phase === 'message' ? html`<div class="dictation-row"><p key=${view.text} role=${view.bad ? 'alert' : 'status'} class=${view.bad ? 'bad-text' : 'dim'}>${view.text}</p><${Small} label="닫기" onClick=${d.cancel} /></div>${view.lost && html`<p class="dictation-text"><span class="dim">확정되지 않은 말:</span> ${view.lost}</p>`}`
    : html`<div class="dictation-row"><span class="dictation-state"><i class=${`dot ${phase === 'listening' || phase === 'processing' ? 'running' : 'queued'}`} aria-hidden="true" /><span role="status">${stateOf(view)}</span>${recording && html` <${Elapsed} since=${view.since} />`}</span>
        <div class="buttons">${phase !== 'processing' && html`<${Small} key="finish" label="마치기" primary disabled=${phase !== 'listening'} onClick=${d.finish} />`}<${Small} key="cancel" label="취소" onClick=${d.cancel} /></div></div>
      <p class="dictation-text" ref=${heard}>${final || interim ? html`${final}${final && interim && !/\s$/.test(final) && !/^\s/.test(interim) ? ' ' : ''}<span class="dim">${interim}</span>` : html`<span class="dim">${NOTE[phase === 'processing' ? phase : way]}</span>`}</p>`}</section>`;
}
