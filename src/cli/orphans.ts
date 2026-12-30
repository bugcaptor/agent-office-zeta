import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, errorText, log, writeAtomic } from '../util.ts';

/**
 * 데몬이 강제로 죽으면 하던 CLI나 CLI가 띄운 명령은 계속 돈다. 도는 동안 프로세스를 적어 두고, 다시 켤 때 남은 것을 멈춘다.
 * pid는 다른 프로그램이 다시 쓸 수 있으므로 우리가 띄운 것이라고 확인된 것만 멈춘다. 확인되지 않으면 건드리지 않는다.
 */
export interface Launched {
  runId: string; pid: number;
  /** 띄우기 직전과 직후의 시각. 이 사이에 시작한 프로세스만 우리 것이다. */
  from: number; to: number;
  /** 도는 동안 본 자손. CLI가 먼저 죽으면 부모로는 더 찾을 수 없다. */
  tree: Seen[];
}
interface Seen { pid: number; born: number }
/** born: 시작한 시각(ms). run: 환경 변수 AOZ_RUN의 값. 운영체제가 보여 주는 프로세스만 안다. */
export interface Proc { pid: number; parent: number; group: number; born: number; run?: string }

const WINDOWS = process.platform === 'win32';
/** 자손을 살피는 간격. 데몬이 죽기 직전 이 시간 안에 시작한 명령은 모르고 지나갈 수 있다. */
const EVERY = 2_000;
const dir = (): string => join(dataDir(), 'children');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const output = (file: string, args: string[], env: Record<string, string> = {}): Promise<string> => new Promise((resolve, reject) => {
  execFile(file, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15_000, windowsHide: true, env: { ...process.env, ...env } }, (e, out) => (e && !out ? reject(e) : resolve(out)));
});

// ── 도는 동안 적기

const running = new Map<string, Launched>();
let unwatch: (() => void) | null = null;

/** 띄운 프로세스를 적어 두고, 끝나면 지운다. before는 띄우기 직전의 시각이다. */
export function track(child: ChildProcess, runId: string, before: number): void {
  if (!child.pid) return;
  const file = join(dir(), `${runId.replace(/[^\w-]/g, '_')}-${child.pid}.json`), row: Launched = { runId, pid: child.pid, from: before, to: Date.now(), tree: [] };
  if (!save(file, row)) return;
  running.set(file, row);
  unwatch ??= watch(sweep);
  child.once('exit', () => {
    running.delete(file);
    rmSync(file, { force: true });
    if (!running.size) { unwatch?.(); unwatch = null; }
  });
}
function save(file: string, row: Launched): boolean {
  try { mkdirSync(dir(), { recursive: true, mode: 0o700 }); writeAtomic(file, JSON.stringify(row)); return true; } catch (e) { log('실행을 적지 못했습니다:', errorText(e)); return false; }
}
function sweep(all: Proc[]): void {
  for (const [file, row] of running) {
    const known = all.filter((p) => p.pid === row.pid || row.tree.some((t) => same(p, t)));
    const tree = [...known, ...descendants(all, known)].filter((p) => p.pid !== row.pid).map(({ pid, born }) => ({ pid, born }));
    if (tree.length === row.tree.length && tree.every((t) => row.tree.some((o) => o.pid === t.pid))) continue;
    row.tree = tree;
    save(file, row);
  }
}
/** Linux의 ps는 켜진 시각에서 셈해 1초쯤 흔들린다. */
const same = (p: Proc, t: Seen, slack = WINDOWS ? 1 : 1_100): boolean => p.pid === t.pid && Math.abs(p.born - t.born) <= slack;

export function descendants(all: Proc[], roots: Proc[]): Proc[] {
  const found: Proc[] = [], seen = new Map(roots.map((p) => [p.pid, p]));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of all) {
      const parent = seen.get(p.parent);
      // 부모보다 먼저 태어났으면 죽은 부모의 번호를 물려받은 남의 프로세스다.
      if (seen.has(p.pid) || !parent || p.born < parent.born) continue;
      seen.set(p.pid, p); found.push(p); grew = true;
    }
  }
  return found;
}

// ── 프로세스 목록

const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
const LIST = `Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate|ForEach-Object{if($_.CreationDate){[Console]::Out.WriteLine("$($_.ProcessId) $($_.ParentProcessId) 0 $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())")}}`;
const powershell = (script: string): string[] => ['-NoProfile', '-NonInteractive', '-Command', script];

export async function processes(): Promise<Proc[]> {
  if (WINDOWS) return parseList(await output(POWERSHELL, powershell(LIST)), Number);
  return parseList(await output('ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], { LC_ALL: 'C', TZ: 'UTC' }), (s) => Date.parse(`${s} UTC`));
}
export function parseList(text: string, time: (s: string) => number): Proc[] {
  return text.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(l)).filter((m) => !!m)
    .map((m) => ({ pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), born: time(m[4]) }));
}

/** 프로세스 목록을 되풀이해 알린다. 돌려준 함수를 부르면 멈춘다. */
function watch(on: (all: Proc[]) => void): () => void {
  if (WINDOWS) {
    // PowerShell은 켜는 데만 1초쯤 걸려, 하나를 켜 두고 되풀이시킨다. 데몬이 죽으면 스스로 끝난다.
    const child = spawn(POWERSHELL, powershell(`while(Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue){${LIST};[Console]::Out.WriteLine('END');Start-Sleep -Milliseconds ${EVERY}}`), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '', stopped = false;
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      const parts = (text + d).split(/^END\r?\n/m);
      text = parts.pop()!;
      if (parts.length && !stopped) on(parseList(parts.at(-1)!, Number));
    });
    child.on('error', (e) => log('프로세스 목록을 읽지 못했습니다:', errorText(e)));
    child.on('exit', () => { if (!stopped) unwatch = null; }); // 다음에 띄울 때 다시 켠다
    return () => { stopped = true; child.kill(); };
  }
  let timer: NodeJS.Timeout, stopped = false, failed = false;
  const again = (ms: number): void => { timer = setTimeout(() => {
    processes().then((all) => { if (!stopped) on(all); }).catch((e) => { if (!failed) log('프로세스 목록을 읽지 못했습니다:', errorText(e)); failed = true; }).finally(() => { if (!stopped) again(EVERY); });
  }, ms); timer.unref(); };
  again(500);
  return () => { stopped = true; clearTimeout(timer); };
}

/** 띄울 때 환경 변수에 넣어 둔 실행 번호. macOS는 시스템 셸과 제목을 바꾼 프로그램의 것을 보여 주지 않는다. */
async function addRuns(all: Proc[]): Promise<Proc[]> {
  if (WINDOWS) return all;
  if (process.platform === 'linux') {
    for (const p of all) try { p.run = /(?:^|\0)AOZ_RUN=([^\0]+)/.exec(readFileSync(`/proc/${p.pid}/environ`, 'utf8'))?.[1]; } catch { /* 남의 것이거나 막 끝났다 */ }
    return all;
  }
  const runs = new Map((await output('ps', ['-axEww', '-o', 'pid=,command=']).catch(() => '')).split('\n').map((l) => [Number(/^\s*(\d+)/.exec(l)?.[1]), /\sAOZ_RUN=(\S+)/.exec(l)?.[1]]));
  for (const p of all) p.run = runs.get(p.pid);
  return all;
}

// ── 다시 켤 때 멈추기

/** 이 실행이 띄운 것으로 확인된 프로세스. CLI가 맨 앞이다. */
export function ours(row: Launched, all: Proc[], windows = WINDOWS): Proc[] {
  // ps는 초 단위로 알려 주므로 앞뒤로 여유를 둔다. Windows는 번호를 곧바로 다시 쓰므로 좁게 본다.
  const slack = windows ? 50 : 2_000;
  const roots = all.filter((p) => p.run === row.runId || row.tree?.some((t) => same(p, t, windows ? 1 : 1_100))
    || (p.pid === row.pid && (windows || p.group === p.pid) && p.born >= row.from - slack && p.born <= row.to + slack));
  const found = [...roots, ...descendants(all, roots)];
  // 작업이 데몬을 다시 켰으면 이 데몬에도 같은 표시가 있다. 나와 나를 띄운 것은 뺀다.
  const me = new Set<number>();
  for (let p = all.find((x) => x.pid === process.pid); p && !me.has(p.pid);) { me.add(p.pid); const up = p.parent; p = all.find((x) => x.pid === up); }
  return found.filter((p) => !me.has(p.pid)).sort((a, b) => Number(b.pid === row.pid) - Number(a.pid === row.pid) || a.born - b.born);
}

/** 신호를 보낼 곳. 그룹을 이끄는 것이 우리 것이면 그룹째로(음수), 아니면 하나씩 보낸다. own: 이 데몬이 속한 그룹. 그룹째로 멈추면 나도 죽는다. */
export function targets(mine: Proc[], own?: number, windows = WINDOWS): number[] {
  const leads = new Set(windows ? [] : mine.filter((p) => p.group === p.pid && p.group !== own).map((p) => p.pid));
  return [...new Set(mine.map((p) => (leads.has(p.group) ? -p.group : p.pid)))];
}

const alive = (target: number): boolean => { try { process.kill(target, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
async function stop(target: number): Promise<void> {
  // Windows에서는 어느 신호든 바로 끝낸다.
  for (const [signal, ms] of [['SIGTERM', 5_000], ['SIGKILL', 2_000]] as const) {
    if (!alive(target)) return;
    try { process.kill(target, signal); } catch { /* 막 끝났다 */ }
    for (const end = Date.now() + ms; alive(target) && Date.now() < end;) await sleep(50);
  }
}

/** 앞선 데몬이 남긴 실행을 멈춘다. 끝난 뒤에 새 작업을 시작해야 같은 폴더를 둘이 고치지 않는다. */
export async function reap(): Promise<void> {
  let files: string[] = [];
  try { files = readdirSync(dir()).filter((f) => f.endsWith('.json')); } catch { return; }
  let rows = files.flatMap((f): { file: string; row: Launched; stopped: number[] }[] => {
    const file = join(dir(), f);
    try { const row = JSON.parse(readFileSync(file, 'utf8')); if (Number.isInteger(row.pid) && row.pid > 1) return [{ file, row, stopped: [] }]; } catch { /* 쓰다 만 것 */ }
    rmSync(file, { force: true });
    return [];
  });
  // 멈추는 사이에 새로 띄운 것이 있을 수 있어 남은 것이 없을 때까지 다시 본다.
  for (let round = 0; rows.length; round++) {
    let all: Proc[];
    try { all = await addRuns(await processes()); } catch (e) { log('프로세스 목록을 읽지 못해 앞선 실행을 확인하지 못했습니다:', errorText(e)); return; }
    const next = await Promise.all(rows.map(async (r) => {
      const mine = ours(r.row, all);
      if (!mine.length) {
        if (r.stopped.length) log(`앞선 데몬이 남긴 실행 ${r.row.runId}을(를) 멈췄습니다 (pid ${r.stopped.join(', ')})`);
        else if (all.some((p) => p.pid === r.row.pid)) log(`pid ${r.row.pid}은(는) 앞선 실행 ${r.row.runId}의 것이 아니어서 그대로 두었습니다`);
        rmSync(r.file, { force: true });
        return [];
      }
      if (round === 3) { log(`앞선 데몬이 남긴 실행 ${r.row.runId}을(를) 멈추지 못했습니다 (pid ${mine.map((p) => p.pid).join(', ')})`); return []; }
      r.row.tree = mine.map(({ pid, born }) => ({ pid, born }));
      r.stopped = [...new Set([...r.stopped, ...mine.map((p) => p.pid)])];
      for (const t of targets(mine, all.find((p) => p.pid === process.pid)?.group)) await stop(t);
      return [r];
    }));
    rows = next.flat();
  }
}
