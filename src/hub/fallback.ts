import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EFFORTS } from '../../web/backends.js';
import { READ_ONLY_SWITCH_DENIED } from '../cli/read-only.ts';
import { SKILL_SWITCH_DENIED } from '../cli/skills.ts';
import { API_IDS, CLI_IDS, type BackendId } from '../cli/types.ts';
import { bytes, dataDir, digest, errorText, HttpError, log, writeAtomic } from '../util.ts';
import type { Devices } from './devices.ts';
import type { Hold, Quota, Room } from './quota.ts';
import type { Project, Store, Task } from './store.ts';

/** never: 바꾸지 않는다. ask: 매번 묻는다. once: 한 번 허락한 서비스는 프로젝트가 기억한다. auto: 고른 서비스로 묻지 않고 바꾼다. */
export type Mode = 'never' | 'ask' | 'once' | 'auto';
const MODES: Mode[] = ['never', 'ask', 'once', 'auto'];
const ALL: BackendId[] = [...CLI_IDS, ...API_IDS];
/** 대신 맡길 수 있는 서비스. pi는 로그인과 남은 한도를 확인할 길이 없고 다른 서비스의 구독을 함께 쓸 수 있어 뺀다. */
export const TARGETS: BackendId[] = ['claude', 'codex', 'agy', 'openrouter'];
const MIN = 60_000;
const TRIES = 5, LOCK = 10 * MIN;

interface Service { use: boolean; model: string | null; effort: string | null }
interface Rule { mode: Mode | 'inherit'; services: BackendId[] }
interface Data {
  mode: Mode; order: BackendId[];
  /** mode가 auto일 때 묻지 않고 바꿔도 되는 서비스 */
  auto: BackendId[];
  services: Record<BackendId, Service>; projects: Record<string, Rule>;
  /** 사람이 회복을 기다리기로 한 작업 */
  waits: (number | { id: number; revision: number })[];
  pin: { salt: string; hash: string } | null;
}
export interface Brain { backend: BackendId; model: string | null; effort: string | null }
/** 작업을 만들 때 적어 두는 원래 요청. explicit: 백엔드나 모델을 짚어 시켰다. preset: 모델이 전역 기본값에서 왔다. */
export interface Origin extends Brain { explicit: boolean; preset?: boolean }
export interface Option extends Room, Brain {}
type By = 'task' | 'project' | 'global';
export interface Switch { at: number; from: Brain; to: Brain; by: By; kind: Hold['kind']; windows: Hold['windows']; reserve: number; room: Room['windows']; read: number | null; handoff: boolean }

const isMode = (v: unknown): v is Mode => MODES.includes(v as Mode);
const targets = (v: unknown): BackendId[] => (Array.isArray(v) ? TARGETS.filter((b) => v.includes(b)) : []);
const word = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const waitId = (w: Data['waits'][number]): number => typeof w === 'number' ? w : w.id;
const INHERIT: Rule = { mode: 'inherit', services: [] };

/** 기기가 알려 준 목록에 있는지. claude는 별칭만 알려 주므로 그 계열의 전체 이름도 받는다. */
export function supported(backend: BackendId, model: string, names: string[]): boolean {
  return names.includes(model) || (backend === 'claude' && /^claude-[\w.[\]-]+$/.test(model) && names.some((n) => model.split('-').includes(n)));
}

/**
 * 구독이 모자라 기다리는 작업을 사람이 허락한 다른 서비스로 옮긴다. 시작하기 전의 작업만 옮기고, 도는 작업은 건드리지 않는다.
 * 허락을 넓히는 일에는 모두 승인 암호가 필요하다. 이 컴퓨터에서 도는 작업도 웹 API를 부를 수 있어 요청만으로는 사람인지 알 수 없다.
 */
export class Fallback {
  private store: Store;
  private devices: Devices;
  private quota: Quota;
  private lists = new Map<string, { at: number; names: string[]; job?: Promise<string[]> }>();
  /** 기다리는 작업마다 마지막으로 확인한 후보 */
  private seen = new Map<number, { key: string; busy: boolean; options: Option[]; at: number }>();
  /** 정책이 바뀌면 후보를 다시 본다. */
  private rev = 0;
  private tries = 0;
  private locked = 0;
  /** 후보나 모델 목록을 확인했다. 줄 선 작업을 다시 볼 때다. */
  onReady: (projectId: string) => void = () => {};
  onChange: (projectId: string, taskId: number) => void = () => {};

  constructor(store: Store, devices: Devices, quota: Quota) { this.store = store; this.devices = devices; this.quota = quota; }

  // ── 저장. 손상되었거나 모르는 값은 허락하지 않은 것으로 읽는다. 파일을 지우면 정책, 허락, 암호가 모두 처음으로 돌아간다.

  private file(): string { return join(dataDir(), 'fallback.json'); }
  private read(): Data {
    let s: any = null;
    try { s = JSON.parse(readFileSync(this.file(), 'utf8')); } catch { /* 처음 */ }
    const services = Object.fromEntries(ALL.map((b): [BackendId, Service] => {
      const v = s?.services?.[b], use = TARGETS.includes(b) && (typeof v?.use === 'boolean' ? v.use : b !== 'openrouter'); // 돈이 드는 곳은 켜야만 후보가 된다
      return [b, { use, model: word(v?.model), effort: EFFORTS[b].includes(v?.effort) ? v.effort : null }];
    })) as Data['services'];
    const order = (Array.isArray(s?.order) ? s.order : []).filter((b: any, i: number, l: any[]) => TARGETS.includes(b) && l.indexOf(b) === i);
    const projects = Object.fromEntries(Object.entries(s?.projects ?? {}).map(([k, r]: [string, any]): [string, Rule] => [k, { mode: isMode(r?.mode) ? r.mode : r?.mode === 'inherit' ? 'inherit' : 'ask', services: targets(r?.services) }]));
    return { mode: isMode(s?.mode) ? s.mode : 'ask', order: [...order, ...TARGETS.filter((b) => !order.includes(b))], auto: targets(s?.auto).filter((b) => services[b].use), services, projects,
      waits: (Array.isArray(s?.waits) ? s.waits : []).filter((w: any) => Number.isInteger(w) || (Number.isInteger(w?.id) && Number.isInteger(w?.revision))), pin: typeof s?.pin?.salt === 'string' && typeof s.pin.hash === 'string' ? s.pin : null };
  }
  private save(d: Data): void { writeAtomic(this.file(), JSON.stringify(d)); }

  // ── 승인 암호

  /** 처음 정할 때 도는 작업이 있으면 그 작업이 정하는 것일 수 있어 받지 않는다. */
  setPin(old: unknown, next: unknown, busy: boolean): void {
    if (this.read().pin) this.verify(old);
    else if (busy) throw new HttpError(409, '도는 작업이 없을 때만 승인 암호를 처음 정할 수 있습니다. 작업이 끝난 뒤 다시 하세요');
    if (typeof next !== 'string' || [...next].length < 6 || next.length > 200) throw new HttpError(400, '승인 암호는 6자 이상입니다');
    const salt = randomBytes(16).toString('hex');
    this.save({ ...this.read(), pin: { salt, hash: scryptSync(next, salt, 32).toString('hex') } });
    log('대체 AI 승인 암호를 정했습니다');
  }
  hasPin(): boolean { return !!this.read().pin; }
  verify(given: unknown): void {
    const pin = this.read().pin;
    if (!pin) throw new HttpError(409, '먼저 설정 > 대체 AI 서비스에서 승인 암호를 정하세요');
    if (Date.now() < this.locked) throw new HttpError(429, '승인 암호가 여러 번 틀려 잠시 막았습니다. 10분 뒤 다시 하세요');
    if (typeof given !== 'string' || !given) throw new HttpError(403, '승인 암호를 입력하세요');
    const want = Buffer.from(pin.hash, 'hex'), got = scryptSync(given, pin.salt, 32);
    if (want.length === got.length && timingSafeEqual(want, got)) { this.tries = 0; return; }
    if (++this.tries >= TRIES) { this.tries = 0; this.locked = Date.now() + LOCK; }
    throw new HttpError(403, '승인 암호가 맞지 않습니다');
  }

  // ── 정책

  private rule(d: Data, pid: string): { mode: Mode; own: Rule; allowed: (b: BackendId) => By | null } {
    const own = d.projects[pid] ?? INHERIT, mode = own.mode === 'inherit' ? d.mode : own.mode;
    return { mode, own, allowed: (b) => (!d.services[b].use ? null : (mode === 'once' || mode === 'auto') && own.services.includes(b) ? 'project' : mode === 'auto' && own.mode === 'inherit' && d.auto.includes(b) ? 'global' : null) };
  }
  view(): object {
    const d = this.read();
    return { mode: d.mode, order: d.order, pin: !!d.pin, services: Object.fromEntries(ALL.map((b) => [b, { ...d.services[b], auto: d.auto.includes(b), target: TARGETS.includes(b) }])) };
  }
  projectView(pid: string): object {
    const d = this.read(), r = this.rule(d, pid);
    return { mode: r.own.mode, services: r.own.services, effective: r.mode, allowed: d.order.filter((b) => r.allowed(b)), candidates: d.order.filter((b) => d.services[b].use), global: { mode: d.mode, auto: d.order.filter((b) => d.auto.includes(b)) }, pin: !!d.pin };
  }

  /** 준 값만 바꾼다. 허락하는 범위가 넓어지거나, 허락한 서비스의 모델이 바뀔 때만 암호를 묻는다. */
  async set(c: any): Promise<object> {
    const plan = (old: Data): Data => {
      const next: Data = structuredClone(old);
      if (c.mode !== undefined) { if (!isMode(c.mode)) throw new HttpError(400, '정책은 never, ask, once, auto 중 하나입니다'); next.mode = c.mode; }
      if (c.order !== undefined) {
        if (!Array.isArray(c.order) || c.order.length !== TARGETS.length || !TARGETS.every((b) => c.order.includes(b))) throw new HttpError(400, '우선순위에는 모든 대체 서비스가 한 번씩 있어야 합니다');
        next.order = c.order;
      }
      for (const [k, v] of Object.entries(c.services ?? {}) as [BackendId, any][]) {
        if (!ALL.includes(k)) throw new HttpError(400, `지원하지 않는 백엔드: ${k}`);
        const s = next.services[k], target = TARGETS.includes(k);
        for (const x of ['use', 'auto']) if (v[x] !== undefined && (typeof v[x] !== 'boolean' || (v[x] && !target))) throw new HttpError(400, `${k}은(는) 대체 서비스로 쓸 수 없습니다`);
        if (v.use !== undefined) s.use = v.use;
        if (v.auto !== undefined) next.auto = targets(v.auto ? [...next.auto, k] : next.auto.filter((b) => b !== k));
        if (v.model !== undefined) s.model = word(v.model);
        if (v.effort !== undefined) { s.effort = word(v.effort); if (s.effort && !EFFORTS[k].includes(s.effort)) throw new HttpError(400, `${k}의 생각 깊이는 ${EFFORTS[k].join(', ')} 중 하나입니다`); }
      }
      next.auto = next.auto.filter((b) => next.services[b].use);
      return next;
    };
    const before = this.read(), draft = plan(before);
    await Promise.all(ALL.map(async (b) => {
      const model = draft.services[b].model;
      if (!model || model === before.services[b].model) return;
      const names = Object.values(await this.models(b)).filter((l) => l.length);
      if (!names.length) throw new HttpError(503, `${b}의 모델 목록을 어느 기기에서도 읽지 못해 저장하지 않았습니다`);
      if (!names.some((l) => supported(b, model, l))) throw new HttpError(400, `연결된 기기의 ${b}에 없는 모델입니다: ${model}`);
    }));
    // 목록을 읽는 사이에 다른 변경이 있었을 수 있어 지금 값에 다시 얹는다.
    const old = this.read(), next = plan(old), granted = (b: BackendId): boolean => next.auto.includes(b) || Object.values(next.projects).some((r) => r.services.includes(b));
    if (MODES.indexOf(next.mode) > MODES.indexOf(old.mode) || TARGETS.some((b) => (next.services[b].use && !old.services[b].use) || (next.auto.includes(b) && !old.auto.includes(b))
      || (granted(b) && (next.services[b].model !== old.services[b].model || next.services[b].effort !== old.services[b].effort)))) this.verify(c.pin);
    this.save(next);
    this.rev++;
    return this.view();
  }
  setProject(pid: string, c: any): object {
    const d = this.read(), old = this.rule(d, pid), own: Rule = { ...old.own };
    if (c.mode !== undefined) { if (c.mode !== 'inherit' && !isMode(c.mode)) throw new HttpError(400, '정책은 inherit, never, ask, once, auto 중 하나입니다'); own.mode = c.mode; }
    if (c.services !== undefined) {
      if (!Array.isArray(c.services) || c.services.some((b: any) => !TARGETS.includes(b))) throw new HttpError(400, `대체 서비스는 ${TARGETS.join(', ')}입니다`);
      own.services = targets(c.services);
    }
    d.projects[pid] = own;
    const now = this.rule(d, pid);
    if (MODES.indexOf(now.mode) > MODES.indexOf(old.mode) || TARGETS.some((b) => (now.allowed(b) && !old.allowed(b)) || (own.services.includes(b) && !old.own.services.includes(b)))) this.verify(c.pin);
    this.save(d);
    this.rev++;
    return this.projectView(pid);
  }
  /** 지운 프로젝트의 허락을 남기지 않는다. */
  forget(pid: string): void {
    const d = this.read(), waits = d.waits.filter((w) => this.store.task(waitId(w)));
    if (!d.projects[pid] && waits.length === d.waits.length) return;
    delete d.projects[pid];
    this.save({ ...d, waits });
  }

  // ── 모델

  private async list(deviceId: string, backend: BackendId): Promise<string[]> {
    const key = `${deviceId} ${backend}`, old = this.lists.get(key);
    if (old?.job) return old.job;
    if (old && Date.now() - old.at < (old.names.length ? 10 : 1) * MIN) return old.names;
    const late = new Promise<null>((r) => { setTimeout(r, 20_000, null).unref(); });
    const job = Promise.race([this.devices.call(deviceId, 'models.list', { backend }), late]).catch(() => null).then((v) => {
      const names = Array.isArray(v) ? v.map(String) : [];
      this.lists.set(key, { at: Date.now(), names });
      return names;
    });
    this.lists.set(key, { at: 0, names: [], job });
    return job;
  }
  /** 켜져 있고 이 서비스가 설치된 기기마다 고를 수 있는 모델 */
  async models(backend: BackendId): Promise<Record<string, string[]>> {
    const on = this.devices.list().filter((d) => d.online && d.backends.find((b) => b.id === backend)?.ready);
    return Object.fromEntries(await Promise.all(on.map(async (d): Promise<[string, string[]]> => [d.id, await this.list(d.id, backend)])));
  }

  /** 프로젝트가 정한 모델이 먼저이고, 없을 때만 전역 기본값을 쓴다. */
  brain(p: Project, backend: BackendId, d = this.read()): Brain & { preset: boolean } {
    const own = backend === p.work_backend, s = d.services[backend], model = own ? p.work_model : null;
    return { backend, model: model ?? s.model, effort: (own ? p.work_effort : null) ?? (model ? null : s.effort), preset: !model && !!s.model };
  }
  origin(taskId: number): Origin | null {
    const row = this.store.one<{ body: string }>(`SELECT body FROM task_log WHERE task_id=? AND kind='origin' ORDER BY id LIMIT 1`, taskId);
    return row?.body ? JSON.parse(row.body) : null;
  }
  requested(taskId: number): Brain | null {
    const change = this.store.taskConfig(taskId);
    return change ? JSON.parse(change.body).to as Brain : this.origin(taskId);
  }
  switches(taskId: number): Switch[] { return this.store.all<{ body: string }>(`SELECT body FROM task_log WHERE task_id=? AND kind='switch' ORDER BY id`, taskId).map((r) => JSON.parse(r.body)); }

  /** 전역 기본 모델이 실행할 기기에도 있는지 본다. 없으면 CLI의 기본 모델로 시작한다. false면 목록을 읽는 중이다. */
  vet(t: Task): boolean {
    if (t.native_id || !t.model || this.store.taskConfig(t.id) || this.store.taskSkill(t.id) !== undefined) return true;
    const o = this.origin(t.id);
    if (!o?.preset || o.backend !== t.backend || o.model !== t.model) return true;
    const l = this.lists.get(`${t.device_id} ${t.backend}`);
    if (!l || l.job || Date.now() - l.at >= (l.names.length ? 10 : 1) * MIN) { if (!l?.job) void this.list(t.device_id, t.backend).then(() => this.onReady(t.project_id)); return false; }
    if (!l.names.length || supported(t.backend, t.model, l.names)) return true;
    this.store.update('tasks', { id: t.id }, { model: null, effort: null });
    this.log(t.id, 'note', `전역 기본 모델 ${t.model}을(를) 이 기기에서 쓸 수 없어 CLI의 기본 모델로 시작합니다.`);
    return true;
  }

  // ── 후보

  /** 앞서 실행한 적이 있다. 다른 서비스는 그 세션을 이어 갈 수 없다. */
  private resumed(t: Task): boolean { return !!t.native_id || !!this.store.one('SELECT 1 FROM runs WHERE task_id=? LIMIT 1', t.id); }
  /** 사람이 서비스를 짚은 작업. 원래 요청을 모르는 옛 작업도 그렇게 본다. */
  private pinned(t: Task): boolean { return !!this.store.taskConfig(t.id) || (this.origin(t.id)?.explicit ?? true) || this.switches(t.id).at(-1)?.by === 'task'; }
  private waiting(d: Data, id: number): boolean {
    const revision = this.store.taskConfig(id)?.id ?? 0;
    return d.waits.some((w) => waitId(w) === id && (typeof w === 'number' ? 0 : w.revision) === revision);
  }

  private option(t: Task, backend: BackendId, d: Data): Option {
    const to = this.brain(this.store.project(t.project_id)!, backend, d), device = this.devices.get(t.device_id), names = this.lists.get(`${t.device_id} ${backend}`)?.names ?? [];
    const { preset: _, ...brain } = to, no = (why: string): Option => ({ ...brain, ok: false, why, windows: [], read: null });
    if (!device?.online || !device.backends.find((b) => b.id === backend)?.ready) return no(backend === 'openrouter' ? '이 기기에 API 키가 없습니다' : '이 기기에 설치되어 있지 않습니다');
    if (backend === 'claude' && device.claudeFolderPermissions !== true && device.folders.find((f) => f.id === t.folder_id)?.access === 'full' && !device.self) return no('이 기기의 AOZ를 업데이트해야 합니다');
    if (!to.model && (backend === 'agy' || backend === 'openrouter')) return no('설정에서 기본 모델을 정해야 합니다');
    if (!names.length) return no('이 기기의 모델 목록을 확인하지 못했습니다');
    if (to.model && !supported(backend, to.model, names)) return no(`모델 ${to.model}을(를) 이 기기에서 쓸 수 없습니다`);
    return { ...brain, ...this.quota.room({ ...t, ...brain, native_id: null }) };
  }
  private options(t: Task, d: Data): Option[] { return d.order.filter((b) => b !== t.backend && d.services[b].use).map((b) => this.option(t, b, d)); }
  private async look(t: Task, d: Data, force = false): Promise<void> {
    const ready = this.devices.get(t.device_id)?.backends.filter((b) => b.ready).map((b) => b.id) ?? [];
    await Promise.all(d.order.filter((b) => b !== t.backend && d.services[b].use && ready.includes(b)).flatMap((b) => [this.quota.refresh(t.device_id, b, force), this.list(t.device_id, b)]));
  }

  /** 기다리게 된 작업. 후보를 확인해 두고, 미리 허락한 곳이 있으면 돌려준다. 기다릴 까닭이 바뀔 때만 다시 확인한다. */
  consider(t: Task): (Option & { by: By }) | null {
    if (this.store.taskReadOnly(t.id) || this.store.taskSkill(t.id) !== undefined) return null;
    const h = this.quota.hold(t.id), d = this.read(), rule = this.rule(d, t.project_id);
    if (!h || rule.mode === 'never' || this.waiting(d, t.id)) { this.seen.delete(t.id); return null; }
    const key = `${h.since} ${h.read} ${h.next} ${t.backend} ${this.rev}`, s = this.seen.get(t.id);
    if (s?.key !== key) {
      const mine = { key, busy: true, options: s?.options ?? [], at: s?.at ?? 0 };
      this.seen.set(t.id, mine);
      this.look(t, d).then(() => this.settle(t.id, mine)).catch((e) => log('대체 서비스를 확인하지 못함:', errorText(e)));
      return null;
    }
    if (s.busy || !s.options.some((o) => o.ok && rule.allowed(o.backend)) || this.resumed(t) || this.pinned(t)) return null;
    for (const o of s.options) {
      const by = o.ok && rule.allowed(o.backend);
      if (!by) continue;
      const now = this.option(t, o.backend, d); // 앞서 시작한 작업까지 다시 센다
      if (now.ok) return { ...now, by };
    }
    return null;
  }
  private settle(taskId: number, mine: { busy: boolean; options: Option[]; at: number }): void {
    if (this.seen.get(taskId) !== mine) return;
    const t = this.store.task(taskId);
    if (!t || !this.quota.hold(taskId)) { this.seen.delete(taskId); return; }
    Object.assign(mine, { busy: false, options: this.options(t, this.read()), at: Date.now() });
    this.onChange(t.project_id, taskId);
    this.onReady(t.project_id);
  }

  // ── 전환

  /** 작업을 다른 서비스로 옮긴다. 원래 세션은 넘기지 않는다. 시작은 부른 쪽이 한다. */
  move(t: Task, o: Option, by: By, handoff?: string): void {
    if (this.store.taskReadOnly(t.id)) throw new HttpError(409, READ_ONLY_SWITCH_DENIED);
    if (this.store.taskSkill(t.id) !== undefined) throw new HttpError(409, SKILL_SWITCH_DENIED);
    const h = this.quota.hold(t.id)!, to: Brain = { backend: o.backend, model: o.model, effort: o.effort };
    const row: Switch = { at: Date.now(), from: { backend: t.backend, model: t.model, effort: t.effort }, to, by, kind: h.kind, windows: h.windows, reserve: h.reserve, room: o.windows, read: o.read, handoff: handoff !== undefined };
    this.store.tx(() => {
      this.store.update('tasks', { id: t.id }, { ...to, native_id: null, updated_at: Date.now(), ...(handoff === undefined ? {} : { next_prompt: handoff }) });
      this.log(t.id, 'switch', JSON.stringify(row));
      if (handoff !== undefined) this.log(t.id, 'user', handoff);
    });
    this.quota.clear(t.id);
    this.done(t.id);
  }
  private log(taskId: number, kind: string, body: string): void { this.store.insert('task_log', { task_id: taskId, kind, body, created_at: Date.now() }); }
  /** 시작했거나, 멈췄거나, 옮겼다. */
  done(taskId: number): void {
    this.seen.delete(taskId);
    const d = this.read();
    if (d.waits.some((w) => waitId(w) === taskId)) this.save({ ...d, waits: d.waits.filter((w) => waitId(w) !== taskId) });
  }

  private held(id: number): { t: Task; h: Hold } {
    const t = this.store.task(id), h = t?.status === 'queued' ? this.quota.hold(id) : null;
    if (!t || !h) throw new HttpError(409, '이미 시작했거나, 구독 사용량이 회복되기를 기다리는 작업이 아닙니다');
    return { t, h };
  }
  /** 화면에서 본 것과 같은 것을 허락하는지 가리는 값. 지시나 모델이 바뀌면 달라진다. */
  private token(t: Task, o: Brain, resumed: boolean): string { return digest(String(t.id), String(this.store.taskConfig(t.id)?.id ?? 0), t.title, t.next_prompt ?? '', t.backend, t.model ?? '', t.effort ?? '', o.backend, o.model ?? '', o.effort ?? '', String(resumed)); }

  async approve(id: number, b: any): Promise<void> {
    if (this.store.taskReadOnly(id)) throw new HttpError(409, READ_ONLY_SWITCH_DENIED);
    if (this.store.taskSkill(id) !== undefined) throw new HttpError(409, SKILL_SWITCH_DENIED);
    this.verify(b.pin);
    const { t: before } = this.held(id), scope = b.scope === 'project' ? 'project' : 'task';
    // 원래 서비스도 다시 읽는다. 회복되었으면 바꾸지 않고 저절로 시작한다.
    await Promise.all([this.quota.refresh(before.device_id, before.backend, true), this.look(before, this.read(), true)]);
    // 여기부터 끝까지는 기다리지 않는다. 그사이 시작했거나 바뀌었으면 거절한다.
    const { t } = this.held(id), d = this.read(), rule = this.rule(d, t.project_id), resumed = this.resumed(t);
    if (rule.mode === 'never') throw new HttpError(409, '이 프로젝트에서는 다른 AI로 바꾸지 않게 정해 두었습니다');
    if (!TARGETS.includes(b.to) || b.to === t.backend || !d.services[b.to as BackendId].use) throw new HttpError(400, '대체 후보로 정한 서비스가 아닙니다');
    const o = this.option(t, b.to, d);
    if (b.token !== this.token(t, o, resumed)) throw new HttpError(409, '그사이 지시나 모델이 바뀌었습니다. 내용을 다시 보고 허용하세요');
    if (!o.ok) throw new HttpError(409, `지금은 ${o.backend}(으)로 바꿀 수 없습니다: ${o.why}`);
    if (resumed && (typeof b.handoff !== 'string' || !b.handoff.trim())) throw new HttpError(400, '새 서비스에 넘길 글이 필요합니다');
    if (resumed && bytes(b.handoff) > 200_000) throw new HttpError(413, '넘길 글이 너무 깁니다');
    if (scope === 'project') {
      if (resumed || this.pinned(t)) throw new HttpError(400, '이 작업은 이번만 허용할 수 있습니다');
      // 매번 묻던 프로젝트면 예전에 기억해 둔 허락은 되살리지 않고 이번 것만 남긴다.
      d.projects[t.project_id] = rule.mode === 'ask' ? { mode: 'once', services: [o.backend] } : { mode: rule.own.mode, services: targets([...rule.own.services, o.backend]) };
      this.save(d);
      this.rev++;
    }
    this.move(t, o, scope, resumed ? b.handoff.trim() : undefined);
  }
  /** 바꾸지 않고 회복을 기다린다. 다시 고를 수도 있다. */
  wait(id: number, on: boolean): void {
    const { t } = this.held(id), d = this.read(), revision = this.store.taskConfig(id)?.id ?? 0;
    const waits = d.waits.filter((w) => waitId(w) !== id);
    if (on) waits.push(revision ? { id, revision } : id);
    this.save({ ...d, waits });
    this.seen.delete(id);
    this.onChange(t.project_id, id);
  }
  async check(id: number): Promise<void> {
    if (this.store.taskReadOnly(id)) throw new HttpError(409, READ_ONLY_SWITCH_DENIED);
    const { t } = this.held(id);
    if (this.store.taskSkill(id) !== undefined) throw new HttpError(409, SKILL_SWITCH_DENIED);
    await Promise.all([this.quota.refresh(t.device_id, t.backend, true), this.look(t, this.read(), true)]);
    const s = this.seen.get(id);
    if (s && !s.busy) this.settle(id, s);
  }

  /** 기다리는 작업의 후보. 목록에는 쓸 수 있는 서비스의 이름만 준다. */
  brief(taskId: number): { waiting: boolean; ready: BackendId[] } {
    return { waiting: this.waiting(this.read(), taskId), ready: (this.seen.get(taskId)?.options ?? []).filter((o) => o.ok).map((o) => o.backend) };
  }
  choices(t: Task): object | null {
    if (!this.quota.hold(t.id) || this.store.taskReadOnly(t.id) || this.store.taskSkill(t.id) !== undefined) return null;
    const d = this.read(), rule = this.rule(d, t.project_id), s = this.seen.get(t.id), resumed = this.resumed(t), pinned = this.pinned(t), waiting = this.waiting(d, t.id);
    return { mode: rule.mode, source: rule.own.mode === 'inherit' ? 'global' : 'project', waiting, checking: !waiting && rule.mode !== 'never' && (!s || s.busy), at: s?.at || null, resumed, pinned, pin: !!d.pin,
      options: (s?.options ?? []).map((o) => ({ ...o, allowed: !resumed && !pinned && !!rule.allowed(o.backend), token: this.token(t, o, resumed) })),
      ...(resumed ? { handoff: `이 폴더에서 다른 AI가 먼저 이 작업을 했습니다. 그 대화는 넘기지 않았습니다. 폴더의 지금 상태를 먼저 확인하고, 끝난 일은 되풀이하지 마세요.\n\n${t.next_prompt ?? ''}` } : {}) };
  }
}
