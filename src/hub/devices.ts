import { randomBytes, randomInt } from 'node:crypto';
import type { WebSocket } from 'ws';
import type { RunEvent, RunSpec } from '../cli/types.ts';
import type { Device, DeviceInfo } from '../device/device.ts';
import { publicHealth } from '../device/health.ts';
import { publicLoad, type Load } from '../device/load.ts';
import { MAX_SCREENSHOT } from '../device/screenshot.ts';
import { publicUpdate } from '../update/daemon.ts';
import { HttpError, imageType, log, sha256 } from '../util.ts';
import type { Store } from './store.ts';

const sanitizeInfo = (info: DeviceInfo): DeviceInfo => ({ ...info, update: publicUpdate(info.update) ?? undefined, health: publicHealth(info.health) });

/** 허브와 기기가 서로 다른 버전일 때 알아볼 수 있게 한다. */
export const PROTOCOL = 1;
const CALL_TIMEOUT = 30_000;
/** 기기 앞의 사람이 권한 창에 답하고(60초) 큰 그림을 줄일 시간까지 */
const SCREEN_TIMEOUT = 90_000;
const SILENT = '기기가 응답하지 않습니다';
const HOLDING = '이 기기는 데몬을 업데이트하려고 새 일을 받지 않습니다. 잠시 뒤 다시 시도하세요';
const STARTS = new Set(['run.start', 'worktree.integrate', 'worktree.discard']);
const PAIR_MS = 10 * 60_000;

/** 화면에서 읽어 다른 기기에 넣는 여덟 자리. 한 번만, 10분 동안, 다섯 번 틀릴 때까지 쓴다. */
export class OneTimeCode {
  private what: string;
  private now: { value: string; until: number; tries: number } | null = null;
  constructor(what: string) { this.what = what; }
  make(): { code: string; until: number } {
    const value = String(randomInt(0, 1e8)).padStart(8, '0'), until = Date.now() + PAIR_MS;
    this.now = { value, until, tries: 0 };
    return { code: value, until };
  }
  use(code: string): void {
    const c = this.now;
    if (!c || Date.now() > c.until) throw new HttpError(403, `${this.what}가 없거나 만료되었습니다`);
    if (code !== c.value) { if (++c.tries >= 5) this.now = null; throw new HttpError(403, `${this.what}가 맞지 않습니다`); }
    this.now = null;
  }
}

interface Remote { ws: WebSocket; /** 이 연결로 지금까지 받은 바이트 */ received: () => number; seen: number; calls: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>; alive: boolean; info?: DeviceInfo }
export interface DeviceView extends DeviceInfo { online: boolean; self: boolean; lastSeen: number }

/** 이 컴퓨터와 페어링한 기기를 같은 모양으로 부른다. */
export class Devices {
  private store: Store;
  readonly local: Device;
  private remotes = new Map<string, Remote>();
  private code = new OneTimeCode('페어링 코드');
  private nextCall = 1;
  private localCalls = 0;
  /** 화면을 찍는 중인 기기 */
  private shooting = new Set<string>();
  inFlight(): boolean { return this.localCalls > 0 || [...this.remotes.values()].some((r) => r.calls.size > 0); }
  onEvent: (deviceId: string, runId: string, seq: number, event: RunEvent) => void = () => {};
  /** 기기가 붙었다. 돌던 실행을 이어 받을 때다. */
  onOnline: (deviceId: string) => void = () => {};
  /** 업데이트를 그만둔 기기가 다시 일을 받는다. */
  onAccept: () => void = () => {};
  onChange: () => void = () => {};

  constructor(store: Store, local: Device) {
    this.store = store;
    this.local = local;
    local.onEvent = (runId, seq, event) => this.onEvent(local.id, runId, seq, event);
    local.onChange = () => this.onChange();
    setInterval(() => this.heartbeat(), 25_000).unref();
  }

  list(): DeviceView[] {
    const remote = this.store.all<{ id: string; info: DeviceInfo; last_seen: number }>('SELECT id,info,last_seen FROM devices ORDER BY id')
      .map((d) => ({ ...sanitizeInfo(d.info), id: d.id, online: this.online(d.id), self: false, lastSeen: d.last_seen }));
    return [{ ...this.local.info(), online: true, self: true, lastSeen: Date.now() }, ...remote];
  }
  get(id: string): DeviceView | null { return this.list().find((d) => d.id === id) ?? null; }
  online(id: string): boolean { return id === this.local.id || !!this.remotes.get(id)?.info; }

  /** 연결된 기기가 업데이트하려고 새 일을 미루는 중인지. 하던 일은 이어진다. */
  holding(id: string): boolean { return this.remotes.get(id)?.info?.holding !== undefined; }
  /** 지금 새 일을 맡길 수 있는지 */
  accepts(id: string): boolean { return this.online(id) && !this.holding(id); }

  /**
   * 기기의 지금 화면. 사람이 연 화면의 요청에서만 부른다. 그림은 답하는 동안 메모리에만 있다.
   * 한 기기에서 한 번에 하나만 찍는다. 기기가 보낸 값은 믿지 않고 크기와 내용을 다시 본다.
   */
  async screenshot(id: string): Promise<{ type: string; data: Buffer }> {
    if (!this.get(id)) throw new HttpError(404, '없는 기기입니다');
    if (this.shooting.has(id)) throw new HttpError(429, '이 기기의 화면을 이미 캡처하고 있습니다. 잠시 뒤 다시 시도하세요');
    this.shooting.add(id);
    try {
      const text: unknown = (await this.call(id, 'screen.capture', {}))?.data;
      if (typeof text !== 'string') throw new HttpError(502, '기기가 보낸 화면이 올바른 그림이 아닙니다');
      if (text.length > Math.ceil(MAX_SCREENSHOT / 3) * 4) throw new HttpError(502, '기기가 보낸 화면이 한도보다 큽니다');
      const data = Buffer.from(text, 'base64'), type = imageType(data);
      if (type !== 'image/png' && type !== 'image/jpeg') throw new HttpError(502, '기기가 보낸 화면이 올바른 그림이 아닙니다');
      return { type, data };
    } finally { this.shooting.delete(id); }
  }

  async call(id: string, method: string, params: unknown): Promise<any> {
    const limit = method === 'screen.capture' ? SCREEN_TIMEOUT : CALL_TIMEOUT;
    if (id === this.local.id) {
      this.localCalls++;
      let timer: NodeJS.Timeout | undefined;
      try {
        const work = this.local.call(method, params);
        // 시안의 조각은 네트워크 폴더처럼 멈출 수 있는 곳에서 읽고, 화면은 OS의 도구를 기다린다. 원격 기기처럼 끊어야 업데이트를 막지 않는다.
        if (method !== 'artifact.read' && method !== 'artifact.write' && method !== 'screen.capture') return await work;
        return await Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => no(new HttpError(504, SILENT)), limit); })]);
      } finally { clearTimeout(timer); this.localCalls--; }
    }
    const remote = this.remotes.get(id);
    if (!remote?.info) throw new HttpError(503, '기기가 연결되어 있지 않습니다');
    if (this.holding(id) && STARTS.has(method)) throw new HttpError(409, HOLDING);
    if ((method === 'workspace.inspect' || (method === 'run.start' && (params as RunSpec)?.workspace !== undefined)) && remote.info.workspaceLeases !== 1)
      throw new HttpError(409, '작업 범위를 확인하려면 실행 기기의 AOZ를 업데이트하세요');
    if (method.startsWith('artifact.') && remote.info.artifacts !== 1) throw new HttpError(409, '시안을 주고받으려면 실행 기기의 AOZ를 업데이트하세요');
    if (method === 'screen.capture' && remote.info.screenshots !== 1) throw new HttpError(409, '현재 화면을 보려면 그 기기의 AOZ를 업데이트하세요');
    // 옛 기기는 모르는 설정을 말없이 버린다.
    if ((method === 'health.cancel' || (method === 'health.set' && (params as { autoInstall?: unknown } | null)?.autoInstall !== undefined)) && remote.info.health?.autoInstall === undefined)
      throw new HttpError(409, 'CLI 버전을 관리하려면 그 기기의 AOZ를 업데이트하세요');
    if (method === 'run.start' && (params as RunSpec)?.worktree !== undefined && remote.info.worktrees !== true)
      throw new HttpError(409, 'Worktree를 사용하려면 실행 기기의 AOZ를 업데이트하세요');
    // 옛 기기는 설정을 무시하고 Claude full을 항상 bypass로 연다.
    if (remote.info.claudeFolderPermissions !== true) {
      if ((method === 'folders.add' || method === 'folders.update') && (params as { claudePermissionMode?: unknown } | null)?.claudePermissionMode !== undefined)
        throw new HttpError(409, 'Claude 권한 모드를 설정하려면 실행 기기의 AOZ를 업데이트하세요');
      if (method === 'run.start') {
        const spec = params as RunSpec;
        if (spec.backend === 'claude' && spec.mode === 'work' && remote.info.folders.some((f) => f.id === spec.folderId && f.access === 'full'))
          throw new HttpError(409, 'Claude full 폴더에서 실행하려면 실행 기기의 AOZ를 업데이트하세요');
      }
    }
    const n = this.nextCall++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { remote.calls.delete(n); reject(new HttpError(504, SILENT)); }, limit);
      const done = <T>(fn: (v: T) => void) => (v: T): void => { clearTimeout(timer); fn(v); };
      remote.calls.set(n, { resolve: done(resolve), reject: done(reject) });
      remote.ws.send(JSON.stringify({ t: 'call', n, method, params }));
    });
  }

  /** 켜져 있는 기기들의 CPU, 메모리, 디스크. 재지 못했거나 이 기능이 없는 옛 버전이면 null. 디스크만 모르면 disks가 없다 */
  async loads(): Promise<Record<string, Load | null>> {
    const late = new Promise<null>((r) => { setTimeout(r, 4_000, null).unref(); });
    return Object.fromEntries(await Promise.all(this.list().filter((d) => d.online).map(async (d) => [d.id, await Promise.race([this.call(d.id, 'load.get', {}).then(publicLoad).catch(() => null), late])])));
  }

  replay(id: string, runId: string, seq: number): void {
    if (id === this.local.id) this.local.replay(runId, seq);
    else this.remotes.get(id)?.ws.send(JSON.stringify({ t: 'replay', runId, seq }));
  }

  // ── 페어링
  newCode(): { code: string; until: number } { return this.code.make(); }

  pair(code: string, info: DeviceInfo): { token: string } {
    if (!info?.id || info.id === this.local.id) throw new HttpError(400, '자기 자신과는 페어링할 수 없습니다');
    this.code.use(code);
    const token = randomBytes(32).toString('base64url');
    this.store.insert('devices', { id: info.id, token_hash: sha256(token), info: sanitizeInfo(info), last_seen: Date.now() }, 'INSERT OR REPLACE');
    this.onChange();
    return { token };
  }

  authorize(id: string, token: string): boolean {
    const row = this.store.one<{ token_hash: string }>('SELECT token_hash FROM devices WHERE id=?', id);
    return !!row && row.token_hash === sha256(token);
  }

  remove(id: string): void {
    const remote = this.remotes.get(id);
    this.store.run('DELETE FROM devices WHERE id=?', id);
    this.remotes.delete(id);
    remote?.ws.close(4001, 'unpaired');
    this.onChange();
  }

  /** 토큰을 확인한 뒤에만 부른다. */
  attach(id: string, ws: WebSocket, received: () => number = () => 0): void {
    this.remotes.get(id)?.ws.close(4000, 'replaced');
    const remote: Remote = { ws, received, seen: 0, calls: new Map(), alive: true };
    this.remotes.set(id, remote);
    ws.on('pong', () => { remote.alive = true; });
    ws.on('error', (e) => log(`기기 ${id} 연결 오류:`, e.message));
    ws.on('close', () => {
      for (const c of remote.calls.values()) c.reject(new HttpError(503, '기기 연결이 끊겼습니다'));
      if (this.remotes.get(id) !== remote) return;
      this.remotes.delete(id);
      if (this.local.updates?.held) return;
      this.store.update('devices', { id }, { last_seen: Date.now() });
      this.onChange();
    });
    ws.on('message', (data) => {
      let m: any;
      try { m = JSON.parse(String(data)); } catch { return; }
      if (this.remotes.get(id) !== remote || this.local.updates?.held) return;
      if (m.t === 'info') {
        const first = !remote.info, held = this.holding(id);
        remote.info = { ...sanitizeInfo(m.info), id };
        this.store.update('devices', { id }, { info: remote.info, last_seen: Date.now() });
        this.onChange();
        // 이 답보다 먼저 보낸 일은 기기에 먼저 닿는다. 기기는 답을 받고 나서야 멈출 수 있는지 본다.
        if (remote.info.holding !== undefined) ws.send(JSON.stringify({ t: 'held', holding: remote.info.holding }));
        if (first) this.onOnline(id); else if (held && !this.holding(id)) this.onAccept();
      }
      else if (m.t === 'event') this.onEvent(id, m.runId, m.seq, m.event);
      else if (m.t === 'result') {
        const c = remote.calls.get(m.n);
        remote.calls.delete(m.n);
        if (m.error) c?.reject(new HttpError(m.status ?? 500, m.error)); else c?.resolve(m.value);
      }
    });
  }

  private heartbeat(): void {
    for (const r of this.remotes.values()) {
      // 느린 회선에서는 큰 답(화면, 그림) 하나가 다 올 때까지 pong이 그 뒤에서 기다린다. 받는 중이면 살아 있는 것이다.
      const now = r.received();
      if (now > r.seen) r.alive = true;
      r.seen = now;
      if (!r.alive) { r.ws.terminate(); continue; }
      r.alive = false;
      r.ws.ping();
    }
  }
}
