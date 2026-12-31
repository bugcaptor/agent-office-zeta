import { HttpError, VERSION } from '../util.ts';
import type { Release } from './release.ts';
import type { OnceView } from './once.ts';
import type { OnceDaemon } from './once-daemon.ts';
import type { UpdateSource } from './enroll.ts';

export type Phase = 'unsupported' | 'unchecked' | 'no-release' | 'current' | 'available' | 'waiting' | 'preparing' | 'restarting' | 'updated' | 'rolled-back' | 'error';
export type GitMode = 'manual' | 'notify' | 'idle';
export type GitPhase = Phase | 'checking' | 'approval';
export interface GitTip { sha: string; version: string }
export interface GitSettings { source: string; branch: string; mode: GitMode; intervalMinutes: number }
export interface GitUpdateView {
  source: string | null; remote: string | null; branch: string | null; tracking: string | null;
  mode: GitMode; intervalMinutes: number; currentSha: string | null; latest: GitTip | null;
  checkedAt: number | null; phase: GitPhase; detail: string | null; scheduled: GitTip | null; approvalRequired: boolean;
  lastResult: UpdateView['lastResult'];
}
export interface UpdateView {
  managed: boolean; current: string; latest: Release | null; policy: 'manual' | 'idle'; phase: Phase; checkedAt: number | null;
  git?: GitUpdateView;
  once?: OnceView;
  detail: string | null; scheduled: Release | null;
  lastResult?: { phase: 'updated' | 'rolled-back' | 'error'; detail: string } | null;
}
export type UpdateRequest = { action: 'check' } | { action: 'apply'; version: string; sha256: string; code: string } |
  { action: 'policy'; policy: 'manual' | 'idle'; code: string } | { action: 'cancel'; code: string };
export type GitRequest = ({ action: 'git-config'; code: string } & GitSettings) | { action: 'git-check' } |
  { action: 'git-apply'; sha: string; code: string } | { action: 'git-cancel'; code: string };
export const gitSha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
export const gitMode = (s: unknown): s is GitMode => s === 'manual' || s === 'notify' || s === 'idle';
export const gitInterval = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 1440;
export function isGitRequest(given: unknown): given is GitRequest {
  const v = given as Record<string, unknown> | null;
  if (!v) return false;
  const keys = Object.keys(v).sort().join(' ');
  if (v.action === 'git-check') return keys === 'action';
  if (typeof v.code !== 'string' || !/^[\w-]{22}$/.test(v.code)) return false;
  return (v.action === 'git-cancel' && keys === 'action code') || (v.action === 'git-apply' && keys === 'action code sha' && gitSha(v.sha)) ||
    (v.action === 'git-config' && keys === 'action branch code intervalMinutes mode source' && typeof v.source === 'string' && v.source.length > 0 &&
      v.source.length <= 2048 && typeof v.branch === 'string' && v.branch.length <= 256 && gitMode(v.mode) && gitInterval(v.intervalMinutes));
}
/** Connection metadata and diagnostics stay on the administering device. */
export function publicUpdate(view: UpdateView | null | undefined): UpdateView | null | undefined {
  if (view?.once) return { ...view, once: { ...view.once, detail: null } };
  if (!view?.git) return view;
  return { ...view, git: { ...view.git, source: null, remote: null, branch: null, tracking: null, detail: null, lastResult: null } };
}
export const MANAGED_MARKER = '.aoz-managed-v1';
export const supervised = (): boolean => typeof process.send === 'function' && process.env.AOZ_UPDATE_CHILD === '1';
const unsupported = (): UpdateView => ({ managed: false, current: VERSION, latest: null, policy: 'manual', phase: 'unsupported', checkedAt: null, scheduled: null,
  detail: '기존 체크아웃·수동 실행·로그인 서비스는 관리형 설치가 아닙니다. 자동으로 변경하지 않습니다.' });

export class DaemonUpdates {
  readonly managed = supervised();
  view = unsupported();
  once?: OnceDaemon;
  source?: UpdateSource;
  get currentView(): UpdateView { return this.once ? { ...this.view, phase: 'current', detail: null, once: this.once.view } : this.view; }
  /** Set while this device refuses new work for a one-shot update or its registration. */
  get refusing(): number | undefined { return this.once?.holding ?? this.source?.holding; }
  // Trial children do not admit work before the active version has been committed.
  private holding = this.managed;
  get held(): boolean { return this.once?.held ?? this.holding; }
  set held(value: boolean) { this.holding = value; }
  healthReady = false;
  private activating = false;
  private closed = false;
  private seq = 0;
  private calls = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>();
  onChange = (): void => {};

  constructor(hooks: { blocker: () => string | null; pause: () => void; close: () => void; activate: () => Promise<void> }) {
    if (!this.managed) return;
    this.view = { ...unsupported(), managed: true, phase: 'unchecked', detail: null };
    process.on('message', (value: any) => {
      if (value?.t === 'view') { this.view = { ...value.view, current: VERSION }; this.onChange(); }
      if (value?.t === 'response') {
        const call = this.calls.get(value.n);
        if (value.error) call?.fail(new HttpError(value.status ?? 409, value.error)); else call?.done(this.view);
      }
      if (value?.t === 'activate' && this.held && !this.activating && !this.closed) {
        this.activating = true;
        void hooks.activate().then(() => { if (!this.closed) this.held = false; }, (e) => { console.error(e); hooks.close(); });
      }
      if (value?.t === 'idle') this.send({ t: 'idle', n: value.n, blocker: this.held ? '관리형 데몬이 시작 또는 재시작 중입니다.' : hooks.blocker() });
      if (value?.t === 'drain') {
        const blocker = this.held ? '관리형 데몬이 시작 또는 재시작 중입니다.' : hooks.blocker();
        if (!blocker) { this.held = true; hooks.pause(); } // same turn as the last busy check
        this.send({ t: 'drain', n: value.n, blocker }, () => { if (!blocker) hooks.close(); });
      }
      if (value?.t === 'stop') { this.closed = true; this.held = true; hooks.close(); }
    });
    process.on('disconnect', () => { this.closed = true; this.held = true; hooks.close(); });
  }

  private send(value: unknown, done?: () => void): void {
    if (process.connected) process.send?.(value as object, () => done?.());
    else done?.();
  }
  ready(): void { if (this.managed) { this.healthReady = true; this.send({ t: 'ready', version: VERSION, sha: process.env.AOZ_UPDATE_GIT_SHA }); } }

  async request(given: unknown): Promise<UpdateView> {
    if (!this.managed) throw new HttpError(409, this.view.detail!);
    if (this.held || !process.connected) throw new HttpError(503, '관리형 데몬이 시작 또는 재시작 중입니다');
    const v = given as Record<string, unknown> | null;
    const keys = (expected: string): boolean => !!v && Object.keys(v).sort().join(' ') === expected;
    const code = typeof v?.code === 'string' && /^[\w-]{22}$/.test(v.code);
    if (!isGitRequest(v) && !(v?.action === 'check' && keys('action')) && !(v?.action === 'apply' && keys('action code sha256 version') && code &&
      typeof v.version === 'string' && v.version.length <= 64 && typeof v.sha256 === 'string' && /^[a-f0-9]{64}$/.test(v.sha256)) &&
      !(v?.action === 'policy' && keys('action code policy') && code && (v.policy === 'manual' || v.policy === 'idle')) &&
      !(v?.action === 'cancel' && keys('action code') && code)) throw new HttpError(400, '업데이트 동작 또는 일회용 승인 코드 형식이 맞지 않습니다');
    if (this.calls.size >= 8) throw new HttpError(429, '업데이트 응답을 기다리는 중입니다');
    const n = ++this.seq;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => fail(new HttpError(504, '관리 프로그램이 응답하지 않습니다')), 10_000);
      const finish = (): void => { clearTimeout(timer); this.calls.delete(n); };
      const fail = (e: Error): void => { finish(); no(e); };
      this.calls.set(n, { done: (value) => { finish(); ok(value); }, fail });
      this.send({ t: 'request', n, request: v });
    });
  }
}
