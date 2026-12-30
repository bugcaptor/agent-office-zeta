import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import type { RunEvent, RunSpec, Tokens } from '../src/cli/types.ts';
import { noTokens } from '../src/cli/types.ts';

/** 테스트 파일마다 데이터 폴더를 따로 쓴다. 다른 모듈보다 먼저 불러야 한다. */
export const home = mkdtempSync(join(tmpdir(), 'aoz-test-'));
process.env.AOZ_HOME = home;
/** 폴더를 지우기 전에 할 일. after는 적은 차례로 돌고 하나가 실패하면 멈추는데, Windows는 프로그램이 쓰는 파일을 지우지 못한다. */
export const cleanup: (() => unknown)[] = [];
after(async () => { for (const f of cleanup) await f(); rmSync(home, { recursive: true, force: true, maxRetries: 10 }); });

export const tokens = (t: Partial<Tokens>): Tokens => ({ ...noTokens(), ...t });
export async function until(ok: () => unknown, what = '조건', ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`시간 초과: ${what}`); await new Promise((r) => setTimeout(r, 5)); }
}

/** 실행을 시험이 직접 끝내는 가짜 기기 */
export class FakeDevice {
  id: string;
  specs: RunSpec[] = [];
  stopped: string[] = [];
  replays: [string, number][] = [];
  access = 'work';
  onEvent: (runId: string, seq: number, e: RunEvent) => void = () => {};
  onChange: () => void = () => {};
  private seq = new Map<string, number>();
  constructor(id = 'dev_a') { this.id = id; }
  info(): any { return { id: this.id, name: this.id, platform: 'linux', version: '0', backends: [], folders: [{ id: 'f1', name: 'repo', path: '/repo', access: this.access }, { id: 'f2', name: 'docs', path: '/docs', access: 'read' }] }; }
  async call(method: string, p: any): Promise<any> {
    if (method === 'run.start') this.specs.push(p);
    if (method === 'run.stop') { this.stopped.push(p.runId); this.end(p.runId, '', '중단됨'); }
    return null;
  }
  active(): string[] { return []; }
  replay(runId: string, seq: number): void { this.replays.push([runId, seq]); }
  send(runId: string, e: RunEvent): void { const n = (this.seq.get(runId) ?? 0) + 1; this.seq.set(runId, n); this.onEvent(runId, n, e); }
  end(runId: string, text: string, error?: string): void { this.send(runId, { t: 'end', ok: !error, text, error }); }
  get last(): RunSpec { return this.specs.at(-1)!; }
  /** 마지막 실행을 성공으로 끝낸다. */
  answer(text: string, u: Partial<Tokens> = { input: 5000, output: 100 }, session?: string): void {
    const s = this.last;
    this.send(s.runId, { t: 'session', id: s.session ?? session ?? `native-${this.specs.length}`, model: s.model });
    this.send(s.runId, { t: 'text', delta: text });
    this.send(s.runId, { t: 'usage', tokens: tokens(u), cumulative: false, model: s.model ?? 'claude-haiku-5-5', ttl: '1h' });
    this.end(s.runId, text);
  }
}
