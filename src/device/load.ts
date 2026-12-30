import { cpus, totalmem } from 'node:os';
import { capture } from '../cli/process.ts';

/** cpu: 모든 코어를 합친 사용률(0~100). used, total: 메모리(바이트) */
export interface Load { cpu: number; used: number; total: number }

const STALE = 20_000;
const ticks = (): { idle: number; all: number } => cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 });

/** macOS는 파일 캐시까지 쓰는 것으로 세므로, 활성 상태 보기와 같이 앱, 고정, 압축된 메모리만 더한다. */
export function macUsed(text: string): number | null {
  const page = Number(/page size of (\d+)/.exec(text)?.[1]), n = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? NaN);
  const used = (n('Anonymous pages') + n('Pages wired down') + n('Pages occupied by compressor')) * page;
  return Number.isFinite(used) ? used : null;
}

/** 누가 볼 때만 잰다. CPU는 지난번과의 차이라, 처음이거나 오래 쉬었으면 잠깐 기다렸다가 잰다. */
export class LoadMeter {
  private last = { at: 0, idle: 0, all: 0 };
  private busy: Promise<Load> | null = null;
  get(): Promise<Load> { return (this.busy ??= this.measure().finally(() => { this.busy = null; })); }
  private async measure(): Promise<Load> {
    if (Date.now() - this.last.at > STALE) { this.last = { at: Date.now(), ...ticks() }; await new Promise((r) => setTimeout(r, 300)); }
    const now = ticks(), all = now.all - this.last.all, cpu = all > 0 ? 100 * (1 - (now.idle - this.last.idle) / all) : 0;
    this.last = { at: Date.now(), ...now };
    const total = totalmem(), mac = process.platform === 'darwin' ? await capture('vm_stat', [], { timeout: 3_000 }).then((r) => macUsed(r.out), () => null) : null;
    return { cpu: Math.round(Math.min(100, Math.max(0, cpu))), used: Math.min(total, mac ?? total - process.availableMemory()), total };
  }
}
