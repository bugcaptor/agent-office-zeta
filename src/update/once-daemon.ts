import { HttpError, log, VERSION } from '../util.ts';
import { onceState, onceView, recoverOnce, scheduleOnce, watchUpdater, type OnceBoot, type OnceView } from './once.ts';

interface Hooks {
  blocker(): string | null;
  suspend(): void;
  resume(): void;
  close(id?: string): void;
  activate(): void;
  changed(): void;
}

/** Daemon side of the one-shot journal. Only assignment is suspended during the
 * drain; the last idle check and the HTTP/device admission gate share a turn. */
export class OnceDaemon {
  held = true;
  ready = false;
  draining = false;
  /** Set while new work is refused, and different each time, so a hub's answer to an earlier hold does not count. */
  holding: number | undefined;
  private trial: string | null;
  private timer: NodeJS.Timeout | undefined;
  private scheduling = false;
  private owner: { id: string; stop: () => void } | undefined;
  private current: OnceView;

  private readonly boot: OnceBoot;
  private readonly hooks: Hooks;
  constructor(boot: OnceBoot, hooks: Hooks) {
    this.boot = boot;
    this.hooks = hooks;
    this.trial = boot.trial;
    this.current = onceView(onceState(boot.root));
    if (this.trial) this.watch();
    boot.attach();
  }
  get view(): OnceView {
    if (this.timer) return this.current;
    try { return onceView(onceState(this.boot.root)); }
    catch { return { ...this.current, phase: 'error', detail: '로컬 일회성 상태를 읽지 못했습니다.' }; }
  }
  health(): object { return { pid: process.pid, version: VERSION, sha: this.boot.release.tip.sha, trial: this.trial, ready: this.ready, held: this.held }; }
  startupReady(): void { this.ready = true; this.observe(); }
  stop(): void { this.unwatch(); this.held = true; this.ready = false; }
  private watch(): void { this.timer ??= setInterval(() => this.observe(), 150); }
  private unwatch(): void { clearInterval(this.timer); this.timer = undefined; this.owner?.stop(); this.owner = undefined; }
  /** An updater that was killed leaves a trial that nobody will judge, or a daemon that refuses new work for good. */
  private guardOwner(id: string): void {
    if (this.owner?.id === id) return;
    this.owner?.stop();
    const { root, config } = this.boot;
    this.owner = { id, stop: watchUpdater(root, config, id, () => {
      log('업데이트 프로세스가 도중에 끝나 이전 상태로 되돌립니다');
      // A trial has the data open. It leaves, and the next start restores the backup before running anything.
      if (this.trial) { this.stop(); this.hooks.close(); }
      else recoverOnce(root, id).catch((e) => { log('중단된 업데이트를 정리하지 못했습니다:', e); if (this.owner?.id === id) this.owner = undefined; });
    }) };
  }

  async schedule(sha?: unknown): Promise<OnceView> {
    if (!this.ready || this.held || this.draining || this.scheduling) throw new HttpError(409, '데몬이 시작 중이거나 일회성 업데이트가 이미 진행 중입니다');
    this.scheduling = true;
    // Suspend in the requesting turn, not after a network round-trip or after
    // the requesting chat finishes. Resume on rejection unless an attempt owns it.
    this.suspend();
    this.watch();
    try { return await scheduleOnce(this.boot, sha); }
    finally { this.scheduling = false; this.observe(); }
  }

  private suspend(): void {
    if (!this.draining) { this.draining = true; this.holding = Date.now(); this.hooks.suspend(); this.hooks.changed(); }
  }
  private observe(): void {
    try {
      const s = onceState(this.boot.root), a = s.attempt, phase = this.current.phase;
      this.current = onceView(s);
      if (this.current.phase !== phase && !this.held) this.hooks.changed();
      if (a && (this.trial || a.oldPid === process.pid)) this.guardOwner(a.id);
      if (this.trial && a?.id === this.trial && a.phase === 'trial') return;
      if (this.trial ? a || s.active?.tip.sha !== this.boot.release.tip.sha : s.active?.tip.sha !== this.boot.release.tip.sha) {
        this.stop(); this.hooks.close(); return;
      }
      if (!this.ready) return;
      if (this.held) {
        this.trial = null;
        this.held = false;
        this.hooks.activate();
      }
      if (a?.oldPid === process.pid && (a.phase === 'preparing' || a.phase === 'draining')) {
        this.suspend();
        const blocker = a.phase === 'draining' ? this.hooks.blocker() : null;
        if (blocker) this.current = { ...this.current, detail: blocker };
        if (a.phase === 'draining' && !blocker) {
          this.stop(); this.hooks.close(a.id);
        }
      } else if (!this.scheduling) {
        this.unwatch();
        if (this.draining) { this.draining = false; this.holding = undefined; this.hooks.resume(); this.hooks.changed(); }
      }
    } catch (e) {
      log('일회성 업데이트 상태 확인 실패:', e);
      this.stop(); this.hooks.close();
    }
  }
}