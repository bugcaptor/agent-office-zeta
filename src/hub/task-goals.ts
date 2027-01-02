import type { Action } from './actions.ts';
import { advancing, awaiting, integrationPhase, type IntegrationPhase } from './integration.ts';
import type { RunRow, Store, Task, TaskStatus } from './store.ts';
import type { WorktreeRecord } from './worktrees.ts';

export type Actor = 'browser' | 'cli' | `lead:${string}` | 'scheduler' | 'worker-host';
/** integration: 작업 브랜치에 커밋했고 원래 브랜치에 합치는 일만 남았다. 문제가 아니다. review: 총괄이 정할 차례다. 통합의 충돌과 실패도 여기 든다. */
export type Outcome = 'success' | 'review' | 'partial' | 'failed' | 'stopped' | 'integration';
export interface Goal {
  outcome: Outcome;
  runId?: string;
  reason?: string;
  /** 총괄이 직접 정한 것. 작업자의 보고로 끝났으면 없다. */
  decision?: { actor: Actor; at: number; reason: string };
}
interface QueueState {
  held?: { actor: Actor; reason: string; at: number };
  hostRun?: string;
  /** 조회 결과나 실행 중에 받은 지시로 이 실행에 곧바로 이어질 차례다. 다시 시작하면 지운다. */
  continues?: string;
  /** 저절로 풀리지 않는 대기를 총괄에게 알린 까닭. 같은 까닭으로 다시 알리지 않는다. */
  told?: string;
}

/** 작업자가 보고한 결과. 여러 번 적었으면 마지막 것을 쓴다. */
export function workerOutcome(results: Action[]): Exclude<Outcome, 'integration'> | undefined {
  const status = results.at(-1)?.status;
  if (status === 'success' || status === 'review' || status === 'partial' || status === 'failed' || status === 'stopped') return status;
}

/** Additive task_log records work with the existing SQLite schema version and preserve old rows. */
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
  state(id: number): QueueState { return this.read(id, 'queue-state') ?? {}; }
  save(id: number, value: QueueState) {
    const row = this.row(id, 'queue-state');
    if (row) this.store.update('task_log', { id: row.id }, { body: JSON.stringify(value) }); else this.add(id, 'queue-state', value);
  }
  audit(id: number, actor: Actor, reason: string, runId?: string) { this.add(id, 'queue-event', { actor, reason, runId, at: Date.now() }); }
  // Insertion order, not the wall clock, identifies the current execution after a clock change.
  lastRun(id: number): RunRow | null { return this.store.one('SELECT * FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1', id); }
  /** 끝난 작업의 결과. 작업의 상태가 기준이고, 기록은 최신 실행의 것일 때만 까닭을 보탠다. */
  goal(t: Pick<Task, 'id' | 'status'>): Goal | null {
    if (t.status === 'queued' || t.status === 'running') return null;
    const { runId, mine } = this.reported(t.id), record = this.worktree(t), phase = integrationPhase(t.status, mine?.outcome, record);
    if (phase === 'approval') return mine!;
    if (advancing(phase)) return { outcome: 'integration', runId, reason: record!.reason ?? '승인한 커밋을 원래 브랜치에 통합하는 중입니다' };
    // 0.11.0까지는 충돌하거나 실패한 통합도 통합 대기로 적었다.
    if (phase === 'attention' && mine?.outcome === 'integration') return { outcome: 'review', runId, reason: record!.reason ?? mine.reason };
    if (t.status === 'blocked') return mine && mine.outcome !== 'success' ? mine : { outcome: 'review', runId };
    const outcome = t.status === 'done' ? 'success' : t.status;
    return mine?.outcome === outcome ? mine : { outcome, runId };
  }
  private reported(id: number): { runId?: string; mine?: Goal } {
    const saved = this.read<Goal>(id, 'goal'), runId = this.lastRun(id)?.id;
    return { runId, mine: saved && (!saved.runId || saved.runId === runId) ? { outcome: saved.outcome, runId: saved.runId, reason: saved.reason, decision: saved.decision } : undefined };
  }
  private worktree(t: Pick<Task, 'id' | 'status'>): WorktreeRecord | undefined { return t.status === 'queued' || t.status === 'running' ? undefined : this.read(t.id, 'worktree'); }
  phase(t: Pick<Task, 'id' | 'status'>): IntegrationPhase | undefined {
    const record = this.worktree(t);
    return record?.spec ? integrationPhase(t.status, this.reported(t.id).mine?.outcome, record) : undefined;
  }
  /** 밖에 보이는 상태. 통합만 남은 작업을 막힌 작업과 가른다. */
  status(t: Pick<Task, 'id' | 'status'>): TaskStatus | 'integration' { return awaiting(this.phase(t)) ? 'integration' : t.status; }
  setGoal(id: number, value: Goal) { this.add(id, 'goal', value); }
  /** 마지막 결과의 번호. 화면이 대화의 보고와 작업 목록의 결과가 같은 것인지 안다. */
  result(id: number): number | undefined { return this.row(id, 'goal')?.id; }

  // Task ids are positive SQLite row ids. Zero is reserved for this hub-wide control.
  pause() { return this.read<{ paused: boolean; actor: Actor; at: number }>(0, 'queue-pause') ?? { paused: false }; }
  setPause(paused: boolean, actor: Actor) { this.add(0, 'queue-pause', { paused, actor, at: Date.now() }); return this.pause(); }
  inbox(id: number, text: string, hops: number) { this.add(id, 'queue-inbox', { text, hops }); }
  takeInbox(id: number, after: number) {
    const rows = this.store.all<{ id: number; body: string }>("SELECT id,body FROM task_log WHERE task_id=? AND kind='queue-inbox' AND id>? ORDER BY id DESC LIMIT 12", id, after).reverse();
    const all = this.store.one<{ n: number }>("SELECT count(*) n FROM task_log WHERE task_id=? AND kind='queue-inbox' AND id>?", id, after)!.n;
    return { rows: rows.map((r) => ({ id: r.id, ...JSON.parse(r.body) } as { id: number; text: string; hops: number })), missed: all - rows.length };
  }
}
