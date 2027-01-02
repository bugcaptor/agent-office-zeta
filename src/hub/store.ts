import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { BackendId } from '../cli/types.ts';
import { dataDir, id as newId } from '../util.ts';

export interface Project {
  id: string; name: string; instructions: string; device_id: string;
  backend: BackendId; model: string | null; effort: string | null;
  work_backend: BackendId; work_model: string | null; work_effort: string | null;
  /** 총괄 캐릭터. 이 프로젝트의 대화가 쓰는 얼굴 */
  character_id: string | null;
  /** 1이면 프로젝트가 아니라 캐릭터 한 명과 이어 가는 대화다. 폴더와 작업이 없고 이름은 캐릭터의 이름이다. */
  solo: number;
  max_context: number; archived: number; created_at: number;
  /** 화면에 보일 자리. 아직 정하지 않았거나 대화이면 null. projects.ts만 읽고 쓴다. */
  position: number | null;
}
/** 역할과 외모는 화면과 그림 프롬프트에만 쓰고 대화에는 넣지 않는다. avatar는 사진의 판 번호. */
export interface Character { id: string; name: string; role: string; look: string; avatar: string | null; created_at: number }
/** 배열에서의 차례가 곧 우선순위다. 저장한 position은 밖으로 내지 않는다. */
export interface ProjectFolder { project_id: string; device_id: string; folder_id: string; label: string; note: string }
export type Role = 'user' | 'assistant' | 'event' | 'notice';
/** state 0: 아직 모델에 주지 않음, 1: 처리함, 2: 실패, 3: 답을 재촉하지 않는 소식 */
export interface Message { id: number; project_id: string; role: Role; body: string; meta: any; state: number; created_at: number }
export interface Session {
  project_id: string; native_id: string; backend: BackendId; model: string | null; device_id: string;
  opened_at: number; last_used_at: number; context_tokens: number; open_tokens: number; turns: number;
  ttl: '5m' | '1h' | null; last_message_id: number; seen: any;
}
export interface Summary { project_id: string; body: string; through_id: number; created_at: number }
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'blocked' | 'stopped';
export interface Task {
  id: number; project_id: string; device_id: string; folder_id: string; label: string; title: string;
  backend: BackendId; model: string | null; effort: string | null; status: TaskStatus; native_id: string | null;
  next_prompt: string | null; result: string | null; created_at: number; updated_at: number;
  /** 사람이 이 작업을 알아보는 얼굴 */
  character_id: string | null;
}
export type RunKind = 'chat' | 'event' | 'compact' | 'task' | 'image';
export interface RunRow {
  id: string; project_id: string; task_id: number | null; kind: RunKind; backend: BackendId; model: string | null; device_id: string;
  status: 'running' | 'done' | 'failed'; started_at: number; ended_at: number | null; idle_ms: number | null; seq: number;
  native_id: string | null; input: number; cache_read: number; cache_write_5m: number; cache_write_1h: number; output: number;
  context: number; cost_usd: number | null; usage_at: number | null; meta: any; error: string | null;
}

// 열린 실행의 끝은 정해지지 않았다. 날짜와 겹치는 실행만 프로젝트별로 찾는다.
export const RUN_END = 'coalesce(ended_at, 9223372036854775807)';
const DAILY_USAGE = `ALTER TABLE runs ADD COLUMN usage_at INTEGER;
CREATE INDEX runs_project_end ON runs(project_id, ${RUN_END});
CREATE TABLE usage_parts(run_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, cost_usd REAL, PRIMARY KEY(run_id, seq));`;

const CHARACTERS = `CREATE TABLE characters(id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', look TEXT NOT NULL DEFAULT '', avatar TEXT, created_at INTEGER NOT NULL);`;
/** LAN에서 등록한 브라우저 */
const BROWSERS = 'CREATE TABLE browsers(id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, last_ip TEXT NOT NULL);';
/** 이슈와 연결한 작업. 프로젝트나 작업을 지우면 외래 키로 함께 지워지므로, 이슈를 모르는 이전 데몬이 지워도 남지 않는다. */
const ISSUES = `CREATE TABLE IF NOT EXISTS issues(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, body TEXT NOT NULL,
  type TEXT NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS issues_project ON issues(project_id, id);
CREATE TABLE IF NOT EXISTS issue_tasks(issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY(issue_id, task_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS issue_tasks_task ON issue_tasks(task_id);`;
const SCHEMA = `${CHARACTERS}
${BROWSERS}
CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '', device_id TEXT NOT NULL,
  backend TEXT NOT NULL, model TEXT, effort TEXT, work_backend TEXT NOT NULL, work_model TEXT, work_effort TEXT,
  character_id TEXT, solo INTEGER NOT NULL DEFAULT 0, max_context INTEGER NOT NULL DEFAULT 100000, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, position INTEGER);
CREATE TABLE project_folders(project_id TEXT NOT NULL, device_id TEXT NOT NULL, folder_id TEXT NOT NULL, label TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
  auto INTEGER, known TEXT, former TEXT,
  PRIMARY KEY(project_id, label));
CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}',
  state INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE INDEX messages_project ON messages(project_id, id);
CREATE TABLE sessions(project_id TEXT PRIMARY KEY, native_id TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, device_id TEXT NOT NULL,
  opened_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, context_tokens INTEGER NOT NULL, open_tokens INTEGER NOT NULL, turns INTEGER NOT NULL,
  ttl TEXT, last_message_id INTEGER NOT NULL, seen TEXT NOT NULL);
CREATE TABLE summaries(project_id TEXT PRIMARY KEY, body TEXT NOT NULL, through_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, device_id TEXT NOT NULL, folder_id TEXT NOT NULL, label TEXT NOT NULL, title TEXT NOT NULL,
  backend TEXT NOT NULL, model TEXT, effort TEXT, status TEXT NOT NULL, native_id TEXT, next_prompt TEXT, result TEXT, character_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX tasks_project ON tasks(project_id, id);
CREATE TABLE task_log(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX task_log_task ON task_log(task_id, id);
CREATE TABLE runs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id INTEGER, kind TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, device_id TEXT NOT NULL,
  status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, idle_ms INTEGER, seq INTEGER NOT NULL DEFAULT 0, native_id TEXT,
  input INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0, cache_write_5m INTEGER NOT NULL DEFAULT 0, cache_write_1h INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0, context INTEGER NOT NULL DEFAULT 0, cost_usd REAL, meta TEXT NOT NULL DEFAULT '{}', error TEXT);
CREATE INDEX runs_started ON runs(started_at);
CREATE INDEX runs_status ON runs(status);
CREATE TABLE cumulative(native_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE devices(id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, info TEXT NOT NULL, last_seen INTEGER NOT NULL);
`;

const JSON_COLUMNS = new Set(['meta', 'seen', 'info', 'known', 'former']);

export class Store {
  readonly db: DatabaseSync;

  constructor(file = join(dataDir(), 'aoz.db')) {
    if (file !== ':memory:') mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout=5000;');
    const { user_version } = this.db.prepare('PRAGMA user_version').get() as any;
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
    if (user_version === 0) this.tx(() => { this.db.exec(SCHEMA); this.db.exec('PRAGMA user_version=4'); });
    if (user_version === 1) this.shareCharacters(file);
    if (user_version === 1 || user_version === 2) this.tx(() => { this.db.exec(BROWSERS); this.db.exec('PRAGMA user_version=3'); });
    if (user_version >= 1 && user_version <= 3) this.tx(() => { this.db.exec('ALTER TABLE projects ADD COLUMN solo INTEGER NOT NULL DEFAULT 0'); this.db.exec('PRAGMA user_version=4'); });
    if (user_version <= 4) this.tx(() => { this.db.exec(DAILY_USAGE); this.db.exec('PRAGMA user_version=5'); });
    if (user_version <= 5) this.tx(() => { this.db.exec('CREATE INDEX runs_task_started ON runs(task_id, started_at)'); this.db.exec('PRAGMA user_version=6'); });
    if (!this.one(`SELECT 1 FROM pragma_table_info('project_folders') WHERE name='position'`)) this.orderFolders();
    // 이름을 저절로 붙였는지와 예전 이름. 비어 있으면 아직 구분하지 않은 것이며 folders.ts가 정한다. 이전 데몬도 그대로 읽고 쓰므로 스키마 버전은 올리지 않는다.
    if (!this.one(`SELECT 1 FROM pragma_table_info('project_folders') WHERE name='auto'`)) this.tx(() => this.db.exec('ALTER TABLE project_folders ADD COLUMN auto INTEGER; ALTER TABLE project_folders ADD COLUMN known TEXT; ALTER TABLE project_folders ADD COLUMN former TEXT'));
    // 비어 있으면 만든 순서다. 이전 데몬도 그대로 읽고 쓰므로 스키마 버전은 올리지 않는다.
    if (!this.one(`SELECT 1 FROM pragma_table_info('projects') WHERE name='position'`)) this.db.exec('ALTER TABLE projects ADD COLUMN position INTEGER');
    // 읽지 않은 결과를 찾을 때 긴 작업 기록을 훑지 않는다. 이전 데몬도 그대로 쓰므로 스키마 버전은 올리지 않는다.
    this.db.exec(`CREATE INDEX IF NOT EXISTS task_log_goal ON task_log(id) WHERE kind='goal'`);
    // 배정할 때마다 승인한 통합을 찾는다. 위와 같은 까닭으로 따로 둔다.
    this.db.exec(`CREATE INDEX IF NOT EXISTS task_log_worktree ON task_log(task_id) WHERE kind='worktree'`);
    // 표를 더할 뿐이라 이전 데몬도 그대로 쓴다. 스키마 버전은 올리지 않는다.
    this.tx(() => this.db.exec(ISSUES));
  }

  /** 이름순으로 보이던 연결 폴더에 그 차례를 적는다. 열 하나를 더할 뿐이라 이전 데몬도 그대로 읽고 쓰므로 스키마 버전은 올리지 않는다. */
  private orderFolders(): void {
    this.tx(() => this.db.exec(`ALTER TABLE project_folders ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
      UPDATE project_folders SET position=(SELECT count(*) FROM project_folders o WHERE o.project_id=project_folders.project_id AND o.label<project_folders.label)`));
  }

  /** 1 → 2: 프로젝트마다 따로 두던 캐릭터를 함께 쓰는 목록으로 옮기고 총괄로 세운다. */
  private shareCharacters(file: string): void {
    const home = dirname(file), moved: string[] = [], backup = `${file}.v1`;
    if (file !== ':memory:' && !existsSync(backup)) this.db.prepare('VACUUM INTO ?').run(backup);
    this.tx(() => {
      this.db.exec(`${CHARACTERS} ALTER TABLE projects ADD COLUMN character_id TEXT; ALTER TABLE tasks ADD COLUMN character_id TEXT;`);
      for (const p of this.all<any>(`SELECT * FROM projects WHERE character<>'' OR role<>'' OR look<>'' OR avatar IS NOT NULL OR id IN (SELECT project_id FROM runs WHERE kind='image') ORDER BY created_at`)) {
        const cid = newId('chr'), from = join(home, 'projects', p.id), to = join(home, 'characters', cid);
        this.insert('characters', { id: cid, name: p.character || p.name, role: p.role, look: p.look, avatar: p.avatar, created_at: p.created_at });
        this.update('projects', { id: p.id }, { character_id: cid });
        this.run(`UPDATE runs SET project_id=? WHERE project_id=? AND kind='image'`, cid, p.id);
        for (const [old, now] of [['avatar', 'avatar'], ['character.json', 'original.json'], ['drafts', 'drafts']]) {
          if (!existsSync(join(from, old))) continue;
          cpSync(join(from, old), join(to, now), { recursive: true });
          moved.push(join(from, old));
        }
      }
      for (const c of ['character', 'role', 'look', 'avatar']) this.db.exec(`ALTER TABLE projects DROP COLUMN ${c}`);
      this.db.exec('PRAGMA user_version=2');
    });
    for (const f of moved) rmSync(f, { recursive: true, force: true });
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return (this.db.prepare(sql).all(...args) as any[]).map((row) => {
      const o: any = {};
      for (const k of Object.keys(row)) o[k] = JSON_COLUMNS.has(k) ? JSON.parse(row[k]) : row[k];
      return o;
    });
  }
  one<T>(sql: string, ...args: SQLInputValue[]): T | null { return this.all<T>(sql, ...args)[0] ?? null; }
  run(sql: string, ...args: SQLInputValue[]): number { return Number(this.db.prepare(sql).run(...args).lastInsertRowid); }

  insert(table: string, row: Record<string, unknown>, verb = 'INSERT'): number {
    const keys = Object.keys(row);
    return this.run(`${verb} INTO ${table}(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map((k) => value(k, row[k])));
  }
  update(table: string, key: Record<string, unknown>, set: Record<string, unknown>): void {
    const s = Object.keys(set), k = Object.keys(key);
    if (!s.length) return;
    this.run(`UPDATE ${table} SET ${s.map((c) => `${c}=?`).join(',')} WHERE ${k.map((c) => `${c}=?`).join(' AND ')}`, ...s.map((c) => value(c, set[c])), ...k.map((c) => value(c, key[c])));
  }

  project(id: string): Project | null { return this.one('SELECT * FROM projects WHERE id=?', id); }
  character(id: string | null): Character | null { return id ? this.one('SELECT * FROM characters WHERE id=?', id) : null; }
  folders(id: string): ProjectFolder[] { return this.all('SELECT project_id,device_id,folder_id,label,note FROM project_folders WHERE project_id=? ORDER BY position,label', id); }
  session(id: string): Session | null { return this.one('SELECT * FROM sessions WHERE project_id=?', id); }
  summary(id: string): Summary | null { return this.one('SELECT * FROM summaries WHERE project_id=?', id); }
  task(id: number): Task | null { return this.one('SELECT * FROM tasks WHERE id=?', id); }
  taskReadOnly(id: number): boolean {
    return !!this.one(`SELECT 1 FROM task_log WHERE task_id=? AND kind='read-only' LIMIT 1`, id);
  }
  taskConfig(id: number): { id: number; body: string } | null {
    return this.one(`SELECT id,body FROM task_log WHERE task_id=? AND kind='execution' ORDER BY id DESC LIMIT 1`, id);
  }
  /** 작업의 마지막 실행. Worktree를 만들지 못해 작업자를 시작하지 않은 배정은 실행으로 치지 않는다. */
  lastRun(taskId: number): RunRow | null { return this.one(`SELECT * FROM runs WHERE task_id=? AND json_extract(meta,'$.unopened') IS NULL ORDER BY rowid DESC LIMIT 1`, taskId); }
  runRow(id: string): RunRow | null { return this.one('SELECT * FROM runs WHERE id=?', id); }

  addMessage(m: { project_id: string; role: Role; body: string; meta?: unknown; state?: number }): number {
    return this.insert('messages', { meta: {}, state: 1, ...m, created_at: Date.now() });
  }
  close(): void { this.db.close(); }
}

const value = (column: string, v: unknown): SQLInputValue =>
  v === undefined ? null : JSON_COLUMNS.has(column) ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : (v as SQLInputValue);
