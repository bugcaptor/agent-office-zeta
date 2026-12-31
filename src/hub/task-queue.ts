import { HttpError } from '../util.ts';
import type { Store, Task } from './store.ts';
import type { Actor } from './task-goals.ts';

type Entry = Pick<Task, 'id' | 'project_id' | 'device_id' | 'folder_id' | 'label' | 'title'>;
type Ranked = Entry & { rank: number | null };
type Move = { first?: unknown; last?: unknown; before?: unknown; after?: unknown };

const lane = (t: Entry) => JSON.stringify([t.project_id, t.device_id, t.folder_id]);
const number = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw new HttpError(400, '작업 번호는 양의 정수입니다');
  return v;
};
const byRank = (a: Ranked, b: Ranked) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.id - b.id;

export class TaskQueue {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }

  private rows(pid: string, target?: Entry): Ranked[] {
    // Like origin and execution settings, queue metadata uses a task_log kind. No schema upgrade is required.
    return this.store.all(`SELECT t.id,t.project_id,t.device_id,t.folder_id,t.label,t.title,
      (SELECT CAST(body AS INTEGER) FROM task_log WHERE task_id=t.id AND kind='queue' ORDER BY id DESC LIMIT 1) AS rank
      FROM tasks t WHERE t.project_id=?${target ? ' AND t.device_id=? AND t.folder_id=?' : " AND t.status='queued'"} ORDER BY t.id`,
    pid, ...(target ? [target.device_id, target.folder_id] : []));
  }

  list(pid: string): (Entry & { queuePosition: number })[] {
    const rows = this.rows(pid), lanes = new Map<string, Ranked[]>(), positions = new Map<string, number>();
    for (const row of rows) {
      const key = lane(row), list = lanes.get(key);
      if (list) list.push(row); else lanes.set(key, [row]);
    }
    for (const list of lanes.values()) list.sort(byRank);
    // Replace each slot with the next task from its own lane. Unrelated lanes keep their original scan slots.
    return rows.map((row) => {
      const key = lane(row), index = positions.get(key) ?? 0, { rank: _, ...task } = lanes.get(key)![index];
      positions.set(key, index + 1);
      return { ...task, queuePosition: index + 1 };
    });
  }

  private queued(id: number, pid?: string): Task {
    const t = this.store.one<Task>(`SELECT * FROM tasks WHERE id=?${pid === undefined ? '' : ' AND project_id=?'}`, id, ...(pid === undefined ? [] : [pid]));
    if (!t) throw new HttpError(404, `없는 작업: ${id}`);
    if (t.status !== 'queued' || !t.next_prompt || this.store.one(`SELECT 1 FROM runs WHERE task_id=? AND status='running'`, id)) throw new HttpError(409, '대기 중인 작업만 순서를 바꿀 수 있습니다');
    return t;
  }

  move(pid: string | undefined, id: unknown, args: Move, actor: Actor) {
    const tid = number(id), { first, last, before, after } = args;
    if ((first !== undefined && typeof first !== 'boolean') || (last !== undefined && typeof last !== 'boolean') ||
      [first === true, last === true, before !== undefined, after !== undefined].filter(Boolean).length !== 1) {
      throw new HttpError(400, 'first, last, before, after 중 하나를 지정하세요');
    }
    const anchorId = before !== undefined ? number(before) : after !== undefined ? number(after) : undefined;
    if (tid === anchorId) throw new HttpError(400, '기준 작업은 이동할 작업과 달라야 합니다');
    return this.store.tx(() => {
      const t = this.queued(tid, pid);
      const anchor = anchorId === undefined ? null : this.queued(anchorId, t.project_id);
      if (anchor && lane(t) !== lane(anchor)) throw new HttpError(409, '같은 프로젝트의 같은 기기·폴더에 대기 중인 작업만 서로 앞뒤로 옮길 수 있습니다');
      // Rearrange only the queued slots. A running/stopped task keeps its saved slot
      // and reappears there on requeue; an unranked new task appends by registration id.
      const all = this.rows(t.project_id, t).sort(byRank);
      const waiting = new Set(this.store.all<{ id: number }>(`SELECT id FROM tasks WHERE project_id=? AND device_id=? AND folder_id=? AND status='queued'`, t.project_id, t.device_id, t.folder_id).map((r) => r.id));
      const rows = all.filter((r) => waiting.has(r.id)), from = rows.findIndex((q) => q.id === tid);
      const [moved] = rows.splice(from, 1);
      const to = first === true ? 0 : last === true ? rows.length : rows.findIndex((q) => q.id === anchorId) + Number(after !== undefined);
      rows.splice(to, 0, moved);
      if (from !== to) {
        const changedAt = Date.now();
        this.store.insert('task_log', { task_id: tid, kind: 'queue-event', body: JSON.stringify({ actor, at: changedAt, reason: `대기 순서 이동: ${from + 1} → ${to + 1}` }), created_at: changedAt });
        let at = 0;
        for (const [i, previous] of all.entries()) {
          const row = waiting.has(previous.id) ? rows[at++] : previous;
          if (row.rank === i + 1) continue;
          this.store.run(`DELETE FROM task_log WHERE task_id=? AND kind='queue'`, row.id);
          this.store.insert('task_log', { task_id: row.id, kind: 'queue', body: String(i + 1), created_at: Date.now() });
        }
      }
      return { id: tid, projectId: t.project_id, deviceId: t.device_id, folderId: t.folder_id, queuePosition: to + 1, order: rows.map((q) => q.id), changed: from !== to };
    });
  }
}
