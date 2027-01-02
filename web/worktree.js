import { api, Confirm, Field, html, OUTCOME, taskStatus, useBusy, useData, useState, when } from '/lib.js';
import { INTEGRATION } from '/integration.js';
import { taskNumber } from '/task-number.js';

const STATUS = {
  requested: '요청됨', serial: '기존 방식으로 실행', waiting: '대기 중', preparing: '준비 중', running: '작업 중',
  ready: '통합 준비됨', dirty: '커밋되지 않은 변경 있음', empty: '변경 없음', failed: '실패', stopped: '중단',
  integrating: '통합 중', conflict: '통합 충돌', integrated: '통합됨',
};
/** 손대야 하는 통합. 무엇이 문제인지까지 적는다. 승인 없이 통합 중으로 남은 것은 기기가 결과를 정하지 못한 통합이다. */
const PROBLEM = { conflict: '통합 충돌', failed: '통합 실패', dirty: '통합 실패 (커밋되지 않은 변경)', integrating: '통합 결과 확인 필요' };
/** Worktree를 만들지 못한 대기. 저절로 다시 시도하는 것과 손대야 하는 것을 가르고, 일을 마친 뒤의 통합 대기와도 섞지 않는다. */
const SETUP = { retrying: 'Worktree 생성 재시도 대기', attention: 'Worktree 생성 불가, 조치 필요' };
export const worktreeStatus = (w) => w.setup ? SETUP[w.setup.state] : w.phase ? (w.phase === 'attention' && PROBLEM[w.status]) || INTEGRATION[w.phase] : !w.requested && w.status === 'serial' ? '조건 충족' : STATUS[w.status] ?? w.status;
/** 통합이 끝나지 않은 작업의 Worktree. 이때는 작업의 결과보다 통합의 단계가 지금의 상태다. */
export const integrating = (t) => t.worktree?.phase && t.worktree.phase !== 'integrated' ? t.worktree : null;
export const taskPhase = (t) => integrating(t) ? worktreeStatus(t.worktree) : t.status === 'queued' && t.held ? '보류' : t.worktree?.setup ? SETUP[t.worktree.setup.state] : OUTCOME[t.goal?.outcome] ?? taskStatus(t);
/** 정상 대기와 통합 중은 완료와 같은 색으로, 손대야 하는 것만 실패와 같은 색으로 칠한다. */
export const taskDot = (t) => { const w = integrating(t); return `dot ${w ? { approval: 'integration', queued: 'integration', integrating: 'integrating' }[w.phase] ?? 'blocked' : t.held ? 'held' : t.worktree?.setup?.state === 'attention' ? 'blocked' : t.worktree?.setup || t.hold ? 'held' : t.status}`; };
export const worktreeLabel = (w) => w.requested ? 'Git worktree' : '선행 작업';
const onOff = (value) => value ? '켜짐' : '꺼짐';
const approver = (by) => by === 'browser' ? '웹 사용자' : by === 'cli' ? 'CLI' : '프로젝트 총괄';
const source = (value) => value === 'project' ? '프로젝트 설정' : '전역 설정';

export function WorktreePolicy({ pid }) {
  const path = pid ? `/projects/${pid}/worktree` : '/worktree';
  const { data, error, reload } = useData(path, (e) => e.type === 'worktree-policy' && (!e.projectId || e.projectId === pid));
  const [edits, setEdits] = useState({}), [busy, run] = useBusy();
  const wrap = (body) => pid ? html`<fieldset><legend>Git worktree</legend>${body}</fieldset>` : html`<div class="stack">${body}</div>`;
  if (!data) return wrap(html`<p class=${error ? 'bad-text' : 'dim'}>${error ?? '불러오는 중'}</p>`);
  const values = pid ? data.override ?? { enabled: null, max: null } : data.global;
  const form = { ...values, ...edits };
  const patch = Object.fromEntries(Object.entries(edits).filter(([key, val]) => val !== values[key]));
  const change = (key, value) => setEdits((prev) => ({ ...prev, [key]: value }));
  const save = () => run(async () => {
    await api('PUT', path, patch);
    await reload();
    setEdits({});
  }, '정책을 저장했습니다');
  return wrap(html`
    <p class="dim">켜면 모든 작업을 별도 Git worktree에서 실행합니다. 읽기 권한 폴더에 맡긴 작업만 원본에서 읽기 전용으로 실행합니다. 격리할 수 없는 작업은 까닭을 보이며 기다리고, 원본에서 대신 실행하지 않습니다. 끝난 작업은 총괄이 확인하고 원래 브랜치에 통합합니다. 이미 원본에서 실행 중인 작업은 끝날 때까지 그대로 둡니다.</p>
    <div class="two">
      <${Field} label="worktree 사용"><select disabled=${busy} value=${form.enabled === null ? 'inherit' : form.enabled ? 'on' : 'off'} onChange=${(e) => change('enabled', e.target.value === 'inherit' ? null : e.target.value === 'on')}>
        ${pid && html`<option value="inherit">전역 설정 따르기 (${onOff(data.global.enabled)})</option>`}
        <option value="on">켜기</option><option value="off">끄기</option>
      </select><//>
      <${Field} label="동시 실행 상한"><select disabled=${busy} value=${form.max ?? 'inherit'} onChange=${(e) => change('max', e.target.value === 'inherit' ? null : Number(e.target.value))}>
        ${pid && html`<option value="inherit">전역 설정 따르기 (${data.global.max}개)</option>`}
        ${Array.from({ length: data.maxLimit }, (_, i) => html`<option value=${i + 1}>${i + 1}개</option>`)}
      </select><//>
    </div>
    <p class="dim">현재 적용: ${onOff(data.effective.enabled)} (${source(data.source.enabled)}) · 최대 ${data.effective.max}개 (${source(data.source.max)})</p>
    ${Object.keys(patch).length > 0 && html`<div class="buttons"><button type="button" class="primary" disabled=${busy} onClick=${save}>정책 저장</button><button type="button" class="quiet" disabled=${busy} onClick=${() => setEdits({})}>되돌리기</button></div>`}`);
}

export function TaskWorktree({ id, worktree: w, note, reload }) {
  const [busy, run] = useBusy();
  const post = (body) => async () => { await run(() => api('POST', `/tasks/${id}/integrate`, body)); await reload(); };
  const again = async () => { await run(() => api('POST', `/tasks/${id}/run`, {})); await reload(); };
  const setup = w.setup, approved = w.integration, waiting = approved?.state === 'waiting';
  const facts = [
    ['저장소', w.repo], ['worktree 경로', w.path], ['작업 브랜치', w.branch], ['기준 브랜치', w.baseBranch], ['기준 커밋', w.base],
    ['확인한 커밋', w.head], ['승인한 커밋', approved?.head], ['통합 커밋', w.integratedHead !== w.head ? w.integratedHead : null], ['바뀐 경로', w.changedPaths?.join(', ')], ['작업 범위', w.paths?.join(', ')], ['선행 작업', w.dependsOn?.map(taskNumber).join(', ')],
  ].filter(([, value]) => value);
  return html`<section class="stack" data-row="worktree"><h3>${worktreeLabel(w)} · ${worktreeStatus(w)}</h3>
    ${(w.reason ?? note) && html`<p class=${w.phase === 'attention' || setup?.state === 'attention' ? 'bad-text' : 'dim'}>${w.reason ?? note}</p>`}
    ${setup?.attempts > 0 && html`<div class="buttons"><button type="button" disabled=${busy} onClick=${again}>Worktree 다시 만들기</button><small>${setup.attempts}번 실패했습니다.${setup.nextAt ? ` ${when(setup.nextAt)}에 저절로 다시 시도합니다.` : ''}</small></div>`}
    ${facts.length > 0 && html`<dl class="facts">${facts.map(([label, value]) => html`<dt>${label}</dt><dd><code>${value}</code></dd>`)}</dl>`}
    ${approved && html`<p class="dim">승인: ${approver(approved.approvedBy)}, ${when(approved.approvedAt)}. 다시 승인하지 않아도 됩니다.${waiting ? ' 이어서 지시하면 승인을 거둡니다.' : ''}</p>`}
    ${waiting && html`<div class="buttons"><${Confirm} key="cancel" type="button" disabled=${busy} label="통합 승인 거두기" again="승인 거두기 확인" onConfirm=${post({ cancel: true })} /></div>`}
    ${w.canIntegrate && html`<div class="buttons"><${Confirm} key=${w.head} type="button" disabled=${busy} label=${w.status === 'integrating' ? '통합 결과 다시 확인' : w.phase === 'attention' ? '다시 통합' : '원래 브랜치에 통합'} again="통합 확인" onConfirm=${post({ head: w.head })} /></div>`}
  </section>`;
}
