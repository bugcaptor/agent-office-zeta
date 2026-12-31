import { HttpError } from '../util.ts';
import type { Action } from './actions.ts';
import type { RunRow, Store, Task } from './store.ts';

export type Actor = 'browser' | 'cli' | `lead:${string}` | 'scheduler' | 'worker-host';
export type Outcome = 'success' | 'review' | 'partial' | 'failed' | 'stopped' | 'integration';
export interface Completion {
  /** Paths must appear in the device-verified committed Worktree changes, not the report. */
  changedPaths?: string[];
  review?: 'lead' | 'user';
}
export interface GoalDecision {
  action: 'success' | 'needs-work' | 'follow-up';
  actor: Actor;
  at: number;
  reason: string;
  leadRunId?: string;
  evidenceMessage?: number;
}
export interface Goal {
  outcome: Outcome;
  runId?: string;
  reason?: string;
  review?: 'lead' | 'user';
  legacy?: true;
  delegated?: { actor: 'browser' | 'cli'; at: number };
  report?: 'structured' | 'plain';
  repair?: 'missing-final';
  claim?: Exclude<Outcome, 'integration'>;
  decision?: GoalDecision;
}
export const LEGACY_BATCH_LIMIT = 40;
export interface Retry { count: number; nextAt?: number; reason: string; exhausted?: true }
interface QueueState {
  held?: { actor: Actor; reason: string; at: number };
  retry?: Retry;
  followup?: Actor;
  hostRun?: string;
  leadFollowup?: 'read-only' | 'scoped';
}
export const RETRY_DELAYS = [2_000, 8_000];

export function completion(input: unknown, paths: string[] | undefined): Completion {
  if (input === undefined) return { review: 'lead' };
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => k !== 'review' && k !== 'changedPaths')) throw new HttpError(400, 'completion에는 review 또는 changedPaths를 지정하세요');
  const { review, changedPaths } = input as Completion;
  if (review !== undefined && review !== 'lead' && review !== 'user') throw new HttpError(400, 'completion.review는 lead 또는 user입니다');
  if (changedPaths !== undefined && (!Array.isArray(changedPaths) || !changedPaths.length || changedPaths.length > 40 || changedPaths.some((p) => typeof p !== 'string' || !paths?.includes(p)))) throw new HttpError(400, 'completion.changedPaths에는 Worktree 수정 범위에 등록한 정확한 파일 경로를 지정하세요');
  // Required committed paths add a machine check; they do not replace the lead's judgment.
  return { review: review ?? 'lead', ...(changedPaths ? { changedPaths: [...new Set(changedPaths)] } : {}) };
}

/** A claim, never an authorization. Other keys (including approvals/evidence) are rejected. */
export function workerOutcome(results: Action[]): Exclude<Outcome, 'integration'> | undefined {
  if (results.length !== 1 || Object.keys(results[0]).some((k) => k !== 'do' && k !== 'status')) return;
  const status = results[0].status;
  if (status === 'success' || status === 'review' || status === 'partial' || status === 'failed' || status === 'stopped') return status;
}

/** Additive task_log records work with the existing managed SQLite epoch and preserve old rows. */
export class TaskGoals {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }

  private row(id: number, kind: string) { return this.store.one<{ id: number; body: string }>('SELECT id,body FROM task_log WHERE task_id=? AND kind=? ORDER BY id DESC LIMIT 1', id, kind); }
  private read<T>(id: number, kind: string): T | undefined {
    const row = this.row(id, kind);
    return row ? JSON.parse(row.body) : undefined;
  }
  private add(id: number, kind: string, value: unknown) {
    this.store.insert('task_log', { task_id: id, kind, body: JSON.stringify(value), created_at: Date.now() });
  }
  private replace(id: number, kind: string, value: object) {
    const row = this.row(id, kind);
    if (row) this.store.update('task_log', { id: row.id }, { body: JSON.stringify(value) }); else this.add(id, kind, value);
  }
  policy(id: number): Completion {
    const saved = this.read<Completion>(id, 'completion');
    return saved?.review || saved?.changedPaths?.length ? saved : { review: 'lead' };
  }
  revision(id: number): number { return this.row(id, 'goal')?.id ?? 0; }
  leadFollowedUp(id: number): boolean {
    return !!this.store.one(`SELECT 1 FROM task_log WHERE task_id=? AND CASE WHEN kind='goal' AND json_valid(body)
      THEN json_extract(body,'$.decision.action')='follow-up' END LIMIT 1`, id);
  }
  setPolicy(id: number, value: Completion) {
    this.add(id, 'completion', value);
    // Separate from the policy: an older writer can finish a run without writing a goal.
    this.add(id, 'goal-protocol', 1);
  }
  private managed(id: number) { return !!this.row(id, 'goal-protocol'); }
  state(id: number): QueueState { return this.read(id, 'queue-state') ?? {}; }
  save(id: number, value: QueueState) { this.replace(id, 'queue-state', value); }
  audit(id: number, actor: Actor, reason: string, runId?: string) { this.add(id, 'queue-event', { actor, reason, runId, at: Date.now() }); }
  // Insertion order, not the wall clock, identifies the current execution after a clock change.
  lastRun(id: number): RunRow | null { return this.store.one('SELECT * FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1', id); }
  goal(t: Pick<Task, 'id' | 'status'>): Goal | null {
    if (t.status === 'queued' || t.status === 'running') return null;
    const saved = this.read<Goal>(t.id, 'goal');
    if (saved && !this.managed(t.id)) return saved;
    const runId = this.lastRun(t.id)?.id;
    if (t.status === 'stopped' && saved?.outcome !== 'stopped') return { outcome: 'stopped', runId, reason: '중단된 작업의 이전 목표 기록은 재사용하지 않습니다' };
    if (saved && (!saved.runId || saved.runId === runId)) return saved;
    // Do not turn a new task written by a downgraded hub into a legacy user approval.
    // No latest goal evidence means no success, delegation, or dependency release.
    if (this.managed(t.id)) return { outcome: t.status === 'stopped' ? 'stopped' : t.status === 'failed' ? 'failed' : 'review', runId,
      reason: '최신 실행의 호스트 목표 기록이 없습니다. 이전 실행의 결과는 재사용하지 않습니다' };
    // A historical done only records the CLI exit. Its existing user-review boundary stays intact.
    if (t.status === 'done') return { outcome: 'review', runId, reason: '이전 버전은 목표 달성을 기록하지 않았습니다', review: 'user', legacy: true };
    return { outcome: t.status === 'stopped' ? 'stopped' : t.status === 'failed' ? 'failed' : 'review', runId, legacy: true };
  }
  setGoal(id: number, value: Goal) { this.add(id, 'goal', value); }
  succeeded(t: Task): boolean { return t.status === 'done' && this.goal(t)?.outcome === 'success'; }

  // Task ids are positive SQLite row ids. Zero is reserved for this hub-wide control.
  pause() { return this.read<{ paused: boolean; actor: Actor; at: number }>(0, 'queue-pause') ?? { paused: false }; }
  setPause(paused: boolean, actor: Actor) { this.add(0, 'queue-pause', { paused, actor, at: Date.now() }); return this.pause(); }
  inbox(id: number, text: string, hops: number) { this.add(id, 'queue-inbox', { text, hops }); }
  takeInbox(id: number, after: number) {
    const rows = this.store.all<{ id: number; body: string }>("SELECT id,body FROM task_log WHERE task_id=? AND kind='queue-inbox' AND id>? ORDER BY id DESC LIMIT 12", id, after).reverse();
    return rows.map((r) => ({ id: r.id, ...JSON.parse(r.body) } as { id: number; text: string; hops: number }));
  }
}
