import { HttpError } from '../util.ts';
import { taskNotice, type Notification } from './notification.ts';
import type { Store, Task } from './store.ts';
import type { TaskGoals } from './task-goals.ts';

/** 프로젝트마다 이보다 많으면 더 세지 않는다. 화면은 99+로 쓴다. 작업 결과는 최근 것을 남긴다. */
const MOST = 100;

/** 브라우저가 들고 있는 읽은 자리. 허브는 저장하지 않는다. */
interface Place {
  /** 이 번호까지의 메시지를 읽었다 */
  m: number;
  /** m 뒤에서 따로 읽은 구간 */
  r: [number, number][];
  /** 이 번호까지의 작업 결과를 확인했다 */
  t: number;
  /** t 뒤에서 따로 확인한 결과. 작업 번호 → 결과 번호 */
  s: Record<string, number>;
}
export interface Unread { count: number; first: number | null; tasks: { id: number; result: number; kind: Notification['kind'] }[] }

const whole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function place(v: unknown): Place {
  if (plain(v) && whole(v.m) && whole(v.t) && Array.isArray(v.r ?? []) && plain(v.s ?? {})) {
    const r = (v.r ?? []) as [number, number][], s = (v.s ?? {}) as Record<string, number>;
    if (r.every((x) => Array.isArray(x) && x.length === 2 && x.every(whole)) && Object.values(s).every(whole)) return { m: v.m, r, t: v.t, s };
  }
  throw new HttpError(400, '읽은 위치가 올바르지 않습니다');
}

/**
 * 읽은 자리 뒤에 온 답과 작업 결과. 번호만 견주므로 꺼졌거나 끊긴 동안의 것도 빠지지 않고, 글은 보내지 않는다.
 * 사람의 말, 내부 이벤트, 명령만 있는 답은 세지 않는다. 작업 결과는 대화의 보고와 겹치지 않게 따로 준다.
 * base가 없으면 지금의 끝 번호만 준다. 처음 쓰는 브라우저가 그것을 기준으로 삼아 지난 기록을 새것으로 세지 않는다.
 */
export function unread(store: Store, goals: TaskGoals, body: unknown): { m: number; t: number; projects: Record<string, Unread> } {
  // 지운 기록의 번호도 다시 쓰지 않는다. max(id)는 프로젝트를 지우면 뒤로 간다.
  const tip = (table: string): number => store.one<{ seq: number }>('SELECT seq FROM sqlite_sequence WHERE name=?', table)?.seq ?? 0;
  const out = { m: tip('messages'), t: tip('task_log'), projects: {} as Record<string, Unread> };
  const { base, read = {} } = plain(body) ? body : {};
  if (base === undefined) return out;
  const from = place(base);
  if (!plain(read)) throw new HttpError(400, '읽은 위치가 올바르지 않습니다');
  const places = new Map(store.all<{ id: string }>('SELECT id FROM projects').map(({ id }) => [id, Object.hasOwn(read, id) ? place(read[id]) : from]));
  const results = new Map<string, Unread['tasks']>();
  for (const t of store.all<Pick<Task, 'id' | 'project_id' | 'status'> & { result: number }>(
    `SELECT t.id, t.project_id, t.status, g.result FROM (SELECT task_id, max(id) AS result FROM task_log INDEXED BY task_log_goal WHERE kind='goal' AND id>? GROUP BY task_id) g
      JOIN tasks t ON t.id=g.task_id WHERE t.status IN ('done','failed','blocked') ORDER BY g.result DESC`, Math.min(from.t, ...[...places.values()].map((p) => p.t)))) {
    const p = places.get(t.project_id), list = results.get(t.project_id) ?? [];
    if (!p || t.result <= Math.max(p.t, p.s[t.id] ?? 0) || list.length >= MOST) continue;
    // 데몬 명령의 답을 기다리는 사이는 끝난 것이 아니다.
    if (t.status === 'blocked' && goals.state(t.id).hostRun) continue;
    const notice = taskNotice(t, goals.goal(t), '');
    if (notice) results.set(t.project_id, [{ id: t.id, result: t.result, kind: notice.kind }, ...list]);
  }
  for (const [id, p] of places) {
    const messages = store.all<{ id: number }>(`SELECT id FROM messages m WHERE project_id=? AND id>?
      AND (role='assistant' AND trim(body)<>'' OR role='notice' AND json_extract(meta,'$.quiet') IS NULL)
      AND NOT EXISTS (SELECT 1 FROM json_each(?) r WHERE m.id BETWEEN json_extract(r.value,'$[0]') AND json_extract(r.value,'$[1]')) ORDER BY id LIMIT ?`, id, p.m, JSON.stringify(p.r), MOST);
    const tasks = results.get(id) ?? [];
    if (messages.length || tasks.length) out.projects[id] = { count: messages.length, first: messages[0]?.id ?? null, tasks };
  }
  return out;
}
