import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { same } from '../../web/accounts.js';
import type { BackendId, LimitWindow } from '../cli/types.ts';
import { readConfig, saveConfig, type QuotaPolicy } from '../config.ts';
import type { Limits } from '../usage/limits.ts';
import { dataDir, errorText, HttpError, log, writeAtomic } from '../util.ts';
import type { Devices } from './devices.ts';
import { RUN_END, type RunRow, type Store, type Task } from './store.ts';

/** 구독 한도를 읽을 수 있는 백엔드. pi는 자체 구독이 없고 openrouter는 쓴 만큼 낸다. */
const SUBSCRIPTIONS: BackendId[] = ['claude', 'codex', 'agy'];
/** 쓴 만큼 내지만 키의 상태와 한도는 읽을 수 있다. 대신 맡길 곳으로 고를 때만 본다. */
const READABLE: BackendId[] = [...SUBSCRIPTIONS, 'openrouter'];
const MIN = 60_000, DAY = 24 * 60 * MIN;
/** 같은 기기와 백엔드에 다시 물어보기까지의 간격. 기기도 읽은 값을 5분 동안 다시 쓴다. */
const ASK_GAP = MIN;
/** 한도를 읽느라 작업을 세워 둘 수 있는 시간 */
const ANSWER = 20_000;
/** 이보다 오래된 값으로는 부족하다고 예상하지 않는다. */
const STALE = 15 * MIN;
/** 초기화 전에도 회복되었을 수 있어 가끔 다시 본다. */
const RECHECK = 30 * MIN;
/** 먼저 시작한 작업의 사용량이 읽은 값에 나타나기를 기다리는 시간 */
const SETTLE = 5 * MIN;
const GRACE = 30_000;
/** 이만큼 남았으면 더 기다려도 나아질 것이 없어, 필요량이 얼마든 시작한다. */
const ROOMY = 90;
/** 쓰는 한도가 모두 이만큼 남았으면 방금 끝난 작업의 사용량을 바로 확인하지 않고, 기기가 5분마다 읽는 값을 쓴다. */
const PLENTY = 50;
/** 필요량을 모르는 채 먼저 시작한 작업 하나 때문에 더 남겨 둘 여유의 상한(%) */
const BLIND = 5;
const SAMPLES = 3;

export interface Need { percent: number; runs: number }
export interface HeldWindow { name: string; left: number; resetsAt: number | null; need?: Need }
/** 구독 사용량이 회복되기를 기다리는 작업. 작업의 상태는 그대로 queued다. */
export interface Hold {
  projectId: string; deviceId: string; backend: BackendId;
  /** 작업별 실행 설정이 바뀌기 전의 대기/강제 실행 허용을 재시작 후에도 되살리지 않는다. */
  revision?: number;
  /** exhausted: 공급자의 한도를 다 썼다. short: 시작하면 모자랄 것 같다. */
  kind: 'exhausted' | 'short';
  windows: HeldWindow[]; reserve: number;
  /** 같은 한도로 먼저 시작한 작업 때문에만 기다릴 때 그 수 */
  others?: number;
  since: number; read: number | null; next: number;
}
export interface Room { ok: boolean; why?: string; windows: HeldWindow[]; read: number | null }
/** read: 값을 잰 때(허브의 시계). asked, forced: 마지막으로 물어본 때 */
interface Reading { deviceId: string; limits: Limits; read: number | null; asked: number; forced: number }
/** 실행에 남기는 기록. used는 시작과 끝의 실측값 차이이고, 믿을 수 있을 때만 있다. */
interface RunQuota { account: string; model: string; effort: string; read: number; base: Record<string, { used: number; resetsAt: number | null }>; need?: Record<string, number>; used?: Record<string, number> }

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const FILLER = new Set(['and', 'or', 'only', 'model', 'models', 'other', 'limit']);

/** 이 모델이 쓰는 한도만 고른다. 모델별 한도는 모델 이름이 맞을 때만 보고, 뜻을 모르는 한도는 보지 않는다. */
export function applicable(backend: BackendId, model: string | null, windows: LimitWindow[]): LimitWindow[] {
  if (backend === 'openrouter') return windows; // 키 한도는 모델을 가리지 않는다
  const m = norm(model ?? ''), group = (w: LimitWindow): string => w.name.split(' ').slice(1).join(' ');
  const shared = windows.filter((w) => /^(\d+시간|주간|한도)$/.test(w.name));
  const own = !m ? [] : windows.filter((w) => {
    if (backend === 'codex') return !!norm(group(w)) && m.includes(norm(group(w)));
    return group(w).toLowerCase().split(/[^a-z0-9.]+/).some((x) => x.length > 1 && !FILLER.has(x) && m.includes(norm(x)));
  });
  // codex에서 한도가 따로 있는 모델은 공통 한도를 쓰지 않는다.
  return backend === 'codex' && own.length ? own : [...shared, ...own];
}

/** 비슷한 실행들이 실제로 쓴 양에서 이번에 필요한 양을 어림한다. 자료가 적거나 들쭉날쭉하면 모른다고 한다. */
export function estimate(used: number[]): Need | null {
  const list = used.slice(0, 10).sort((a, b) => a - b), at = (p: number): number => list[Math.ceil(list.length * p) - 1];
  if (list.length < SAMPLES || at(0.75) - at(0.25) > Math.max(3, at(0.5))) return null;
  return { percent: at(0.75), runs: list.length };
}

export interface Case { windows: LimitWindow[]; fresh: boolean; now: number; reserve: number; need?: Map<string, Need>; others?: Map<string, number>; override?: boolean }
/** 기다려야 하는지. 다 쓴 한도는 오래된 값이라도 초기화 시각까지 믿는다. 사용량은 초기화 전에 줄지 않는다. */
export function judge(c: Case): Pick<Hold, 'kind' | 'windows'> | null {
  const open = c.windows.filter((w) => w.resetsAt === null || w.resetsAt > c.now), left = (w: LimitWindow): number => Math.max(0, 100 - w.usedPercent);
  const view = (w: LimitWindow): HeldWindow => ({ name: w.name, left: left(w), resetsAt: w.resetsAt, ...(c.need?.has(w.name) ? { need: c.need.get(w.name) } : {}) });
  const full = open.filter((w) => left(w) === 0 && (c.fresh || w.resetsAt !== null));
  if (full.length) return { kind: 'exhausted', windows: full.map(view) };
  if (!c.fresh || c.override) return null;
  const short = open.filter((w) => left(w) < Math.min(ROOMY, c.reserve + (c.need?.get(w.name)?.percent ?? 0) + (c.others?.get(w.name) ?? 0)));
  return short.length ? { kind: 'short', windows: short.map(view) } : null;
}

const near = (a: number | null, b: number | null): boolean => a !== null && b !== null && Math.abs(a - b) <= 5 * MIN;
const keyOf = (deviceId: string, backend: BackendId): string => `${deviceId} ${backend}`;
const accountOf = (r: Reading): string => r.limits.account ?? `device:${r.deviceId}`;

/** 작업을 시작하기 전에 실행할 기기의 구독 한도를 보고, 모자라면 회복될 때까지 세워 둔다. 대화는 막지 않는다. */
export class Quota {
  private store: Store;
  private devices: Devices;
  private policy: QuotaPolicy = readConfig().quota;
  private reads = new Map<string, Reading>();
  private asking = new Map<string, Promise<void>>();
  private holds = new Map<number, Hold>();
  /** 사람이 한 번 그냥 시작하라고 한 작업 */
  private allowed = new Set<number>();
  /** 한도를 새로 읽었다. 기다리던 작업을 다시 볼 때다. */
  onRead: () => void = () => {};
  onChange: (projectId: string, taskId: number) => void = () => {};

  constructor(store: Store, devices: Devices) { this.store = store; this.devices = devices; }

  // ── 저장. 데이터베이스의 구조는 바꾸지 않고 파일 하나에 둔다.

  private file(): string { return join(dataDir(), 'quota.json'); }
  /** 데몬을 다시 켰을 때 기다리던 작업과 근거를 되살린다. */
  load(): void {
    if (!this.policy.hold) return;
    let saved: any;
    try { saved = JSON.parse(readFileSync(this.file(), 'utf8')); } catch { return; }
    for (const [id, h] of (saved?.holds ?? []) as [number, Hold][]) {
      const t = this.store.task(id);
      if (t?.status === 'queued' && t.project_id === h.projectId && t.device_id === h.deviceId && t.backend === h.backend && (h.revision ?? 0) === this.revision(id)) this.holds.set(id, { ...h, next: 0 });
    }
    for (const id of (saved?.allowed ?? []) as number[]) if (this.holds.has(id)) this.allowed.add(id);
    for (const r of (saved?.reads ?? []) as Reading[]) this.reads.set(keyOf(r.deviceId, r.limits.backend), { ...r, asked: 0, forced: 0 });
  }
  private save(): void {
    const keys = new Set([...this.holds.values()].map((h) => keyOf(h.deviceId, h.backend)));
    writeAtomic(this.file(), JSON.stringify({ holds: [...this.holds], allowed: [...this.allowed], reads: [...this.reads].filter(([k]) => keys.has(k)).map(([, r]) => r) }));
  }

  // ── 설정

  view(): QuotaPolicy { return { ...this.policy }; }
  set(p: { hold?: unknown; reserve?: unknown }): QuotaPolicy {
    const next = { ...this.policy };
    if (p.hold !== undefined) { if (typeof p.hold !== 'boolean') throw new HttpError(400, 'hold는 켜기(on)나 끄기(off)입니다'); next.hold = p.hold; }
    if (p.reserve !== undefined) {
      const n = typeof p.reserve === 'string' && !p.reserve.trim() ? NaN : Number(p.reserve);
      if (!Number.isInteger(n) || n < 0 || n > 50) throw new HttpError(400, '남겨 둘 여유는 0~50 사이의 정수(%)입니다');
      next.reserve = n;
    }
    this.policy = saveConfig({ quota: next }).quota;
    for (const [id, h] of this.holds) if (this.policy.hold) h.next = 0; else this.clear(id);
    return this.view();
  }

  // ── 기다리는 작업

  private revision(id: number): number { return this.store.taskConfig(id)?.id ?? 0; }
  hold(taskId: number): Hold | null { return this.holds.get(taskId) ?? null; }
  /** 다시 볼 때가 된 작업이 있는 프로젝트. all이면 때가 되지 않았어도 준다. */
  waiting(all = false): string[] {
    const now = Date.now(), gone = [...this.holds.keys()].filter((id) => this.store.task(id)?.status !== 'queued');
    for (const id of gone) this.holds.delete(id); // 프로젝트와 함께 지워진 작업
    if (gone.length) this.save();
    return [...new Set([...this.holds.values()].filter((h) => all || h.next <= now).map((h) => h.projectId))];
  }
  clear(taskId: number): void {
    const had = this.holds.get(taskId), allowed = this.allowed.delete(taskId);
    this.holds.delete(taskId);
    if (had || allowed) this.save();
    if (had) this.onChange(had.projectId, taskId);
  }
  /** 때가 지났는데 폴더가 비기를 기다리는 작업은 더는 사용량 때문에 기다리는 것이 아니다. */
  lapse(taskId: number): void {
    const h = this.holds.get(taskId);
    if (h && h.next <= Date.now() && !this.allowed.has(taskId)) this.clear(taskId);
  }
  /** 예상만 한 번 무시한다. 공급자의 한도를 다 쓴 것은 그대로 기다린다. */
  async allow(t: Task): Promise<void> {
    if (t.status !== 'queued' || !this.holds.has(t.id)) throw new HttpError(409, '구독 사용량이 회복되기를 기다리는 작업이 아닙니다');
    const key = keyOf(t.device_id, t.backend), revision = this.revision(t.id);
    if (this.devices.online(t.device_id) && Date.now() - (this.reads.get(key)?.forced ?? 0) >= ASK_GAP) await this.ask(t.device_id, t.backend, true);
    if (this.revision(t.id) !== revision) throw new HttpError(409, '실행 설정이 바뀌었습니다. 새 대기 사유를 확인하세요');
    const now = this.store.task(t.id);
    if (!now || now.status !== 'queued' || !this.holds.has(t.id)) return; // 읽어 보니 회복되어 이미 시작했다
    if (now.backend !== t.backend || now.model !== t.model || now.effort !== t.effort) throw new HttpError(409, '실행 설정이 바뀌었습니다. 새 대기 사유를 확인하세요');
    const full = this.weigh(now, true);
    if (full) throw new HttpError(409, `공급자의 한도를 다 써서 지금은 시작할 수 없습니다: ${full.windows.map((w) => `${w.name}${w.resetsAt ? ` (${new Date(w.resetsAt).toLocaleString('ko-KR')} 초기화)` : ''}`).join(', ')}. 회복되면 저절로 시작합니다`);
    this.allowed.add(t.id);
    this.save();
  }

  private covers(t: Task): boolean {
    return this.policy.hold && SUBSCRIPTIONS.includes(t.backend) && !!this.devices.get(t.device_id)?.backends.find((b) => b.id === t.backend)?.ready;
  }

  /** 새 서비스/계정의 한도를 현재 기기에서 다시 확인한다. 기존 조회 간격은 지킨다. */
  recheckConfig(t: Task): void { if (this.covers(t)) void this.refresh(t.device_id, t.backend, true); }

  /** go: 시작한다. ask: 한도를 읽고 있고 끝나면 onRead가 온다. wait: 회복을 기다린다. */
  check(t: Task): 'go' | 'ask' | 'wait' {
    if (!this.covers(t)) { this.clear(t.id); return 'go'; }
    const now = Date.now(), key = keyOf(t.device_id, t.backend), old = this.holds.get(t.id), mine = this.reads.get(key), seen = this.latest(t.device_id, t.backend), allowed = this.allowed.has(t.id);
    if (old && !allowed && now < old.next && (seen?.read ?? null) === old.read) return 'wait';
    if (this.asking.has(key)) return 'ask';
    const force = !!seen && this.outdated(t, seen, now) && now - (mine?.forced ?? 0) >= ASK_GAP;
    if (!mine || force || now - mine.asked >= ASK_GAP) { void this.ask(t.device_id, t.backend, force); return 'ask'; }
    const found = this.weigh(t, allowed);
    if (!found) return 'go';
    const resets = found.windows.flatMap((w) => (w.resetsAt === null ? [] : [w.resetsAt + GRACE]));
    const hold: Hold = { projectId: t.project_id, deviceId: t.device_id, backend: t.backend, revision: this.revision(t.id) || undefined, ...found, reserve: this.policy.reserve, since: old?.since ?? now, read: seen!.read, next: Math.min(now + (found.others ? SETTLE : RECHECK), ...resets) };
    this.holds.set(t.id, hold);
    this.save();
    if (JSON.stringify(old) !== JSON.stringify(hold)) this.onChange(t.project_id, t.id);
    return 'wait';
  }

  private weigh(t: Task, override: boolean): Pick<Hold, 'kind' | 'windows' | 'others'> | null {
    const seen = this.latest(t.device_id, t.backend), now = Date.now();
    if (!seen || seen.read === null) return null;
    const windows = applicable(t.backend, t.model, seen.limits.windows), { load, runs } = this.crowd(seen, windows);
    const c: Case = { windows, fresh: now - seen.read <= STALE, now, reserve: this.policy.reserve, need: this.needs(t, seen, windows), override };
    const alone = judge(c);
    if (alone) return alone;
    const crowded = judge({ ...c, others: load });
    return crowded && { ...crowded, others: runs };
  }

  /** 이 작업을 지금 시작해도 되는지 엄격하게 본다. 대신 맡길 곳을 고를 때 쓰며, check와 달리 확인하지 못하면 안 된다고 한다. */
  room(t: Task): Room {
    const now = Date.now(), mine = this.reads.get(keyOf(t.device_id, t.backend)), seen = this.latest(t.device_id, t.backend), read = seen?.read ?? null;
    if (!mine?.read || !read || now - mine.read > STALE || now - read > STALE || mine.limits.error) return { ok: false, why: '이 기기에서 로그인과 한도를 확인하지 못했습니다', windows: [], read };
    const list = applicable(t.backend, t.model, seen!.limits.windows), paid = t.backend === 'openrouter' && !!mine.limits.account;
    const windows = list.map((w): HeldWindow => ({ name: w.name, left: Math.max(0, 100 - w.usedPercent), resetsAt: w.resetsAt }));
    if (!list.length && !paid) return { ok: false, why: '이 모델이 쓰는 한도를 확인하지 못했습니다', windows, read };
    return this.weigh(t, false) ? { ok: false, why: '이 서비스의 한도도 모자랍니다', windows, read } : { ok: true, windows, read };
  }
  /** 대신 맡길 곳의 한도를 읽어 둔다. 1분 안에 물어보았으면 다시 묻지 않는다. */
  async refresh(deviceId: string, backend: BackendId, force = false): Promise<void> {
    const key = keyOf(deviceId, backend), r = this.reads.get(key);
    if (this.asking.has(key) || !r || Date.now() - (force ? r.forced : r.asked) >= ASK_GAP) await this.ask(deviceId, backend, force);
  }

  // ── 한도 읽기

  /** 화면이 읽은 값도 함께 쓴다. */
  learn(deviceId: string, l: (Limits & { now?: number }) | null): void {
    if (!l || !READABLE.includes(l.backend)) return;
    const now = Date.now(), key = keyOf(deviceId, l.backend), old = this.reads.get(key);
    const r: Reading = old ?? { deviceId, limits: { backend: l.backend, windows: [], at: 0 }, read: null, asked: 0, forced: 0 };
    r.asked = now;
    this.reads.set(key, r);
    if (l.error && !l.windows.length) return; // 읽지 못했다. 앞서 읽은 값은 남겨 둔다
    // 기기의 시계가 허브와 다를 수 있어 얼마나 지났는지로 옮긴다.
    const read = l.read ? now - Math.max(0, (l.now ?? now) - l.read) : l.error ? null : now;
    if (read === null || (r.read !== null && l.account === r.limits.account && read < r.read)) return;
    // 같은 값을 다시 받은 것이면 잰 때가 오가는 시간만큼 밀리지 않게 한다.
    if (!(r.read !== null && read - r.read < 2_000 && JSON.stringify(l.windows) === JSON.stringify(r.limits.windows))) r.read = read;
    const { now: _, ...limits } = l;
    r.limits = limits;
  }

  /** 붙은 기기에는 곧바로 다시 물어본다. */
  reconnect(deviceId: string): void { for (const r of this.reads.values()) if (r.deviceId === deviceId) r.asked = 0; }

  private ask(deviceId: string, backend: BackendId, force: boolean): Promise<void> {
    const key = keyOf(deviceId, backend), busy = this.asking.get(key);
    if (busy) return busy;
    const job = new Promise<void>((resolve) => {
      let open = true;
      const settle = (): void => {
        if (!open) return;
        open = false;
        clearTimeout(timer);
        const now = Date.now(), r = this.reads.get(key) ?? { deviceId, limits: { backend, windows: [], at: 0 }, read: null, asked: 0, forced: 0 };
        this.reads.set(key, { ...r, asked: now, forced: force ? now : r.forced });
        this.asking.delete(key);
        resolve();
        try { this.onRead(); } catch (e) { log('한도를 읽은 뒤 작업을 시작하지 못함:', errorText(e)); }
      };
      const timer = setTimeout(settle, ANSWER);
      timer.unref();
      this.devices.call(deviceId, 'limits.get', { backend, force }).then((l) => this.learn(deviceId, l)).catch(() => {}).then(settle);
    });
    this.asking.set(key, job);
    return job;
  }

  /** 같은 한도를 쓰는 기기들. 계정을 알 수 없으면 그 기기뿐이다. */
  private sharing(r: Reading): Reading[] {
    return [...this.reads.values()].filter((x) => x === r || (x.limits.backend === r.limits.backend && same({ ...r.limits, device: r.deviceId }, { ...x.limits, device: x.deviceId })));
  }
  /** 같은 계정에서 가장 최근에 읽은 값 */
  private latest(deviceId: string, backend: BackendId): Reading | null {
    const mine = this.reads.get(keyOf(deviceId, backend));
    return mine ? this.sharing(mine).reduce((a, x) => ((x.read ?? 0) > (a.read ?? 0) ? x : a), mine) : null;
  }
  /** 읽은 뒤에 초기화되었거나, 넉넉하지 않은데 다른 작업이 끝났다. */
  private outdated(t: Task, r: Reading, now: number): boolean {
    if (r.read === null) return false;
    const windows = applicable(t.backend, t.model, r.limits.windows);
    return windows.some((w) => w.resetsAt !== null && w.resetsAt <= now && w.resetsAt > r.read!) || (windows.some((w) => 100 - w.usedPercent < PLENTY) && this.unseen(r).some((x) => x.status !== 'running'));
  }

  // ── 같은 한도를 쓰는 다른 작업

  /** 돌고 있거나, 한도를 읽은 뒤에 끝난 작업. 대화의 짧은 턴은 넣지 않는다. */
  private unseen(r: Reading): RunRow[] {
    const on = new Set(this.sharing(r).map((x) => x.deviceId)), read = r.read ?? 0;
    return this.store.all<RunRow>(`SELECT * FROM runs WHERE (status='running' OR (started_at>? AND ended_at>?)) AND kind IN ('task','image') AND backend=?`, read - 2 * DAY, read, r.limits.backend).filter((x) => on.has(x.device_id));
  }
  /** 먼저 시작한 작업들이 아직 더 쓸 양. 필요량을 모르는 작업은 읽은 값에 나타날 때까지만 여유를 더 둔다. */
  private crowd(r: Reading, windows: LimitWindow[]): { load: Map<string, number>; runs: number } {
    const rows = this.unseen(r), load = new Map<string, number>(), counted = new Set<string>();
    for (const w of windows) {
      const mine = rows.filter((x) => applicable(x.backend, x.model, r.limits.windows).some((y) => y.name === w.name)), quota = (x: RunRow): RunQuota | undefined => x.meta.quota;
      const known = mine.filter((x) => quota(x)?.need?.[w.name] !== undefined), blind = mine.filter((x) => !known.includes(x) && (x.started_at >= r.read! || (x.ended_at ?? 0) > r.read!));
      const from = Math.min(...known.map((x) => { const b = quota(x)!.base[w.name]; return b && near(b.resetsAt, w.resetsAt) ? b.used : 0; }));
      const rest = known.length ? Math.max(0, known.reduce((n, x) => n + quota(x)!.need![w.name], 0) - Math.max(0, w.usedPercent - from)) : 0;
      load.set(w.name, rest + blind.length * Math.min(this.policy.reserve, BLIND));
      for (const x of [...known, ...blind]) counted.add(x.id);
    }
    return { load, runs: counted.size };
  }

  // ── 필요량

  /** 같은 프로젝트에서 같은 계정, 모델, 생각 깊이로 끝낸 최근 실행의 실측값으로만 어림한다. */
  private needs(t: Task, r: Reading, windows: LimitWindow[]): Map<string, Need> {
    const model = t.model ?? '', effort = t.effort ?? '', account = accountOf(r), out = new Map<string, Need>();
    const past = this.store.all<RunRow>(`SELECT * FROM runs WHERE project_id=? AND started_at>? AND kind='task' AND status='done' AND backend=? AND json_extract(meta,'$.quota.used') IS NOT NULL ORDER BY started_at DESC LIMIT 100`, t.project_id, Date.now() - 14 * DAY, t.backend)
      .filter((x) => { const q = x.meta.quota as RunQuota; return q.account === account && q.effort === effort && (q.model === model || (!!model && x.model === model)); });
    for (const w of windows) {
      const need = estimate(past.flatMap((x) => (x.meta.quota as RunQuota).used![w.name] ?? []));
      if (need) out.set(w.name, need);
    }
    return out;
  }

  /** 시작할 실행에 남길 기록을 돌려준다. 대기 및 한 번 무시하기는 실행을 잡은 뒤 지운다. */
  snapshot(t: Task): RunQuota | undefined {
    const r = this.covers(t) ? this.latest(t.device_id, t.backend) : null;
    if (!r || r.read === null) return undefined;
    const windows = applicable(t.backend, t.model, r.limits.windows), need = [...this.needs(t, r, windows)];
    if (!windows.length) return undefined;
    return { account: accountOf(r), model: t.model ?? '', effort: t.effort ?? '', read: r.read, base: Object.fromEntries(windows.map((w) => [w.name, { used: w.usedPercent, resetsAt: w.resetsAt }])), ...(need.length ? { need: Object.fromEntries(need.map(([k, n]) => [k, n.percent])) } : {}) };
  }

  /** 작업이 끝났다. 그 작업 때문에 기다리던 것을 다시 보게 하고, 쓴 양을 잴 수 있으면 잰다. */
  ended(run: RunRow): void {
    const r = this.latest(run.device_id, run.backend);
    if (!r || !this.policy.hold) return;
    const on = new Set(this.sharing(r).map((x) => x.deviceId));
    for (const h of this.holds.values()) if (h.others && h.backend === run.backend && on.has(h.deviceId)) h.next = 0;
    this.measure(run).catch((e) => log('작업이 쓴 한도를 재지 못함:', errorText(e)));
  }

  /** 앞뒤로 읽은 사이에 같은 계정의 다른 실행이 없었을 때만 차이를 이 실행의 몫으로 본다. */
  private async measure(run: RunRow): Promise<void> {
    const q = run.meta.quota as RunQuota | undefined, key = keyOf(run.device_id, run.backend);
    if (!q || run.kind !== 'task' || run.status !== 'done' || run.started_at - q.read > 2 * SETTLE || this.mixed(run, q.read, Date.now())) return;
    const busy = this.asking.get(key);
    if (busy) await busy;
    else if (Date.now() - (this.reads.get(key)?.forced ?? 0) < ASK_GAP) return;
    else await this.ask(run.device_id, run.backend, true);
    const r = this.latest(run.device_id, run.backend);
    if (!r || r.read === null || r.read < run.ended_at! || accountOf(r) !== q.account || this.mixed(run, q.read, r.read)) return;
    const used: Record<string, number> = {};
    for (const [name, b] of Object.entries(q.base)) {
      const w = r.limits.windows.find((x) => x.name === name);
      if (w && near(w.resetsAt, b.resetsAt) && w.usedPercent >= b.used) used[name] = w.usedPercent - b.used;
    }
    const now = this.store.runRow(run.id);
    if (now && Object.keys(used).length) this.store.update('runs', { id: run.id }, { meta: { ...now.meta, quota: { ...q, used } } });
  }
  private mixed(run: RunRow, from: number, to: number): boolean {
    const r = this.latest(run.device_id, run.backend), on = new Set(r ? this.sharing(r).map((x) => x.deviceId) : [run.device_id]);
    return this.store.all<{ device_id: string }>(`SELECT device_id FROM runs WHERE started_at>? AND started_at<? AND id<>? AND backend=? AND ${RUN_END}>?`, from - 2 * DAY, to, run.id, run.backend, from).some((x) => on.has(x.device_id));
  }
}
