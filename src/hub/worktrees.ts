import { randomUUID } from 'node:crypto';
import type { WorktreeResult, WorktreeSpec } from '../cli/types.ts';
import { isWorktreeMax, readConfig, saveConfig, WORKTREE_MAX, type WorktreeOverride } from '../config.ts';
import { errorText, HttpError } from '../util.ts';
import type { Devices, DeviceView } from './devices.ts';
import type { RunRow, Store, Task } from './store.ts';

export interface WorktreeInput { worktree?: unknown; paths?: unknown; dependsOn?: unknown }
type State = 'requested' | 'serial' | 'waiting' | 'preparing' | 'running' | 'ready' | 'dirty' | 'failed' | 'stopped' | 'integrating' | 'conflict' | 'integrated';
interface Record {
  requested: boolean; paths: string[]; dependsOn: number[]; status: State; reason?: string;
  spec?: WorktreeSpec; result?: WorktreeResult; retryIntegration?: boolean; integratedHead?: string;
}
interface Inspection { repo?: string; reason?: string; unsupported?: boolean }
interface Probe { seen: number; result?: Inspection; error?: string }
export interface WorktreePlan { spec?: WorktreeSpec; repo?: string; folderPath?: string; waiting?: string; checking?: true; readOnly?: true }
const INHERIT = { enabled: null, max: null } satisfies WorktreeOverride;
const folded = (s: string) => s.replaceAll('\\', '/').normalize('NFC').toLowerCase().replace(/\/$/, '');
const overlaps = (a: string, b: string) => { const x = folded(a), y = folded(b); return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`); };

/** Persistent task allocation (never derive a checkout to reuse from a worker's output). */
export class Worktrees {
  private probes = new Map<string, Probe>();
  private merging = new Set<number>();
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
    const paths = a.paths ?? [], deps = a.dependsOn ?? [];
    if (!Array.isArray(paths) || paths.length > 40 || paths.some((p) => typeof p !== 'string' || !p || p.length > 500 || /[\\:\u0000-\u001f\u007f]/.test(p) || p.split('/').some((v: string) => !v || /^\.{1,2}$/.test(v) || /^\.(git|worktrees)$/i.test(v) || /[. ]$/.test(v))))
      throw new HttpError(400, 'paths는 저장소 기준 상대 파일 또는 디렉터리 경로 배열이어야 합니다 (최대 40개)');
    if (!Array.isArray(deps) || deps.length > 40 || deps.some((n) => !Number.isSafeInteger(n) || n <= 0 || this.store.task(n)?.project_id !== pid))
      throw new HttpError(400, 'dependsOn은 같은 프로젝트의 기존 작업 번호 배열이어야 합니다 (최대 40개)');
    if (!a.worktree && !deps.length) return null;
    return { requested: a.worktree === true, paths: [...new Set<string>(paths)], dependsOn: [...new Set<number>(deps)], status: 'requested' };
  }

  private row(id: number) { return this.store.one<{ id: number; body: string }>(`SELECT id,body FROM task_log WHERE task_id=? AND kind='worktree' ORDER BY id DESC LIMIT 1`, id); }
  record(id: number): Record | null { const row = this.row(id); return row ? JSON.parse(row.body) : null; }
  save(id: number, r: Record): void {
    const row = this.row(id), body = JSON.stringify(r);
    if (row) { if (row.body !== body) this.store.update('task_log', { id: row.id }, { body }); }
    else this.store.insert('task_log', { task_id: id, kind: 'worktree', body, created_at: Date.now() });
  }
  view(id: number) {
    const r = this.record(id);
    if (!r) return null;
    const { status, reason, paths, dependsOn, requested } = r;
    const { branch, path, base, baseBranch, head, changedPaths } = r.result ?? {};
    return { status, reason: reason ?? r.result?.reason, paths, dependsOn, requested, branch, path, base, baseBranch, head, changedPaths, integratedHead: r.integratedHead,
      repo: r.spec?.repo, canIntegrate: !!r.spec && this.store.task(id)?.status === 'blocked' && (status === 'ready' || status === 'integrating' || !!r.retryIntegration) };
  }
  preventDelete(pid: string) {
    if (this.store.all<{ id: number }>('SELECT id FROM tasks WHERE project_id=?', pid).some(({ id }) => {
      const r = this.record(id); return !!r?.spec && (r.status !== 'integrated' || !!r.result?.reason);
    })) throw new HttpError(409, '보존된 Worktree가 있는 프로젝트는 삭제할 수 없습니다. 작업 상태와 실행 기기의 변경을 먼저 확인하세요.');
  }

  /** A fresh probe is consumed on dispatch. Read-only probes never reserve a folder or a quota slot. */
  reset(deviceId: string) { for (const k of this.probes.keys()) if (k.startsWith(`${deviceId}:`)) this.probes.delete(k); }
  forget(t: Task) { this.probes.delete(`${t.device_id}:${t.folder_id}`); }
  private probe(t: Task): Probe {
    const key = `${t.device_id}:${t.folder_id}`, old = this.probes.get(key);
    if (old && (Date.now() - old.seen < (old.error ? 20_000 : 5_000) || (!old.result && !old.error))) return old;
    const p: Probe = { seen: Date.now() };
    this.probes.set(key, p);
    void this.devices.call(t.device_id, 'worktree.inspect', { folderId: t.folder_id }).then((info: Inspection) => { p.result = info ?? {}; }, (e) => { p.error = errorText(e); }).finally(() => { p.seen = Date.now(); this.wake(); });
    return p;
  }
  private integrations(deviceId: string): { id: number; folder_id: string; body: string }[] {
    return this.store.all(`SELECT t.id,t.folder_id,l.body FROM tasks t JOIN task_log l ON l.task_id=t.id AND l.kind='worktree' WHERE t.device_id=? AND CASE WHEN l.kind='worktree' AND json_valid(l.body) THEN json_extract(l.body,'$.status')='integrating' ELSE 0 END`, deviceId);
  }
  private active(deviceId: string): RunRow[] { return this.store.all(`SELECT * FROM runs WHERE kind='task' AND status='running' AND device_id=?`, deviceId); }
  private hasOverlap(p: WorktreePlan, other: { repo?: string; folderPath?: string }) {
    if (p.folderPath && other.folderPath && overlaps(p.folderPath, other.folderPath)) return true;
    return !p.repo || !other.repo || folded(p.repo) === folded(other.repo);
  }
  plan(t: Task, device: DeviceView | null, readOnly = false): WorktreePlan {
    const f = device?.folders.find((x) => x.id === t.folder_id), folderPath = f?.path;
    const r = this.record(t.id), mayWrite = f?.access === 'work' || f?.access === 'full';
    const base: WorktreePlan = { folderPath };
    const pending = r?.dependsOn.filter((n) => {
      const prior = this.store.task(n), isolation = this.record(n);
      return prior?.project_id !== t.project_id || prior.status !== 'done' || (!!isolation?.spec && isolation.status !== 'integrated');
    });
    if (pending?.length) return { ...base, waiting: `선행 작업 완료·통합 대기: ${pending.join(', ')}` };
    if (readOnly) return { ...base, readOnly: true };
    if (r?.spec) {
      if (!mayWrite || device?.worktrees !== true) return { ...base, waiting: '보존된 Worktree를 실행하려면 원래 쓰기 폴더와 지원 기기가 필요합니다' };
      return { ...base, spec: r.spec, repo: r.spec.repo };
    }
    // Old tasks that already ran in the original checkout keep their execution mode and context.
    const want = !!r?.requested && r.status !== 'serial';
    if (want) {
      const policy = this.projectView(t.project_id).effective;
      const waiting = !policy.enabled ? 'Worktree 정책이 꺼져 있습니다' : !f ? '등록된 폴더를 확인할 수 없습니다' : !mayWrite ? '읽기 권한에는 Worktree를 만들지 않습니다' : device?.worktrees !== true ? '실행 기기가 Worktree를 지원하지 않습니다' : !r.paths.length ? '구체적인 수정 경로가 필요합니다' : undefined;
      if (waiting) return { ...base, waiting };
    }
    if (device?.worktrees && (want || this.active(t.device_id).some((x) => x.meta.worktree) || this.integrations(t.device_id).length > 0)) {
      if (!f) return { ...base, waiting: '등록된 폴더를 확인할 수 없습니다' };
      const p = this.probe(t);
      if (!p.result) return { ...base, ...(p.error ? { waiting: `Git 저장소 확인 실패: ${p.error}` } : { waiting: '실행 기기에서 Git 저장소 확인 중', checking: true }) };
      base.repo = p.result.repo;
      if (want) {
        if (!base.repo || p.result.reason || p.result.unsupported) return { ...base, waiting: p.result.reason ?? '지원하는 Git 저장소가 아닙니다' };
        // The device pins the then-current checked-out HEAD when opening this new allocation.
        return { ...base, spec: { key: `wt-${randomUUID()}`, repo: base.repo, paths: r.paths } };
      }
    }
    return base;
  }
  noteWait(t: Task, reason: string): boolean {
    const r = this.record(t.id);
    if (!r || (r.status === 'waiting' && r.reason === reason) || r.status === 'serial') return false;
    this.save(t.id, { ...r, status: 'waiting', reason });
    return true;
  }
  busy(t: Task, p: WorktreePlan): string | undefined {
    if (p.readOnly) return;
    const active = this.active(t.device_id);
    if (p.spec) {
      const { enabled, max } = this.projectView(t.project_id).effective;
      // Disabled policy cannot move an existing checkout back into the user's tree; let one resume at a time.
      if (this.store.all<RunRow>(`SELECT * FROM runs WHERE kind='task' AND status='running' AND project_id=?`, t.project_id).filter((x) => x.meta.worktree).length >= (enabled ? max : 1)) return '프로젝트 Worktree 동시 실행 한도 대기';
    }
    for (const row of active) {
      if (row.meta.readOnlyEnforced === true) continue;
      const q = row.task_id === null ? null : this.store.task(row.task_id), meta = row.meta;
      if (!q) continue;
      const sameFolder = t.folder_id === q.folder_id;
      if (!p.spec && !meta.worktree) {
        if (sameFolder) return '등록 폴더의 작업 완료 대기';
        continue;
      }
      if (!sameFolder && !this.hasOverlap(p, meta)) continue;
      if (!p.spec || !meta.worktree || !sameFolder || q.project_id !== t.project_id) return '원본/공유 Git 저장소의 작업 완료 대기';
      const other = meta.worktree as WorktreeSpec;
      if (folded(p.spec.repo) !== folded(other.repo) || p.spec.paths.some((x) => other.paths.some((y) => overlaps(x, y)))) return '겹치는 수정 경로의 작업 완료 대기';
    }
    if (this.integrations(t.device_id).some((i) => t.folder_id === i.folder_id || this.hasOverlap(p, { repo: (JSON.parse(i.body) as Record).spec?.repo }))) return 'Git 통합 완료 대기';
    return;
  }
  begin(t: Task, p: WorktreePlan) {
    const r = this.record(t.id);
    if (!r) return;
    if (p.spec) this.save(t.id, { ...r, spec: p.spec, status: 'preparing', reason: undefined, retryIntegration: false,
      result: r.result ? { ...r.result, status: 'running', head: undefined, changedPaths: undefined, reason: undefined } : undefined });
    else this.save(t.id, { ...r, status: 'serial', reason: r.status === 'serial' ? r.reason : undefined });
  }
  event(tid: number, result: WorktreeResult) {
    const r = this.record(tid);
    if (!r?.spec) return;
    // Device verification is only one precondition; the worker's final sign-off arrives in the end event.
    this.save(tid, { ...r, result: { ...r.result, ...result, reason: result.reason }, status: 'running', reason: result.reason });
  }
  finish(id: number, ok: boolean, stopped: boolean, verified: boolean, error?: string): State | null {
    const r = this.record(id);
    if (!r?.spec) return null;
    const gitStatus = r.result?.status, ready = gitStatus === 'ready' && !!r.result?.head && verified;
    const status = stopped ? 'stopped' : !ok ? 'failed' : ready ? 'ready' : gitStatus === 'dirty' ? 'dirty' : 'failed';
    const reason = error ?? r.reason ?? (status === 'failed' ? (gitStatus === 'ready' ? '작업자의 테스트 통과 확인이 없거나 실패했습니다. 변경을 보존했습니다.' : 'Worktree 검증을 마치지 못했습니다. 변경을 보존했습니다.') : undefined);
    this.save(id, { ...r, status, reason });
    return status;
  }
  beforeFeed(t: Task) {
    const r = this.record(t.id);
    if (r?.status === 'integrating') throw new HttpError(409, '통합 결과를 확인한 뒤 작업을 이어 보내세요');
    if (r?.status === 'integrated') {
      if (r.result?.reason) throw new HttpError(409, '이전 Worktree 정리 결과가 남아 있습니다. 변경 보존을 위해 새 작업을 여세요.');
      this.save(t.id, { requested: r.requested, paths: r.paths, dependsOn: r.dependsOn, status: 'requested' });
      this.store.update('tasks', { id: t.id }, { native_id: null });
    } else if (r?.spec && t.status !== 'running') {
      this.save(t.id, { ...r, status: 'waiting', reason: '같은 Worktree에서 이어 실행 대기', retryIntegration: false });
    }
  }
  stop(t: Task) {
    const r = this.record(t.id);
    if (r?.status === 'integrating') throw new HttpError(409, '진행 중인 Git 통합은 강제로 중단하지 않습니다');
    if (r && t.status !== 'running' && r.status !== 'integrated' && r.status !== 'serial') {
      this.save(t.id, { ...r, status: 'stopped', retryIntegration: false, reason: r.spec ? '중단됨 — 생성된 작업 브랜치와 Worktree를 보존합니다' : '배정 전에 중단됨' });
      this.store.update('tasks', { id: t.id }, { status: 'stopped', updated_at: Date.now() });
    }
  }
  async integrate(t: Task, changed: () => void, expectedHead: unknown) {
    const now = this.store.task(t.id), r = this.record(t.id);
    if (!now || !r?.spec || (r.status !== 'ready' && r.status !== 'integrating' && !r.retryIntegration) || now.next_prompt || ['running', 'queued'].includes(now.status) || this.merging.has(t.id)) throw new HttpError(409, '검증을 마치고 통합을 기다리는 Worktree만 통합할 수 있습니다');
    if (typeof expectedHead !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedHead)) throw new HttpError(400, '검토한 작업 커밋의 전체 해시(head)를 입력하세요');
    if (expectedHead !== r.result?.head) throw new HttpError(409, '검토한 커밋이 바뀌었습니다. 새 작업 결과를 확인하세요');
    if (!this.devices.online(t.device_id) || !this.devices.get(t.device_id)?.worktrees) throw new HttpError(503, 'Worktree를 만든 기기의 연결과 버전을 확인하세요');
    const folderPath = this.devices.get(t.device_id)?.folders.find((f) => f.id === t.folder_id)?.path;
    if (this.active(t.device_id).some((a) => a.meta.readOnlyEnforced !== true && (this.store.task(a.task_id!)?.folder_id === t.folder_id || this.hasOverlap({ repo: r.spec!.repo, folderPath }, a.meta))) ||
        this.integrations(t.device_id).some((a) => a.id !== t.id && this.hasOverlap({ repo: r.spec!.repo, folderPath }, { repo: (JSON.parse(a.body) as Record).spec?.repo }))) throw new HttpError(409, '같은 저장소의 실행 또는 통합이 끝난 뒤 다시 시도하세요');
    this.save(t.id, { ...r, status: 'integrating', reason: undefined, retryIntegration: false });
    this.merging.add(t.id);
    changed();
    try {
      const result: WorktreeResult = await this.devices.call(t.device_id, 'worktree.integrate', { folderId: t.folder_id, worktree: r.spec, head: r.result?.head });
      if (result.key !== r.spec.key || result.repo !== r.spec.repo) throw new Error('다른 Worktree의 통합 결과를 받았습니다');
      const status = result.status === 'integrated' || result.status === 'conflict' || result.status === 'dirty' ? result.status : result.status === 'interrupted' ? 'integrating' : 'failed';
      this.store.tx(() => {
        this.save(t.id, { ...r, result: { ...r.result, ...result, head: r.result?.head, reason: result.reason, ...(status === 'integrated' ? { path: result.path } : {}) },
          status, reason: result.reason, integratedHead: status === 'integrated' ? result.head : undefined, retryIntegration: status !== 'integrated' && status !== 'dirty' });
        if (status === 'integrated') this.store.update('tasks', { id: t.id }, { status: 'done', updated_at: Date.now() });
      });
    } catch (e) {
      // A device rejection before Git starts is definitive; a transport failure is not.
      const status = e instanceof HttpError && [400, 403, 404, 409].includes(e.status) ? 'failed' : 'integrating';
      this.save(t.id, { ...r, status, retryIntegration: status === 'failed', reason: status === 'failed' ? errorText(e) : `기기의 통합 결과 확인 필요: ${errorText(e)}. 다시 통합을 요청해 상태를 확인하세요.` });
      throw e;
    } finally { this.merging.delete(t.id); this.reset(t.device_id); changed(); this.wake(); }
    return this.view(t.id);
  }
}
