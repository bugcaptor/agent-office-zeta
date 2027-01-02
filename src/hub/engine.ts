import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INTEGRATION } from '../../web/integration.js';
import { taskNumber, taskRef } from '../../web/task-number.js';
import { noTokens, type BackendId, type RunEvent, type RunSpec, type Tokens } from '../cli/types.ts';
import { backendId } from '../device/device.ts';
import { unwell } from '../device/health.ts';
import type { Load } from '../device/load.ts';
import { usageCost } from '../usage/daily.ts';
import { cacheProfile } from '../usage/pricing.ts';
import { bytes, clip, dataDir, errorText, HttpError, id, imageType, log } from '../util.ts';
import { parseReply, type Action } from './actions.ts';
import type { Workplace } from './artifacts.ts';
import { compactDue, decide, DEFAULT_OPEN_TOKENS, guessTokens, hitChance, roomIn, type Choice, type State } from './continuity.ts';
import type { Devices } from './devices.ts';
import { pickFace } from './characters.ts';
import { Fallback, type Origin } from './fallback.ts';
import { broken, windowIn } from './failure.ts';
import { ProjectFolders } from './folders.ts';
import { advancing } from './integration.ts';
import { Memory, type Applied, type Change } from './memory.ts';
import { replyNotice, taskNotice, type Notification } from './notification.ts';
import { compactRequest, earlierWork, opening, readMessages, renderMessage, SESSION_ENV, settingsBlock, slidingWindow, SMALL_BYTES, systemPrompt, TASK_RESULT_GUIDE, turn, WINDOW_BYTES, WORKER_PREFACE, WORKTREE_WORKER, type FolderView } from './prompt.ts';
import { Quota } from './quota.ts';
import { TaskExecution } from './task-execution.ts';
import { TaskQueue } from './task-queue.ts';
import { TaskGoals, workerOutcome, type Actor, type Goal } from './task-goals.ts';
import type { Message, Project, ProjectFolder, RunKind, RunRow, Session, Store, Task } from './store.ts';
import { Worktrees, type WorktreeInput, type WorktreePlan } from './worktrees.ts';

/** 사람이나 작업 결과 없이 조회만 이어지는 턴의 상한 */
const MAX_READ_TURNS = 8;
/** 사람의 말 없이 이어질 수 있는 배정과 세션 사이 메시지의 상한 */
const MAX_HOPS = 24;
const RESULT_CHARS = 6_000;
const READ_BYTES = 24 * 1024;
/** 잇따라 이만큼 실패하면 요약을 포기하고 새로 연다. */
const COMPACT_TRIES = 3;

export type BusEvent =
  | { type: 'project'; id: string }
  /** at: 이 조각이 시작하는 위치. 화면이 놓친 조각을 알아차린다. */
  | { type: 'delta'; projectId: string; runId: string; at: number; text: string }
  | { type: 'chat-model'; projectId: string; runId: string; reported: ReportedModel }
  | { type: 'task'; projectId: string; id: number }
  | { type: 'worktree-policy'; projectId?: string }
  | { type: 'task-queue' }
  | { type: 'issue'; projectId: string; id: number }
  | { type: 'usage'; projectId: string }
  | { type: 'devices' }
  | Notification
  | { type: 'load'; loads: Record<string, Load | null> };

/** Candidates only; each connected device must advertise the actual capability. */
export const IMAGE_BACKENDS: BackendId[] = ['codex', 'agy', 'openrouter'];
export const PREVIEW_SCOPE = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const PREVIEW_TTL = 24 * 3_600_000;
const MAX_DRAFT_BYTES = 20 * 1024 * 1024;

/** 이 턴이 무엇에서 이어졌는지. person: 사람의 말에서 바로 이어진 턴이다. */
export interface Chain { depth: number; hops: number; person: boolean }
const START: Chain = { depth: 0, hops: 0, person: false };
/** 격리할 작업의 수정 범위를 아는지. 모르면 그것을 받는 기기여야 한다. */
type Isolate = false | 'paths' | 'anywhere';
/** 데몬 명령을 부른 쪽. 무엇까지 할 수 있는지가 다르다. */
export type Caller = { kind: 'cli' } | SessionCaller;
/** runId: 도는 중에 셸에서 부른 실행. 답 끝의 블록은 실행이 끝난 뒤에 처리하므로 없다. */
export type SessionCaller = ({ kind: 'project'; project: Project } | { kind: 'task'; task: Task }) & { chain: Chain; runId?: string };

interface Live { seq: number; text: string }
interface ReportedModel { id: string; seq: number }
interface Orchestrator { backend: BackendId; model: string | null; effort?: string | null; reported?: ReportedModel }

/** 프로젝트 대화와 작업을 돌린다. 진행 상태는 모두 DB에 있어 허브가 재시작해도 이어진다. */
export class Engine {
  readonly bus = new EventEmitter<{ event: [BusEvent] }>();
  readonly quota: Quota;
  readonly fallback: Fallback;
  readonly taskExecution: TaskExecution;
  readonly taskQueue: TaskQueue;
  readonly goals: TaskGoals;
  readonly folders: ProjectFolders;
  readonly worktrees: Worktrees;
  private store: Store;
  private devices: Devices;
  private live = new Map<string, Live>();
  /** 요약에 실패한 지점과 잇따른 횟수. 새 말이 오가기 전에는 거듭 시도하지 않는다. */
  private failedCompacts = new Map<string, { at: number; n: number }>();
  /** 새로 연 것마저 한도를 넘어, 앞 대화를 줄여 한 번 더 열 프로젝트 */
  private smaller = new Set<string>();
  /** 모델의 문맥 한도 */
  private windows = new Map<string, number | null>();
  private timer: NodeJS.Timeout | null = null;
  private waitReasons = new Map<number, string>();
  /** 기기가 없는 사이에 끝난 것으로 적은 실행. 다시 붙은 기기에서 정말 멈출 때까지 그 기기에 새 일을 주지 않는다. */
  private leftovers = new Map<string, string>();
  /** CLI를 쓸 수 없어 기다리는 작업이 있는 프로젝트. 고쳐졌는지 주기적으로 다시 본다. */
  private ill = new Set<string>();
  private paused = false;
  private finishing = 0;
  updateInFlight(): boolean { return this.finishing > 0; }
  private settle(work: Promise<unknown>, then?: () => void): void {
    this.finishing++;
    void work.finally(() => { this.finishing--; then?.(); });
  }
  private nextPreviewCleanup = 0;
  /** Persist queued continuation limits with the queued prompt, including over a restart. */
  private taskChain(tid: number): Chain | undefined {
    const row = this.store.one<{ body: string }>("SELECT body FROM task_log WHERE task_id=? AND kind='dispatch-chain' ORDER BY id DESC LIMIT 1", tid);
    return row && JSON.parse(row.body);
  }
  private setTaskChain(tid: number, chain?: Chain): void {
    this.store.run("DELETE FROM task_log WHERE task_id=? AND kind='dispatch-chain'", tid);
    if (chain) this.logTask(tid, 'dispatch-chain', JSON.stringify(chain));
  }
  /** 세션이 부른 데몬 명령. Control이 채운다. */
  daemon: (name: string, args: any, by: Caller) => Promise<unknown> = async () => { throw new Error('daemon commands are not available'); };

  constructor(store: Store, devices: Devices) {
    this.store = store;
    this.devices = devices;
    this.bus.setMaxListeners(0);
    this.quota = new Quota(store, devices);
    this.quota.onRead = () => this.pumpAll();
    this.fallback = new Fallback(store, devices, this.quota);
    this.taskExecution = new TaskExecution(store, devices);
    this.taskQueue = new TaskQueue(store);
    this.goals = new TaskGoals(store);
    this.folders = new ProjectFolders(store, devices);
    this.folders.onRename = (id) => this.emit({ type: 'project', id });
    this.worktrees = new Worktrees(store, devices, () => this.pumpAll());
    this.worktrees.hold = (t, auto) => this.paused ? '데몬 업데이트 또는 신규 배정 정지가 끝나기를 대기' : auto && !this.linkedTask(t, false) ? '프로젝트 보관 해제 또는 폴더 연결 대기' :
      !this.devices.online(t.device_id) ? '실행 기기 연결 대기' : !this.accepts(t.device_id) ? '실행 기기가 새 일을 받기를 대기' :
      !this.devices.get(t.device_id)?.worktrees ? '실행 기기의 AOZ 업데이트 대기' : undefined;
    this.fallback.onReady = (projectId) => this.pump(projectId);
    this.quota.onChange = this.fallback.onChange = (projectId, id) => this.emit({ type: 'task', projectId, id });
    devices.onEvent = (device, runId, seq, event) => {
      const r = this.store.runRow(runId);
      if (r?.device_id === device) this.onEvent(runId, seq, event);
    };
    devices.onOnline = (deviceId) => this.resume(deviceId);
    devices.onAccept = () => { if (!this.paused) this.resumeAssignments(); };
  }

  private admitLocal: (() => void) | null = null;
  start(held = false): void {
    this.paused = held;
    this.quota.load();
    this.folders.sync();
    if (held) {
      // Prepare the actual startup reads before reporting trial health. Do not replay or
      // dispatch jobs until the update process has durably promoted this version.
      this.store.one("SELECT 1 FROM tasks WHERE status IN ('queued','running') LIMIT 1");
      this.store.one('SELECT 1 FROM messages WHERE state=0 LIMIT 1');
      const resume = this.planResume(this.devices.local.id);
      this.admitLocal = () => { this.recoverHostCalls(); resume(); };
    } else {
      this.recoverHostCalls();
      this.resume(this.devices.local.id);
    }
    // 잠들었다 깨어도 벽시계로 다시 본다. 때가 된 작업이 없으면 아무것도 읽지 않는다.
    this.timer = setInterval(() => {
      if (this.paused) return;
      this.compactIdle(); this.wake(); this.cleanPreviews();
      this.retryIll();
      this.integrateApproved();
      // Retry lost/timed-out Git probes without requiring a new chat turn.
      for (const p of this.store.all<{ project_id: string; asked: number }>(`SELECT t.project_id, max(EXISTS(SELECT 1 FROM task_log l WHERE l.task_id=t.id AND l.kind='worktree')) asked FROM tasks t WHERE t.status='queued' GROUP BY t.project_id`))
        if (p.asked || this.worktrees.enabled(p.project_id)) this.pump(p.project_id);
    }, 20_000);
  }
  admitUpdate(): void {
    const resume = this.admitLocal;
    this.admitLocal = null;
    this.paused = false;
    resume?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }
  suspendAssignments(): void { this.paused = true; }
  resumeAssignments(): void {
    this.paused = false;
    this.assignAll();
  }
  private assignAll(): void { this.integrateApproved(); for (const { id } of this.store.all<{ id: string }>('SELECT id FROM projects WHERE archived=0')) { this.tick(id); this.pump(id); } }

  private emit(e: BusEvent): void { this.bus.emit('event', e); }
  /** 저장을 마친 작업의 결과를 알린다. 트랜잭션 안에서 부르지 않는다. 그사이 다시 대기한 작업은 알리지 않는다. */
  private notifyTask(tid: number, ref?: string): void {
    const t = this.store.task(tid);
    const notice = t && taskNotice(t, this.goals.goal(t), ref ?? this.goals.lastRun(tid)?.id ?? `task_${tid}`);
    if (notice) this.emit(notice);
  }
  memory(projectId: string): Memory { return new Memory(join(dataDir(), 'projects', projectId, 'memory')); }

  /** 기기가 (다시) 붙었다. 돌던 실행의 놓친 이벤트를 받고, 기다리던 일을 시작한다. */
  private resume(deviceId: string): void { this.planResume(deviceId)(); }
  private planResume(deviceId: string): () => void {
    const runs = this.store.all<RunRow>(`SELECT * FROM runs WHERE status='running' AND device_id=?`, deviceId);
    const left = this.store.all<RunRow>(`SELECT * FROM runs WHERE device_id=? AND json_extract(meta,'$.abandoned')=1`, deviceId);
    const projects = this.store.all<{ id: string }>('SELECT id FROM projects WHERE archived=0');
    return () => {
      this.quota.reconnect(deviceId);
      this.worktrees.reconnect(deviceId);
      for (const r of left) {
        this.leftovers.set(r.id, deviceId);
        void this.devices.call(deviceId, 'run.stop', { runId: r.id }).catch(() => {});
        this.devices.replay(deviceId, r.id, Math.max(0, r.seq - 1)); // 우리가 적은 끝의 번호가 기기의 진짜 끝과 겹칠 수 있다
      }
      for (const r of runs) {
        if (r.meta.stopRequested || (r.kind === 'image' && r.meta.dropped)) void this.devices.call(deviceId, 'run.stop', { runId: r.id }).catch(() => {});
        this.devices.replay(deviceId, r.id, this.live.get(r.id)?.seq ?? r.seq);
      }
      this.integrateApproved();
      for (const { id } of projects) { this.tick(id); this.pump(id); }
    };
  }

  /** 기기가 없어 멈췄다는 답을 받을 수 없는 실행을 끝난 것으로 적는다. */
  private abandon(run: RunRow, error: string): void {
    this.store.update('runs', { id: run.id }, { meta: { ...run.meta, abandoned: true } });
    this.onEvent(run.id, (this.live.get(run.id)?.seq ?? run.seq) + 1, { t: 'end', ok: false, text: '', failure: 'interrupted', error });
  }
  private async stopRun(run: RunRow): Promise<void> {
    if (this.devices.online(run.device_id)) await this.devices.call(run.device_id, 'run.stop', { runId: run.id });
    else this.abandon(this.store.runRow(run.id)!, '중단됨');
  }
  removeDevice(id: string): void {
    const runs = this.store.all<RunRow>(`SELECT * FROM runs WHERE status='running' AND device_id=?`, id);
    if (this.devices.online(id)) for (const r of runs) void this.devices.call(id, 'run.stop', { runId: r.id }).catch(() => {});
    this.devices.remove(id);
    for (const r of runs) this.abandon(r, '실행하던 기기를 허브에서 뺐습니다');
  }
  /** 지금 이 기기에 새 일을 맡길 수 있는지 */
  private accepts(deviceId: string): boolean { return this.devices.accepts(deviceId) && ![...this.leftovers.values()].includes(deviceId); }

  folderViews(projectId: string): FolderView[] {
    const project = this.store.project(projectId), here = project && this.chatFolder(project);
    return this.store.folders(projectId).map((f) => {
      const d = this.devices.get(f.device_id), dir = d?.folders.find((x) => x.id === f.folder_id);
      return { label: f.label, device: d?.name ?? '(없는 기기)', platform: d?.platform ?? '?', path: dir?.path ?? '(등록 해제된 폴더)', access: dir?.access ?? 'none', online: !!d?.online, note: f.note,
        here: f.device_id === project?.device_id && f.folder_id === here };
    });
  }

  /** 세션이 시안을 꺼내고 받을 자리. 세션이 댄 값이 아니라 마지막 실행의 기록으로 정하고, 옮기는 동안에도 다시 확인한다. */
  workplace(by: SessionCaller): Workplace {
    const { store } = this, pid = by.kind === 'task' ? by.task.project_id : by.project.id, tid = by.kind === 'task' ? by.task.id : null;
    const run = by.runId ? store.runRow(by.runId) : store.one<RunRow>(`SELECT * FROM runs WHERE project_id=? AND task_id IS ? AND kind IN ('chat','event','task') ORDER BY rowid DESC LIMIT 1`, pid, tid);
    if (!run || run.project_id !== pid || run.task_id !== tid) throw new HttpError(409, '이 세션이 돈 기록이 없습니다');
    const check = (): void => {
      const p = store.project(pid), now = store.runRow(run.id);
      if (!p || p.archived || !now) throw new HttpError(409, '프로젝트가 없거나 보관되었습니다');
      if (now.meta.stopRequested || (by.runId && now.status !== 'running')) throw new HttpError(409, '세션이 멈춰 시안을 옮기지 않았습니다');
      if (tid === null) { if (p.device_id !== run.device_id) throw new HttpError(409, '대화를 실행하는 기기가 바뀌었습니다'); return; }
      const t = store.task(tid);
      if (!t || t.status === 'stopped') throw new HttpError(409, '작업이 멈춰 시안을 옮기지 않았습니다');
      if (t.device_id !== run.device_id || !this.linkedTask(t, false)) throw new HttpError(403, '작업의 폴더가 이 프로젝트에 연결되어 있지 않습니다');
    };
    check();
    const at = { pid, owner: tid === null ? 'chat' : String(tid), runId: run.id };
    if (by.kind === 'project') return { pid, deviceId: run.device_id, check, age: Math.max(0, Date.now() - by.project.created_at), at: { ...at, folderId: run.meta.seen?.folder ?? undefined } };
    const t = store.task(tid!)!, w = this.worktrees.record(t.id);
    return { pid, deviceId: run.device_id, check, age: Math.max(0, Date.now() - t.created_at),
      at: { ...at, folderId: t.folder_id, worktree: run.meta.worktree, scratch: w?.resultRun === run.id ? w.result?.retainedScratch : undefined } };
  }

  // ── 대화

  /** 대화가 도는 폴더. 대화 기기에 있는 첫 연결 폴더다. 없으면 기기가 대화용 디렉터리를 쓴다. */
  private chatFolder(p: Project): string | null {
    const own = p.solo ? [] : this.devices.get(p.device_id)?.folders ?? [];
    return this.store.folders(p.id).find((f) => f.device_id === p.device_id && own.some((d) => d.id === f.folder_id))?.folder_id ?? null;
  }

  say(projectId: string, text: string): number {
    const body = text.trim();
    if (!body) throw new HttpError(400, '빈 메시지입니다');
    if (bytes(body) > 200_000) throw new HttpError(413, '메시지가 너무 깁니다. 파일로 두고 작업에서 읽게 하세요.');
    const mid = this.store.addMessage({ project_id: projectId, role: 'user', body, state: 0 });
    this.emit({ type: 'project', id: projectId });
    this.tick(projectId);
    return mid;
  }

  retry(projectId: string): void {
    // 마지막으로 실패한 턴의 입력만 되살린다. 오래전에 실패한 채 남은 말까지 보내지 않는다.
    const last = this.store.one<RunRow>(`SELECT * FROM runs WHERE project_id=? AND status='failed' AND kind IN ('chat','event') ORDER BY started_at DESC, rowid DESC LIMIT 1`, projectId);
    for (const i of (last?.meta.inputs ?? []) as number[]) this.store.run("UPDATE messages SET state=0 WHERE id=? AND state=2", i);
    this.tick(projectId);
    this.emit({ type: 'project', id: projectId });
  }

  conversationRun(projectId: string): RunRow | null {
    return this.store.one(`SELECT * FROM runs WHERE project_id=? AND status='running' AND kind IN ('chat','event','compact')`, projectId);
  }
  liveText(runId: string): string { return this.live.get(runId)?.text ?? ''; }

  async stopTurn(projectId: string): Promise<void> {
    const run = this.conversationRun(projectId);
    if (run) {
      this.store.update('runs', { id: run.id }, { meta: { ...run.meta, stopRequested: true } });
      await this.stopRun(run);
    }
  }

  /** 지금 대화를 이어 갈지 정하는 데 쓰는 값 */
  state(project: Project, session: Session, incoming = 0): State {
    const covered = this.store.summary(project.id)?.through_id ?? 0, failed = this.failedCompacts.get(project.id), window = this.window(session.backend, session.model);
    const raw = slidingWindow(this.store, project.id, covered);
    const cache = cacheProfile(session.backend, session.model, session.ttl);
    const idleMs = Date.now() - session.last_used_at;
    if (cache.maybeMs > cache.sureMs) {
      const seen = this.store.one<{ n: number; hit: number }>(
        `SELECT count(*) n, sum(cache_read > input + cache_write_5m + cache_write_1h) hit FROM (SELECT * FROM runs WHERE backend=? AND model IS ? AND status='done' AND idle_ms>=? AND idle_ms<? ORDER BY started_at DESC LIMIT 20)`,
        session.backend, session.model, cache.sureMs, cache.maybeMs);
      if (seen && seen.n >= 3) cache.maybe = seen.hit / seen.n;
    }
    return { tokens: session.context_tokens, openTokens: session.open_tokens || DEFAULT_OPEN_TOKENS, incoming, idleMs, summarized: covered >= session.last_message_id, complete: !raw.gap && !raw.cut,
      failed: !!failed && failed.at >= session.last_message_id, gaveUp: !!failed && failed.n >= COMPACT_TRIES, maxContext: Math.min(project.max_context, window === null ? Infinity : roomIn(window)), window, cache };
  }

  /** 모델의 문맥 한도. 실행이 알려 준 값이나 초과 오류에 적힌 값 가운데 최근 것이다. */
  private window(backend: BackendId, model: string | null): number | null {
    const key = `${backend} ${model}`;
    if (!this.windows.has(key)) this.windows.set(key, this.store.one<{ w: number }>(`SELECT json_extract(meta,'$.window') w FROM runs WHERE backend=? AND model IS ? AND json_extract(meta,'$.window') IS NOT NULL ORDER BY started_at DESC LIMIT 1`, backend, model)?.w ?? null);
    return this.windows.get(key)!;
  }
  /** 한도를 넘었다는 오류에서 한도를 배운다. */
  private learnWindow(run: RunRow, error: string): void {
    const window = windowIn(error);
    if (!window) return;
    this.store.update('runs', { id: run.id }, { meta: { ...run.meta, window } });
    this.windows.set(`${run.backend} ${run.model}`, window);
  }

  /** 이 실행의 세션을 더 쓸 수 없는지. 저장한 대화를 제공자가 거절하는 400은 문구로 알 수 없어, 같은 세션에서 잇따르면 그렇게 본다. */
  private brokenSession(run: RunRow, error: string | null | undefined): 'overflow' | 'lost' | null {
    const why = broken(error), rejected = /^OpenRouter 400:/;
    if (why === 'overflow') this.learnWindow(run, error!);
    if (why || !run.native_id || !rejected.test(error ?? '')) return why;
    const before = this.store.one<RunRow>('SELECT * FROM runs WHERE native_id=? AND id<>? ORDER BY started_at DESC, rowid DESC LIMIT 1', run.native_id, run.id);
    return before?.status === 'failed' && rejected.test(before.error ?? '') ? 'lost' : null;
  }

  private usable(p: Project, s: Session | null): s is Session {
    return !!s && !this.changedSession(p, s);
  }
  /** 이 세션을 이어 갈 수 없는 까닭 */
  private changedSession(p: Project, s: Session): string | null {
    return s.backend !== p.backend || s.device_id !== p.device_id || s.seen.model !== p.model ? '백엔드나 모델이 바뀜' :
      s.seen.env !== SESSION_ENV || (s.seen.folder ?? null) !== this.chatFolder(p) ? '실행 환경이 바뀜' : null;
  }

  tick(projectId: string): void {
    if (this.paused) return;
    const project = this.store.project(projectId);
    if (!project || project.archived || this.conversationRun(projectId)) return;
    if (!this.accepts(project.device_id)) return;
    const inputs = this.store.all<Message>('SELECT * FROM messages WHERE project_id=? AND state=0 ORDER BY id', projectId);
    if (!inputs.length) return;
    // 답을 받지 못한 입력과 재촉하지 않는 소식은 다음 턴에 함께 싣는다. 0.4.0까지 실패한 말은 멈춘 것인지 알 수 없고 이미 지난 일이라 싣지 않는다.
    const late = this.store.all<Message>(`SELECT * FROM messages WHERE project_id=? AND (state=3 OR (state=2 AND json_extract(meta,'$.unanswered') IS NOT NULL)) ORDER BY id`, projectId), ids = [...late, ...inputs].map((m) => m.id);

    const session = this.store.session(projectId), memory = this.memory(projectId), folders = this.folderViews(projectId);
    const keep = this.usable(project, session);
    const choice: Choice = keep ? decide(this.state(project, session, guessTokens(inputs.reduce((n, m) => n + bytes(m.body), 0)))) : { fresh: true, reason: session ? this.changedSession(project, session)! : '첫 대화' };
    if (choice.compact) { this.compact(projectId); return; } // 요약이 끝나면 tick이 다시 온다
    const policy = !project.solo ? this.worktrees.projectView(projectId) : undefined;
    const settings = settingsBlock(project, folders, policy), marks = memory.marks();
    const folder = this.chatFolder(project), seen = { env: SESSION_ENV, folder, model: project.model, settings, memory: marks, usage: memory.usage() };
    // 실패·중단되어 참고로 다시 실은 말은 사용자의 새 말로 취급하지 않는다. 도는 동안 셸에서 부른 aoz도 이 값을 쓴다.
    const spoke = inputs.some((m) => m.role === 'user'), given = [...late, ...inputs];
    const most = (k: 'depth' | 'hops'): number => (spoke ? 0 : Math.max(0, ...given.map((m) => m.meta[k] ?? 0)));
    const chain: Chain = { depth: most('depth'), hops: most('hops'), person: spoke || given.every((m) => m.meta.person === true) };
    const started = this.store.all<Message>(`SELECT * FROM messages WHERE project_id=? AND role='assistant' AND json_extract(meta,'$.started') IS NOT NULL ORDER BY id`, projectId);
    const small = this.smaller.delete(projectId);
    let prompt: string, system: string | undefined, past = { text: '', gap: false };
    if (choice.fresh) {
      system = systemPrompt(project, folders, memory, policy);
      past = opening(this.store, projectId, ids, small, (t) => this.taskState(t));
      prompt = past.text + turn(inputs, [], late);
    } else {
      const notes = this.memoryNews(session!, memory);
      if (settings !== session!.seen.settings) notes.push(`project settings are now:\n${settings}`);
      notes.push(...started.flatMap((m) => (m.meta.started as { id: number; title: string; folder?: string }[]).map((t) => `you started task ${t.id} ${JSON.stringify(t.title)}${t.folder === undefined ? '' : ` in folder ${JSON.stringify(t.folder)}, picked by priority`} (the person sees it as ${taskNumber(t.id)})`)));
      prompt = turn(inputs, notes, late);
    }
    this.launch(project, choice.fresh ? null : session!, spoke ? 'chat' : 'event', prompt, system,
      { inputs: ids, chain, late: late.map((m) => m.id), started: started.map((m) => m.id), fresh: choice.fresh, small, opening: bytes(past.text), gap: past.gap, reason: choice.reason, seen });
  }

  /** 이 세션이 마지막으로 본 뒤 밖에서 바뀐 기억과, 스스로 바꾼 것까지 더해 달라진 사용량. 앞부분의 스냅샷은 고치지 않는다. */
  private memoryNews(s: Session, memory: Memory, always = false): string[] {
    const usage = memory.usage();
    return [...memory.changes(s.seen.memory ?? {}).map((c) => `memory ${c}`), ...(always || usage !== s.seen.usage ? [`memory usage is now: ${usage}`] : [])];
  }

  private launch(p: Project, session: Session | null, kind: RunKind, prompt: string, system: string | undefined, meta: any): void {
    this.begin({
      row: { project_id: p.id, task_id: null, kind, backend: p.backend, model: p.model, device_id: p.device_id, idle_ms: session ? Date.now() - session.last_used_at : null, native_id: session?.native_id ?? null,
        meta: { ...meta, chatLaunch: { model: p.model, effort: p.effort } } },
      spec: { backend: p.backend, model: p.model ?? undefined, effort: p.effort ?? undefined, mode: 'chat', projectId: p.id, delivery: { pid: p.id, owner: 'chat' }, folderId: this.chatFolder(p) ?? undefined, session: session?.native_id, system, prompt },
    });
    this.emit({ type: 'project', id: p.id });
  }

  private begin(o: { row: Partial<RunRow>; spec: Omit<RunSpec, 'runId'> }): string {
    const runId = id('run');
    this.recordRun(runId, o.row);
    this.launchRun(runId, o.row.project_id!, o.row.device_id!, o.spec);
    return runId;
  }
  private recordRun(runId: string, row: Partial<RunRow>): void {
    this.store.insert('runs', { ...row, id: runId, status: 'running', started_at: Date.now() });
  }
  private launchRun(runId: string, pid: string, deviceId: string, spec: Omit<RunSpec, 'runId'>): void {
    this.live.set(runId, { seq: 0, text: '' });
    this.emit({ type: 'usage', projectId: pid });
    this.devices.call(deviceId, 'run.start', { ...spec, runId }).catch((e) => {
      // 연결이 막 끊겼다면 기기가 받았을 수도 있다. 다시 붙으면 replay가 가려 준다.
      if (this.devices.online(deviceId)) {
        if (e.status === 504 || e.status === 503) this.devices.replay(deviceId, runId, this.live.get(runId)?.seq ?? 0);
        else {
          const seq = (this.live.get(runId)?.seq ?? 0) + 1, error = errorText(e), refused = !!spec.worktree && /worktree/i.test(error);
          // 기기가 Worktree 때문에 받지 않은 배정도 만들지 못한 것이다.
          if (refused) this.onEvent(runId, seq, { t: 'worktree', worktree: { key: spec.worktree!.key, repo: spec.worktree!.repo, status: 'error', reason: error, unopened: 'permanent' } });
          this.onEvent(runId, seq + Number(refused), { t: 'end', ok: false, text: '', error, ...(e.status === 403 ? { blocked: true } : {}) });
        }
      }
    });
  }

  // ── 실행 이벤트

  private onEvent(runId: string, seq: number, e: RunEvent): void {
    const run = this.store.runRow(runId);
    if (!run || run.status !== 'running') { if (e.t === 'end' && run) { void this.ack(run); this.settled(run); } return; }
    let live = this.live.get(runId);
    if (!live) this.live.set(runId, (live = { seq: run.seq, text: '' }));
    if (seq <= live.seq) return;
    live.seq = seq;
    try {
      if (e.t === 'text') {
        live.text += e.delta;
        if (run.kind === 'chat' || run.kind === 'event') this.emit({ type: 'delta', projectId: run.project_id, runId, at: live.text.length - e.delta.length, text: e.delta });
        return;
      }
      if (e.t === 'worktree') {
        if (run.task_id !== null && run.meta.worktree?.key === e.worktree.key && run.meta.worktree.repo === e.worktree.repo) {
          this.store.tx(() => {
            if (this.goals.lastRun(run.task_id!)?.id !== runId || this.store.runRow(runId)?.status !== 'running') return;
            this.worktrees.event(run.task_id!, runId, e.worktree);
            this.store.update('runs', { id: runId }, { seq });
          });
        }
      } else if (e.t === 'checkout') {
        if (run.task_id === null || run.meta.worktree || run.meta.checkout) return;
        const { path, branch, detached } = e.checkout;
        if (typeof path !== 'string' || !path) return;
        const checkout = { path, ...(detached === true ? { detached } : typeof branch === 'string' ? { branch } : {}) };
        this.store.update('runs', { id: runId }, { meta: { ...run.meta, checkout }, seq });
      } else if (e.t === 'permission') {
        const { folderAccess, requestedPermissionMode, executable, launcher, launchCwd } = e;
        this.store.update('runs', { id: runId }, { meta: { ...run.meta, folderAccess, requestedPermissionMode, executable, launcher, launchCwd }, seq });
      } else if (e.t === 'session') {
        this.store.update('runs', { id: runId }, { native_id: e.id, model: e.model ?? run.model, seq,
          ...(e.permissionMode || e.cliVersion || e.cliCwd ? { meta: { ...run.meta, permissionMode: e.permissionMode, cliVersion: e.cliVersion, cliCwd: e.cliCwd } } : {}) });
        this.reportChatModel(run, seq, e.model, run.backend === 'claude');
      } else if (e.t === 'model') {
        if (run.task_id !== null) this.reportTaskModel(run, seq, e.model);
        else this.reportChatModel(run, seq, e.model, true);
        return;
      } else if (e.t === 'usage-part') {
        this.store.tx(() => {
          this.store.insert('usage_parts', { run_id: runId, seq, at: this.usageTime(run, e.at), cost_usd: usageCost(e.model ?? run.model, e.tokens, e.costUsd ?? null) });
          this.store.update('runs', { id: runId }, { seq });
        });
        this.emit({ type: 'usage', projectId: run.project_id });
        return;
      } else if (e.t === 'usage') {
        this.store.tx(() => this.account(run, e, seq));
        // 새 모델 이벤트는 사용량 집계에 쓰이는 이름보다 우선한다. 오래된 기기는 집계에서만 알려 주기도 한다.
        if (!run.meta.chatModel) this.reportChatModel(run, seq, e.model, run.backend === 'pi' || run.backend === 'claude');
        this.emit({ type: 'usage', projectId: run.project_id });
      } else if (e.t === 'tool') {
        if (run.task_id !== null) { this.flushTaskText(run.task_id, live); this.logTask(run.task_id, 'tool', `${e.name} ${e.detail}`.trim()); }
        this.store.update('runs', { id: runId }, { seq, ...(run.task_id !== null ? { meta: { ...run.meta, taskToolSeen: true } } : {}) });
      } else if (e.t === 'image') { this.saveDraft(run, e.data); this.store.update('runs', { id: runId }, { seq }); }
      else if (e.t === 'end') this.finish(this.store.runRow(runId)!, live, e);
      if (run.task_id !== null) this.emit({ type: 'task', projectId: run.project_id, id: run.task_id });
    } catch (err) {
      log(`run ${runId} 이벤트 처리 실패:`, err);
      if (e.t === 'end') {
        const current = this.store.runRow(runId);
        if (current?.status !== 'running') return;
        this.store.tx(() => {
          this.store.update('runs', { id: runId }, { status: 'failed', ended_at: Date.now(), error: errorText(err) });
          if (current.task_id !== null && this.goals.lastRun(current.task_id)?.id === current.id) {
            this.store.update('tasks', { id: current.task_id, status: 'running' }, { status: 'blocked', updated_at: Date.now() });
            this.goals.setGoal(current.task_id, { outcome: 'review', runId, reason: '종료 이벤트 처리 실패 — 실행 기록을 확인하세요' });
          }
        });
        this.live.delete(runId);
        void this.ack(current);
        if (current.task_id !== null) {
          this.emit({ type: 'task', projectId: current.project_id, id: current.task_id });
          if (this.goals.lastRun(current.task_id)?.id === runId) this.notifyTask(current.task_id);
        }
        this.pumpAll();
      }
    }
  }

  /** 끝난 것으로 적어 둔 실행이 기기에서도 멈췄다. 미뤄 둔 일을 시작한다. */
  private settled(run: RunRow): void {
    if (!this.leftovers.delete(run.id)) return;
    this.store.update('runs', { id: run.id }, { meta: { ...run.meta, abandoned: undefined } });
    this.assignAll();
  }

  private reportChatModel(run: RunRow, seq: number, value: unknown, explicit: boolean): void {
    if (run.task_id !== null || run.kind === 'task' || run.kind === 'image' || typeof value !== 'string' || !value.trim()) return;
    const id = value.trim(), previous = run.meta.chatModel as ReportedModel | undefined;
    if ((previous && (seq <= previous.seq || id === previous.id)) || (!explicit && id === this.chatLaunch(run).model)) return;
    const reported = { id, seq }, current = this.store.runRow(run.id)!;
    // 모델 보고만으로는 RAM에만 있는 대화 조각의 재전송 위치를 넘기지 않는다.
    this.store.update('runs', { id: run.id }, { meta: { ...current.meta, chatModel: reported } });
    this.emit({ type: 'chat-model', projectId: run.project_id, runId: run.id, reported });
  }

  private reportTaskModel(run: RunRow, seq: number, value: unknown): void {
    if (typeof value !== 'string' || !value.trim()) return;
    const id = value.trim(), previous = run.meta.taskModel as ReportedModel | undefined;
    if (previous && (seq <= previous.seq || id === previous.id)) return;
    // 표시용 보고만 따로 남긴다. 세션 재개와 사용량 집계가 보는 모델 및 재전송 위치는 바꾸지 않는다.
    this.store.update('runs', { id: run.id }, { meta: { ...run.meta, taskModel: { id, seq } } });
    this.emit({ type: 'task', projectId: run.project_id, id: run.task_id! });
  }

  private chatLaunch(run: RunRow): Pick<Orchestrator, 'model' | 'effort'> {
    return run.meta.chatLaunch ?? { model: run.meta.seen ? run.meta.seen.model ?? null : run.model };
  }

  private orchestrator(run: RunRow): Orchestrator {
    const launch = this.chatLaunch(run);
    return { backend: run.backend, ...launch, reported: run.meta.chatModel ?? (run.model && run.model !== launch.model ? { id: run.model, seq: run.seq } : undefined) };
  }

  private async ack(run: RunRow): Promise<void> { await this.devices.call(run.device_id, 'run.ack', { runId: run.id }).catch(() => {}); }

  private usageTime(run: RunRow, at?: number): number {
    const now = Date.now();
    return at !== undefined && Number.isSafeInteger(at) ? Math.min(now, Math.max(run.started_at, at)) : now;
  }

  /** 누적으로 보고하는 CLI는 직전 값과의 차이를 이번 실행의 몫으로 한다. */
  private account(run: RunRow, e: Extract<RunEvent, { t: 'usage' }>, seq: number): void {
    const model = e.model ?? run.model;
    let tokens = e.tokens, cost = e.costUsd ?? null;
    if ((e.cumulative || e.costCumulative) && run.native_id) {
      const old = JSON.parse(this.store.one<{ body: string }>('SELECT body FROM cumulative WHERE native_id=?', run.native_id)?.body ?? '{}') as { tokens?: Tokens; cost?: number };
      if (e.cumulative && old.tokens && e.tokens.output >= old.tokens.output) tokens = Object.fromEntries(Object.keys(noTokens()).map((k) => [k, Math.max(0, (e.tokens as any)[k] - ((old.tokens as any)[k] ?? 0))])) as unknown as Tokens;
      if (e.costCumulative && cost !== null && old.cost !== undefined && cost >= old.cost) cost -= old.cost;
      this.store.insert('cumulative', { native_id: run.native_id, body: JSON.stringify({ tokens: e.cumulative ? e.tokens : undefined, cost: e.costCumulative ? e.costUsd : undefined }) }, 'INSERT OR REPLACE');
    }
    const context = e.context ?? tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.output;
    // 예전 기기는 사용량 없는 응답도 0 토큰으로 보냈다. 실제 보고값이 있는지 알 수 없는 경우다.
    const measured = e.at !== undefined || Object.values(e.tokens).some((n) => n > 0);
    this.store.update('runs', { id: run.id }, {
      seq, model, input: tokens.input, cache_read: tokens.cacheRead, cache_write_5m: tokens.cacheWrite5m, cache_write_1h: tokens.cacheWrite1h, output: tokens.output,
      context, cost_usd: usageCost(model, measured ? tokens : null, cost), usage_at: this.usageTime(run, e.at), meta: { ...run.meta, ttl: e.ttl, window: e.window },
    });
    if (e.window) this.windows.set(`${run.backend} ${model}`, e.window);
  }

  private finish(run: RunRow, live: Live, e: Extract<RunEvent, { t: 'end' }>): void {
    if (run.meta.stopRequested || (run.kind === 'image' && run.meta.dropped)) e = { ...e, ok: false, error: '중단됨' };
    if (run.kind === 'image') {
      const file = this.draftPath(run.project_id, run.id);
      if (e.ok && !existsSync(file)) e = { ...e, ok: false, error: '사용할 수 있는 이미지 시안을 받지 못했습니다' };
      if (!e.ok) rmSync(file, { force: true });
    }
    if (e.ok && (run.kind === 'chat' || run.kind === 'event')) {
      const { body, actions, errors, summary } = parseReply(e.text);
      if (!body && !actions.length && !errors.length && !summary) e = { ...e, ok: false, error: '빈 답을 받았습니다' };
    }
    // A writer may have changed the checkout or index. Don't dispatch against probes from before its exit.
    if (run.kind === 'task') this.worktrees.reset(run.device_id);
    const endRun = (current: RunRow) => this.store.update('runs', { id: current.id }, { status: e.ok ? 'done' : 'failed', ended_at: Date.now(), error: e.error, seq: live.seq,
      ...(e.permissionDenials?.length ? { meta: { ...current.meta, permissionDenials: e.permissionDenials } } : {}) });
    if (run.task_id !== null) {
      const report = this.store.tx(() => {
        const current = this.store.runRow(run.id);
        if (current?.status !== 'running') return;
        if (current.meta.stopRequested) e = { ...e, ok: false, error: '중단됨' };
        endRun(current);
        const t = this.store.task(run.task_id!);
        if (t?.status === 'running' && this.goals.lastRun(t.id)?.id === run.id) return this.finishTask(t, current, live, e);
      });
      report?.();
    } else {
      endRun(run);
      if (run.kind === 'compact') this.finishCompact(run, e);
      else if (run.kind !== 'image') this.finishTurn(run, live, e);
    }
    this.dropSeen(run.id);
    this.live.delete(run.id);
    void this.ack(run);
    this.emit({ type: 'project', id: run.project_id });
    this.emit({ type: 'usage', projectId: run.project_id });
    this.tick(run.project_id);
    this.pump(run.project_id);
    if (run.kind === 'task' || run.kind === 'image') { this.quota.ended(this.store.runRow(run.id)!); this.wake(); }
    if (run.kind === 'task') queueMicrotask(() => this.pumpAll());
  }

  /** 실행에 실어 둔 설정과 기억의 표시. 끝난 뒤에는 세션이 들고 있어 실행에는 필요 없다. */
  private dropSeen(runId?: string): void {
    this.store.run(`UPDATE runs SET meta=json_remove(meta,'$.seen') WHERE ${runId ? 'id=?' : "status<>'running' AND json_extract(meta,'$.seen') IS NOT NULL"}`, ...(runId ? [runId] : []));
  }

  private finishTurn(run: RunRow, live: Live, e: Extract<RunEvent, { t: 'end' }>): void {
    const pid = run.project_id, inputs = run.meta.inputs as number[];
    const given = inputs.map((i) => this.store.one<Message>('SELECT * FROM messages WHERE id=?', i)!);
    const mark = (state: number, meta: object = {}): void => { for (const m of given) this.store.update('messages', { id: m.id }, { state, meta: { ...m.meta, ...meta } }); };
    if (!e.ok) {
      const why = this.brokenSession(run, e.error), stopped = e.error === '중단됨';
      // 입력의 상태를 그대로 두고 돌아가면 tick이 새 세션으로 다시 연다. 새로 연 것도 넘으면 앞 대화를 줄여 한 번 더 한다.
      if (why && !run.meta.fresh) { this.store.run('DELETE FROM sessions WHERE project_id=?', pid); return; }
      if (why === 'overflow' && !run.meta.small && run.meta.opening > SMALL_BYTES) { this.smaller.add(pid); return; }
      mark(2, { unanswered: stopped ? 'stopped' : 'failed', ...(why === 'overflow' ? { tooLong: true } : {}) });
      const partial = parseReply(live.text).body;
      this.store.addMessage({ project_id: pid, role: 'notice', body: `${stopped ? '답변을 중단했습니다.' : why === 'overflow' ? `보낸 내용이 모델의 문맥 한도를 넘어 답변하지 못했습니다. 나눠 보내거나 파일로 두고 읽게 하세요.\n\n${e.error}` : `답변하지 못했습니다: ${e.error}`}${partial ? `\n\n여기까지 받은 글:\n\n${partial}` : ''}`, meta: { runId: run.id, retry: true, ...(stopped ? { quiet: true } : {}) } });
      return;
    }
    mark(1);
    // 한도를 넘어 줄여 실은 말은 전해진 것이 아니다. 다시 싣지는 않되, 모델을 바꾼 뒤 다시 시도할 수 있게 둔다.
    for (const m of given) if (m.meta.tooLong && (run.meta.late ?? []).includes(m.id)) this.store.update('messages', { id: m.id }, { state: 2, meta: { ...m.meta, unanswered: undefined } });
    for (const i of (run.meta.started ?? []) as number[]) this.store.run("UPDATE messages SET meta=json_remove(meta,'$.started') WHERE id=?", i);
    const reply = parseReply(e.text);
    if (run.meta.fresh) this.failedCompacts.delete(pid);
    if (run.meta.gap) this.store.addMessage({ project_id: pid, role: 'notice', body: '앞 대화의 오래된 부분을 요약하지 못한 채 새 세션으로 이어 갑니다. 기록은 그대로 남아 있어, 필요하면 찾아 읽습니다.', meta: { quiet: true } });
    const messageId = this.store.addMessage({ project_id: pid, role: 'assistant', body: reply.body, meta: { runId: run.id, actions: reply.actions.map(brief) } });
    this.remember(run, messageId);
    // 블록은 마지막 말에 있는 것만 실행한다. 도구를 쓰다가 앞서 적은 것은 실행하지 않았다고 알린다.
    const at = live.text.lastIndexOf(e.text.trim()), missed = at > 0 ? parseReply(live.text.slice(0, at)).actions.map(brief) : [];
    if (missed.length) reply.errors.push(`these actions were in an earlier message of your turn and did not run: ${missed.join('; ')}. Put the ones you still want in your final message`);
    this.settle(this.act(pid, messageId, reply.actions, reply.errors, run.meta.chain ?? START).catch((err) => { log('명령 처리 실패:', err); return false; })
      // 조회나 오류로 턴이 이어지면 그 턴의 답을 알린다.
      .then((more) => { if (!more && reply.body && this.store.project(pid)) this.emit(replyNotice(pid, run.id)); }), () => this.pump(pid));
  }

  private remember(run: RunRow, lastMessage: number): void {
    const old = run.meta.fresh ? null : this.store.session(run.project_id);
    this.store.insert('sessions', {
      project_id: run.project_id, native_id: run.native_id, backend: run.backend, model: run.model, device_id: run.device_id,
      opened_at: old?.opened_at ?? Date.now(), last_used_at: Date.now(), context_tokens: run.context, open_tokens: old?.open_tokens ?? run.context,
      turns: (old?.turns ?? 0) + 1, ttl: run.meta.ttl ?? old?.ttl ?? null, last_message_id: lastMessage,
      seen: { ...(run.meta.seen ?? old?.seen), orchestrator: this.orchestrator(run) },
    }, 'INSERT OR REPLACE');
  }

  // ── 요약

  private compactIdle(): void {
    if (this.paused) return;
    for (const p of this.store.all<Project>('SELECT * FROM projects WHERE archived=0')) {
      const s = this.store.session(p.id);
      if (this.usable(p, s) && this.devices.accepts(p.device_id) && !this.conversationRun(p.id) && compactDue(this.state(p, s))) this.compact(p.id);
    }
  }

  compact(projectId: string): void {
    if (this.paused) throw new HttpError(409, '신규 실행 배정이 일시 중지되어 있습니다');
    const p = this.store.project(projectId), s = this.store.session(projectId);
    if (!p || !this.usable(p, s)) throw new HttpError(409, '정리할 대화가 없습니다');
    if (this.devices.holding(p.device_id)) throw new HttpError(409, '대화 기기가 데몬을 업데이트하고 있습니다. 잠시 뒤 다시 시도하세요');
    if (this.conversationRun(projectId)) throw new HttpError(409, '답변 중에는 정리할 수 없습니다');
    const memory = this.memory(projectId);
    this.launch(p, s, 'compact', compactRequest(this.memoryNews(s, memory, true)), undefined, { through: s.last_message_id, seen: { ...s.seen, memory: memory.marks(), usage: memory.usage() } });
  }

  private finishCompact(run: RunRow, e: Extract<RunEvent, { t: 'end' }>): void {
    const s = this.store.session(run.project_id);
    if (!s) return;
    const reply = parseReply(e.ok ? e.text : '');
    if (e.ok) {
      this.store.update('sessions', { project_id: run.project_id }, { last_used_at: Date.now(), context_tokens: run.context,
        seen: { ...s.seen, ...run.meta.seen, orchestrator: this.orchestrator(run) } });
      this.keepMemory(run.project_id, reply);
    }
    if (reply.summary) this.failedCompacts.delete(run.project_id);
    if (reply.summary) this.store.insert('summaries', { project_id: run.project_id, body: clip(reply.summary, 6000), through_id: run.meta.through, created_at: Date.now() }, 'INSERT OR REPLACE');
    else { log(`요약하지 못함 ${run.project_id}:`, e.error ?? '요약 블록 없음'); this.failedCompacts.set(run.project_id, { at: run.meta.through, n: (this.failedCompacts.get(run.project_id)?.n ?? 0) + 1 }); }
    if (!e.ok && this.brokenSession(run, e.error)) this.store.run('DELETE FROM sessions WHERE project_id=?', run.project_id);
  }

  /** 요약하며 옮긴 기억. 저장하지 못한 것은 요약에도 빠졌을 수 있으므로 내용까지 다음 턴에 알린다. */
  private keepMemory(pid: string, { actions, errors, body }: ReturnType<typeof parseReply>): void {
    const { refused, kept } = this.changeMemory(pid, actions.filter(isNote), errors.length > 0), full = (c: Change): string => clip(JSON.stringify(c), 6_000);
    // 손대지 않은 노트는 그대로 있으므로 이름만 적는다. 고쳐 쓰려던 글은 요약에도 빠졌을 수 있어 함께 적는다.
    const lost = [...refused.map(({ change, why }) => `${brief(change)} was refused: ${why}\n${full(change)}`), ...keptText(kept), ...kept.filter((c) => c.do === 'memory.save').map(full),
      ...errors, ...(errors.length && /`{3}\s*aoz/i.test(body) ? [clip(body, 6_000)] : [])];
    if (!lost.length) return;
    log(`요약 중 기억을 저장하지 못함 ${pid}: ${lost.length}건`);
    this.store.addMessage({ project_id: pid, role: 'event', state: 3, meta: { kind: 'error' }, body: `While the conversation was being summarized, these notes were NOT saved to memory, even if the summary says they were. Retry only notes that still qualify under the long-term memory policy, once, shorter or after merging or forgetting old notes. If one still does not fit, tell the person it was not saved.\n\n${lost.join('\n\n')}` });
  }

  /** 모델이 스스로 바꾼 기억은 이미 아는 것이므로 바뀐 것으로 다시 알리지 않는다. 손대지 않은 것은 그대로 둔다. */
  private changeMemory(pid: string, changes: Change[], broken: boolean): Applied {
    const m = this.memory(pid), done = m.apply(changes, broken), s = this.store.session(pid);
    if (!s || !done.changed.length) return done;
    const marks = m.marks();
    for (const key of done.changed) if (marks[key]) s.seen.memory[key] = marks[key]; else delete s.seen.memory[key];
    this.store.update('sessions', { project_id: pid }, { seen: s.seen });
    return done;
  }

  /** 이 대화의 기억을 바꾸는 명령. aoz로 적었어도 함께 반영해야 저장이 안 됐을 때 원래 노트를 지킨다. */
  private ownNote(pid: string, a: Action): Change | null {
    if (isNote(a)) return a;
    const name = a.do === 'aoz' ? /^(?:aoz\s+)?memory\s+(save|forget)$/.exec(String(a.run ?? '').trim())?.[1] : undefined;
    if (!name) return null;
    const args = a.args as Record<string, unknown> | undefined, to = String(args?.project ?? '').normalize('NFC').trim();
    // 이름이 겹치면 어느 것인지 알 수 없으므로 데몬 명령이 거절하게 둔다.
    const named = this.store.all<Project>('SELECT * FROM projects').filter((p) => p.name.normalize('NFC').toLowerCase() === to.toLowerCase());
    return to === pid || (named.length === 1 && named[0].id === pid) ? { do: `memory.${name}` as Change['do'], key: args!.key, type: args!.type, description: args!.description, body: args!.body } : null;
  }

  // ── 명령

  /** 데몬 명령이 없으면 기다리는 일 없이 끝나, 바로 다음 tick이 결과를 본다. 결과를 보러 턴이 이어지면 true다. */
  private async act(pid: string, mid: number, actions: Action[], errors: string[], chain: Chain): Promise<boolean> {
    const results: string[] = errors.map((e) => `action error: ${e}`), { depth } = chain;
    const notes = actions.map((a) => this.ownNote(pid, a));
    let reads = false, late = false;
    // 같은 블록의 뒤 명령은 앞에서 붙인 이름으로 새 작업을 가리킨다. 번호는 다음 턴에 알린다.
    const named = new Map<unknown, number>(), started: { id: number; title: string; folder?: string }[] = [], ref = (v: unknown): unknown => named.get(v) ?? v;
    for (const [i, raw] of actions.entries()) {
      const a = raw.do === 'aoz' ? raw : { ...raw, ...(raw.task === undefined ? {} : { task: ref(raw.task) }), ...(Array.isArray(raw.dependsOn) ? { dependsOn: raw.dependsOn.map(ref) } : {}) };
      try {
        if (a.do === 'task.start') {
          const id = this.startTask(pid, a as any, chain.hops + (chain.person ? 0 : 1), `lead:${pid}`), m = this.store.one<Message>('SELECT * FROM messages WHERE id=?', mid);
          if (typeof a.as === 'string') named.set(a.as, id);
          const { title, label } = this.store.task(id)!, auto = a.folder === undefined;
          started.push({ id, title, ...(auto ? { folder: label } : {}) }); // 저절로 고른 폴더는 총괄도 다음 턴에야 안다
          if (m) this.store.update('messages', { id: mid }, { meta: { ...m.meta, actions: m.meta.actions.map((x: string, n: number) => (n === i ? `${auto ? brief({ ...a, folder: label }) : x} (task ${id})` : x)), started } });
          continue;
        }
        if (notes[i]) {
          // 뒤의 명령까지 보아야 지워도 되는지 안다. 앞의 조회는 바꾸기 전의 것을 읽는다.
          if (i !== notes.findLastIndex(Boolean) || !this.store.project(pid)) continue;
          const { refused, failed, kept } = this.changeMemory(pid, notes.filter((x) => x !== null), errors.length > 0);
          results.push(...[...refused, ...failed].map(({ change, why }) => `${brief(change)} failed: ${why}`), ...keptText(kept));
          continue;
        }
        let r: string | null;
        if (a.do === 'aoz') { late = true; r = await this.command(a, { kind: 'project', project: this.store.project(pid)!, chain }); } else r = this.action(pid, a, chain);
        if (r !== null) { results.push(`${brief(a)} →\n${r}`); reads = true; }
      } catch (e) { results.push(`${brief(a)} failed: ${errorText(e)}`); }
    }
    if (!results.length || !this.store.project(pid)) return false;
    if (depth >= MAX_READ_TURNS) {
      this.store.addMessage({ project_id: pid, role: 'notice', body: `조회나 오류 처리가 ${MAX_READ_TURNS}번 이어져 멈췄습니다. 계속하려면 메시지를 보내세요.` });
      return false;
    }
    const left = MAX_READ_TURNS - depth - 1;
    this.store.addMessage({ project_id: pid, role: 'event', state: 0, body: results.join('\n\n') + (left < 3 ? `\n\n(${left} more lookups allowed before you must answer)` : ''), meta: { ...chain, kind: reads ? 'lookup' : 'error', depth: depth + 1 } });
    if (late) { this.emit({ type: 'project', id: pid }); this.tick(pid); }
    return true;
  }

  private async command(a: Action, by: Caller): Promise<string | null> {
    const r = await this.daemon(String(a.run ?? ''), a.args ?? {}, by);
    return r === null ? null : clip(typeof r === 'string' ? r : JSON.stringify(r), 12_000, '… [cut]');
  }

  /** 다른 세션이나 바깥 에이전트의 말을 전한다. 사람의 말과 섞이지 않게 이벤트로 넣는다. */
  message(to: Project | Task, from: string, reply: string | null, text: string, hops: number): number {
    if (!text.trim()) throw new HttpError(400, 'text가 비어 있습니다');
    if (bytes(text) > 32 * 1024) throw new HttpError(413, '메시지는 32KB까지입니다. 긴 내용은 파일로 두고 위치를 알리세요');
    if (hops > MAX_HOPS) throw new HttpError(429, `사람의 말 없이 메시지가 ${MAX_HOPS}번 이어져 보내지 않았습니다. 지금까지의 결과를 사용자에게 알리세요`);
    const body = `message from ${from} (${reply ? `answer with message send to ${JSON.stringify(reply)}` : 'it reads your reply in this session'})\n${text.trim()}`;
    if (!('backend' in to && 'label' in to)) {
      const p = to as Project;
      if (p.archived) throw new HttpError(409, '보관한 프로젝트입니다');
      const mid = this.store.addMessage({ project_id: p.id, role: 'event', state: 0, body, meta: { kind: 'message', from, hops } });
      this.emit({ type: 'project', id: p.id });
      this.tick(p.id);
      return mid;
    }
    const t = this.store.task((to as Task).id)!;
    this.store.tx(() => { this.logTask(t.id, 'host', body); this.goals.inbox(t.id, body, hops); });
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
    return 0;
  }

  /** 조회면 결과를, 상태를 바꾸는 일이면 null을 돌려준다. */
  private action(pid: string, a: Action, chain: Chain): string | null {
    const hops = chain.hops + (chain.person ? 0 : 1), lead = `lead:${pid}` as const;
    switch (a.do) {
      case 'task.send': this.sendTask(this.ownTask(pid, a.task), a.text, hops, lead); return null;
      case 'task.done': this.settleTask(this.ownTask(pid, a.task), a.reason, lead); return null;
      case 'task.stop': this.settle(this.stopTask(this.ownTask(pid, a.task), lead).catch((e) => log('작업 중단 실패:', errorText(e)))); return null;
      case 'task.read': {
        const t = this.ownTask(pid, a.task), goal = this.goals.goal(t);
        return `[${goal?.outcome ?? t.status}] ${clip([this.taskWait(t, taskRef) ?? goal?.reason, goal?.decision?.reason, t.result].filter(Boolean).join('\n') || '(no report yet)', 16_000, '… [cut]')}`;
      }
      case 'memory.read': {
        const m = this.memory(pid), keys = Array.isArray(a.keys) ? a.keys.map(String) : [String(a.key ?? '')];
        return keys.map((k) => { const n = m.get(k); return n ? `### ${k} (${n.type})\n${n.body}` : `### ${k}\n(no such note)`; }).join('\n\n');
      }
      case 'log.search': return this.search(pid, String(a.query ?? ''), Math.min(Number(a.limit) || 10, 30));
      case 'log.read': {
        const rows = this.store.all<Message>(`SELECT * FROM messages WHERE project_id=? AND id BETWEEN ? AND ? AND role<>'notice' ORDER BY id LIMIT 101`, pid, Number(a.from) || 0, Number(a.to) || Number.MAX_SAFE_INTEGER), next = rows[100];
        return readMessages(rows.slice(0, 100), Math.max(0, Math.floor(Number(a.offset) || 0)), READ_BYTES) + (next ? `\n(100 messages at most; go on with log.read {"from":${next.id}${a.to ? `,"to":${Number(a.to)}` : ''}})` : '');
      }
      default: throw new Error(`unknown action "${a.do}"`);
    }
  }

  search(pid: string, query: string, limit: number): string {
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);
    if (!words.length) return '(empty query)';
    const score = words.map(() => '(instr(lower(body),?)>0)').join('+');
    const rows = this.store.all<Message & { score: number }>(`SELECT *, ${score} AS score FROM messages WHERE project_id=? AND role<>'notice' AND ${score}>0 ORDER BY score DESC, id DESC LIMIT ?`, ...words, pid, ...words, limit);
    return rows.map((m) => {
      const at = Math.max(0, Math.min(...words.map((w) => m.body.toLowerCase().indexOf(w)).filter((i) => i >= 0)) - 120);
      return renderMessage({ ...m, body: (at ? '…' : '') + m.body.slice(at) }, 400);
    }).join('\n') || '(no match; try shorter words)';
  }

  // ── 작업

  private ownTask(pid: string, tid: unknown): Task {
    const t = this.store.task(Number(tid));
    if (!t || t.project_id !== pid) throw new HttpError(404, `no task ${tid}`);
    return t;
  }

  /** 폴더를 정하지 않은 새 작업이 갈 곳. 연결 순서가 우선순위다. 지금 이 백엔드로 고칠 수 있는 첫 폴더를 고르고, 한 번 정한 뒤에는 옮기지 않는다. */
  private pickFolder(links: ProjectFolder[], backend: BackendId, isolate: Isolate): ProjectFolder {
    const skipped: string[] = [];
    for (const f of links) {
      const why = this.cannotRun(f, backend, isolate);
      if (!why) return f;
      skipped.push(`- ${f.label}: ${why}`);
    }
    throw new HttpError(409, skipped.length ? `지금 새 작업을 자동으로 맡길 수 있는 연결 폴더가 없어 등록하지 않았습니다. 아래 문제를 풀거나 folder를 직접 지정하세요\n${skipped.join('\n')}` : '프로젝트에 연결된 폴더가 없습니다. 프로젝트 설정에서 폴더를 연결하세요');
  }
  private cannotRun(f: ProjectFolder, backend: BackendId, isolate: Isolate): string | undefined {
    const d = this.devices.get(f.device_id), folder = d?.folders.find((x) => x.id === f.folder_id), cli = d?.backends.find((b) => b.id === backend);
    if (!d) return '없는 기기입니다';
    if (!d.online) return `${d.name}이(가) 오프라인입니다`;
    if (!folder) return `${d.name}에서 등록이 해제된 폴더입니다`;
    if (folder.access !== 'work' && folder.access !== 'full') return '읽기 권한이라 자동으로 고르지 않습니다';
    if (this.devices.holding(d.id)) return `${d.name}이(가) 데몬을 업데이트하는 중입니다`;
    if (!this.accepts(d.id)) return `${d.name}에 남은 이전 실행이 멈추기를 기다리는 중입니다`;
    if (!cli?.ready) return `${d.name}에서 ${cli?.label ?? backend}을(를) 쓸 수 없습니다`;
    const ill = unwell(d, backend);
    if (ill) return `${d.name}의 ${cli.label}: ${ill}`;
    if (backend === 'claude' && folder.access === 'full' && !d.self && d.claudeFolderPermissions !== true) return `Claude full 폴더에서 실행하려면 ${d.name}의 AOZ를 업데이트해야 합니다`;
    if (isolate && d.worktrees !== true) return `${d.name}이(가) Worktree를 지원하지 않습니다. 그 기기의 AOZ를 업데이트하세요`;
    if (isolate === 'anywhere' && d.isolation !== 1) return `${d.name}의 AOZ를 업데이트하거나, 수정 경로(paths)를 적어야 Worktree를 만들 수 있습니다`;
  }

  /** folder를 빼면 우선순위에 따라 고른다. 준 값이 틀렸으면 다른 폴더로 바꾸지 않고 거절한다. */
  /** also: 작업과 함께 남거나 함께 사라져야 하는 기록을 같은 트랜잭션에서 남긴다. */
  startTask(pid: string, a: { folder?: string; title?: string; instructions: string; backend?: string; model?: string; effort?: string; readOnly?: unknown } & WorktreeInput, hops = 0, actor: Actor = 'browser', also?: (tid: number) => void): number {
    const p = this.store.project(pid)!, links = this.store.folders(pid), auto = a.folder === undefined, given = auto ? undefined : this.folders.find(pid, a.folder);
    if (p.archived || p.solo) throw new HttpError(409, '활성 프로젝트에만 작업을 등록할 수 있습니다');
    this.checkHops(hops, actor);
    if (!auto && !given) throw new HttpError(400, `no linked folder "${a.folder}"; linked: ${links.map((f) => f.label).join(', ') || 'none'}`);
    if (!String(a.instructions ?? '').trim()) throw new HttpError(400, 'instructions are empty');
    const backend: BackendId = a.backend ? backendId(a.backend) : p.work_backend, base = this.fallback.brain(p, backend), named = a.model ?? null;
    const model = named ?? base.model, effort = a.effort ?? (named === null ? base.effort : backend === p.work_backend ? p.work_effort : null);
    if (a.readOnly) throw new HttpError(400, 'readOnly는 없어졌습니다. 읽기만 하게 하려면 access가 read인 폴더에 맡기세요');
    const worktree = this.worktrees.prepare(pid, a), isolate: Isolate = (worktree?.requested || this.worktrees.enabled(pid)) && (worktree?.paths.length ? 'paths' : 'anywhere');
    const folder = given ?? this.pickFolder(links, backend, isolate);
    const tid = this.store.tx(() => {
      const tid = this.store.insert('tasks', {
        project_id: pid, device_id: folder.device_id, folder_id: folder.folder_id, label: folder.label, title: clip(String(a.title || a.instructions).split('\n')[0], 120),
        backend, model, effort, status: 'queued', next_prompt: String(a.instructions), character_id: pickFace(this.store, pid), created_at: Date.now(), updated_at: Date.now(),
      });
      this.logTask(tid, 'origin', JSON.stringify({ backend, model, effort, explicit: !!(a.backend || a.model), preset: named === null && base.preset } satisfies Origin));
      if (worktree) this.worktrees.save(tid, worktree);
      this.goals.audit(tid, actor, auto ? `등록: 우선순위에 따라 ${folder.label} 폴더를 고름` : '등록');
      this.logTask(tid, 'user', String(a.instructions));
      this.setTaskChain(tid, { ...START, hops });
      also?.(tid);
      return tid;
    });
    this.pump(pid);
    this.emit({ type: 'task', projectId: pid, id: tid });
    return tid;
  }

  private checkHops(hops: number, actor: Actor): void {
    if (actor.startsWith('lead:') && hops > MAX_HOPS) throw new HttpError(429, `사람의 말 없이 배정이 ${MAX_HOPS}번 이어졌습니다. 진행 상황을 사용자에게 알리세요`);
  }
  private taskText(text: unknown, required: boolean): string {
    if (text === undefined && !required) return '';
    if (typeof text !== 'string' || (required && !text.trim())) throw new HttpError(400, '이어 할 지시를 입력하세요');
    if (bytes(text) > 200_000) throw new HttpError(413, '지시가 너무 깁니다');
    return text.trim();
  }
  private appendTask(t: Task, kind: 'user' | 'host', text: string, chain: Chain) {
    const old = this.taskChain(t.id) ?? START;
    const prompt = t.next_prompt ? `${t.next_prompt}\n\n${text}` : text;
    if (bytes(prompt) > 220_000) throw new HttpError(413, '대기 중인 지시가 너무 깁니다');
    this.logTask(t.id, kind, text);
    this.store.update('tasks', { id: t.id }, { next_prompt: prompt, updated_at: Date.now(), ...(t.character_id ? {} : { character_id: pickFace(this.store, t.project_id) }) });
    this.setTaskChain(t.id, { depth: Math.max(old.depth, chain.depth), hops: Math.max(old.hops, chain.hops), person: false });
  }
  /** 대기나 실행 중이면 지시를 뒤에 붙이고, 끝난 작업이면 같은 세션에서 이어 하도록 다시 대기시킨다. */
  sendTask(t: Task, input: unknown, hops = 0, actor: Actor = 'browser'): void {
    this.checkHops(hops, actor);
    const text = this.taskText(input, true);
    this.store.tx(() => {
      const now = this.store.task(t.id)!, run = this.goals.lastRun(t.id), active = now.status === 'queued' || now.status === 'running';
      if (now.status === 'running' && run?.meta.stopRequested) throw new HttpError(409, '중단하는 중입니다. 멈춘 뒤에 이어서 지시하세요');
      if (!active) this.requeue(now); else this.worktrees.retrySetup(now);
      this.appendTask(now, 'user', text, { ...START, hops });
      this.goals.audit(t.id, actor, active ? '추가 지시' : '이어서 지시', run?.id);
    });
    this.fed(t);
  }
  /** 이어서 일하면 커밋이 바뀔 수 있으므로 기다리던 통합 승인은 거둔다. */
  private feedWorktree(t: Task): void {
    const approved = this.worktrees.record(t.id)?.approval;
    this.worktrees.beforeFeed(t);
    if (approved) this.goals.audit(t.id, 'scheduler', `이어서 일하게 되어 ${approved.head}의 통합 승인을 거둠`);
  }
  private requeue(t: Task): void {
    this.feedWorktree(t);
    this.store.update('tasks', { id: t.id }, { status: 'queued', updated_at: Date.now() });
    this.goals.save(t.id, { continues: this.goals.state(t.id).hostRun });
  }
  private fed(t: Task): void {
    this.pump(t.project_id);
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
  }
  setQueuePause(paused: boolean, actor: Actor) {
    const state = this.store.tx(() => this.goals.pause().paused === paused ? this.goals.pause() : this.goals.setPause(paused, actor));
    this.emit({ type: 'task-queue' });
    if (!paused) this.pumpAll();
    return state;
  }
  holdTask(t: Task, reason: unknown, actor: Actor) {
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) throw new HttpError(400, '보류 사유는 500자 이하입니다');
    this.store.tx(() => {
      const now = this.store.task(t.id), state = this.goals.state(t.id);
      if (now?.status !== 'queued' && now?.status !== 'running') throw new HttpError(409, '대기 또는 실행 중인 작업만 보류할 수 있습니다');
      const text = (reason as string | undefined)?.trim() || '수동 보류';
      this.goals.save(t.id, { ...state, held: { actor, reason: text, at: Date.now() } });
      this.goals.audit(t.id, actor, `보류: ${text}`);
    });
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
  }
  /** 보류를 푼다. 지시를 함께 주거나 전하지 못한 지시가 남아 있으면 이어서 실행한다. */
  resumeTask(t: Task, input: unknown, actor: Actor, hops = 0) {
    const text = this.taskText(input, false);
    this.store.tx(() => {
      const now = this.store.task(t.id)!, state = this.goals.state(t.id);
      if (state.held) {
        this.goals.save(t.id, { ...state, held: undefined });
        this.goals.audit(t.id, actor, '보류 해제');
      } else if (!text) {
        if (now.status === 'queued' || now.status === 'running') throw new HttpError(409, '보류한 작업이 아닙니다');
        if (!now.next_prompt) throw new HttpError(400, '끝난 작업을 이어 하려면 지시를 입력하세요');
        this.requeue(now);
        this.goals.audit(t.id, actor, '전하지 못한 지시로 재개');
      }
    });
    if (text) this.sendTask(t, text, hops, actor); else this.fed(t);
  }
  /** 결과가 충분하다고 정한다. 작업자가 성공을 보고하지 않은 작업을 총괄이 끝맺는 길이다. */
  settleTask(t: Task, reason: unknown, actor: Actor): void {
    if (reason !== undefined && typeof reason !== 'string') throw new HttpError(400, 'reason은 글이어야 합니다');
    const before = this.store.tx(() => {
      const now = this.store.task(t.id)!, runId = this.goals.lastRun(t.id)?.id, why = clip(reason?.trim() || '총괄이 완료로 정함', 2_000);
      if (now.status === 'queued' || now.status === 'running') throw new HttpError(409, '아직 끝나지 않은 작업입니다');
      const w = this.worktrees.view(t.id);
      if (w?.integration) throw new HttpError(409, '승인한 통합이 끝나면 저절로 완료됩니다. 통합하지 않으려면 승인을 거두거나 task stop으로 끝내세요');
      if (w?.canIntegrate) throw new HttpError(409, '통합할 커밋이 있습니다. task integrate로 통합하고, 쓰지 않을 변경이면 task stop으로 끝내세요');
      this.goals.setGoal(t.id, { outcome: 'success', runId, decision: { actor, at: Date.now(), reason: why } });
      this.goals.save(t.id, {});
      this.goals.audit(t.id, actor, `완료로 정함: ${why}`, runId);
      this.store.update('tasks', { id: t.id }, { status: 'done', next_prompt: null, updated_at: Date.now() });
      return now.status;
    });
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
    if (before !== 'done') this.notifyTask(t.id);
    this.discardEmpty(t.id);
    this.pumpAll();
  }

  async stopTask(t: Task, actor: Actor = 'browser'): Promise<void> {
    const run = this.store.tx(() => {
      const now = this.store.task(t.id);
      if (!now) throw new HttpError(404, '없는 작업입니다');
      if (!['queued', 'running', 'blocked', 'failed'].includes(now.status)) return null;
      this.worktrees.stop(now);
      const active = this.store.one<RunRow>(`SELECT * FROM runs WHERE task_id=? AND status='running'`, t.id);
      if (active) this.store.update('runs', { id: active.id }, { meta: { ...active.meta, stopRequested: true } });
      else this.goals.setGoal(t.id, { outcome: 'stopped', runId: this.goals.lastRun(t.id)?.id, reason: '명시적 중단' });
      this.store.update('tasks', { id: t.id }, { next_prompt: null, ...(!active ? { status: 'stopped', updated_at: Date.now() } : {}) });
      this.setTaskChain(t.id);
      this.goals.save(t.id, {});
      this.goals.audit(t.id, actor, '중단 요청', active?.id);
      return active;
    });
    this.waitReasons.delete(t.id);
    this.quota.clear(t.id);
    this.fallback.done(t.id);
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
    this.pumpAll();
    if (run) await this.stopRun(run);
  }

  async changeTaskExecution(id: number, args: Parameters<TaskExecution['prepare']>[1]): Promise<Task> {
    const commit = await this.taskExecution.prepare(id, args), t = commit();
    this.fallback.done(id);
    this.quota.clear(id);
    this.quota.recheckConfig(t);
    this.pump(t.project_id);
    this.emit({ type: 'task', projectId: t.project_id, id });
    return this.store.task(id)!;
  }

  setDependencies(t: Task, dependsOn: unknown, actor: Actor): void {
    this.store.tx(() => {
      if (this.store.task(t.id)?.status !== 'queued') throw new HttpError(409, '대기 중인 작업의 선행 작업만 바꿀 수 있습니다');
      this.worktrees.setDependencies(t, dependsOn);
      this.goals.audit(t.id, actor, '선행 작업 변경');
    });
    this.fed(t);
  }

  moveTask(pid: string | undefined, id: unknown, args: Parameters<TaskQueue['move']>[2], actor: Actor = 'browser') {
    const moved = this.taskQueue.move(pid, id, args, actor);
    // Keep normal project wake order for shared write locks. A move changes only this project's next scan.
    if (moved.changed) this.emit({ type: 'task', projectId: moved.projectId, id: moved.id });
    return moved;
  }

  /** 기다리는 작업을 지금 시작한다. Worktree를 만들지 못한 작업은 다시 만들고, 사용량이 회복되기를 기다리는 작업은 예상과 관계없이 시작한다. */
  async runTask(t: Task, revision?: unknown, hops = 0, actor: Actor = 'browser'): Promise<void> {
    if (revision !== undefined && revision !== (this.store.taskConfig(t.id)?.id ?? 0)) throw new HttpError(409, '실행 설정이 바뀌었습니다. 새 대기 사유를 확인하세요');
    const again = this.store.tx(() => {
      if (!this.worktrees.retrySetup(this.store.task(t.id)!)) return false;
      this.checkHops(hops, actor);
      const old = this.taskChain(t.id) ?? START;
      this.setTaskChain(t.id, { ...old, hops: Math.max(old.hops, hops) }); // 총괄이 같은 실패를 끝없이 되풀이하지 않게 한다
      this.goals.audit(t.id, actor, 'Worktree 다시 만들기');
      return true;
    });
    if (!again) await this.quota.allow(t);
    this.pump(t.project_id);
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
  }
  setQuota(p: { hold?: unknown; reserve?: unknown }): ReturnType<Quota['set']> { const now = this.quota.set(p); this.pumpAll(); return now; }
  setWorktreePolicy(pid: string | undefined, patch: unknown) {
    const v = this.worktrees.set(pid, patch);
    this.emit({ type: 'worktree-policy', projectId: pid });
    this.emit({ type: 'task-queue' }); // 대기 작업의 실행 위치가 바뀐다
    this.pumpAll();
    return v;
  }
  /** 통합을 승인한다. 원본이나 저장소를 쓰는 일이 있으면 승인한 커밋을 적어 두고, 끝나면 저절로 통합한다. */
  async integrateWorktree(t: Task, head: unknown, actor: Actor = 'browser') {
    const state = this.store.tx(() => {
      const state = this.worktrees.approve(t, head, actor);
      if (state === 'queued') this.goals.audit(t.id, actor, `Worktree 통합 승인, 대기: ${this.worktrees.record(t.id)!.approval!.head}`, this.goals.lastRun(t.id)?.id);
      return state;
    });
    if (state === 'now') return this.integrateNow(t, head, actor);
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
    return this.worktrees.view(t.id);
  }
  /** 커밋할 것 없이 끝난 작업의 빈 Worktree를 치운다. 이어질 수 있는 작업의 것은 둔다. */
  private discardEmpty(tid: number): void {
    const t = this.store.task(tid);
    if (t?.status === 'done') this.settle(this.worktrees.discard(t).then(() => this.emit({ type: 'task', projectId: t.project_id, id: tid })));
  }
  /** 기다리는 통합 승인만 거둔다. 작업과 커밋은 그대로다. */
  withdrawIntegration(t: Task, actor: Actor): void {
    this.store.tx(() => { this.worktrees.withdraw(t); this.goals.audit(t.id, actor, 'Worktree 통합 승인을 거둠'); });
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
    this.pumpAll();
  }
  private async integrateNow(t: Task, head: unknown, actor: Actor) {
    let started = false;
    const view = await this.worktrees.integrate(t, () => { started = true; this.emit({ type: 'task', projectId: t.project_id, id: t.id }); }, head, () => {
      const runId = this.goals.lastRun(t.id)?.id;
      this.goals.setGoal(t.id, { outcome: 'success', runId });
      this.goals.audit(t.id, actor, 'Worktree 통합', runId);
      this.store.update('tasks', { id: t.id }, { status: 'done', updated_at: Date.now() });
    }, actor).catch((e) => { if (started) this.integrationFailed(t, actor); throw e; });
    if (view?.status === 'integrated') this.notifyTask(t.id); else this.integrationFailed(t, actor);
    return view;
  }
  /** 통합이 충돌하거나 실패했으면 정상 대기를 끝내고 정할 일로 남긴다. 승인이 남아 저절로 이어지는 것은 그대로 둔다. */
  private integrationFailed(t: Task, actor: Actor): void {
    const now = this.store.task(t.id);
    if (now && this.goals.phase(now) === 'attention') this.needDecision(now, actor, `통합하지 못했습니다: ${this.worktrees.view(t.id)?.reason ?? '까닭을 알 수 없습니다'}`);
  }
  private needDecision(t: Task, actor: Actor, reason: string): void {
    this.store.tx(() => {
      const runId = this.goals.lastRun(t.id)?.id;
      this.goals.setGoal(t.id, { outcome: 'review', runId, reason });
      this.goals.audit(t.id, actor, reason, runId);
      this.store.update('tasks', { id: t.id }, { status: 'blocked', updated_at: Date.now() });
    });
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
    this.notifyTask(t.id, id('note'));
  }
  /** 승인해 둔 통합을 차례로 시작하고, 끝난 결과를 총괄에게 알린다. 아직 기다리거나 결과를 확인하는 중이면 알리지 않는다. */
  private integrateApproved(): void {
    if (this.paused) return;
    for (const { task: t, approval, stale } of this.worktrees.due((t) => this.emit({ type: 'task', projectId: t.project_id, id: t.id }))) {
      if (stale) this.reportIntegration(t, approval.head, true);
      else this.settle(this.integrateNow(t, approval.head, approval.actor as Actor).catch(() => { /* 까닭은 작업 기록에 있다 */ }).then(() => this.reportIntegration(t, approval.head)));
    }
  }
  private reportIntegration(t: Task, head: string, stale = false): void {
    const w = this.worktrees.view(t.id), now = this.store.task(t.id), last = this.goals.lastRun(t.id), ok = w?.status === 'integrated';
    if (!w || !now || w.integration) return;
    const why = w.reason ?? w.status, active = now.status === 'queued' || now.status === 'running'; // 다시 일하는 작업은 그 실행의 결과로 알린다
    if (active) { if (stale) this.goals.audit(t.id, 'scheduler', `통합하지 않음: ${why}`, last?.id); return; }
    // 시작한 통합의 실패는 integrateNow가 이미 적었다. 멈추거나 끝맺은 작업은 다시 열지 않는다.
    if (stale && (now.status === 'blocked' || now.status === 'failed')) this.needDecision(now, 'scheduler', `통합하지 않았습니다: ${why}`);
    this.store.tx(() => {
      this.store.addMessage({ project_id: t.project_id, role: 'event', state: 0, meta: { kind: 'task', taskId: t.id, status: ok ? 'success' : 'review', result: this.goals.result(t.id), hops: last?.meta.chain?.hops ?? 0 },
        body: `task ${t.id} "${t.title}" (${t.label}) ${ok ? 'integrated' : 'not integrated'} (the person sees this task as ${taskNumber(t.id)})\n${ok ? `The approved commit ${head} waited for the repository and is now on ${w.baseBranch ?? 'the original branch'}.${w.reason ? `\n(host: ${w.reason})` : ''}`
          : `The approval of commit ${head} has ended and this needs your decision: ${why}\nThe commit and its worktree are kept. Solve the cause, with task.send if the worker should change its commit, then integrate again; or settle it with task.stop.`}` });
    });
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
    this.emit({ type: 'project', id: t.project_id });
    queueMicrotask(() => this.tick(t.project_id));
  }
  /** 사람이 이 작업을 다른 서비스로 옮기게 했다. 폴더가 비어 있으면 바로 시작한다. */
  async approveSwitch(t: Task, b: unknown): Promise<void> {
    await this.fallback.approve(t.id, b);
    this.pumpAll(); // 프로젝트에서 늘 허용했으면 함께 기다리던 작업도 다시 본다
    this.emit({ type: 'task', projectId: t.project_id, id: t.id });
  }
  /** 화면이 한도를 새로 읽었다. */
  recheck(): void { for (const pid of this.quota.waiting(true)) this.pump(pid); }
  recheckQueue(pid?: string): void { this.integrateApproved(); if (pid) this.pump(pid); else this.pumpAll(); }
  private wake(): void { for (const pid of this.quota.waiting()) this.pump(pid); }
  private pumpAll(): void { this.integrateApproved(); for (const p of this.store.all<{ project_id: string }>(`SELECT DISTINCT project_id FROM tasks WHERE status='queued'`)) this.pump(p.project_id); }

  dependencies(t: Pick<Task, 'id' | 'project_id'>) {
    return (this.worktrees.record(t.id)?.dependsOn ?? []).map((id) => {
      const prior = this.store.task(id), w = this.worktrees.record(id);
      const goal = prior && this.goals.goal(prior);
      // 별도 브랜치에서 한 일은 합쳐야 끝난다. 커밋이 없어 합칠 것이 없거나 총괄이 합치지 않고 끝맺었으면 그대로 끝난 것이다.
      const ok = prior?.project_id === t.project_id && prior.status === 'done' && (!w?.spec || w.status === 'integrated' || w.status === 'empty' || !!goal?.decision);
      return { id, ok, status: prior ? goal?.outcome ?? prior.status : 'missing', integration: prior ? this.goals.phase(prior) : undefined };
    });
  }
  /** 총괄에게 보이는 작업의 상태. 통합만 남은 것을 막힌 것으로 읽지 않게 한다. */
  private taskState(t: Pick<Task, 'id' | 'status'>): string {
    const phase = this.goals.phase(t), setup = t.status === 'queued' ? this.worktrees.view(t.id)?.setup?.state : undefined;
    if (setup) return setup === 'attention' ? 'queued, its worktree cannot be created until someone acts' : 'queued, creating its worktree is retried by itself';
    return phase === 'approval' ? 'ready to integrate' : phase === 'queued' ? 'integration approved, runs by itself' : phase === 'integrating' ? 'integrating' : phase === 'attention' ? 'integration failed, needs a decision' : t.status;
  }
  /** CLI 문제로 세워 둔 작업을 다시 본다. 점검 결과가 바뀔 때와 주기적으로 부른다. */
  retryIll(): void {
    if (this.paused) return;
    const ill = [...this.ill];
    this.ill.clear();
    for (const pid of ill) this.pump(pid);
  }
  /** name: 선행 작업을 부르는 꼴. 사람에게는 #89, 에이전트에게는 명령에 쓸 번호도 함께 준다. */
  private taskGate(t: Pick<Task, 'id' | 'project_id'>, name: (id: number) => string = taskNumber): string | undefined {
    const state = this.goals.state(t.id);
    if (state.held) return state.held.reason;
    if (this.goals.pause().paused) return '허브 전체 대기열 일시정지';
    const pending = this.dependencies(t).filter((d) => !d.ok);
    if (pending.length) return `선행 작업 완료 대기: ${pending.map((d) => `${name(d.id)}${d.integration ? ` (${INTEGRATION[d.integration]})` : ''}`).join(', ')}`;
  }
  taskWait(t: Pick<Task, 'id' | 'project_id' | 'device_id' | 'status'>, name: (id: number) => string = taskNumber) {
    if (t.status !== 'queued') return;
    return this.taskGate(t, name) ?? (this.paused || this.devices.holding(t.device_id) ? '데몬 업데이트/신규 배정 정지 대기' :
      !this.devices.online(t.device_id) ? '실행 기기 연결 대기' : !this.accepts(t.device_id) ? '기기에 남은 이전 실행이 멈추기를 대기' : this.quota.hold(t.id) ? '구독 사용량 회복 또는 대체 승인 대기' : this.waitReasons.get(t.id));
  }
  private noteWait(t: Task, reason: string) {
    const changed = this.waitReasons.get(t.id) !== reason;
    this.waitReasons.set(t.id, reason);
    if (changed) this.emit({ type: 'task', projectId: t.project_id, id: t.id });
  }
  private linkedTask(t: Task, exactLabel = true): boolean {
    const p = this.store.project(t.project_id);
    return !!p && !p.archived && this.store.folders(t.project_id).some((f) => (!exactLabel || f.label === t.label) && f.device_id === t.device_id && f.folder_id === t.folder_id);
  }

  private blockDispatch(t: Task, error: string): void {
    const { id: tid, project_id: pid } = t;
    const chain = this.taskChain(tid) ?? START;
    this.store.tx(() => {
      this.setTaskChain(tid);
      this.store.update('tasks', { id: tid, status: 'queued' }, { status: 'blocked', updated_at: Date.now(), result: error });
      this.goals.setGoal(tid, { outcome: 'review', reason: error });
      this.logTask(tid, 'error', error);
    });
    this.quota.clear(tid);
    this.fallback.done(tid);
    this.store.addMessage({ project_id: pid, role: 'event', state: 0, meta: { kind: 'task', taskId: tid, status: 'blocked', result: this.goals.result(tid), hops: chain.hops }, body: `${taskRef(tid)} blocked: ${error}` });
    this.emit({ type: 'task', projectId: pid, id: tid });
    this.emit({ type: 'project', id: pid });
    this.notifyTask(tid, id('note')); // 실행하지 못했으니 앞선 실행의 알림과 겹치지 않게 한다
    queueMicrotask(() => this.tick(pid));
  }

  /** Assign from the existing queue; only a dispatched run reserves an execution slot. */
  private pump(pid: string): void {
    if (this.paused || this.goals.pause().paused || this.store.project(pid)?.archived !== 0) return;
    // Preserve queue order during a short Git probe in this lane. A known failure,
    // dependency, quota/approval wait or a different lane must not reserve this slot.
    const checking = new Set<string>(), earlier = new Map<string, WorktreePlan[]>(), stuck = new Map<number, string>(), ready = new Set<number>();
    for (const { id: tid } of this.taskQueue.list(pid)) {
      const queued = this.store.task(tid);
      this.worktrees.mark(tid, false);
      if (queued?.status !== 'queued' || !queued.next_prompt) continue;
      if (this.taskGate(queued)) {
        // 끝났는데 성공하지 못한 선행 작업은 누군가 정하기 전에는 풀리지 않는다.
        const ended = this.goals.state(tid).held ? [] : this.dependencies(queued).filter((d) => !d.ok && d.status !== 'queued' && d.status !== 'running' && !advancing(d.integration));
        // 통합만 남은 선행 작업은 문제가 아니다. 승인을 잊지 않게 따로 알린다.
        if (ended.length && ended.every((d) => d.integration === 'approval')) ready.add(tid);
        if (ended.length) stuck.set(tid, `it depends on ${ended.map((d) => `task ${d.id} (${d.integration === 'approval' ? 'finished, nothing wrong: integrate it once you have looked at the change' : d.status}, ${this.goals.lastRun(d.id)?.id ?? 'never ran'})`).join(', ')}`);
        continue;
      }
      if (!this.accepts(queued.device_id)) continue;
      const device = this.devices.get(queued.device_id), access = device?.folders.find((f) => f.id === queued.folder_id)?.access;
      // 0.5.1까지의 읽기 전용 작업. 쓰기 권한으로 넓혀 실행하지 않는다.
      if (this.store.taskReadOnly(tid)) { this.blockDispatch(queued, '읽기 전용 작업은 더 이상 지원하지 않습니다. 필요하면 새 작업으로 맡기세요'); continue; }
      if (!this.linkedTask(queued, false) || !access) { stuck.set(tid, 'its folder is not registered or not linked to this project'); this.noteWait(queued, '등록 폴더·권한 또는 프로젝트 연결 확인 대기'); continue; }
      const ill = unwell(device, queued.backend);
      if (ill) {
        this.ill.add(pid);
        const label = device!.backends.find((b) => b.id === queued.backend)?.label ?? queued.backend;
        // 업데이트는 곧 끝나고 저절로 이어지므로 총괄을 부르지 않는다.
        if (device!.health?.updating !== queued.backend) stuck.set(tid, `${label} on ${device!.name} cannot run: ${ill}. It starts by itself once that is fixed; tell the person what to do, or give the work to another backend if they prefer`);
        this.quota.lapse(tid);
        this.noteWait(queued, `${label} 사용 불가: ${ill}`);
        continue;
      }
      const lane = JSON.stringify([queued.device_id, queued.folder_id]), request = this.worktrees.record(tid);
      // Worktree 사용을 켰으면 요청이 없어도 여기서 정한다. 작업을 만들거나 이어 가거나 옮긴 길과 관계없다.
      const isolation = request?.requested || request?.spec || this.worktrees.enabled(pid) ? this.worktrees.plan(queued, device) : undefined;
      // Keep explicit isolation policy/probe gates ahead of quota and transfer decisions.
      if (isolation?.waiting) {
        if (isolation.checking) checking.add(lane); else if (isolation.stuck) { stuck.set(tid, isolation.waiting); this.worktrees.mark(tid, true); }
        this.quota.lapse(tid);
        this.worktrees.noteWait(queued, isolation.waiting);
        this.noteWait(queued, isolation.waiting);
        continue;
      }
      if (!this.fallback.vet(queued)) { this.noteWait(queued, '실행 기기의 모델 확인 중'); continue; }
      let t = this.store.task(tid)!;
      const state = this.quota.check(t);
      if (state === 'ask') { this.noteWait(t, '구독 사용량 확인 중'); continue; }
      const to = state === 'wait' ? this.fallback.consider(t) : null;
      if (state === 'wait' && !to) continue;
      // Only after authorization select a plan for the actual backend, without yet changing the task's execution settings.
      const plan = to ? this.worktrees.plan({ ...t, backend: to.backend }, device) : isolation ?? this.worktrees.plan(t, device);
      if (plan.checking) checking.add(lane);
      const preceding = earlier.get(lane) ?? [];
      const blocked = checking.has(lane) ? '앞선 작업의 작업 범위 확인 중' :
        preceding.some((a) => this.worktrees.orderedTogether(a, plan)) ? '충돌하는 앞선 대기 작업 완료 대기' : this.worktrees.busy(t, plan);
      const hold = plan.waiting ?? blocked;
      if (hold) {
        if (state === 'go') this.quota.lapse(tid);
        // A ready writer blocked by a lease must not be starved by later conflicting work in its lane.
        if (!plan.waiting && blocked) earlier.set(lane, [...preceding, plan]);
        this.worktrees.noteWait(t, hold);
        this.noteWait(t, hold);
        continue;
      }
      if (to) { this.fallback.move(t, to, to.by); t = this.store.task(tid)!; }
      const config = this.store.taskConfig(t.id), paths = request?.paths;
      const runId = id('run');
      // 상태 변경과 실행 이력을 함께 확정한 뒤에만 기기에 실행을 요청한다.
      const spec = this.store.tx((): Omit<RunSpec, 'runId'> | null => {
        const now = this.store.task(t.id);
        if (now?.status !== 'queued' || !now.next_prompt || now.backend !== t.backend || now.model !== t.model || now.effort !== t.effort ||
          this.store.taskConfig(t.id)?.id !== config?.id || this.paused || this.taskGate(now) || !this.linkedTask(now, false) || !this.devices.accepts(now.device_id) ||
          this.worktrees.busy(now, plan) || this.store.one(`SELECT 1 FROM runs WHERE task_id=? AND status='running'`, t.id)) return null;
        const last = this.goals.lastRun(t.id), taskState = this.goals.state(t.id);
        const { rows: inbox, missed } = this.goals.takeInbox(t.id, last?.meta.inboxThrough ?? 0);
        const inboxThrough = inbox.at(-1)?.id ?? last?.meta.inboxThrough;
        const events = (missed ? `(${missed} older messages are not shown)\n\n` : '') + inbox.map(({ text }) => `<event>\n${clip(text, 4_000, '… [cut]')}\n</event>`).join('\n\n');
        const chain = this.taskChain(t.id) ?? START;
        // 원본에서 하던 작업을 Worktree로 옮긴다. 세션은 원래 폴더를 가리키므로 새로 연다.
        const moved = !!plan.spec && !!last && !last.meta.worktree;
        if (moved) { now.native_id = null; this.store.update('tasks', { id: t.id }, { native_id: null }); }
        const before = last && !now.native_id ? earlierWork(this.store, t.id, now.next_prompt, last.meta.earlier && broken(last.error) === 'overflow' ? SMALL_BYTES : WINDOW_BYTES, moved ? plan.folderPath : undefined) : '';
        const edit = config && JSON.parse(config.body);
        const preserveSession = !!now.native_id && edit?.resumed === true && edit.to.backend === now.backend && edit.to.model === now.model;
        this.store.update('tasks', { id: t.id, status: 'queued' }, { status: 'running', next_prompt: null, updated_at: Date.now() });
        this.goals.save(t.id, { ...taskState, hostRun: undefined, continues: undefined, told: undefined });
        this.worktrees.begin(now, plan);
        this.recordRun(runId, { project_id: pid, task_id: t.id, kind: 'task', backend: now.backend, model: now.model, device_id: now.device_id, native_id: now.native_id,
          meta: { deviceName: typeof device?.name === 'string' ? device.name.trim() : undefined, chain: { ...chain, hops: Math.max(chain.hops, ...inbox.map((m) => m.hops)) }, inboxThrough, given: now.next_prompt, fresh: !now.native_id, earlier: bytes(before), quota: this.quota.snapshot(now), effort: now.effort, configRevision: config?.id, preserveSession, worktree: plan.spec, readOnly: plan.readOnly, repo: plan.repo, folderPath: plan.folderPath, workspace: plan.workspace } });
        this.setTaskChain(t.id);
        return { backend: now.backend, model: now.model ?? undefined, effort: now.effort ?? undefined, mode: 'work', folderId: now.folder_id, delivery: { pid, owner: String(t.id) }, session: now.native_id ?? undefined, worktree: plan.spec, readOnly: plan.readOnly, ...(plan.workspace && !plan.spec ? { workspace: plan.workspace } : {}), system: plan.spec ? `${WORKER_PREFACE}\n\n${WORKTREE_WORKER}` : WORKER_PREFACE,
          prompt: `${TASK_RESULT_GUIDE}\n\n${paths?.length ? `Expected edit scope (repo-relative): ${JSON.stringify(paths)}\n\n` : ''}${now.native_id && plan.spec ? `${WORKTREE_WORKER}\n\n` : ''}${now.native_id ? now.next_prompt : `Task: ${now.title}\n\n${before}${now.next_prompt}`}${events ? `\n\nMessages from other sessions:\n${events}` : ''}` };
      });
      if (!spec) continue;
      this.waitReasons.delete(t.id);
      this.worktrees.forget(t);
      this.launchRun(runId, pid, t.device_id, spec);
      this.fallback.done(t.id);
      this.quota.clear(t.id);
      this.emit({ type: 'task', projectId: pid, id: t.id });
    }
    if (stuck.size) this.tellStuck(pid, stuck, ready);
  }

  /** 저절로 풀리지 않는 대기를 총괄에게 한 번 알린다. 총괄이 아직 볼 소식이 있으면 그 턴이 끝난 뒤에 다시 본다. */
  private tellStuck(pid: string, stuck: Map<number, string>, ready: Set<number>): void {
    if (this.finishing || this.conversationRun(pid) || this.store.one('SELECT 1 FROM messages WHERE project_id=? AND state=0', pid)) return;
    const fresh = [...stuck].filter(([id, why]) => this.goals.state(id).told !== why);
    if (!fresh.length) return;
    this.store.tx(() => {
      for (const [id, why] of fresh) this.goals.save(id, { ...this.goals.state(id), told: why });
      for (const normal of [false, true]) {
        const some = fresh.filter(([id]) => ready.has(id) === normal);
        if (some.length) this.store.addMessage({ project_id: pid, role: 'event', state: 0, meta: { kind: 'task', ...(normal ? { status: 'integration' } : {}), hops: Math.max(...some.map(([id]) => this.taskChain(id)?.hops ?? 0)) },
          body: `${normal ? 'Nothing is wrong. These queued tasks start by themselves once the finished work they build on is integrated' : 'These queued tasks will not start until you settle what they wait for'}:\n${some.map(([id, why]) => `- ${taskRef(id)} "${this.store.task(id)!.title}": ${why}`).join('\n')}` });
      }
    });
    this.emit({ type: 'project', id: pid });
    queueMicrotask(() => this.tick(pid));
  }

  /** 기기가 Worktree를 열지 못해 작업자가 시작하지 않았다. 배정하지 않은 것처럼 되돌려 대기시킨다. 지시와 받은 메시지, 세션은 그대로 다음 배정에 쓴다. */
  private returnUnopened(t: Task, run: RunRow, why: { reason: string; transient: boolean }): (() => void) | undefined {
    const { attention, text } = this.worktrees.setupFailed(run, why), chain: Chain = run.meta.chain ?? START, added = this.taskChain(t.id);
    this.store.update('runs', { id: run.id }, { meta: { ...run.meta, unopened: true } });
    this.setTaskChain(t.id, added ? { depth: Math.max(chain.depth, added.depth), hops: Math.max(chain.hops, added.hops), person: false } : chain);
    this.store.update('tasks', { id: t.id }, { status: 'queued', next_prompt: [run.meta.given, t.next_prompt].filter(Boolean).join('\n\n'), updated_at: Date.now() });
    this.goals.audit(t.id, 'scheduler', text, run.id);
    // 총괄에게는 pump가 풀리지 않는 대기로 알린다.
    return attention ? () => this.emit(taskNotice(t, { outcome: 'review' }, run.id)!) : undefined;
  }
  private finishTask(t: Task, run: RunRow, live: Live, e: Extract<RunEvent, { t: 'end' }>): (() => void) | undefined {
    const unopened = run.meta.stopRequested ? undefined : this.worktrees.unopened(run, e);
    if (unopened) return this.returnUnopened(t, run, unopened);
    const streamed = live.text.trim();
    this.flushTaskText(t.id, live);
    if (e.error) this.logTask(t.id, 'error', e.error);
    const reply = parseReply(e.text), state = this.goals.state(t.id);
    const results = reply.actions.filter((a) => a.do === 'task.result');
    const actions = reply.actions.filter((a) => a.do !== 'task.result' && a.do !== 'worktree.verify');
    const runOk = e.ok && !e.error && !e.failure && !e.blocked, claim = runOk ? workerOutcome(results) : undefined;
    // 사람이나 총괄이 멈춘 것과, 기기의 데몬이 꺼져 끊긴 것은 다르다. 끊긴 작업은 총괄이 이어 갈지 정한다.
    const halted = !!run.meta.stopRequested, cut = !halted && (e.failure === 'interrupted' || e.error === '중단됨'), stopped = halted || claim === 'stopped';
    const usableSession = run.native_id || t.native_id, broken = !runOk && this.brokenSession(run, e.error);
    const empty = !reply.body && !streamed && !reply.actions.length && !reply.errors.length;
    const temporary = !stopped && !e.blocked && (e.failure === 'transient' || (runOk && empty));
    const chain: Chain = run.meta.chain ?? START;
    // Host commands can request an in-run lookup continuation, but are not a completion signal.
    const host = runOk && !stopped && !results.length && actions.length > 0;
    const result = reply.body || streamed || e.error || '';
    let goal: Goal = { outcome: 'review', runId: run.id };
    if (stopped) goal = { ...goal, outcome: 'stopped', reason: halted ? '중단했습니다' : '작업자가 중단을 보고했습니다' };
    else if (cut) goal.reason = `실행이 끊겼습니다: ${e.error ?? '기기와의 연결'}`;
    else if (e.blocked || e.failure === 'permission') goal.reason = `권한 때문에 멈췄습니다: ${e.error ?? '도구 권한 거부'}`;
    else if (e.failure === 'subscription') goal.reason = '공급자의 구독이나 결제 한도에 걸렸습니다';
    else if (temporary) goal.reason = `${e.failure === 'transient' ? '일시 공급자 연결 장애' : '빈 응답'} — 자동으로 지시를 반복하지 않았습니다`;
    else if (!runOk) goal = { ...goal, outcome: 'failed', reason: broken ? '기존 세션을 이어 갈 수 없어, 다시 지시하면 새 세션으로 엽니다' : e.error || '실행 실패' };
    else if (claim) goal = { ...goal, outcome: claim, reason: { success: undefined, partial: '작업자가 부분 완료를 보고했습니다', failed: '작업자가 실패를 보고했습니다', review: '작업자가 확인을 요청했습니다' }[claim as Exclude<typeof claim, 'stopped'>] };
    else goal.reason = host ? '데몬 명령의 결과를 기다립니다' : '작업자가 결과를 분명히 보고하지 않았습니다';

    const isolated = run.meta.worktree ? this.worktrees.finish(t.id, run, runOk, stopped, runOk ? undefined : goal.reason) : null;
    // 고칠 것이 없던 작업은 커밋이 없어도 끝난 것이다. 통합할 것도 없다.
    if (isolated && isolated !== 'empty' && goal.outcome === 'success') goal = isolated === 'ready' ? { ...goal, outcome: 'integration', reason: '작업을 마쳤습니다. 총괄이 변경을 확인하고 통합합니다' } : { ...goal, outcome: 'review', reason: this.worktrees.view(t.id)?.reason ?? 'Worktree에서 커밋을 확인하지 못했습니다' };

    // 실행 중에 받은 지시가 있으면 이어서 하고, 그 결과까지 한 번에 알린다.
    const again = !!t.next_prompt && runOk && !stopped && !host;
    if (again) this.worktrees.beforeFeed({ ...t, status: 'blocked' });
    this.goals.setGoal(t.id, goal);
    this.goals.save(t.id, { ...state, hostRun: host ? run.id : undefined, continues: again ? run.id : undefined });
    const status: Task['status'] = again ? 'queued' : goal.outcome === 'success' ? 'done' : goal.outcome === 'failed' || goal.outcome === 'stopped' ? goal.outcome : 'blocked';
    this.store.update('tasks', { id: t.id }, { status, native_id: broken && !run.meta.preserveSession ? null : usableSession, model: t.model ?? run.model, result, updated_at: Date.now() });
    if (again) return;

    const asked = this.fallback.requested(t.id), w = isolated ? this.worktrees.view(t.id) : null;
    const denied = [...new Set(e.permissionDenials?.map((d) => d.tool))];
    const note = [goal.reason,
      asked && asked.backend !== run.backend && `(host: ran on ${[run.backend, run.model].filter(Boolean).join(' ')} instead of ${[asked.backend, asked.model].filter(Boolean).join(' ')}, as allowed by the subscription fallback policy)`,
      w?.canIntegrate && `(host: committed on ${w.branch} at ${w.head}, changing ${w.changedPaths?.join(', ')}. ${goal.outcome === 'integration' ? 'The task succeeded; integration is its normal next step, not a problem. Look at the change and approve it once with' : 'Not integrated yet; use'} aoz "task integrate")`,
      isolated === 'empty' && goal.outcome === 'success' && '(host: it made no commits, so there is nothing to integrate)',
      w?.retainedScratch && `(host: verification files were left at ${JSON.stringify(w.retainedScratch)})`,
      denied.length && `(host: these tool calls were denied: ${denied.join(', ')})`,
      reply.errors.length && `(host: part of the final block was not understood: ${clip(reply.errors.join('; '), 500)})`,
      t.next_prompt && !stopped && `(host: an instruction sent during this run was not delivered; it goes out with the next task.send)`];
    const report = (more?: string) => this.reportTask(run, e, goal.outcome, result, chain, [...note, more].filter(Boolean).join('\n'), halted, more !== undefined);
    if (host) return () => this.settle(this.actTask(t.id, run.id, actions, chain).then((more) => { if (more !== null) { this.notifyTask(t.id); report(more); } }).catch((err) => log('작업 명령 처리 실패:', err)));
    // 결과와 함께 부탁한 명령은 결과를 바꾸지 않는다. 마친 뒤 함께 알린다.
    if (claim && !stopped && actions.length) return () => { this.notifyTask(t.id); this.settle(this.runCommands(t.id, actions, chain).then(({ results: got, sent }) => {
      report([...got, ...(sent.length ? [`(host: message sent to ${sent.join(', ')})`] : [])].join('\n'));
      this.discardEmpty(t.id);
    }).catch((err) => log('작업 명령 처리 실패:', err))); };
    report();
    return () => { this.notifyTask(t.id); this.discardEmpty(t.id); };
  }

  /** A hub interruption can leave command effects unknown. Never replay those commands. */
  private recoverHostCalls(): void {
    this.dropSeen(); // 0.5.1까지는 끝난 실행에도 남겼다
    // 0.4.12까지의 자동 검토 메시지. 이제는 작업의 결과를 보통 턴에서 정한다.
    this.store.run("UPDATE messages SET state=1 WHERE state=4 OR (state=2 AND json_extract(meta,'$.automaticReview')=1)");
    for (const t of this.store.all<Task>(`SELECT t.* FROM tasks t JOIN task_log l ON t.id=l.task_id AND l.kind='queue-state'
      WHERE t.status='blocked' AND CASE WHEN l.kind='queue-state' AND json_valid(l.body) THEN json_extract(l.body,'$.hostRun') IS NOT NULL END`)) if (this.store.tx(() => {
      const state = this.goals.state(t.id), runId = state.hostRun;
      if (!runId || this.goals.lastRun(t.id)?.id !== runId) return false;
      const reason = '허브가 호스트 명령 처리 중 중단되었습니다. 외부 효과가 있었는지 알 수 없어 명령을 다시 실행하지 않았습니다';
      this.goals.save(t.id, { ...state, hostRun: undefined });
      this.goals.setGoal(t.id, { outcome: 'review', runId, reason });
      this.goals.audit(t.id, 'scheduler', reason, runId);
      this.store.addMessage({ project_id: t.project_id, role: 'event', state: 0, meta: { kind: 'task', taskId: t.id, result: this.goals.result(t.id) },
        body: `${taskRef(t.id)} interrupted (run ${runId}): ${reason}` });
      return true;
    })) this.notifyTask(t.id);
  }

  /** 작업 세션이 부른 데몬 명령. 돌려줄 결과가 있으면 같은 세션을 이어 돌리고 null을, 없으면 보고에 덧붙일 말을 돌려준다. */
  private async actTask(tid: number, runId: string, actions: Action[], chain: Chain): Promise<string | null> {
    const pending = () => this.goals.state(tid).hostRun === runId && this.store.task(tid)?.status === 'blocked' && this.goals.lastRun(tid)?.id === runId;
    const { results, sent } = await this.runCommands(tid, actions, chain, pending);
    const task = this.store.tx(() => {
      if (!pending()) return;
      const t = this.store.task(tid)!;
      this.goals.save(tid, { ...this.goals.state(tid), hostRun: undefined });
      const answered = results.length > 0 && chain.depth < MAX_READ_TURNS;
      if (answered || t.next_prompt) {
        this.feedWorktree(t);
        if (answered) this.appendTask(t, 'host', `<event>\n${clip(results.join('\n\n'), 32_000)}\n</event>`, { ...chain, depth: chain.depth + 1 });
        this.store.update('tasks', { id: tid }, { status: 'queued' });
        this.goals.save(tid, { ...this.goals.state(tid), continues: runId });
        this.goals.audit(tid, 'worker-host', '같은 실행이 요청한 조회 결과로 재대기', runId);
        return t;
      }
      this.goals.setGoal(tid, { outcome: 'review', runId, reason: '작업자가 결과를 보고하지 않고 끝냈습니다' });
      return null;
    });
    if (task) { this.emit({ type: 'task', projectId: task.project_id, id: tid }); this.pump(task.project_id); return null; }
    if (task === undefined) return null;
    this.integrateApproved(); // 이 작업이 이어질 줄 알고 기다리던 통합
    return results.length ? `\n(host: stopped after ${MAX_READ_TURNS} lookups in a row)` : `\n(host: message sent to ${sent.join(', ')}. Replies are saved as information and do not requeue this task.)`;
  }

  private async runCommands(tid: number, actions: Action[], chain: Chain, pending = () => true): Promise<{ results: string[]; sent: string[] }> {
    const results: string[] = [], sent: string[] = [];
    for (const a of actions) {
      if (!pending()) break;
      this.logTask(tid, 'tool', brief(a));
      try {
        if (a.do !== 'aoz') throw new Error('a worker session can only use "do":"aoz"');
        const r = await this.command(a, { kind: 'task', task: this.store.task(tid)!, chain });
        if (r !== null) results.push(`${brief(a)} →\n${r}`); else sent.push(String((a.args as any)?.to));
      } catch (e) { results.push(`${brief(a)} failed: ${errorText(e)}`); }
    }
    return { results, sent };
  }

  private reportTask(run: RunRow, e: Extract<RunEvent, { t: 'end' }>, status: string, result: string, chain: Chain, note: string, halted: boolean, wake: boolean): void {
    const t = this.store.task(run.task_id!);
    // 일부러 멈춘 작업은 알리되 답을 재촉하지 않는다.
    if (!t || t.status === 'queued' || t.status === 'running' || this.goals.lastRun(t.id)?.id !== run.id) return;
    const mins = Math.round((Date.now() - run.started_at) / 60_000), face = this.store.character(t.character_id)?.name;
    const report = [note, clip(result, RESULT_CHARS, `\n… [cut; task.read ${t.id} for the full report]`)].filter(Boolean).join('\n\n');
    this.store.addMessage({ project_id: t.project_id, role: 'event', state: halted ? 3 : 0, meta: { kind: 'task', taskId: t.id, status, result: this.goals.result(t.id), hops: chain.hops },
      body: `task ${t.id} "${t.title}" (${t.label}) ${status} (run ${run.id}) after ${mins || '<1'} min${e.error && e.text ? ` with error: ${e.error}` : ''} (the person sees this task as ${taskNumber(t.id)}${face ? ` and its worker as ${JSON.stringify(face)}` : ''})\n${report}` });
    if (!wake) return; // finish() wakes the lead and scheduler after committing the terminal state.
    this.emit({ type: 'project', id: t.project_id });
    this.tick(t.project_id);
    // 같은 기기·폴더를 기다리던 다른 프로젝트의 작업
    for (const o of this.store.all<{ project_id: string }>(`SELECT DISTINCT project_id FROM tasks WHERE status='queued' AND project_id<>?`, t.project_id)) queueMicrotask(() => this.pump(o.project_id));
  }

  private flushTaskText(tid: number, live: Live): void {
    const text = parseReply(live.text).body;
    if (text) this.logTask(tid, 'text', text);
    live.text = '';
  }
  private logTask(tid: number, kind: string, body: string): void { this.store.insert('task_log', { task_id: tid, kind, body, created_at: Date.now() }); }

  // ── 프로필 사진 시안

  private draftDir(cid: string): string {
    return PREVIEW_SCOPE.test(cid) ? join(dataDir(), 'tmp', 'character-previews', cid) : join(dataDir(), 'characters', cid, 'drafts');
  }
  private draftPath(cid: string, runId: string): string { return join(this.draftDir(cid), `${runId.replace(/\W/g, '')}.img`); }
  draftFile(cid: string, runId: string): string {
    const run = this.store.runRow(runId), path = this.draftPath(cid, runId);
    if (run?.kind !== 'image' || run.project_id !== cid || run.status !== 'done' || run.meta.dropped || this.expired(run) || !existsSync(path)) throw new HttpError(404, '완료된 이미지 시안이 없습니다');
    return path;
  }

  /** project_id contains either a character id or the unsaved form's random preview scope. */
  draw(cid: string, backend: BackendId, deviceId: string, prompt: string, model?: string): string {
    if (this.paused) throw new HttpError(409, '신규 실행 배정이 일시 중지되어 있습니다');
    if (!IMAGE_BACKENDS.includes(backend)) throw new HttpError(400, '이 백엔드는 이미지를 만들지 못합니다');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32_000) throw new HttpError(400, '프롬프트는 1~32000자입니다');
    this.requireImageDevice(deviceId, backend);
    if (backend === 'openrouter' && (typeof model !== 'string' || !model.trim() || model.length > 200)) throw new HttpError(400, 'OpenRouter 이미지 모델을 선택하세요');
    if (backend !== 'openrouter' && model !== undefined) throw new HttpError(400, 'CLI 이미지 생성은 기기의 기본 모델을 사용합니다');
    if (this.store.one(`SELECT 1 FROM runs WHERE project_id=? AND kind='image' AND status='running' AND json_extract(meta,'$.dropped') IS NULL`, cid)) throw new HttpError(409, '이미 시안을 만들고 있습니다');
    const runId = this.begin({ row: { project_id: cid, task_id: null, kind: 'image', backend, model: model ?? null, device_id: deviceId, meta: PREVIEW_SCOPE.test(cid) ? { preview: true } : {} }, spec: { backend, mode: 'image', prompt, model } });
    this.emit({ type: 'project', id: cid });
    return runId;
  }

  private requireImageDevice(deviceId: string, backend: BackendId): void {
    const device = this.devices.get(deviceId);
    if (!device?.online) throw new HttpError(503, '이미지를 만들 기기가 연결되어 있지 않습니다');
    if (!device.backends.some((x) => x.id === backend && x.ready && x.image)) throw new HttpError(409, '이 기기에 선택한 이미지 생성 기능이 없습니다');
  }
  imageModels(deviceId: string): Promise<unknown> {
    this.requireImageDevice(deviceId, 'openrouter');
    return this.devices.call(deviceId, 'image.models', {});
  }

  private saveDraft(run: RunRow, data: string): void {
    if (run.kind !== 'image' || run.meta.dropped || this.expired(run) || typeof data !== 'string' || data.length > Math.ceil(MAX_DRAFT_BYTES / 3) * 4) return;
    const picture = Buffer.from(data, 'base64');
    if (picture.length > MAX_DRAFT_BYTES || !imageType(picture)) return;
    mkdirSync(this.draftDir(run.project_id), { recursive: true });
    writeFileSync(this.draftPath(run.project_id, run.id), picture, { mode: 0o600 });
  }

  private expired(run: RunRow): boolean { return run.meta.preview === true && run.started_at < Date.now() - PREVIEW_TTL; }
  private cleanPreviews(): void {
    if (Date.now() < this.nextPreviewCleanup) return;
    this.nextPreviewCleanup = Date.now() + 3_600_000;
    for (const r of this.store.all<RunRow>(`SELECT * FROM runs WHERE kind='image' AND started_at<? AND json_extract(meta,'$.preview')=1 AND json_extract(meta,'$.dropped') IS NULL`, Date.now() - PREVIEW_TTL)) {
      void this.dropDraft(r.project_id, r.id).catch(() => {});
    }
  }
  drafts(cid: string): { id: string; status: string; error: string | null; backend: string; model: string | null; device_id: string; startedAt: number }[] {
    return this.store.all<RunRow>(`SELECT * FROM runs WHERE project_id=? AND kind='image' AND json_extract(meta,'$.dropped') IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 12`, cid)
      .filter((r) => !this.expired(r) && (r.status === 'running' || (r.status === 'failed' && Date.now() - r.started_at < 3_600_000) || existsSync(this.draftPath(cid, r.id))))
      .map((r) => ({ id: r.id, status: r.status, error: r.error, backend: r.backend, model: r.model, device_id: r.device_id, startedAt: r.started_at }));
  }
  async dropDraft(cid: string, runId: string): Promise<void> {
    const run = this.store.runRow(runId);
    if (!run || run.project_id !== cid || run.kind !== 'image') throw new HttpError(404, '없는 시안입니다');
    this.store.update('runs', { id: runId }, { meta: { ...run.meta, dropped: true } });
    rmSync(this.draftPath(cid, runId), { force: true });
    if (run.meta.preview) try { rmdirSync(this.draftDir(cid)); } catch { /* other drafts may still be present */ }
    this.emit({ type: 'project', id: cid });
    if (run.status === 'running') await this.stopRun(run).catch(() => {});
  }

  /** 화면에 보일 대화 상태 */
  status(p: Project): unknown {
    const s = this.store.session(p.id), run = this.conversationRun(p.id), usable = this.usable(p, s);
    const orchestrator = run ? { ...this.orchestrator(run), runId: run.id } : usable ? s.seen.orchestrator ?? {
      backend: s.backend, model: p.model, reported: s.model && s.model !== p.model ? { id: s.model, seq: 0 } : undefined,
    } : null;
    const base = { orchestrator, running: run ? { id: run.id, kind: run.kind, startedAt: run.started_at, text: run.kind === 'compact' ? '' : this.liveText(run.id) } : null, waitingForDevice: !this.devices.online(p.device_id), summary: this.store.summary(p.id) };
    if (!s) return { ...base, session: null };
    const st = this.state(p, s), next = usable ? decide(st) : { fresh: true, reason: this.changedSession(p, s) };
    return { ...base, session: { backend: s.backend, model: s.model, turns: s.turns, openedAt: s.opened_at, lastUsedAt: s.last_used_at, tokens: s.context_tokens, openTokens: s.open_tokens, maxContext: st.maxContext,
      warmUntil: s.last_used_at + st.cache.sureMs, hitChance: hitChance(st.cache, st.idleMs), summarized: st.summarized, next } };
  }
}

function brief(a: Action): string {
  if (a.do === 'aoz') { const p = (a.args ?? {}) as any; return clip(`aoz ${a.run ?? ''} ${p.to ?? p.project ?? p.task ?? p.folder ?? p.device ?? p.name ?? p.path ?? p.file ?? p.id ?? p.command ?? ''}`.trim(), 140); }
  const v = a.do === 'task.start' ? `${a.folder ?? '(auto)'}: ${a.title ?? ''}` : a.task ?? a.key ?? a.query ?? (Array.isArray(a.keys) ? a.keys.join(', ') : a.from !== undefined ? `${a.from}-${a.to}` : '');
  return clip(`${a.do} ${v}`.trim(), 140);
}

const isNote = (a: Action): a is Action & Change => a.do === 'memory.save' || a.do === 'memory.forget';
const keptText = (kept: Change[]): string[] => (kept.length ? [`not done: ${kept.map(brief).join('; ')}. Existing notes are changed or forgotten only when every memory action in the message can be read and every save succeeds, so these notes are still as they were. Send the changes again together with the corrected save, or alone if they have nothing to do with it`] : []);
