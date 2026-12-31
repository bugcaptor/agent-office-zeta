import { EFFORTS } from '../../web/backends.js';
import { READ_ONLY_SWITCH_DENIED } from '../cli/read-only.ts';
import { SKILL_SWITCH_DENIED } from '../cli/skills.ts';
import type { BackendId, WorkModel } from '../cli/types.ts';
import { backendId } from '../device/device.ts';
import { HttpError } from '../util.ts';
import type { Devices, DeviceView } from './devices.ts';
import type { Brain, Fallback } from './fallback.ts';
import type { RunRow, Store, Task } from './store.ts';

const defaultModel = (b: BackendId): boolean => b !== 'agy' && b !== 'openrouter';
const brain = ({ backend, model, effort }: Brain): Brain => ({ backend, model, effort });
const same = (a: Brain, b: Brain): boolean => a.backend === b.backend && a.model === b.model && a.effort === b.effort;
const sendsElsewhere = (from: Brain, to: Brain): boolean => from.backend !== to.backend || (['pi', 'openrouter'].includes(to.backend) && from.model !== to.model);
const changed = () => new HttpError(409, '이미 시작했거나 대기 상태 또는 실행 설정이 바뀌었습니다. 작업을 다시 확인하세요');

/** 같은 기기·CLI의 같은 모델로 같은 세션을 이어야 한다. 다른 모델이나 새 세션으로의 암묵적 인계는 없다. */
function canResume(t: Task, last: RunRow | null): boolean {
  return (t.backend === 'claude' || t.backend === 'codex') && !!t.native_id && !!t.model && !!last &&
    last.status === 'done' && last.native_id === t.native_id && last.device_id === t.device_id && last.backend === t.backend && last.model === t.model;
}

export class TaskExecution {
  private store: Store;
  private devices: Devices;
  private fallback: Fallback;
  constructor(store: Store, devices: Devices, fallback: Fallback) { this.store = store; this.devices = devices; this.fallback = fallback; }

  private last(id: number): RunRow | null { return this.store.one('SELECT * FROM runs WHERE task_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1', id); }
  private revision(id: number): number { return this.store.taskConfig(id)?.id ?? 0; }
  private registered(t: Task, d: DeviceView, b: BackendId): boolean {
    const folder = d.folders.find((f) => f.id === t.folder_id);
    return !!folder && d.backends.some((x) => x.id === b && x.ready) &&
      !(b === 'claude' && !d.self && d.claudeFolderPermissions !== true && folder.access === 'full');
  }
  private checkDevice(t: Task, b: BackendId): void {
    const d = this.devices.get(t.device_id);
    if (!d?.online) throw new HttpError(503, '실행 기기가 오프라인입니다. 연결된 뒤 다시 시도하세요');
    if (!this.registered(t, d, b)) throw new HttpError(400, '이 기기와 폴더에서 사용할 수 없는 CLI/API입니다');
  }
  private queued(id: number) {
    const t = this.store.task(id);
    if (!t || t.status !== 'queued' || !t.next_prompt || this.store.one(`SELECT 1 FROM runs WHERE task_id=? AND status='running'`, id)) throw changed();
    const last = this.last(id), resumed = !!last || !!t.native_id;
    if (resumed && !canResume(t, last)) throw new HttpError(409, '기존 세션과 모델의 호환성을 확인할 수 없어 실행 설정을 바꿀 수 없습니다');
    return { t, last, resumed, revision: this.revision(id) };
  }
  view(t: Task) {
    if (t.status !== 'queued') return null;
    const d = this.devices.get(t.device_id), last = this.last(t.id), resumed = !!last || !!t.native_id;
    const mode = !resumed ? 'first' : canResume(t, last) ? 'effort' : 'locked';
    const backendBound = this.store.taskReadOnly(t.id) || this.store.taskSkill(t.id) !== undefined;
    const backends = d?.backends.filter((b) => ((!backendBound && mode === 'first') || b.id === t.backend) && this.registered(t, d, b.id)).map(({ id, label }) => ({ id, label })) ?? [];
    return { mode, revision: this.revision(t.id), online: !!d?.online, backends, pin: this.fallback.hasPin() };
  }
  private async models(t: Task, backend: BackendId): Promise<WorkModel[]> {
    this.checkDevice(t, backend);
    // 이전 기기는 문자열 목록을 반환한다. 확인할 수 없는 effort는 기본값만 허용한다.
    const raw: unknown = await this.devices.call(t.device_id, 'models.list', { backend, efforts: true }).catch(() => null);
    this.checkDevice(t, backend);
    const list = new Map<string, WorkModel>();
    for (const m of Array.isArray(raw) ? raw : []) {
      const id = typeof m === 'string' ? m : m?.id;
      if (typeof id === 'string' && id) list.set(id, { id, efforts: EFFORTS[backend].filter((e) => Array.isArray(m?.efforts) && m.efforts.includes(e)) });
    }
    if (!list.size) throw new HttpError(503, '실행 기기의 모델 목록을 확인하지 못했습니다');
    // 이미 지정된 Claude 전체 이름만 남겨 둔다. 임의의 미확인 전체 이름은 새로 받지 않는다.
    if (backend === 'claude' && t.backend === backend && t.model && !list.has(t.model)) {
      const family = /^claude-(opus|sonnet|haiku|fable)-/.exec(t.model)?.[1];
      if (family && list.has(family)) list.set(t.model, { id: t.model, efforts: list.get(family)!.efforts });
    }
    return [...list.values()];
  }
  async options(id: number, value?: unknown) {
    const before = this.queued(id), backend = value === undefined ? before.t.backend : backendId(value);
    if (backend !== before.t.backend && this.store.taskReadOnly(id)) throw new HttpError(409, READ_ONLY_SWITCH_DENIED);
    if (backend !== before.t.backend && this.store.taskSkill(id) !== undefined) throw new HttpError(409, SKILL_SWITCH_DENIED);
    if (before.resumed && backend !== before.t.backend) throw new HttpError(409, '이어 하는 작업은 같은 CLI와 모델에서 effort만 바꿀 수 있습니다');
    const models = await this.models(before.t, backend);
    this.unchanged(id, before);
    return { backend, defaultModel: !before.resumed && defaultModel(backend), models: before.resumed ? models.filter((m) => m.id === before.t.model) : models };
  }
  private unchanged(id: number, before: ReturnType<TaskExecution['queued']>) {
    const now = this.queued(id);
    if (now.revision !== before.revision || now.last?.id !== before.last?.id || !same(now.t, before.t) ||
      now.t.native_id !== before.t.native_id || now.t.next_prompt !== before.t.next_prompt || now.t.device_id !== before.t.device_id || now.t.folder_id !== before.t.folder_id) throw changed();
    return now.t;
  }

  async prepare(id: number, args: { backend?: unknown; model?: unknown; effort?: unknown; revision?: unknown; confirmed?: unknown; pin?: unknown }): Promise<() => Task> {
    if (!args || Array.isArray(args) || (args.backend === undefined && args.model === undefined && args.effort === undefined)) throw new HttpError(400, '바꿀 CLI/API, 모델, effort를 지정하세요');
    const before = this.queued(id), from = brain(before.t);
    if (args.revision !== undefined && args.revision !== before.revision) throw changed();
    const opt = (v: unknown, label: string): string | null => {
      if (v !== null && typeof v !== 'string') throw new HttpError(400, `${label} 값이 올바르지 않습니다`);
      return v?.trim() || null;
    };
    const backend = args.backend === undefined ? from.backend : backendId(args.backend);
    if (backend !== from.backend && this.store.taskReadOnly(id)) throw new HttpError(409, READ_ONLY_SWITCH_DENIED);
    if (backend !== from.backend && this.store.taskSkill(id) !== undefined) throw new HttpError(409, SKILL_SWITCH_DENIED);
    const model = args.model === undefined ? backend === from.backend ? from.model : null : opt(args.model, '모델');
    const effort = args.effort === undefined ? backend === from.backend && model === from.model ? from.effort : null : opt(args.effort, 'Effort');
    const to = { backend, model, effort };
    if (before.resumed && (backend !== from.backend || model !== from.model)) throw new HttpError(409, '기존 문맥을 지키기 위해 이어 하는 작업은 같은 CLI와 모델에서 effort만 바꿀 수 있습니다');
    if (same(from, to)) throw new HttpError(400, '실행 설정이 바뀌지 않았습니다');
    if (!model && !defaultModel(backend)) throw new HttpError(400, '이 서비스에는 모델을 지정해야 합니다');
    if (effort && !EFFORTS[backend].includes(effort)) throw new HttpError(400, '이 CLI/API가 지원하지 않는 effort입니다');
    const outside = sendsElsewhere(from, to);
    if (outside && args.confirmed !== true) throw new HttpError(409, '선택한 서비스에 작업 지시와 작업 중 읽는 폴더의 내용이 전달됩니다. 승인 암호와 함께 전달에 동의해야 합니다');
    const models = await this.models(before.t, backend), match = models.find((m) => m.id === model);
    if (model && !match) throw new HttpError(400, '실행 기기에 없는 모델입니다');
    if (effort && !match?.efforts.includes(effort)) throw new HttpError(400, '이 모델에서 지원이 확인되지 않은 effort입니다. 기본값 또는 지원하는 값을 고르세요');
    return () => {
      this.checkDevice(before.t, backend);
      if (outside) this.fallback.verify(args.pin);
      // RPC가 끝난 뒤 SQLite 잠금 안에서 시작/재개 및 동시 수정 여부를 확인한다.
      return this.store.tx(() => {
        const t = this.unchanged(id, before), at = Date.now();
        this.store.update('tasks', { id, status: 'queued' }, { ...to, updated_at: at });
        this.store.insert('task_log', { task_id: id, kind: 'execution', body: JSON.stringify({ from, to, resumed: before.resumed }), created_at: at });
        return { ...t, ...to, updated_at: at };
      });
    };
  }
}
