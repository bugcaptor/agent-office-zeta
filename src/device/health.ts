import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { capture, which } from '../cli/process.ts';
import { CLI_IDS, type BackendId, type CliId } from '../cli/types.ts';
import { codexRpc } from '../usage/limits.ts';
import { clip, dataDir, errorText, HttpError, log, writeAtomic } from '../util.ts';

/** problem: 화면과 총괄에게 보일 문구. CLI의 출력이나 계정 정보는 넣지 않는다. blocked: 실행해도 실패할 것이 확인됐다. */
export interface CliHealth { at: number; problem?: string; since?: number; blocked?: true; update?: 'required' | 'available-here' }
export interface HealthView { on: boolean; hours: number; autoUpdate: boolean; at: number | null; next: number | null; busy: boolean; updating?: CliId; clis: Partial<Record<CliId, CliHealth>> }
type Finding = Omit<CliHealth, 'at' | 'since'>;
type Output = { code: number | null; out: string; err: string };

const MIN = 60_000, HOUR = 60 * MIN;
/** 문제가 있으면 사람이 고친 것을 곧 알 수 있게 더 자주 본다. 로컬 명령뿐이라 사용량이 들지 않는다. */
const RECHECK = 30 * MIN;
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
  if (!which(cli)) return installed ? { problem: '설치되어 있던 CLI를 찾을 수 없습니다', blocked: true } : null;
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
  changed(): void;
}

/** 이 기기의 AI CLI를 데몬이 켜질 때와 정한 간격마다 점검한다. */
export class HealthMonitor {
  private readonly host: HealthHost;
  private readonly look: typeof probe;
  private readonly clock: () => number;
  private readonly file = join(dataDir(), 'health.json');
  private on = true; private hours = 24; private autoUpdate = false;
  private at: number | null = null;
  private clis: HealthView['clis'] = {};
  private checking?: Promise<void>;
  private updating?: { cli: CliId; done: Promise<void> };
  /** 자동 업데이트를 이미 해 본 문제. 같은 문제로 되풀이하지 않는다. */
  private tried?: number;

  constructor(host: HealthHost, look = probe, clock: () => number = Date.now) {
    this.host = host; this.look = look; this.clock = clock;
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8'));
      this.on = s.on !== false; this.autoUpdate = s.autoUpdate === true; this.at = s.at ?? null; this.clis = s.clis ?? {}; this.tried = s.tried;
      if (hoursOK(s.hours)) this.hours = s.hours;
    } catch { /* 처음 */ }
  }
  private save(): void {
    const { on, hours, autoUpdate, at, clis, tried } = this;
    writeAtomic(this.file, JSON.stringify({ on, hours, autoUpdate, at, clis, tried }, null, 2));
    this.host.changed();
  }
  private get next(): number | null {
    if (!this.on) return null;
    return (this.at ?? 0) + (Object.values(this.clis).some((c) => c.problem) ? Math.min(RECHECK, this.hours * HOUR) : this.hours * HOUR);
  }
  view(): HealthView {
    return { on: this.on, hours: this.hours, autoUpdate: this.autoUpdate, at: this.at, next: this.at === null ? null : this.next, busy: !!this.checking, ...(this.updating && { updating: this.updating.cli }), clis: this.clis };
  }

  start(): void {
    // 켜지는 동안 밀린 일을 먼저 보낸다. 그 뒤로는 벽시계로 보므로 잠들었다 깨어도 때가 지났으면 바로 점검한다.
    setTimeout(() => { if (this.on) void this.check(); }, 15_000).unref();
    setInterval(() => this.tick(), MIN).unref();
  }
  tick(): void { const next = this.next; if (next !== null && this.clock() >= next) void this.check(); }

  /** 이미 점검하는 중이면 그 결과를 함께 기다린다. */
  check(): Promise<void> {
    if (this.checking) return this.checking;
    this.checking = this.run().catch((e) => log('CLI 점검 실패:', errorText(e))).finally(() => { this.checking = undefined; this.save(); });
    this.host.changed();
    return this.checking;
  }
  private async run(): Promise<void> {
    await this.updating?.done;
    await this.host.detect();
    const found = await Promise.all(CLI_IDS.map(async (cli) => [cli, await this.look(cli, !!this.clis[cli])] as const)), at = this.clock();
    this.clis = Object.fromEntries(found.flatMap(([cli, f]) => (f ? [[cli, { ...f, at, ...(f.problem && { since: this.clis[cli]?.problem === f.problem ? this.clis[cli]!.since ?? at : at }) }]] : [])));
    this.at = at;
    const claude = this.clis.claude;
    if (this.on && this.autoUpdate && claude?.update === 'available-here' && claude.since !== this.tried && !this.host.using('claude')) {
      this.tried = claude.since;
      void this.update('claude').catch(() => {});
    }
  }

  set(p: { on?: unknown; hours?: unknown; autoUpdate?: unknown }): HealthView {
    for (const k of ['on', 'autoUpdate'] as const) if (p[k] !== undefined && typeof p[k] !== 'boolean') throw new HttpError(400, `${k}는 true나 false입니다`);
    if (p.hours !== undefined && !hoursOK(p.hours)) throw new HttpError(400, '점검 간격은 1~168시간의 정수입니다');
    this.on = (p.on as boolean | undefined) ?? this.on;
    this.autoUpdate = (p.autoUpdate as boolean | undefined) ?? this.autoUpdate;
    this.hours = (p.hours as number | undefined) ?? this.hours;
    this.save();
    this.tick();
    return this.view();
  }

  /** 도는 실행이 없을 때만 업데이트하고, 끝나면 다시 점검한다. 그동안 시작한 실행은 settled에서 기다린다. */
  async update(cli: CliId): Promise<void> {
    if (this.clis[cli]?.update !== 'available-here' || !updatable(cli)) throw new HttpError(409, '이 CLI는 설치한 방법으로 직접 업데이트하세요');
    if (this.updating) throw new HttpError(409, '이미 업데이트하는 중입니다');
    if (this.host.using(cli)) throw new HttpError(409, '이 CLI로 도는 일이 끝난 뒤에 업데이트하세요');
    const done = capture(cli, ['update'], { timeout: 5 * MIN }).then(({ code }) => { if (code !== 0) log(`${cli} 업데이트 실패 (종료 코드 ${code})`); }, (e) => log(`${cli} 업데이트 실패:`, errorText(e)))
      .finally(() => { this.updating = undefined; });
    this.updating = { cli, done };
    this.host.changed();
    await done;
    await this.checking; // 업데이트하기 전에 시작한 점검
    await this.check();
  }
  async settled(cli: CliId): Promise<void> { if (this.updating?.cli === cli) await this.updating.done; }
}
const hoursOK = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 168;

/** 연결된 기기가 보낸 값에서 아는 것만 남긴다. 이 기능이 없는 예전 기기는 undefined다. */
export function publicHealth(v: any): HealthView | undefined {
  if (!v || typeof v !== 'object' || !hoursOK(v.hours)) return undefined;
  const time = (n: unknown): number | null => (Number.isFinite(n) ? n as number : null);
  const clis = Object.fromEntries(CLI_IDS.flatMap((cli) => {
    const c = v.clis?.[cli], at = time(c?.at);
    if (at === null) return [];
    const problem = typeof c.problem === 'string' && c.problem ? clip(c.problem, 300) : undefined;
    return [[cli, { at, ...(problem && { problem, since: time(c.since) ?? at, ...(c.blocked === true && { blocked: true }), ...(['required', 'available-here'].includes(c.update) && { update: c.update }) }) }]];
  }));
  return { on: v.on === true, hours: v.hours, autoUpdate: v.autoUpdate === true, at: time(v.at), next: time(v.next), busy: v.busy === true, ...(CLI_IDS.includes(v.updating) && { updating: v.updating }), clis };
}

/** 실행해도 실패할 것이 확인된 까닭. 점검을 꺼 두었거나, 모르거나, 오래된 결과면 막지 않는다. */
export function unwell(device: { health?: HealthView } | null, backend: BackendId): string | undefined {
  const h = device?.health, c = h?.on ? h.clis?.[backend as CliId] : undefined;
  return c?.blocked && Date.now() - c.at < 2 * HOUR ? c.problem : undefined;
}
