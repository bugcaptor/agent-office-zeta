import type { OnceView } from './once.ts';
import type { OnceDaemon } from './once-daemon.ts';
import type { UpdateSource } from './enroll.ts';

export interface UpdateView { once: OnceView }
export const gitSha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
/** 실패한 까닭은 그 기기에서만 보인다. */
export const publicUpdate = (view: UpdateView | null | undefined): UpdateView | undefined => (view?.once ? { once: { ...view.once, detail: null } } : undefined);

/** 이 데몬의 업데이트 상태. once는 등록한 데몬에만 있고, source는 기준 저장소의 등록과 확인을 맡는다. */
export class DaemonUpdates {
  once?: OnceDaemon;
  source?: UpdateSource;
  private holding = false;
  get view(): UpdateView | undefined { return this.once && { once: this.once.view }; }
  /** Set while this device refuses new work for a one-shot update or its registration. */
  get refusing(): number | undefined { return this.once?.holding ?? this.source?.holding; }
  /** 요청을 받지 않는다. 시험 중인 데몬은 활성 커밋으로 기록된 뒤에야 받는다. */
  get held(): boolean { return this.once?.held ?? this.holding; }
  set held(value: boolean) { this.holding = value; }
}
