import { FakeDevice, home } from './helpers.ts';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { mock, type TestContext } from 'node:test';
import type { BackendId, LimitWindow } from '../src/cli/types.ts';
import { saveConfig } from '../src/config.ts';
import { Control } from '../src/hub/control.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store, type RunRow, type Task } from '../src/hub/store.ts';

export const MIN = 60_000, HOUR = 60 * MIN, START = Date.UTC(2026, 11, 30, 3);
export const file = join(home, 'quota.json');

/** 한도를 시험이 정하는 가짜 기기. 실제 CLI처럼 5분 동안 읽은 값을 다시 쓴다. */
export class LimitDevice extends FakeDevice {
  windows: Partial<Record<BackendId, LimitWindow[]>> = {};
  account: Partial<Record<BackendId, string>> = { claude: 'acc', codex: 'acc' };
  /** 기기가 알려 주는 모델. 없으면 읽지 못한 것이다. */
  models: Partial<Record<BackendId, string[]>> = {};
  modelEfforts: Partial<Record<BackendId, Record<string, string[]>>> = {};
  missing: BackendId[] = [];
  asked: { backend: BackendId; force: boolean }[] = [];
  /** 실제로 CLI에 물어본 횟수 */
  fetched = 0;
  broken = false;
  silent = false;
  private cache = new Map<BackendId, any>();
  readonly extraFolders: { id: string; name: string; path: string; access: 'work' }[] = [];
  info(): any { const info = super.info(); return { ...info, folders: [...info.folders, ...this.extraFolders], backends: ['claude', 'codex', 'pi', 'agy', 'openrouter'].map((id) => ({ id, label: id, kind: 'cli', ready: !this.missing.includes(id as BackendId), detail: '1' })) }; }
  async call(method: string, p: any): Promise<any> {
    if (method === 'models.list') {
      const b = p.backend as BackendId, names = this.models[b];
      return p.efforts && this.modelEfforts[b] ? names?.map((id) => ({ id, efforts: this.modelEfforts[b]?.[id] ?? [] })) : names ?? null;
    }
    if (method !== 'limits.get') return super.call(method, p);
    this.asked.push(p);
    if (this.silent) return new Promise(() => {});
    const old = this.cache.get(p.backend), now = Date.now();
    if (!old || p.force || now - old.at >= 5 * MIN) {
      this.fetched++;
      this.cache.set(p.backend, this.broken ? { backend: p.backend, windows: old?.windows ?? [], error: '읽지 못함', at: now, read: old?.read, account: old?.account }
        : { backend: p.backend, windows: structuredClone(this.windows[p.backend as BackendId] ?? []), account: this.account[p.backend as BackendId], at: now, read: now });
    }
    return { ...this.cache.get(p.backend), now };
  }
  /** 기기의 데몬을 다시 켠 것처럼 읽은 값을 잊는다. */
  forget(): void { this.cache.clear(); }
}

// Keep concurrency tests about subscription limits, not legacy folder permission flags.
export function testFolder(store: Store, dev: LimitDevice, pid: string, label: string): string {
  const folder = { id: `fixture-${label}`, name: label, path: `/fixture-${label}`, access: 'work' as const };
  dev.extraFolders.push(folder);
  store.insert('project_folders', { project_id: pid, device_id: dev.id, folder_id: folder.id, label });
  return label;
}

export const win = (name: string, usedPercent: number, resetsAt: number | null = START + 2 * HOUR): LimitWindow => ({ name, usedPercent, resetsAt });
export const settle = async (): Promise<void> => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

export function setup(t: TestContext, o: { keep?: boolean; store?: Store; dev?: LimitDevice } = {}) {
  if (!o.keep) { rmSync(file, { force: true }); rmSync(join(home, 'fallback.json'), { force: true }); saveConfig({ quota: { hold: true, reserve: 5 }, setup: true }); mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: START }); t.after(() => mock.timers.reset()); }
  const store = o.store ?? new Store(':memory:'), dev = o.dev ?? new LimitDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  const control = new Control({ store, device: dev as any, devices, engine, link: { status: () => ({ url: null }) } as any }, { urls: () => [], access: async () => ({}), lan: () => ({}), setTailnet: async () => ({}) });
  const project = (id: string, work_backend: BackendId = 'codex') => {
    store.insert('projects', { id, name: id, device_id: dev.id, backend: 'pi', work_backend, created_at: 1 });
    for (const [label, folder_id] of [['repo', 'f1'], ['docs', 'f2']]) store.insert('project_folders', { project_id: id, device_id: dev.id, folder_id, label });
    return id;
  };
  const start = async (pid: string, a: object = {}) => { const id = engine.startTask(pid, { folder: 'docs', instructions: '일', ...a }); await settle(); return id; };
  const task = (id: number): Task => store.task(id)!, hold = (id: number) => control.hold(task(id));
  /** 시계를 옮기고 데몬의 20초 주기를 한 번 돌린다. */
  const pass = async (ms: number) => { mock.timers.setTime(Date.now() + ms); (engine as any).wake(); await settle(); };
  const runs = (id: number) => store.all<RunRow>('SELECT * FROM runs WHERE task_id=? ORDER BY rowid', id);
  const finish = async (id: number, session = `s${id}`) => { const r = runs(id).at(-1)!; dev.send(r.id, { t: 'session', id: session }); dev.end(r.id, '끝'); await settle(); };
  const work = () => dev.specs.filter((s) => s.mode === 'work').length;
  return { store, dev, devices, engine, control, project, start, task, hold, pass, runs, finish, work, folder: (pid: string, label: string, device = dev) => testFolder(store, device, pid, label) };
}
