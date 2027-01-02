import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { capture, which } from '../cli/process.ts';
import { CLI_IDS, type BackendId, type CliId } from '../cli/types.ts';
import { isVersion } from '../cli/updates/version.ts';
import { codexRpc } from '../usage/limits.ts';
import { clip, dataDir, errorText, HttpError, log, writeAtomic } from '../util.ts';

/** problem: 화면과 총괄에게 보일 문구. CLI의 출력이나 계정 정보는 넣지 않는다. blocked: 실행해도 실패할 것이 확인됐다. */
export interface CliHealth { at: number; problem?: string; since?: number; blocked?: true; update?: 'required' | 'available-here' }
/** method: 설치한 방법. manual: 사람이 직접 업데이트해야 한다. unknown: 최신 버전을 모른다. 작업을 막는 까닭이 되지 않는다. */
export interface VersionInfo { current: string; latest?: string; method: string; status: 'current' | 'available' | 'manual' | 'unknown'; detail?: string }
/** 설치 방법별 조회와 업데이트. 오류와 detail은 화면에 그대로 보이므로 CLI의 출력이나 계정 정보를 넣지 않는다. */
export interface CliUpdater { inspect(cli: CliId): Promise<VersionInfo>; apply(cli: CliId, expected: VersionInfo): Promise<VersionInfo> }
/** pending: 그 도구를 쓰는 실행이 끝나기를 기다리는 업데이트. 예전 기기는 보내지 않는다. */
export interface CliView extends CliHealth { versionInfo?: VersionInfo; pending?: boolean; updateError?: string }
/** autoUpdate: 더 쓸 수 없게 된 Claude만. autoInstall: 새 버전이 나온 모든 CLI. 없으면 버전 관리를 모르는 예전 기기다. */
export interface HealthView { on: boolean; hours: number; autoUpdate: boolean; autoInstall?: boolean; at: number | null; next: number | null; busy: boolean; updating?: CliId; clis: Partial<Record<CliId, CliView>> }
type Finding = Omit<CliHealth, 'at' | 'since'>;
/** 업데이트를 정한 것. person: 사람, retired: autoUpdate, newer: autoInstall. 설정을 끄면 그 설정이 예약한 것도 거둔다. */
type By = 'person' | 'retired' | 'newer';
type Output = { code: number | null; out: string; err: string };

const MIN = 60_000, HOUR = 60 * MIN;
/** 문제가 있으면 사람이 고친 것을 곧 알 수 있게 더 자주 본다. 로컬 명령뿐이라 사용량이 들지 않는다. */
const RECHECK = 30 * MIN;
/** 끝나지 않는 조회나 업데이트가 그 도구의 새 일을 계속 막지 않게 한다. */
const LOOKUP_LIMIT = 30_000, UPDATE_LIMIT = 15 * MIN;
const MISSING: Finding = { problem: '설치되어 있던 CLI를 찾을 수 없습니다', blocked: true };
const AUTH: Partial<Record<CliId, string[]>> = { codex: ['login', 'status'], claude: ['auth', 'status'] };
const LOGIN: Partial<Record<CliId, string>> = { codex: 'codex login', claude: 'claude auth login' };

/** 새 버전이 있다는 안내가 아니라, 이 버전을 더 쓸 수 없다는 말만 본다. */
const RETIRED = /^(?:error: )?(?:(?:this|your) version of (?:codex(?: cli)?|claude code)(?: \([^)]*\))? is no longer supported|(?:codex(?: cli)?|claude code) version \S+ is no longer supported|(?:an? )?update (?:of|for) (?:codex(?: cli)?|claude code) is required)(?:[.!]|$)/i;
const EXPIRED = /^(?:error: )?(?:your )?(?:session|authentication|(?:(?:access|refresh|oauth|auth) )?token) (?:has |is )?expired(?:[. :,]|$)/i;
const INVALID = /^(?:error: )?(?:(?:invalid|revoked) (?:api key|(?:(?:access|refresh|oauth|auth) )?token)|(?:api key|token) (?:is invalid|was revoked)|invalid_grant)(?:[. :,]|$)/i;

/** 확실한 응답만 문제로 본다. 모르는 형식은 문제로 치지 않는다. */
export function diagnose(cli: CliId, version: Output, auth?: Output): Finding {
  const lines = (o?: Output): string[] => (o ? `${o.out}\n${o.err}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []);
  if ([version, auth].some((o) => o && o.code !== 0 && lines(o).some((l) => RETIRED.test(l)))) return { problem: '이 버전은 더 쓸 수 없어 업데이트해야 합니다', blocked: true, update: 'required' };
  const broken: Finding = version.code === 0 ? {} : { problem: '버전 확인에 실패했습니다. 설치 상태를 확인하세요' };
  if (!auth) return broken;
  const said = lines(auth), login = `이 기기의 터미널에서 ${LOGIN[cli]} 명령으로 로그인하세요`;
  if (said.some((l) => EXPIRED.test(l))) return { problem: `로그인이 만료되었습니다. ${login}`, blocked: true };
  if (said.some((l) => INVALID.test(l))) return { problem: `로그인 정보가 올바르지 않습니다. ${login}`, blocked: true };
  let out = false;
  if (cli === 'codex') out = auth.code === 1 && said.some((l) => /^(?:error: )?not logged in\.?$/i.test(l)) && !said.some((l) => /^logged in using/i.test(l));
  else try { out = auth.code === 1 && JSON.parse(auth.out)?.loggedIn === false; } catch { /* 모르는 형식 */ }
  return out ? { problem: `로그인되어 있지 않습니다. ${login}`, blocked: true } : broken;
}

/** CLI의 로그인을 쓰지 않는 설정인지. 이때 로그인 상태는 실행 여부와 상관이 없다. */
async function ownKey(cli: CliId): Promise<boolean> {
  const set = (names: string[]): boolean => names.some((n) => process.env[n]);
  if (cli === 'claude') return set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']);
  if (set(['CODEX_API_KEY'])) return true;
  const provider = await codexRpc('config/read', { includeLayers: false }).then((c) => c.config?.model_provider, () => undefined);
  return !!provider && provider !== 'openai';
}

/** 설치 방법을 확실히 아는 것은 공식 설치 프로그램으로 받은 claude뿐이다. 나머지는 사람이 설치한 방법으로 업데이트한다. */
function updatable(cli: CliId): boolean {
  if (cli !== 'claude' || process.platform === 'win32') return false;
  try { return realpathSync(which(cli)!).startsWith(join(realpathSync(homedir()), '.local/share/claude/versions') + sep); } catch { return false; }
}

/** 로컬 명령만 부른다. 모델을 부르지 않고, 아무것도 바꾸지 않는다. */
export async function probe(cli: CliId, installed: boolean): Promise<Finding | null> {
  if (!which(cli)) return installed ? MISSING : null;
  const run = async (args: string[]): Promise<Output> => {
    const once = (): Promise<Output> => capture(cli, args, { timeout: 10_000 });
    return once().catch(once); // 한 번의 지연을 장애로 보지 않는다
  };
  try {
    const version = await run(['--version']), args = AUTH[cli], found = diagnose(cli, version, args && await run(args));
    if (found.update && updatable(cli)) return { ...found, update: 'available-here' };
    return found.blocked && !found.update && await ownKey(cli) ? {} : found;
  } catch { return { problem: '점검에 응답하지 않습니다' }; }
}

export interface HealthHost {
  /** 설치된 도구를 다시 찾는다. */
  detect(): Promise<void>;
  /** 이 CLI로 도는 실행이 있는지 */
  using(cli: CliId): boolean;
  /** 마지막으로 찾은 버전. 최신 버전을 조회하지 못했을 때 보인다. */
  version?(cli: CliId): string | null | undefined;
  changed(): void;
}

/** 이 기기의 AI CLI를 데몬이 켜질 때와 정한 간격마다 점검하고, 사람이 시키거나 허락한 업데이트를 한다. */
export class HealthMonitor {
  private readonly host: HealthHost;
  private readonly look: typeof probe;
  private readonly clock: () => number;
  private readonly updater?: CliUpdater;
  private readonly file = join(dataDir(), 'health.json');
  private on = true; private hours = 24; private autoUpdate = false; private autoInstall = false;
  private at: number | null = null;
  private clis: Partial<Record<CliId, CliHealth>> = {};
  private checking?: Promise<void>;
  private updating?: { cli: CliId; done: Promise<void> };
  /** 자동 업데이트를 이미 해 본 문제. 같은 문제로 되풀이하지 않는다. */
  private tried?: number;
  /** 최신 버전을 마지막으로 조회한 때. 문제가 있어 점검을 자주 해도 조회는 정한 간격으로만 한다. */
  private versionsAt: number | null = null;
  private versions: Partial<Record<CliId, VersionInfo>> = {};
  private errors: Partial<Record<CliId, string>> = {};
  /** 먼저 예약한 것부터 하나씩 한다. 데몬을 다시 켜도 남는다. */
  private pending = new Map<CliId, By>();
  /** autoInstall이 이미 맡은 버전. 실패했거나 사람이 취소한 버전을 되풀이하지 않는다. */
  private offered: Partial<Record<CliId, string>> = {};
  /** 제한 시간을 넘기고도 아직 도는 업데이트. 끝날 때까지 다시 시작하지 않는다. */
  private stray = new Set<CliId>();
  private forced = false; private stopped = false;

  constructor(host: HealthHost, look = probe, clock: () => number = Date.now, updater?: CliUpdater) {
    this.host = host; this.look = look; this.clock = clock; this.updater = updater;
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8'));
      this.on = s.on !== false; this.autoUpdate = s.autoUpdate === true; this.autoInstall = s.autoInstall === true; this.at = s.at ?? null; this.clis = s.clis ?? {}; this.tried = s.tried;
      this.versionsAt = s.versionsAt ?? null; this.versions = s.versions ?? {}; this.errors = s.errors ?? {}; this.offered = s.offered ?? {};
      if (hoursOK(s.hours)) this.hours = s.hours;
      for (const [cli, by] of s.pending ?? []) if (CLI_IDS.includes(cli) && ['person', 'retired', 'newer'].includes(by)) this.pending.set(cli, by);
    } catch { /* 처음 */ }
  }
  private save(): void {
    const { on, hours, autoUpdate, autoInstall, at, clis, tried, versionsAt, versions, errors, offered } = this;
    writeAtomic(this.file, JSON.stringify({ on, hours, autoUpdate, autoInstall, at, clis, tried, versionsAt, versions, errors, offered, pending: [...this.pending] }, null, 2));
    this.host.changed();
  }
  /** 기록하지 못해도 업데이트를 마치고 기다리던 실행을 놓아준다. */
  private record(): void { try { this.save(); } catch (e) { log('CLI 점검 기록 실패:', errorText(e)); } }
  private get next(): number | null {
    if (!this.on) return null;
    const every = this.hours * HOUR, check = (this.at ?? 0) + (Object.values(this.clis).some((c) => c.problem) ? Math.min(RECHECK, every) : every);
    return this.updater && this.versionsAt !== null ? Math.min(check, this.versionsAt + every) : check;
  }
  view(): HealthView {
    const clis = Object.fromEntries(Object.entries(this.clis).map(([id, c]) => {
      const cli = id as CliId, versionInfo = this.versions[cli], updateError = this.errors[cli];
      return [cli, { ...c, ...(c.update === 'available-here' && !this.can(cli) && { update: 'required' as const }), ...(versionInfo && { versionInfo }), pending: this.pending.has(cli), ...(updateError && { updateError }) }];
    }));
    return { on: this.on, hours: this.hours, autoUpdate: this.autoUpdate, autoInstall: this.autoInstall, at: this.at, next: this.at === null ? null : this.next, busy: !!this.checking, ...(this.updating && { updating: this.updating.cli }), clis };
  }

  start(): void {
    // 켜지는 동안 밀린 일을 먼저 보낸다. 그 뒤로는 벽시계로 보므로 잠들었다 깨어도 때가 지났으면 바로 점검한다.
    setTimeout(() => { if (this.on) void this.check(false); }, 15_000).unref();
    setInterval(() => this.tick(), MIN).unref();
  }
  /** 데몬이 꺼지는 중이다. 실행이 멈춰도 예약한 업데이트를 시작하지 않는다. */
  stop(): void { this.stopped = true; }
  tick(): void {
    this.pump();
    const next = this.next;
    if (next !== null && this.clock() >= next) void this.check(false);
  }

  /** 이미 점검하는 중이면 그 결과를 함께 기다린다. versions: 때가 되지 않았어도 최신 버전을 조회한다. */
  check(versions = true): Promise<void> {
    if (versions) this.forced = true;
    if (this.checking) return this.checking;
    this.checking = this.run().catch((e) => log('CLI 점검 실패:', errorText(e))).finally(() => { this.checking = undefined; this.save(); });
    this.host.changed();
    return this.checking;
  }
  private async run(): Promise<void> {
    await this.updating?.done;
    await this.host.detect();
    const found = await Promise.all(CLI_IDS.map(async (cli) => [cli, await this.look(cli, !!this.clis[cli])] as const)), at = this.clock();
    this.clis = Object.fromEntries(found.flatMap(([cli, f]) => (f ? [[cli, this.dated(cli, f, at)]] : [])));
    this.at = at;
    for (const cli of CLI_IDS) if (!this.clis[cli]) { delete this.versions[cli]; delete this.errors[cli]; this.pending.delete(cli); }
    if (this.updater && (this.forced || this.versionsAt === null || at >= this.versionsAt + this.hours * HOUR)) {
      this.record(); // 설치와 로그인의 결과는 느린 조회를 기다리지 않는다
      await Promise.all(CLI_IDS.filter((cli) => this.clis[cli]).map((cli) => this.lookup(cli)));
      this.versionsAt = at;
    } else if (this.updater) {
      // 사람이 터미널에서 바꾼 것과 더 쓸 수 없게 된 것은 다음 조회를 기다리지 않는다.
      await Promise.all(CLI_IDS.filter((cli) => { const v = this.versions[cli], now = this.host.version?.(cli); return this.clis[cli] && (this.clis[cli].update || (v && v.status !== 'unknown' && isVersion(now) && now !== v.current)); }).map((cli) => this.lookup(cli)));
    }
    this.forced = false;
    const claude = this.clis.claude;
    // 그사이 사람이 고쳤다. 필수 업데이트만 허락한 것을 새 버전의 설치로 넓히지 않는다.
    if (this.pending.get('claude') === 'retired' && claude?.update !== 'available-here') this.pending.delete('claude');
    if (this.on && this.autoUpdate && claude?.update === 'available-here' && this.can('claude') && claude.since !== this.tried && !this.host.using('claude')) {
      this.tried = claude.since;
      void this.request('claude', 'retired');
    }
    this.installNewer();
  }
  private dated(cli: CliId, f: Finding, at: number): CliHealth {
    const old = this.clis[cli];
    return { ...f, at, ...(f.problem && { since: old?.problem === f.problem ? old.since ?? at : at }) };
  }
  /** 조회하지 못한 것은 문제가 아니라 모르는 것으로 둔다. */
  private async lookup(cli: CliId): Promise<VersionInfo> {
    const old = this.versions[cli];
    let info: VersionInfo | undefined;
    try { info = publicVersion(await within(this.updater!.inspect(cli), LOOKUP_LIMIT)); } catch (e) { log(`${cli} 최신 버전 조회 실패:`, errorText(e)); }
    const seen = this.host.version?.(cli);
    info ??= { current: isVersion(seen) ? seen : old?.current ?? '', method: old?.method ?? 'unknown', status: 'unknown', detail: '최신 버전을 확인하지 못했습니다' };
    this.versions[cli] = info;
    if (info.status === 'current' && !this.clis[cli]?.problem) delete this.errors[cli]; // 사람이 직접 고쳤다
    return info;
  }
  private installNewer(): void {
    if (!this.on || !this.autoInstall) return;
    for (const cli of CLI_IDS) {
      const v = this.versions[cli];
      if (v?.status !== 'available' || this.offered[cli] === (v.latest ?? '') || this.updating?.cli === cli || this.stray.has(cli)) continue;
      this.offered[cli] = v.latest ?? '';
      void this.request(cli, 'newer');
    }
  }

  set(p: { on?: unknown; hours?: unknown; autoUpdate?: unknown; autoInstall?: unknown }): HealthView {
    for (const k of ['on', 'autoUpdate', 'autoInstall'] as const) if (p[k] !== undefined && typeof p[k] !== 'boolean') throw new HttpError(400, `${k}는 true나 false입니다`);
    if (p.hours !== undefined && !hoursOK(p.hours)) throw new HttpError(400, '점검 간격은 1~168시간의 정수입니다');
    const before = this.on && this.autoInstall;
    this.on = (p.on as boolean | undefined) ?? this.on;
    this.autoUpdate = (p.autoUpdate as boolean | undefined) ?? this.autoUpdate;
    this.autoInstall = (p.autoInstall as boolean | undefined) ?? this.autoInstall;
    this.hours = (p.hours as number | undefined) ?? this.hours;
    for (const [cli, by] of this.pending) if ((by === 'retired' && !(this.on && this.autoUpdate)) || (by === 'newer' && !(this.on && this.autoInstall))) this.pending.delete(cli);
    if (!before && this.on && this.autoInstall) { this.offered = {}; this.installNewer(); }
    this.save();
    this.tick();
    return this.view();
  }

  /** 그 도구의 실행이 없으면 바로 업데이트해 끝나기를 기다리고, 있으면 예약만 한다. */
  async update(cli: CliId): Promise<void> {
    if (this.updating?.cli === cli || this.stray.has(cli)) throw new HttpError(409, '이미 업데이트하는 중입니다');
    if (!this.can(cli)) throw new HttpError(409, '이 CLI는 설치한 방법으로 직접 업데이트하세요');
    await this.request(cli, 'person');
  }
  cancel(cli: CliId): HealthView {
    if (this.updating?.cli === cli) throw new HttpError(409, '이미 시작한 업데이트는 취소할 수 없습니다');
    if (this.pending.delete(cli)) this.save();
    return this.view();
  }
  /** 업데이트하는 중인 CLI. 데몬은 그동안 꺼지거나 바뀌지 않는다. */
  get active(): CliId | undefined { return this.updating?.cli; }
  /** 업데이트와 확인이 끝나기를 기다린다. 멈춘 실행은 더 기다리지 않는다. */
  async settled(cli: CliId, signal?: AbortSignal): Promise<void> {
    while (this.updating?.cli === cli && !signal?.aborted) {
      let stop = (): void => {};
      await Promise.race([this.updating.done, new Promise<void>((ok) => { stop = ok; signal?.addEventListener('abort', stop, { once: true }); })]);
      signal?.removeEventListener('abort', stop);
    }
  }
  /** 실행이 끝났다. 다음 실행이 들어오기 전에 예약한 업데이트를 시작한다. */
  freed(): void { this.pump(); }

  private can(cli: CliId): boolean { return (!!this.updater && this.versions[cli]?.status === 'available') || this.retired(cli, this.versions[cli]); }
  /**
   * 버전도 답하지 않는 Claude는 견줄 수 없어도 claude update로 살린다. 최신 채널일 때만이다.
   * 다른 채널이나 정책이 있거나 이미 그 채널의 최신판이면 낮은 버전으로 바뀔 수 있어 사람에게 맡긴다.
   */
  private retired(cli: CliId, v?: VersionInfo): boolean {
    return this.clis[cli]?.update === 'available-here' && updatable(cli) && (!v || (v.status === 'unknown' && !v.current && v.method === 'native:latest'));
  }
  private request(cli: CliId, by: By): Promise<void> | undefined {
    if (by === 'person' || !this.pending.has(cli)) this.pending.set(cli, by);
    delete this.errors[cli];
    this.pump();
    if (this.updating?.cli === cli) return this.updating.done;
    this.record();
  }
  /** 한 번에 하나만 업데이트한다. */
  private pump(): void {
    if (this.updating || this.stopped) return;
    const cli = [...this.pending.keys()].find((c) => !this.host.using(c) && !this.stray.has(c));
    if (!cli) return;
    this.pending.delete(cli);
    delete this.errors[cli];
    const done = this.perform(cli, this.checking).catch((e) => { this.errors[cli] = `업데이트를 확인하지 못했습니다: ${reason(e)}`; log(`${cli} 업데이트 확인 실패:`, errorText(e)); })
      .then(() => { this.updating = undefined; this.record(); this.pump(); });
    this.updating = { cli, done };
    this.record();
  }
  /** checking: 업데이트하기 전에 시작한 점검. 바뀌는 도중의 상태를 읽지 않도록 먼저 끝낸다. */
  private async perform(cli: CliId, checking?: Promise<void>): Promise<void> {
    await checking?.catch(() => {});
    let failure: string | undefined, target: VersionInfo | undefined, applied: VersionInfo | undefined;
    try {
      // 예약한 뒤 시간이 지났을 수 있어 지금의 최신 버전을 다시 본다.
      const now = this.updater && await this.lookup(cli);
      if (now?.status === 'available') {
        target = now;
        applied = publicVersion(await this.limited(cli, this.updater!.apply(cli, now)));
      } else if (this.retired(cli, now)) {
        const { code } = await capture(cli, ['update'], { timeout: 5 * MIN }).catch(() => { throw new HttpError(502, '업데이트 명령이 끝나지 않았거나 실행되지 않았습니다'); });
        if (code !== 0) failure = `업데이트하지 못했습니다 (종료 코드 ${code})`;
      } else if (now?.status === 'manual') failure = now.detail ?? '이 CLI는 설치한 방법으로 직접 업데이트하세요';
      else if (now?.status !== 'current') failure = '최신 버전을 확인하지 못해 업데이트하지 않았습니다';
    } catch (e) { failure = `업데이트하지 못했습니다: ${reason(e)}`; }
    // 실패했어도 무엇이 남았는지 본다.
    await this.host.detect();
    const found = await this.look(cli, false), after = this.updater && await this.lookup(cli);
    this.clis[cli] = this.dated(cli, found ?? MISSING, this.clock());
    // 로그인 문제는 업데이트와 상관없이 점검의 문제로 보인다.
    if (!failure && (!found || found.update || (found.problem && !found.blocked))) failure = `업데이트한 뒤 실행을 확인하지 못했습니다: ${(found ?? MISSING).problem}`;
    if (!failure && target) {
      const current = (after?.status !== 'unknown' && after?.current) || applied?.current || after?.current;
      if (!current) failure = '업데이트한 뒤 버전을 확인하지 못했습니다';
      else if (current !== target.latest && after?.status !== 'current') failure = current === target.current ? `업데이트했지만 버전이 ${current} 그대로입니다` : `업데이트한 뒤의 버전 ${current}이(가) 예상한 ${target.latest ?? '최신 버전'}과 다릅니다`;
    }
    if (failure) { this.errors[cli] = failure; log(`${cli}:`, failure); } else delete this.errors[cli];
  }
  private limited<T>(cli: CliId, work: Promise<T>): Promise<T> {
    let over = false;
    const free = (): void => { if (over) { this.stray.delete(cli); this.pump(); } };
    work.then(free, free);
    return within(work, UPDATE_LIMIT, () => { over = true; this.stray.add(cli); });
  }
}
const hoursOK = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 168;
/** 제한 시간이 지나면 기다리지 않는다. 하던 일을 멈추지는 못한다. */
async function within<T>(work: Promise<T>, ms: number, late?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => { late?.(); no(new HttpError(504, '제한 시간 안에 끝나지 않았습니다')); }, ms); })]); } finally { clearTimeout(timer); }
}
/** 다른 기기와 화면으로 나가는 문구. 첫 줄만 쓰고, 사용자 이름이 든 경로와 주소와 메일에 든 계정을 뺀다. */
const redact = (s: string): string => s.trim().split(/\r?\n/)[0].replaceAll(homedir(), '~').replace(/(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/\s:'"]+/gi, '~')
  .replace(/(\w:\/\/)[^\s/@]+@/g, '$1').replace(/[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}/g, '(계정)');
/** 우리가 쓴 까닭만 보인다. 그 밖의 오류에는 CLI의 출력이 섞일 수 있어 종류만 알린다. 원문은 이 기기의 로그에 남는다. */
function reason(e: unknown): string {
  if (e instanceof HttpError) return clip(redact(e.message), 200) || '알 수 없는 오류';
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z\d_]{1,30}$/.test(code) ? `시스템 오류(${code})` : '알 수 없는 오류';
}

const STATUS: readonly unknown[] = ['current', 'available', 'manual', 'unknown'] satisfies VersionInfo['status'][];
function publicVersion(v: any): VersionInfo | undefined {
  if (!v || typeof v.current !== 'string' || typeof v.method !== 'string' || !STATUS.includes(v.status)) return undefined;
  const text = (s: unknown, max: number): string | undefined => (typeof s === 'string' && s ? clip(s, max) : undefined), latest = text(v.latest, 100), detail = text(typeof v.detail === 'string' ? redact(v.detail) : undefined, 300);
  return { current: clip(v.current, 100), ...(latest && { latest }), method: clip(v.method, 100), status: v.status, ...(detail && { detail }) };
}

/** 연결된 기기가 보낸 값에서 아는 것만 남긴다. 이 기능이 없는 예전 기기는 undefined다. */
export function publicHealth(v: any): HealthView | undefined {
  if (!v || typeof v !== 'object' || !hoursOK(v.hours)) return undefined;
  const time = (n: unknown): number | null => (Number.isFinite(n) ? n as number : null);
  const clis = Object.fromEntries(CLI_IDS.flatMap((cli) => {
    const c = v.clis?.[cli], at = time(c?.at);
    if (at === null) return [];
    const text = (s: unknown): string | undefined => (typeof s === 'string' && s ? clip(s, 300) : undefined), problem = text(c.problem), versionInfo = publicVersion(c.versionInfo), updateError = text(c.updateError);
    return [[cli, { at, ...(problem && { problem, since: time(c.since) ?? at, ...(c.blocked === true && { blocked: true }), ...(['required', 'available-here'].includes(c.update) && { update: c.update }) }),
      ...(versionInfo && { versionInfo }), ...(typeof c.pending === 'boolean' && { pending: c.pending }), ...(updateError && { updateError }) }]];
  }));
  return { on: v.on === true, hours: v.hours, autoUpdate: v.autoUpdate === true, ...(typeof v.autoInstall === 'boolean' && { autoInstall: v.autoInstall }), at: time(v.at), next: time(v.next), busy: v.busy === true, ...(CLI_IDS.includes(v.updating) && { updating: v.updating }), clis };
}

/** 지금 새 일을 맡기지 않을 까닭. 업데이트하는 동안과, 실행해도 실패할 것이 확인되었을 때다. 점검을 꺼 두었거나, 모르거나, 오래된 결과면 막지 않는다. */
export function unwell(device: { health?: HealthView } | null, backend: BackendId): string | undefined {
  if (device?.health?.updating === backend) return '업데이트하는 중입니다. 끝나면 이어서 시작합니다';
  const h = device?.health, c = h?.on ? h.clis?.[backend as CliId] : undefined;
  return c?.blocked && Date.now() - c.at < 2 * HOUR ? c.problem : undefined;
}
