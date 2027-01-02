import { randomUUID } from 'node:crypto';
import { taskNumber } from '../../web/task-number.js';
import { effectiveAccess, enforcesRead, type WorktreeResult, type WorktreeSpec } from '../cli/types.ts';
import { foldPath, pathSetsOverlap, sameWorkspace, scopesOverlap, sharedAcrossDevices, validEditPath, workspaceOverlap, type Workspace } from '../cli/workspace.ts';
import { isWorktreeMax, readConfig, saveConfig, WORKTREE_MAX, type WorktreeOverride } from '../config.ts';
import { errorText, HttpError } from '../util.ts';
import type { Devices, DeviceView } from './devices.ts';
import type { RunRow, Store, Task } from './store.ts';
import { BACKOFF, failed, LIMIT, restarted, setupWait, type Setup } from './worktree-setup.ts';

export type { Record as WorktreeRecord };
export interface WorktreeInput { worktree?: unknown; paths?: unknown; dependsOn?: unknown }
type State = 'requested' | 'serial' | 'waiting' | 'preparing' | 'running' | 'ready' | 'dirty' | 'empty' | 'failed' | 'stopped' | 'integrating' | 'conflict' | 'integrated';
/** 통합을 승인한 커밋. 원본이 비기를 기다리거나 기기의 결과를 확인하는 동안만 남는다. */
interface Approval { head: string; actor: string; at: number; /** 승인한 차례. 벽시계가 바뀌어도 지킨다 */ order: number; /** 승인을 거두면 돌아갈 상태 */ from: State; reason?: string }
interface Record {
  /** 작업을 맡기며 청했는지. 정책 때문에 쓴 Worktree는 spec만 남는다 */
  requested: boolean; paths: string[]; dependsOn: number[]; status: State; reason?: string;
  spec?: WorktreeSpec; workspace?: Workspace; result?: WorktreeResult; resultRun?: string; retryIntegration?: boolean; integratedHead?: string; approval?: Approval;
  /** 커밋 없이 완료해 체크아웃을 치운다. 이어서 일하면 새로 만든다 */
  released?: true;
  /** 통합하려다 충돌하거나 실패했다. 이어서 일하거나 통합하면 지운다 */
  unmerged?: true;
  /** 체크아웃을 열지 못하고 있다. 열면 지운다 */
  setup?: Setup;
}
interface Inspection { repo?: string; reason?: string; unsupported?: boolean; workspace?: Workspace; /** 진행 중인 Git 조작 때문에 거절했다. 끝나면 저절로 풀린다 */ busy?: true }
interface Probe { seen: number; result?: Inspection; error?: string }
interface Claim { folderPath?: string; repo?: string; workspace?: Workspace }
export interface WorktreePlan extends Claim { spec?: WorktreeSpec; /** 작업에 적은 수정 범위 */ paths?: string[]; /** 기기가 원본 작업과 Worktree를 함께 돌린다 */ parallel?: boolean; /** 폴더 권한이 읽기다. 기기도 읽기로만 돌린다 */ readOnly?: true; waiting?: string; checking?: true; /** 설정이나 요청을 바꾸기 전에는 풀리지 않는 대기 */ stuck?: true }
type Place = Pick<Task, 'device_id' | 'folder_id'>;
interface Pending extends Claim { id: number; device_id: string; folder_id: string; record: Record }
/** 통합을 거절한 기기나 답하지 않은 기기에 다시 묻기까지 */
const RETRY_MS = 15_000;
const BUSY = '원본/공유 Git 저장소의 작업 완료 대기';
/** 기기가 Git에 손대기 전에 잠금 때문에 거절한 답 */
const DEVICE_BUSY = /^(?:The repository is busy|This worktree already has an active operation)/;
const OUTDATED = '실행 기기의 AOZ가 구버전이라';
const UPDATE = '그 기기의 AOZ를 업데이트하면 저절로 시작합니다';
/** 격리하지 못한 까닭 뒤에 붙인다. 쓰기 작업을 원본에서 대신 실행하지 않는다. */
const remedy = (i: Inspection) => i.unsupported ? '실행 기기에 Git 2.38 이상을 설치하세요' : !i.repo ? '그 폴더를 Git 저장소로 만들어 첫 커밋을 하거나, 커밋이 있는 Git 저장소의 루트를 연결하세요'
  : '실행 기기의 원본에서 원인을 해결하면 저절로 시작합니다';
const INHERIT = { enabled: null, max: null } satisfies WorktreeOverride;

function resourceOverlap(aDevice: string, a: Claim, bDevice: string, b: Claim) {
  if (aDevice !== bDevice) return sharedAcrossDevices(a.workspace ?? a, b.workspace ?? b);
  return workspaceOverlap(a.workspace ?? a, b.workspace ?? b) ||
    (!a.workspace && !a.repo) || (!b.workspace && !b.repo);
}

/** 이 값을 알리지 않는 기기는 원본 작업과 Worktree를 함께 잠근다. 모르는 값도 지원하지 않는 것으로 본다. */
const parallel = (d: DeviceView | null) => d?.worktreeParallel === 1;
/** 같은 원본 체크아웃인 것을 확인했고, 적어 둔 수정 범위가 겹치지 않는 원본 작업과 Worktree 작업인지 */
function apart(main: Pick<WorktreePlan, 'workspace' | 'paths'>, tree: { workspace?: Workspace; spec: WorktreeSpec }): boolean {
  const a = main.workspace, b = tree.workspace;
  return !!a?.repo && !!a.repoId && !!a.folderId && !!b && sameWorkspace(a, b) && foldPath(a.repo) === foldPath(tree.spec.repo) && tree.spec.paths.length > 0 && !pathSetsOverlap(main.paths ?? [], tree.spec.paths);
}

/** Persistent task allocation (never derive a checkout to reuse from a worker's output). */
export class Worktrees {
  private probes = new Map<string, Probe>();
  private merging = new Set<number>();
  private retry = new Map<number, number>();
  /** 누가 까닭을 풀어야 배정할 수 있는 대기 작업. 배정을 볼 때마다 다시 정한다. */
  private stuck = new Set<number>();
  /** 저장소가 비어 있어도 통합을 시작할 수 없는 까닭. auto: 승인한 뒤 저절로 시작하는 통합 */
  hold: (t: Task, auto: boolean) => string | undefined = () => undefined;
  private store: Store;
  private devices: Devices;
  private wake: () => void;
  constructor(store: Store, devices: Devices, wake: () => void) { this.store = store; this.devices = devices; this.wake = wake; }

  globalView() { return this.policy(); }
  projectView(pid: string) { return this.policy(pid); }
  private policy(pid?: string) {
    const c = readConfig(), override = pid ? c.projectWorktrees[pid] ?? INHERIT : null;
    return { global: c.worktree, override, effective: { enabled: override?.enabled ?? c.worktree.enabled, max: override?.max ?? c.worktree.max },
      source: { enabled: override?.enabled == null ? 'global' : 'project', max: override?.max == null ? 'global' : 'project' }, maxLimit: WORKTREE_MAX };
  }
  set(pid: string | undefined, patch: unknown) {
    if (pid && !this.store.project(pid)) throw new HttpError(404, '없는 프로젝트입니다');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some((k) => k !== 'enabled' && k !== 'max')) throw new HttpError(400, 'enabled 또는 max를 지정하세요');
    const { enabled, max } = patch as WorktreeOverride, c = readConfig();
    if (enabled !== undefined && typeof enabled !== 'boolean' && !(pid && enabled === null)) throw new HttpError(400, 'enabled는 true/false 또는 프로젝트 상속(null)이어야 합니다');
    if (max !== undefined && !isWorktreeMax(max) && !(pid && max === null)) throw new HttpError(400, `max는 1–${WORKTREE_MAX}의 정수 또는 프로젝트 상속(null)이어야 합니다`);
    if (pid) {
      const projectWorktrees = { ...c.projectWorktrees }, old = projectWorktrees[pid] ?? INHERIT;
      const next = { enabled: enabled === undefined ? old.enabled : enabled, max: max === undefined ? old.max : max };
      if (next.enabled === null && next.max === null) delete projectWorktrees[pid];
      else projectWorktrees[pid] = next;
      saveConfig({ projectWorktrees });
    } else saveConfig({ worktree: { enabled: enabled ?? c.worktree.enabled, max: max ?? c.worktree.max } });
    return this.policy(pid);
  }
  forgetProject(pid: string): void {
    const c = readConfig();
    if (!Object.hasOwn(c.projectWorktrees, pid)) return;
    const projectWorktrees = { ...c.projectWorktrees };
    delete projectWorktrees[pid];
    saveConfig({ projectWorktrees });
  }

  prepare(pid: string, a: WorktreeInput): Record | null {
    if (a.worktree !== undefined && typeof a.worktree !== 'boolean') throw new HttpError(400, 'worktree는 true/false이어야 합니다');
    const paths = a.paths ?? [], deps = this.dependsOn(pid, a.dependsOn ?? []);
    if (!Array.isArray(paths) || paths.length > 40 || !paths.every(validEditPath))
      throw new HttpError(400, 'paths는 저장소 기준 상대 파일 또는 디렉터리 경로 배열이어야 합니다 (최대 40개)');
    if (!a.worktree && !deps.length && !paths.length) return null;
    return { requested: a.worktree === true, paths: [...new Set<string>(paths)], dependsOn: deps, status: 'requested' };
  }
  private dependsOn(pid: string, deps: unknown): number[] {
    if (!Array.isArray(deps) || deps.length > 40 || deps.some((n) => !Number.isSafeInteger(n) || n <= 0 || this.store.task(n)?.project_id !== pid))
      throw new HttpError(400, 'dependsOn은 같은 프로젝트의 기존 작업 번호 배열이어야 합니다 (최대 40개)');
    return [...new Set<number>(deps)];
  }
  /** 대기 작업의 선행 작업을 바꾼다. 서로 기다리게 만들지는 않는다. */
  setDependencies(t: Task, value: unknown): void {
    const deps = this.dependsOn(t.project_id, value), seen = new Set<number>(), look = [...deps];
    for (let id = look.pop(); id !== undefined; id = look.pop()) {
      if (id === t.id) throw new HttpError(400, '작업이 서로를 기다리게 됩니다');
      if (!seen.has(id)) { seen.add(id); look.push(...(this.record(id)?.dependsOn ?? [])); }
    }
    this.save(t.id, { ...(this.record(t.id) ?? { requested: false, paths: [], status: 'requested' }), dependsOn: deps });
  }

  enabled(pid: string): boolean { return this.policy(pid).effective.enabled; }
  /** 원본을 고치던 실행이 조회 결과나 실행 중에 받은 지시로 이어지는 중인지. 고치던 것을 두고 옮기지 않게 끝날 때까지 원본에 둔다. */
  private midway(id: number): boolean {
    return !!this.store.one(`SELECT 1 FROM task_log l JOIN runs r ON r.id=CASE WHEN json_valid(l.body) THEN coalesce(json_extract(l.body,'$.hostRun'),json_extract(l.body,'$.continues')) END
      WHERE l.task_id=? AND l.kind='queue-state' AND json_extract(r.meta,'$.worktree') IS NULL AND json_extract(r.meta,'$.readOnly') IS NULL AND json_extract(r.meta,'$.folderAccess') IS NOT 'read'`, id);
  }
  private folder(t: Place, device = this.devices.get(t.device_id)) { return device?.folders.find((x) => x.id === t.folder_id); }
  /** Worktree 사용을 켰으면 읽기로 막는 실행만 원본에서 한다. 작업에 worktree를 뺐거나 false로 적었는지는 보지 않는다. */
  private required(t: Task, device?: DeviceView | null): boolean {
    const f = this.folder(t, device);
    return this.enabled(t.project_id) && !(f && effectiveAccess(f.access) === 'read') && !this.midway(t.id);
  }

  private row(id: number) { return this.store.one<{ id: number; body: string }>(`SELECT id,body FROM task_log WHERE task_id=? AND kind='worktree' ORDER BY id DESC LIMIT 1`, id); }
  record(id: number): Record | null { const row = this.row(id); return row ? JSON.parse(row.body) : null; }
  save(id: number, r: Record): void {
    const row = this.row(id), body = JSON.stringify(r);
    if (row) { if (row.body !== body) this.store.update('task_log', { id: row.id }, { body }); }
    else this.store.insert('task_log', { task_id: id, kind: 'worktree', body, created_at: Date.now() });
  }
  view(id: number) {
    const saved = this.record(id), t = saved?.spec ? null : this.store.task(id), required = t?.status === 'queued' && this.required(t);
    if (!required && (!saved || (!saved.requested && !saved.spec && !saved.dependsOn.length))) return null;
    const r: Record = saved ?? { requested: false, paths: [], dependsOn: [], status: 'requested' };
    const { reason, paths, dependsOn } = r, requested = r.requested || !!r.spec || required;
    const status: State = required && r.status !== 'waiting' ? 'requested' : r.status;
    const { branch, path, base, baseBranch, head, changedPaths } = r.result ?? {};
    return { status, setup: this.setupView(id, r), reason: reason ?? r.result?.reason, paths, dependsOn, requested, branch, path, base, baseBranch, head, changedPaths, integratedHead: r.integratedHead,
      integration: r.approval && { state: r.status === 'integrating' ? 'running' : 'waiting', head: r.approval.head, approvedBy: r.approval.actor, approvedAt: r.approval.at, reason: r.reason },
      repo: r.spec?.repo, retainedScratch: r.result?.retainedScratch,
      /** 승인이 있어야 통합한다. 이미 승인했으면 다시 승인할 것이 없다 */
      canIntegrate: !r.approval && this.integrable(this.store.task(id), r) };
  }
  /** Worktree를 만들지 못하는 대기. retrying은 저절로 다시 시도하고, attention은 누가 까닭을 풀어야 한다. */
  private setupView(id: number, { setup: s }: Record) {
    if (this.store.task(id)?.status !== 'queued') return;
    if (s?.attention || s?.next) return { state: s.attention ? 'attention' as const : 'retrying' as const, attempts: s.attempts, limit: LIMIT, nextAt: s.next };
    return this.stuck.has(id) ? { state: 'attention' as const } : undefined;
  }
  /** 이번에 본 배정의 판단. 막혔으면 화면과 명령이 정상 대기와 가른다. */
  mark(id: number, stuck: boolean): void { if (stuck) this.stuck.add(id); else this.stuck.delete(id); }
  /** 기기가 체크아웃을 열지 못해 작업자를 시작하지 않은 실행이면 그 까닭. 열었는지 모르면 시작했을 수도 있으므로 주지 않는다. */
  unopened(run: RunRow, e: { ok: boolean; error?: string; failure?: string }): { reason: string; transient: boolean } | undefined {
    if (e.ok || run.task_id === null || !run.meta.worktree) return;
    const r = this.record(run.task_id), result = r?.resultRun === run.id ? r.result : undefined;
    // 이 데몬의 실행은 작업자를 시작하기 전에 연 것을 적는다. 그 기록 없이 데몬이 꺼졌으면 시작하지 않은 것이다.
    if (!result) return e.failure === 'interrupted' && run.device_id === this.devices.local.id ? { reason: 'Worktree를 만드는 중에 데몬이 꺼졌습니다', transient: true } : undefined;
    if (result.status !== 'error' || result.path) return;
    return { reason: result.reason ?? e.error ?? '까닭을 알 수 없습니다', transient: result.unopened !== 'permanent' };
  }
  /** 열지 못한 것을 적고 대기로 되돌린다. 앞서 연 적이 있는 Worktree는 그 작업의 것으로 남긴다. */
  setupFailed(run: RunRow, { reason, transient }: { reason: string; transient: boolean }): { attention: boolean; text: string } {
    const id = run.task_id!, r = this.record(id)!, spec = run.meta.worktree as WorktreeSpec;
    const opened = !!this.store.one(`SELECT 1 FROM runs WHERE task_id=? AND id<>? AND json_extract(meta,'$.worktree.key')=? AND json_extract(meta,'$.unopened') IS NULL`, id, run.id, spec.key);
    const setup = failed(r.setup, opened ? undefined : spec, reason, transient), text = setupWait(setup);
    this.save(id, { ...r, ...(opened ? {} : { spec: undefined, workspace: undefined }), result: undefined, resultRun: undefined, status: 'waiting', reason: text, setup });
    if (setup.next) setTimeout(this.wake, setup.next - Date.now() + 50).unref();
    return { attention: !!setup.attention, text };
  }
  /** 사람이나 총괄이 까닭을 풀었다고 본다. 기다리지 않고 처음부터 다시 시도한다. */
  retrySetup(t: Task): boolean {
    const r = this.record(t.id);
    if (t.status !== 'queued' || !(r?.setup?.attention || r?.setup?.next)) return false;
    this.save(t.id, { ...r, setup: restarted(r.setup), status: 'waiting', reason: 'Worktree를 다시 만듭니다' });
    this.forget(t);
    return true;
  }
  /** 기기가 커밋과 깨끗한 상태를 확인했으면 합칠 수 있다. 작업자의 말로 막지 않는다. */
  private integrable(t: Task | null, r: Record | null): boolean {
    return !!t && !!r?.spec && !t.next_prompt && (t.status === 'blocked' || t.status === 'failed') &&
      (r.result?.status === 'ready' || r.status === 'integrating' || !!r.retryIntegration);
  }
  preventDelete(pid: string) {
    if (this.store.all<{ id: number }>('SELECT id FROM tasks WHERE project_id=?', pid).some(({ id }) => {
      const r = this.record(id); return !!r?.spec && r.status !== 'empty' && (r.status !== 'integrated' || !!r.result?.reason);
    })) throw new HttpError(409, '보존된 Worktree가 있는 프로젝트는 삭제할 수 없습니다. 작업 상태와 실행 기기의 변경을 먼저 확인하세요.');
  }

  /** A fresh probe is consumed on dispatch. Read-only probes never reserve a folder or a quota slot. */
  reset(deviceId: string) { for (const k of this.probes.keys()) if (k.startsWith(`${deviceId}:`)) this.probes.delete(k); }
  reconnect(deviceId: string) { this.reset(deviceId); this.retry.clear(); }
  forget(t: Task) {
    this.probes.delete(`${t.device_id}:${t.folder_id}:worktree.inspect`);
    this.probes.delete(`${t.device_id}:${t.folder_id}:workspace.inspect:${t.id}`);
  }
  private probe(t: Task, method: 'worktree.inspect' | 'workspace.inspect'): Probe {
    const key = `${t.device_id}:${t.folder_id}:${method}${method === 'workspace.inspect' ? `:${t.id}` : ''}`, old = this.probes.get(key);
    if (old && (Date.now() - old.seen < (old.error ? 20_000 : 5_000) || (!old.result && !old.error))) return old;
    const p: Probe = { seen: Date.now() };
    for (const [k, v] of this.probes) if ((v.result || v.error) && p.seen - v.seen > 60_000) this.probes.delete(k);
    this.probes.set(key, p);
    void this.devices.call(t.device_id, method, { folderId: t.folder_id }).then((info: Inspection) => { p.result = info ?? {}; }, (e) => { p.error = errorText(e); }).finally(() => { p.seen = Date.now(); this.wake(); });
    return p;
  }
  /** 통합 중이거나 통합을 승인한 작업. 승인한 차례대로 준다. */
  private pending(): Pending[] {
    return this.store.all<{ id: number; device_id: string; folder_id: string; body: string }>(`SELECT t.id,t.device_id,t.folder_id,l.body FROM tasks t JOIN task_log l ON l.task_id=t.id AND l.kind='worktree'
      WHERE CASE WHEN l.kind='worktree' AND json_valid(l.body) THEN json_extract(l.body,'$.status')='integrating' OR json_extract(l.body,'$.approval') IS NOT NULL ELSE 0 END`)
      .map(({ body, ...t }) => { const record = JSON.parse(body) as Record; return { ...t, ...this.target(t, record), record }; })
      .sort((a, b) => (a.record.approval?.order ?? 0) - (b.record.approval?.order ?? 0) || a.id - b.id);
  }
  private target(t: Place, r: Record): Claim {
    return { repo: r.spec?.repo, workspace: r.workspace, folderPath: this.devices.get(t.device_id)?.folders.find((f) => f.id === t.folder_id)?.path };
  }
  private integrations(list = this.pending()): Pending[] { return list.filter((i) => i.record.status === 'integrating'); }
  /** 저장소가 비기를 기다리는 승인. 기기나 프로젝트 때문에 시작할 수 없는 것은 다른 일을 막지 않는다. */
  private approvals(list = this.pending()): Pending[] { return list.filter((i) => i.record.status === 'waiting' && !this.hold(this.store.task(i.id)!, true)); }
  private overlaps(t: Place, p: Claim, q: Place, other: Claim) { return this.sameFolder(t, q) || resourceOverlap(t.device_id, p, q.device_id, other); }
  private runOverlaps(row: RunRow, i: Place, target: Claim) {
    const q = row.task_id === null ? null : this.store.task(row.task_id);
    return (!!q && this.sameFolder(i, q)) || resourceOverlap(i.device_id, target, row.device_id, row.meta);
  }
  private active(): RunRow[] { return this.store.all(`SELECT * FROM runs WHERE kind='task' AND status='running'`); }
  /** 조회 결과나 추가 지시를 받아 이어질 원본 작업의 마지막 실행. 도는 중은 아니어도 고치던 원본이 남아 있다. 사람이 보류하거나 보관한 것은 뺀다. */
  private unfinished(): RunRow[] {
    // CROSS JOIN으로 차례를 정한다. 몇 안 되는 대기 작업에서 시작해야 긴 작업 기록을 훑지 않는다.
    return this.store.all<RunRow>(`SELECT r.* FROM tasks t JOIN projects p ON p.id=t.project_id AND p.archived=0 CROSS JOIN task_log l ON l.task_id=t.id AND l.kind='queue-state'
      CROSS JOIN runs r ON r.id=CASE WHEN json_valid(l.body) AND json_extract(l.body,'$.held') IS NULL THEN coalesce(json_extract(l.body,'$.hostRun'),json_extract(l.body,'$.continues')) END
      WHERE t.status IN ('blocked','queued') AND r.status<>'running'`).filter((row) => !row.meta.worktree);
  }
  private sameFolder(t: Place, q: Place) { return t.device_id === q.device_id && t.folder_id === q.folder_id; }
  plan(t: Task, device: DeviceView | null): WorktreePlan {
    const f = this.folder(t, device), folderPath = f?.path;
    const r = this.record(t.id), readOnly = !!f && effectiveAccess(f.access) === 'read', mayWrite = !!f && !readOnly;
    const base: WorktreePlan = { folderPath, paths: r?.paths, parallel: parallel(device) };
    if (r?.spec) {
      if (!mayWrite || device?.worktrees !== true) return { ...base, waiting: '보존된 Worktree를 실행하려면 원래 쓰기 폴더와 지원 기기가 필요합니다', stuck: true };
      return { ...base, ...this.setupHold(r.setup), spec: r.spec, repo: r.spec.repo, workspace: r.workspace };
    }
    const enabled = this.enabled(t.project_id), asked = !!r?.requested && r.status !== 'serial', paths = r?.paths ?? [];
    if (enabled && readOnly && !asked) {
      // 원본에서 해도 되는 것은 쓰기를 실제로 막는 실행뿐이다.
      const waiting = !enforcesRead(t.backend) ? 'Worktree를 켠 프로젝트의 읽기 폴더에서는 읽기 전용을 강제할 수 있는 AI만 실행합니다. Antigravity 대신 다른 AI로 바꾸거나 쓰기 권한 폴더에 맡기세요'
        : device?.isolation !== 1 ? `${OUTDATED} 읽기 전용 실행을 보장하지 못합니다. ${UPDATE}` : undefined;
      if (waiting) return { ...base, waiting, stuck: true };
    }
    if (asked || this.required(t, device)) {
      const waiting = !enabled ? 'Worktree 사용이 꺼져 있습니다. 켜거나, 원본에서 할 일이면 이 작업을 멈추고 worktree 없이 다시 맡기세요' : !f ? '등록된 폴더를 확인할 수 없습니다' : !mayWrite ? '읽기 권한에는 Worktree를 만들지 않습니다. 읽기만 할 일이면 worktree 없이 다시 맡기세요'
        : device?.worktrees !== true ? `${OUTDATED} Worktree를 지원하지 않습니다. ${UPDATE}` : !paths.length && device.isolation !== 1 ? `${OUTDATED} 수정 경로(paths)를 적지 않은 Worktree를 만들지 못합니다. ${UPDATE}` : undefined;
      // 만들기 전에 알 수 있는 까닭으로 막혔으면 그것이 풀릴 때 저절로 다시 시작한다.
      const known = () => { if (r?.setup?.attention) this.save(t.id, { ...r, setup: restarted(r.setup) }); };
      if (waiting) { known(); return { ...base, waiting, stuck: true }; }
      const hold = this.setupHold(r?.setup);
      if (hold && !hold.stuck) return { ...base, ...hold };
      const p = this.probe(t, 'worktree.inspect');
      if (hold && (!p.result || p.result.busy || (!p.result.reason && !p.result.unsupported && p.result.repo === r?.setup?.spec?.repo))) return { ...base, ...hold };
      if (!p.result) return { ...base, ...(p.error ? { waiting: `Git 저장소 확인 실패: ${p.error}. 잠시 뒤 다시 확인합니다` } : { waiting: '실행 기기에서 Git 저장소 확인 중', checking: true }) };
      const { repo } = p.result;
      if (!p.result.busy) known();
      if (!repo || p.result.reason || p.result.unsupported) return { ...base, waiting: `Worktree를 만들 수 없어 기다립니다: ${p.result.reason ?? '지원하는 Git 저장소가 아닙니다'}. ${remedy(p.result)}`,
        // 원본을 고치는 중이라 거절했을 수 있다. 그 작업이 끝나면 다시 확인한다.
        ...(p.result.busy || this.active().some((a) => { const q = a.meta.worktree || a.task_id === null ? null : this.store.task(a.task_id); return !!q && this.sameFolder(t, q); }) ? {} : { stuck: true }) };
      // The device pins the then-current checked-out HEAD when opening this new allocation.
      return { ...base, repo, workspace: p.result.workspace, spec: { key: r?.setup?.spec?.repo === repo ? r.setup.spec.key : `wt-${randomUUID()}`, repo, paths } };
    }
    if (readOnly) base.readOnly = true;
    if (device?.workspaceLeases !== 1 || !f) return base;
    const p = this.probe(t, 'workspace.inspect');
    if (!p.result && !p.error) return { ...base, waiting: '실행 기기에서 작업 범위 확인 중', checking: true };
    const workspace = p.result?.workspace;
    return workspace?.folderPath ? { ...base, workspace } : base;
  }
  private setupHold(s: Setup | undefined): Pick<WorktreePlan, 'waiting' | 'stuck'> | undefined {
    if (s?.attention) return { waiting: setupWait(s), stuck: true };
    // 벽시계를 뒤로 돌려도 정한 것보다 오래 기다리지 않는다.
    const left = s?.next ? s.next - Date.now() : 0;
    return left > 0 && left <= BACKOFF.at(-1)! ? { waiting: setupWait(s!) } : undefined;
  }
  noteWait(t: Task, reason: string): boolean {
    const r = this.record(t.id);
    if (!r || !(r.requested || r.setup) || (r.status === 'waiting' && r.reason === reason) || r.status === 'serial') return false;
    this.save(t.id, { ...r, status: 'waiting', reason });
    return true;
  }
  busy(t: Task, p: WorktreePlan): string | undefined {
    const active = this.active();
    if (p.spec) {
      const { enabled, max } = this.projectView(t.project_id).effective;
      // Disabled policy cannot move an existing checkout back into the user's tree; let one resume at a time.
      if (active.filter((x) => x.project_id === t.project_id && x.meta.worktree).length >= (enabled ? max : 1)) return '프로젝트 Worktree 동시 실행 한도 대기';
    }
    const together = parallel(this.devices.get(t.device_id));
    for (const row of active) {
      const q = row.task_id === null ? null : this.store.task(row.task_id), meta = row.meta, other = meta.worktree as WorktreeSpec | undefined;
      const sameFolder = !!q && this.sameFolder(t, q);
      if (!sameFolder && !resourceOverlap(t.device_id, p, row.device_id, meta)) continue;
      if (p.spec && other) {
        if (sameFolder && q?.project_id === t.project_id && foldPath(p.spec.repo) === foldPath(other.repo)) {
          if (!scopesOverlap(p.spec.paths, other.paths)) continue;
          if (!p.spec.paths.length || !other.paths.length) return `수정 경로를 적지 않아 범위가 겹칠 수 있는 Worktree ${BUSY}`;
        }
      } else if (q && t.device_id === row.device_id && (p.spec || other)) {
        // 원본 작업과 Worktree는 체크아웃이 다르다. 프로젝트가 아니라 기기가 확인한 저장소가 같은지 본다.
        const tree = p.spec ? { workspace: p.workspace, spec: p.spec } : { workspace: meta.workspace, spec: other! };
        const main = { workspace: p.spec ? meta.workspace : p.workspace }, paths = this.record(p.spec ? q.id : t.id)?.paths;
        if (apart({ ...main, paths }, tree)) {
          if (together) continue;
          return sameFolder ? `${BUSY} (실행 기기의 AOZ를 업데이트하면 원본 작업과 Worktree를 함께 실행합니다)` : BUSY;
        }
        if (together && apart(main, tree)) return `수정 범위가 겹치는 ${BUSY}`;
      }
      return BUSY;
    }
    const pending = this.pending();
    if (this.integrations(pending).some((i) => this.overlaps(t, p, i, i))) return 'Git 통합 완료 대기';
    // 승인한 통합보다 늦게 온 작업이 계속 앞서면 통합이 끝내 시작하지 못한다. 이미 도는 원본 작업을 기다리는 동안에는 Worktree만 더 시작한다.
    // 이어질 원본 작업을 기다리는 통합은 아무것도 막지 않는다. 그 작업이 먼저 이어져야 통합할 수 있다.
    const waiting = this.approvals(pending).filter((i) => i.id !== t.id && this.overlaps(t, p, i, i)), unfinished = waiting.length ? this.unfinished() : [];
    const first = waiting.find((i) => !unfinished.some((row) => this.runOverlaps(row, i, i)) && (!p.spec || !active.some((row) => !row.meta.worktree && this.runOverlaps(row, i, i))));
    if (first) return `먼저 승인한 ${taskNumber(first.id)}의 Git 통합 완료 대기`;
    return;
  }
  /** 같은 대기열에서 b가 먼저 기다리는 a를 앞지를 수 없는지 */
  orderedTogether(a: WorktreePlan, b: WorktreePlan): boolean {
    if (a.spec && b.spec) return foldPath(a.spec.repo) !== foldPath(b.spec.repo) || scopesOverlap(a.spec.paths, b.spec.paths);
    const [main, tree] = a.spec ? [b, a] : [a, b];
    return !tree.spec || !a.parallel || !b.parallel || !apart(main, { workspace: tree.workspace, spec: tree.spec });
  }
  begin(t: Task, p: WorktreePlan) {
    const r = this.record(t.id) ?? (p.spec ? { requested: false, paths: [], dependsOn: [], status: 'requested' as const } : null);
    if (!r) return;
    if (p.spec) this.save(t.id, { ...r, spec: p.spec, workspace: p.workspace, status: 'preparing', reason: undefined, retryIntegration: false, unmerged: undefined, approval: undefined,
      result: undefined, resultRun: undefined, setup: r.setup && { attempts: r.setup.attempts } });
    else this.save(t.id, { ...r, setup: undefined, status: 'serial', reason: r.status === 'serial' ? r.reason : undefined });
  }
  event(tid: number, runId: string, result: WorktreeResult) {
    const r = this.record(tid);
    if (!r?.spec) return;
    this.save(tid, { ...r, resultRun: runId, result, status: 'running', reason: result.reason, ...(result.path ? { setup: undefined } : {}) });
  }
  finish(id: number, run: RunRow, ok: boolean, stopped: boolean, error?: string): State | null {
    const r = this.record(id);
    if (!r?.spec) return null;
    const result = r.resultRun === run.id ? r.result : undefined, git = result?.status;
    const status: State = stopped ? 'stopped' : ok && git === 'ready' ? 'ready' : ok && (git === 'dirty' || git === 'empty') ? git : 'failed';
    this.save(id, { ...r, result, status, reason: error ?? result?.reason, setup: undefined });
    return status;
  }
  beforeFeed(t: Task) {
    const r = this.record(t.id);
    if (r?.status === 'integrating') throw new HttpError(409, '통합 결과를 확인한 뒤 작업을 이어 보내세요');
    if (r?.status === 'integrated' || r?.released) {
      if (r.status === 'integrated' && r.result?.reason) throw new HttpError(409, '이전 Worktree 정리 결과가 남아 있습니다. 변경 보존을 위해 새 작업을 여세요.');
      this.save(t.id, { requested: r.requested, paths: r.paths, dependsOn: r.dependsOn, status: 'requested' });
      this.store.update('tasks', { id: t.id }, { native_id: null });
    } else if (r?.spec && t.status !== 'running') {
      this.save(t.id, { ...r, status: 'waiting', reason: '같은 Worktree에서 이어 실행 대기', retryIntegration: false, unmerged: undefined, approval: undefined });
    }
  }
  /** 커밋 없이 완료한 작업의 체크아웃을 치운다. 기기가 변경을 찾아 거절하면 그대로 두고, 이어서 일할 때 다시 쓴다. */
  async discard(t: Task): Promise<void> {
    const r = this.record(t.id);
    if (!r?.spec || r.status !== 'empty' || r.released || this.devices.get(t.device_id)?.isolation !== 1) return;
    this.save(t.id, { ...r, released: true, reason: undefined });
    let change: Partial<Record> = { result: { ...r.result!, path: undefined, branch: undefined, reason: undefined } };
    try { await this.devices.call(t.device_id, 'worktree.discard', { folderId: t.folder_id, worktree: r.spec }); }
    catch (e) {
      const unknown = e instanceof HttpError && (e.status === 503 || e.status === 504);
      change = { ...(unknown ? {} : { released: undefined }), reason: `빈 Worktree를 치우지 못했습니다: ${errorText(e)}` };
    }
    // 그사이 이어서 시켰으면 기록은 새 실행의 것이다.
    const now = this.record(t.id);
    if (now?.released && now.spec?.key === r.spec.key) this.save(t.id, { ...now, ...change });
  }
  stop(t: Task) {
    const r = this.record(t.id);
    if (r?.status === 'integrating') throw new HttpError(409, '진행 중인 Git 통합은 강제로 중단하지 않습니다');
    if (r && t.status !== 'running' && r.status !== 'integrated' && r.status !== 'serial') {
      this.save(t.id, { ...r, status: 'stopped', retryIntegration: false, approval: undefined, setup: restarted(r.setup), reason: r.spec ? '중단됨 — 생성된 작업 브랜치와 Worktree를 보존합니다' : '배정 전에 중단됨' });
      this.store.update('tasks', { id: t.id }, { status: 'stopped', updated_at: Date.now() });
    }
  }
  /** 통합을 승인할 수 있는지 보고 지금의 기록을 준다. */
  private approvable(t: Task, expectedHead: unknown): Record & { spec: WorktreeSpec } {
    const r = this.record(t.id);
    if (!r?.spec || !this.integrable(this.store.task(t.id), r) || this.merging.has(t.id)) throw new HttpError(409, r?.status === 'integrated' ? '이미 통합했습니다' : `통합할 수 있는 상태가 아닙니다${r?.reason ? `: ${r.reason}` : ''}`);
    if (expectedHead !== undefined && expectedHead !== r.result?.head) throw new HttpError(409, `작업 커밋이 지정한 것과 다릅니다. 지금 커밋: ${r.result?.head}`);
    if (!this.devices.online(t.device_id) || !this.devices.get(t.device_id)?.worktrees) throw new HttpError(503, 'Worktree를 만든 기기의 연결과 버전을 확인하세요');
    return r as Record & { spec: WorktreeSpec };
  }
  private approval(r: Record, actor: string): Approval {
    return r.approval ?? { head: r.result?.head ?? '', actor, at: Date.now(), order: Math.max(0, ...this.pending().map((i) => i.record.approval?.order ?? 0)) + 1, from: r.status, reason: r.reason };
  }
  /** 이 통합이 기다려야 하는 까닭. 원본과 저장소를 함께 쓰는 실행, 진행 중인 통합, 먼저 승인한 통합이 끝나야 한다. */
  private occupied(t: Task, r: Record): string | undefined {
    const target = this.target(t, r), order = r.approval?.order ?? Infinity;
    const runs = [...this.active(), ...this.unfinished()].filter((row) => this.runOverlaps(row, t, target));
    if (runs.length) return `${runs.map((row) => `${row.meta.worktree ? 'Worktree' : '원본'} 작업 ${taskNumber(row.task_id!)}`).join(', ')} 완료 대기`;
    const other = (i: Pending) => i.id !== t.id && this.overlaps(t, target, i, i);
    // 이미 시작한 통합의 결과 확인은 그 결과를 기다리는 승인보다 먼저다.
    const pending = this.pending(), before = this.integrations(pending).find(other) ?? (r.status === 'integrating' ? undefined : this.approvals(pending).find((i) => other(i) && i.record.approval!.order < order));
    if (before) return `먼저 승인한 ${taskNumber(before.id)}의 Git 통합 완료 대기`;
  }
  private waitFor(id: number, r: Record, approval: Approval, why: string): boolean {
    const reason = `승인한 통합 대기: ${why}. 풀리면 저절로 통합합니다`, now = this.record(id);
    if (now?.status === 'waiting' && now.reason === reason) return false;
    this.save(id, { ...r, approval, status: 'waiting', reason });
    return true;
  }
  /** 통합을 승인한다. 지금 시작할 수 없으면 승인한 커밋을 적어 두고 기다리게 한다. queued: 이번에 기다리기 시작했다 */
  approve(t: Task, expectedHead: unknown, actor: string): 'now' | 'queued' | 'waiting' {
    // 이미 승인한 커밋이면 통합하는 중이거나 기기가 끊겼어도 그대로 이어 간다. 다시 승인한 것은 오류가 아니다.
    const head = this.record(t.id)?.approval?.head;
    if (head && (expectedHead === undefined || expectedHead === head) && (this.merging.has(t.id) || !this.devices.online(t.device_id))) return 'waiting';
    const r = this.approvable(t, expectedHead);
    if (r.status === 'integrating') return 'now';
    const why = this.hold(t, false) ?? this.occupied(t, r);
    if (!why) return 'now';
    if (!r.result?.head) throw new HttpError(409, '통합할 작업 커밋을 확인할 수 없습니다');
    this.waitFor(t.id, r, this.approval(r, actor), why);
    return r.approval ? 'waiting' : 'queued';
  }
  /** 기다리는 승인을 거둔다. 커밋과 Worktree는 그대로 두고 다시 승인할 수 있다. */
  withdraw(t: Task): void {
    const r = this.record(t.id);
    if (r?.status === 'integrating') throw new HttpError(409, '진행 중인 Git 통합은 강제로 중단하지 않습니다');
    if (!r?.approval) throw new HttpError(409, '기다리는 통합 승인이 없습니다');
    this.save(t.id, { ...r, approval: undefined, status: r.approval.from, reason: r.approval.reason });
  }
  /** 승인한 통합 가운데 지금 시작할 것. 하나를 시작한 뒤에 다음 것을 본다. stale: 승인한 뒤 대상이 바뀌어 거둔 것 */
  *due(changed: (t: Task) => void): Generator<{ task: Task; approval: Approval; stale?: true }> {
    for (const { id } of this.pending()) {
      const task = this.store.task(id), r = this.record(id), approval = r?.approval;
      if (!task || !approval || this.merging.has(id)) continue;
      const checking = r.status === 'integrating';
      if (r.result?.head !== approval.head || !this.integrable(task, r) || (!checking && r.status !== 'waiting')) {
        // 결과를 모르는 통합은 승인을 거둬도 저장소를 계속 잠근다.
        this.save(id, { ...r, approval: undefined, ...(r.status === 'waiting' && task.status !== 'queued' ? { status: approval.from } : {}), reason: '승인한 뒤 작업이나 커밋이 바뀌어 통합 승인을 거뒀습니다' });
        yield { task, approval, stale: true };
        continue;
      }
      const why = this.hold(task, true) ?? (checking ? undefined : this.occupied(task, r));
      if (why) { if (!checking && this.waitFor(id, r, approval, why)) changed(task); continue; }
      if ((this.retry.get(id) ?? 0) <= Date.now()) yield { task, approval };
    }
  }
  async integrate(t: Task, changed: () => void, expectedHead: unknown, integrated: () => void, actor = 'browser') {
    const r = this.approvable(t, expectedHead), checking = r.status === 'integrating';
    if (this.occupied(t, r)) throw new HttpError(409, '같은 저장소의 실행 또는 통합이 끝난 뒤 다시 시도하세요');
    const approval = this.approval(r, actor), done = { ...r, approval: undefined };
    // 승인한 커밋을 함께 적는다. 결과를 받기 전에 허브가 꺼져도 같은 승인으로 기기의 결과를 확인한다.
    this.save(t.id, { ...r, approval, status: 'integrating', reason: undefined, retryIntegration: false });
    this.retry.delete(t.id);
    this.merging.add(t.id);
    changed();
    try {
      const result: WorktreeResult = await this.devices.call(t.device_id, 'worktree.integrate', { folderId: t.folder_id, worktree: r.spec, head: r.result?.head });
      if (result.key !== r.spec.key || result.repo !== r.spec.repo) throw new Error('다른 Worktree의 통합 결과를 받았습니다');
      if (result.status === 'error' && DEVICE_BUSY.test(result.reason ?? '')) {
        // 허브가 모르는 실행이 기기의 저장소를 쓰고 있다.
        this.retry.set(t.id, Date.now() + RETRY_MS);
        if (checking) this.save(t.id, { ...r, approval, reason: '기기에서 저장소를 쓰는 일이 끝나면 통합 결과를 다시 확인합니다' });
        else this.waitFor(t.id, r, approval, '기기에서 저장소를 쓰는 일의 완료 대기');
        return this.view(t.id);
      }
      const status = result.status === 'integrated' || result.status === 'conflict' || result.status === 'dirty' ? result.status : result.status === 'interrupted' ? 'integrating' : 'failed';
      this.store.tx(() => {
        this.save(t.id, { ...done, result: { ...r.result, ...result, head: r.result?.head, reason: result.reason, ...(status === 'integrated' ? { path: result.path } : {}) },
          status, reason: result.reason, integratedHead: status === 'integrated' ? result.head : undefined, retryIntegration: status !== 'integrated' && status !== 'dirty', unmerged: status === 'integrated' ? undefined : true });
        if (status === 'integrated') integrated();
      });
    } catch (e) {
      // A device rejection before Git starts is definitive; a transport failure is not.
      const code = e instanceof HttpError ? e.status : 0, status = [400, 403, 404, 409].includes(code) ? 'failed' : 'integrating';
      // The device joins or replays the same approval, so an unanswered call is safe to repeat.
      const again = code === 503 || code === 504;
      if (again) this.retry.set(t.id, Date.now() + RETRY_MS);
      const reason = status === 'failed' ? errorText(e)
        : `기기의 통합 결과 확인 ${again ? '대기' : '필요'}: ${errorText(e)}. ${again ? '연결되면 같은 승인으로 저절로 확인합니다. 다시 승인하지 않아도 됩니다.' : '다시 통합을 요청해 상태를 확인하세요.'}`;
      this.save(t.id, { ...done, ...(again ? { approval } : { unmerged: true as const }), status, retryIntegration: status === 'failed', reason });
      if (!again) throw e; // 승인이 남았으면 실패가 아니라 기다리는 것이다
    } finally { this.merging.delete(t.id); this.reset(t.device_id); changed(); this.wake(); }
    return this.view(t.id);
  }
}
