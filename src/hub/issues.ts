import { HttpError } from '../util.ts';
import type { Store } from './store.ts';

export const ISSUE_TYPES = ['bug', 'improvement', 'idea', 'feature'] as const;
export const ISSUE_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export const ISSUE_STATUSES = ['open', 'in_progress', 'resolved', 'deferred', 'closed'] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];
export type IssuePriority = (typeof ISSUE_PRIORITIES)[number];
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export interface Issue {
  id: number; projectId: string; title: string; body: string;
  type: IssueType; priority: IssuePriority; status: IssueStatus;
  /** 연결한 작업의 번호. 작은 것부터이고 겹치지 않는다. */
  taskIds: number[];
  createdAt: number; updatedAt: number;
}
/** q의 낱말은 이슈 번호, 제목, 본문에 모두 있어야 한다. 나머지는 준 값 가운데 하나와 같으면 된다. */
export interface IssueFilters { q?: string; type?: string | string[]; priority?: string | string[]; status?: string | string[] }

const TITLE_CHARS = 200, BODY_CHARS = 20_000, QUERY_CHARS = 200;
const KINDS = { type: ISSUE_TYPES, priority: ISSUE_PRIORITIES, status: ISSUE_STATUSES } as const;
type Kind = keyof typeof KINDS;
const KIND_NAMES = Object.keys(KINDS) as Kind[];
/** 아직 처리할 이슈. 화면과 명령의 목록이 처음에 보여 주고, 작업으로 맡길 수 있는 상태다. */
export const ACTIVE: readonly IssueStatus[] = ['open', 'in_progress'];
/** 대소문자와 한글 자모의 표기를 가리지 않는다. 화면의 검색(web/issues.js)과 같아야 한다. */
const plain = (v: string): string => v.normalize('NFC').toLowerCase();
const ended = (i: Issue): number => Number(i.status === 'resolved' || i.status === 'closed');
/** 끝난 것은 뒤로, 급한 것과 최근에 고친 것을 앞으로. 화면의 차례와 같아야 한다. */
export const byUrgency = (a: Issue, b: Issue): number => ended(a) - ended(b) || ISSUE_PRIORITIES.indexOf(a.priority) - ISSUE_PRIORITIES.indexOf(b.priority) || b.updatedAt - a.updatedAt || b.id - a.id;

interface Row { id: number; project_id: string; title: string; body: string; type: IssueType; priority: IssuePriority; status: IssueStatus; task_ids: string; created_at: number; updated_at: number }
type Fields = Partial<Pick<Issue, 'title' | 'body' | 'type' | 'priority' | 'status' | 'taskIds'>>;

const SELECT = `SELECT i.*, (SELECT json_group_array(task_id) FROM (SELECT task_id FROM issue_tasks WHERE issue_id=i.id ORDER BY task_id)) AS task_ids FROM issues i`;
const view = (r: Row): Issue => ({ id: r.id, projectId: r.project_id, title: r.title, body: r.body, type: r.type, priority: r.priority, status: r.status,
  taskIds: JSON.parse(r.task_ids), createdAt: r.created_at, updatedAt: r.updated_at });

function kind(name: Kind, v: unknown): any {
  if (typeof v !== 'string' || !(KINDS[name] as readonly string[]).includes(v)) throw new HttpError(400, `${name} 값은 ${KINDS[name].join(', ')} 중 하나입니다`);
  return v;
}

/** 보낸 항목만 확인해서 돌려준다. 모르는 항목과 바꿀 수 없는 항목(id, createdAt 등)은 무시한다. */
function fields(input: unknown): Fields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, '이슈의 내용이 올바르지 않습니다');
  const b = input as Record<string, unknown>, out: Fields = {};
  if (b.title !== undefined) {
    if (typeof b.title !== 'string' || !b.title.trim()) throw new HttpError(400, '이슈 제목을 입력하세요');
    out.title = b.title.trim().replace(/\s+/g, ' ');
    if (out.title.length > TITLE_CHARS) throw new HttpError(400, `이슈 제목은 ${TITLE_CHARS}자까지입니다`);
  }
  if (b.body !== undefined) {
    if (typeof b.body !== 'string') throw new HttpError(400, '이슈 본문은 글이어야 합니다');
    if (b.body.length > BODY_CHARS) throw new HttpError(400, `이슈 본문은 ${BODY_CHARS.toLocaleString('en-US')}자까지입니다`);
    out.body = b.body;
  }
  for (const k of KIND_NAMES) if (b[k] !== undefined) out[k] = kind(k, b[k]);
  if (b.taskIds !== undefined) {
    if (!Array.isArray(b.taskIds) || !b.taskIds.every((n) => Number.isSafeInteger(n) && n > 0)) throw new HttpError(400, 'taskIds는 작업 번호의 배열입니다');
    out.taskIds = [...new Set<number>(b.taskIds)].sort((x, y) => x - y);
  }
  return out;
}

/** 프로젝트마다 적어 두는 이슈. 기록일 뿐이어서 작업을 배정하거나 에이전트를 부르지 않으며, 대화와 작업의 프롬프트에도 들어가지 않는다. */
export class Issues {
  private store: Store;
  constructor(store: Store) { this.store = store; }

  /** 새로 등록한 것부터 준다. */
  list(projectId: string, filters: IssueFilters = {}): Issue[] {
    this.project(projectId);
    const where = ['i.project_id=?'], args: string[] = [projectId];
    for (const k of KIND_NAMES) {
      const v = filters[k], wanted = v === undefined ? [] : [v].flat().map((x) => kind(k, x));
      if (!wanted.length) continue;
      where.push(`i.${k} IN (SELECT value FROM json_each(?))`);
      args.push(JSON.stringify(wanted));
    }
    const q = filters.q ?? '';
    if (typeof q !== 'string' || q.length > QUERY_CHARS) throw new HttpError(400, `검색어는 ${QUERY_CHARS}자까지입니다`);
    const words = plain(q).split(/\s+/).filter(Boolean), all = this.store.all<Row>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY i.id DESC`, ...args).map(view);
    return words.length ? all.filter((i) => { const text = plain(`이슈 ${i.id}\n${i.title}\n${i.body}`); return words.every((w) => text.includes(w)); }) : all;
  }

  /** 다른 프로젝트의 이슈는 없는 것과 똑같이 답한다. */
  get(projectId: string, id: number): Issue {
    this.project(projectId);
    const row = Number.isSafeInteger(id) ? this.store.one<Row>(`${SELECT} WHERE i.id=? AND i.project_id=?`, id, projectId) : null;
    if (!row) throw new HttpError(404, '없는 이슈입니다');
    return view(row);
  }

  create(projectId: string, input: unknown): Issue {
    const { taskIds = [], ...set } = fields(input);
    if (set.title === undefined) throw new HttpError(400, '이슈 제목을 입력하세요');
    return this.store.tx(() => {
      if (this.project(projectId).solo) throw new HttpError(400, '캐릭터와의 대화에는 이슈를 등록할 수 없습니다. 프로젝트를 만드세요');
      const now = Date.now();
      const id = this.store.insert('issues', { body: '', type: 'bug', priority: 'normal', status: 'open', ...set, project_id: projectId, created_at: now, updated_at: now });
      this.link(projectId, id, taskIds);
      return this.get(projectId, id);
    });
  }

  /** 보낸 항목만 바꾼다. taskIds는 연결 전체를 그 목록으로 바꾼다. 달라진 것이 없으면 updatedAt도 그대로다. */
  update(projectId: string, id: number, input: unknown): Issue {
    const { taskIds, ...set } = fields(input);
    return this.store.tx(() => {
      const old = this.get(projectId, id);
      const relink = taskIds !== undefined && taskIds.join() !== old.taskIds.join();
      if (!relink && (Object.keys(set) as (keyof typeof set)[]).every((k) => set[k] === old[k])) return old;
      this.store.update('issues', { id }, { ...set, updated_at: Date.now() });
      if (relink) this.link(projectId, id, taskIds);
      return this.get(projectId, id);
    });
  }

  /** 작업 하나만 잇거나 푼다. 그사이 다른 곳에서 바꾼 나머지 연결은 건드리지 않는다. */
  setLink(projectId: string, id: number, task: number, linked: boolean): Issue {
    return this.store.tx(() => {
      const old = this.get(projectId, id);
      if (old.taskIds.includes(task) === linked) return old;
      if (linked) this.attach(projectId, id, task);
      else this.store.run('DELETE FROM issue_tasks WHERE issue_id=? AND task_id=?', id, task);
      this.store.update('issues', { id }, { updated_at: Date.now() });
      return this.get(projectId, id);
    });
  }

  /** 이 이슈로 만든 작업을 잇고 진행 중으로 바꾼다. 작업을 만드는 트랜잭션 안에서 불러, 둘 가운데 하나만 남지 않게 한다. */
  begin(projectId: string, id: number, task: number): void {
    this.attach(projectId, id, task);
    this.store.update('issues', { id }, { status: 'in_progress', updated_at: Date.now() });
  }

  private project(id: string): { solo: number } {
    const p = this.store.project(id);
    if (!p) throw new HttpError(404, '없는 프로젝트입니다');
    return p;
  }

  private link(projectId: string, id: number, taskIds: number[]): void {
    this.store.run('DELETE FROM issue_tasks WHERE issue_id=?', id);
    for (const task of taskIds) this.attach(projectId, id, task);
  }
  private attach(projectId: string, id: number, task: number): void {
    if (!Number.isSafeInteger(task) || this.store.task(task)?.project_id !== projectId) throw new HttpError(400, `이 프로젝트에 없는 작업입니다: ${task}`);
    this.store.insert('issue_tasks', { issue_id: id, task_id: task });
  }
}
