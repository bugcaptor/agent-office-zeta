import { html, Icon, useEffect, useRef } from '/lib.js';

function checkout(task, devices) {
  const w = task.worktree;
  if (w?.branch || w?.path) return { kind: 'worktree', label: w.status === 'integrated' ? '통합된 Worktree' : 'Worktree', branch: w.branch, path: w.path };
  // 요청·선행 작업 기록만으로 실제로 만들어진 Worktree라고 표시하지 않는다.
  if (w?.requested && w.status === 'empty') return { kind: 'pending', label: '치운 Worktree (변경 없음)' };
  if (w?.requested && w.status !== 'serial') return { kind: 'pending', label: 'Worktree 예정 (아직 만들지 않음)' };

  if (task.status !== 'queued' && task.checkout) return { kind: 'default', label: '기본 체크아웃', ...task.checkout };
  const actual = task.status !== 'queued' && task.claudeLaunch?.launchCwd;
  const folder = devices.find((d) => d.id === (task.executionDevice?.id ?? task.device_id))?.folders?.find((f) => f.id === task.folder_id);
  // 이전 기기의 실행 경로와 현재 등록 경로를 구분한다.
  return { kind: 'default', label: '기본 체크아웃', path: actual || folder?.path, registered: !actual && !!folder?.path };
}

export function TaskCheckout({ task, devices, surface }) {
  const { kind, label, branch, detached, path, registered } = checkout(task, devices);
  const id = `task-checkout-${surface}-${task.id}`, body = `${id}-facts`;
  const trigger = useRef(null), popup = useRef(null), timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  const show = () => {
    clearTimeout(timer.current);
    if (!popup.current.matches(':popover-open')) popup.current.showPopover({ source: trigger.current });
  };
  const hideAfterLeave = () => {
    clearTimeout(timer.current);
    // 아이콘에서 팝오버로 포인터를 옮길 수 있게 한다. 터치로 연 팝오버는 브라우저가 닫는다.
    timer.current = setTimeout(() => {
      const panel = popup.current, button = trigger.current;
      if (!panel?.matches(':popover-open') || button.matches(':focus-visible')) return;
      if (matchMedia('(any-hover: hover)').matches && (button.matches(':hover') || panel.matches(':hover'))) return;
      panel.hidePopover();
    }, 150);
  };
  const onPointerLeave = (e) => { if (e.pointerType === 'mouse') hideAfterLeave(); };

  return html`<div class="task-checkout" data-checkout=${kind}>
    <button type="button" class="ghost task-checkout-trigger" ref=${trigger} popovertarget=${id} aria-label=${`${label} 정보`} aria-describedby=${body}
      onPointerEnter=${(e) => { if (e.pointerType === 'mouse') show(); }} onPointerLeave=${onPointerLeave}
      onFocus=${(e) => { if (e.currentTarget.matches(':focus-visible')) show(); }} onBlur=${hideAfterLeave}>
      <${Icon} name=${kind === 'default' ? 'folder' : 'worktree'} />
    </button>
    <div class="task-checkout-popover" id=${id} popover="auto" ref=${popup} onPointerLeave=${onPointerLeave}>
      <p>${label}</p>
      <dl class="facts" id=${body}>
        <dt>${kind === 'default' ? '실행 시작 시 브랜치' : '작업 브랜치'}</dt><dd>${detached ? '브랜치 없음 (detached HEAD)' : branch ? html`<code>${branch}</code>` : '확인할 수 없음'}</dd>
        <dt>${registered ? '등록된 작업 폴더' : '작업 경로'}</dt><dd>${path ? html`<code>${path}</code>` : '확인할 수 없음'}</dd>
      </dl>
    </div>
  </div>`;
}
