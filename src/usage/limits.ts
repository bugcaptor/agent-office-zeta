import { capture, childEnv, eachLine, kill, launch, which } from '../cli/process.ts';
import type { BackendId, LimitWindow } from '../cli/types.ts';
import { keyLimits } from '../api/openrouter.ts';
import { digest, errorText } from '../util.ts';

export interface Limits { backend: BackendId; windows: LimitWindow[]; note?: string; error?: string; at: number;
  /** 가장 최근에 값을 얻은 때. 실행 중에 CLI가 알려 준 것도 친다. */
  read?: number;
  /** 같은 계정인지 가리는 값. 계정 정보 자체는 기기 밖으로 보내지 않는다. */
  account?: string;
  /** 실제로 청구된 돈(달러). API만 */
  spent?: { day: number; month: number } }

/** codex app-server에 요청 하나를 보낸다. 자격 증명은 codex가 알아서 쓴다. */
export async function codexRpc(method: string, params: unknown = {}, timeout = 15_000): Promise<any> {
  const file = which('codex');
  if (!file) throw new Error('codex를 찾을 수 없습니다');
  const child = launch(file, ['app-server'], undefined, childEnv());
  const send = (o: unknown) => child.stdin!.write(JSON.stringify(o) + '\n');
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('codex app-server 응답 시간 초과')), timeout);
      child.on('error', reject);
      child.on('close', () => { clearTimeout(timer); reject(new Error('codex app-server가 끝났습니다')); });
      child.stdin!.on('error', () => {});
      void eachLine(child.stdout!, (line) => {
        let m: any;
        try { m = JSON.parse(line); } catch { return; }
        if (m.id === 1) { send({ method: 'initialized' }); send({ id: 2, method, params }); }
        if (m.id === 2) { clearTimeout(timer); m.error ? reject(new Error(m.error.message)) : resolve(m.result); }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-office-zeta', title: 'Agent Office Zeta', version: '0' } } });
    });
  } finally { kill(child, true); }
}

const WEEK = 7 * 24 * 60;
const windowName = (mins: number | null): string => (mins === 300 ? '5시간' : mins === WEEK ? '주간' : mins ? `${Math.round(mins / 60)}시간` : '한도');

/** `/usage`의 글: "Current session: 19% used · … · resets Dec 30 at 5:50pm (Asia/Seoul)". 버전에 따라 " at " 대신 쉼표를 쓴다. */
export function parseClaudeUsage(text: string, now = Date.now()): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const m of text.matchAll(/^Current (session|week)(?: \(([^)]+)\))?: (\d+)% used(.*)$/gm)) {
    const name = m[1] === 'session' ? '5시간' : m[2] && m[2] !== 'all models' ? `주간 ${m[2]}` : '주간';
    windows.push({ name, usedPercent: Number(m[3]), resetsAt: parseReset(m[4], now) });
  }
  return windows;
}

function parseReset(text: string, now: number): number | null {
  const m = /resets ([A-Z][a-z]{2}) (\d+)(?:, (\d{4}))?(?: at|,) (\d+)(?::(\d+))?(am|pm) \(([^)]+)\)/.exec(text);
  if (!m) return null;
  const month = 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3;
  const hour = (Number(m[4]) % 12) + (m[6] === 'pm' ? 12 : 0);
  try {
    const wall = Date.UTC(m[3] ? Number(m[3]) : new Date(now).getUTCFullYear(), month, Number(m[2]), hour, Number(m[5] ?? 0));
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: m[7], hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
      .formatToParts(wall).map((p) => [p.type, Number(p.value)]));
    const at = wall - (Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - wall);
    return !m[3] && at < now - 86_400_000 ? at + 365 * 86_400_000 : at;
  } catch { return null; }
}

/** `agy usage`: 탭으로 나뉜 "모델 묶음 / 한도 이름 / 남은 % / 초기화 시각" */
export function parseAgyUsage(text: string): LimitWindow[] {
  return text.split('\n').flatMap((line) => {
    const [group, limit, left, reset] = line.split('\t');
    const percent = /^(\d+(?:\.\d+)?)%$/.exec(left?.trim() ?? '');
    if (!percent) return [];
    const kind = /week/i.test(limit) ? '주간' : /five hour/i.test(limit) ? '5시간' : limit;
    return [{ name: `${kind} ${group.replace(/ models$/i, '')}`, usedPercent: Math.round(100 - Number(percent[1])), resetsAt: reset?.trim() ? Date.parse(reset) || null : null }];
  });
}

/** CLI가 알려 주는 로그인 상태에서 계정을 알아낸다. agy는 알려 주지 않는다. */
async function accountOf(cli: BackendId): Promise<string | undefined> {
  try {
    if (cli === 'claude') {
      const a = JSON.parse((await capture('claude', ['auth', 'status', '--json'])).out);
      return a.email && a.orgId ? digest(cli, a.email, a.orgId) : undefined;
    }
    if (cli === 'codex') {
      const { account: a } = await codexRpc('account/read');
      return a?.email ? digest(cli, a.email, a.planType) : undefined;
    }
  } catch { /* 옛 버전에는 없는 명령이다 */ }
}

async function fetchLimits(cli: BackendId): Promise<Omit<Limits, 'backend' | 'at'>> {
  if (cli === 'claude') {
    const { out } = await capture('claude', ['-p', '/usage', '--output-format', 'json', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence']);
    const text = String(JSON.parse(out).result ?? '');
    const windows = parseClaudeUsage(text);
    return windows.length ? { windows } : { windows, note: text.split('\n')[0] || '한도 정보가 없습니다' };
  }
  if (cli === 'codex') {
    const r = await codexRpc('account/rateLimits/read');
    const all = Object.values(r.rateLimitsByLimitId ?? {}).length ? Object.values(r.rateLimitsByLimitId) : [r.rateLimits];
    const windows = (all as any[]).flatMap((s) => [s?.primary, s?.secondary].filter(Boolean).map((w: any) => ({
      name: windowName(w.windowDurationMins) + (s.limitId && s.limitId !== 'codex' ? ` ${s.limitName ?? s.limitId}` : ''), usedPercent: Math.round(w.usedPercent), resetsAt: w.resetsAt ? w.resetsAt * 1000 : null })));
    return { windows, note: r.rateLimits?.planType ? `요금제 ${r.rateLimits.planType}` : undefined };
  }
  if (cli === 'agy') return { windows: parseAgyUsage((await capture('agy', ['usage'])).out) };
  if (cli === 'openrouter') return keyLimits();
  return { windows: [], note: 'Pi는 자체 구독이 없습니다. 연결한 제공자의 한도를 따릅니다.' };
}

const FRESH_MS = 5 * 60_000;
export class LimitsCache {
  private have = new Map<BackendId, Limits>();
  private busy = new Map<BackendId, Promise<Limits>>();

  /** 실행 중에 CLI가 알려 준 값. 같은 이름의 창만 갈아 끼운다. */
  observe(cli: BackendId, windows: LimitWindow[]): void {
    const old = this.have.get(cli);
    const names = new Set(windows.map((w) => w.name));
    this.have.set(cli, { backend: cli, note: old?.note, account: old?.account, windows: [...windows, ...(old?.windows ?? []).filter((w) => !names.has(w.name))], at: old?.at ?? 0, read: Date.now() });
  }

  get(cli: BackendId, force = false): Promise<Limits> {
    const old = this.have.get(cli);
    if (old && !force && Date.now() - old.at < FRESH_MS) return Promise.resolve(old);
    let job = this.busy.get(cli);
    if (!job) {
      job = Promise.all([fetchLimits(cli), accountOf(cli)]).then(([r, account]) => ({ backend: cli, ...(account && { account }), ...r, at: Date.now(), read: Date.now() }), (e) => ({ backend: cli, account: old?.account, windows: old?.windows ?? [], error: errorText(e), at: Date.now(), read: old?.read }))
        .then((r) => { this.have.set(cli, r); this.busy.delete(cli); return r; });
      this.busy.set(cli, job);
    }
    return job;
  }
}
