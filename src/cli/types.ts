import type { Workspace } from './workspace.ts';

export const CLI_IDS = ['claude', 'codex', 'pi', 'agy'] as const;
export interface WorkModel { id: string; efforts: string[] }

export const API_IDS = ['openrouter'] as const;
export type CliId = (typeof CLI_IDS)[number];
export type ApiId = (typeof API_IDS)[number];
export type BackendId = CliId | ApiId;
export const isApi = (b: BackendId): b is ApiId => (API_IDS as readonly string[]).includes(b);
export type Access = 'read' | 'work' | 'full';
export const isAccess = (v: unknown): v is Access => v === 'read' || v === 'work' || v === 'full';
/** 읽기 권한을 도구 목록이나 샌드박스로 막는 백엔드인지. agy의 plan 모드는 지시문일 뿐이고 그 샌드박스도 작업 폴더에는 쓰게 둔다. */
export const enforcesRead = (b: BackendId): boolean => b !== 'agy';
/** 저장된 값이 없거나 이 버전이 모르면 읽기보다 넓게 허용하지 않는다. */
export const effectiveAccess = (v: unknown): Access => isAccess(v) ? v : 'read';
export type ClaudeFullPermissionMode = 'auto' | 'bypassPermissions';
export const isClaudeFullPermissionMode = (v: unknown): v is ClaudeFullPermissionMode => v === 'auto' || v === 'bypassPermissions';
export type ClaudePermissionMode = ClaudeFullPermissionMode | 'dontAsk';
export interface PermissionDenial { tool: string; category?: string; source?: string; reason?: string; refusedBy?: string }

export interface WorktreeSpec {
  /** Opaque task identity, allocated and persisted by the hub. */
  key: string;
  /** Canonical Git common-directory identity from device inspection. */
  repo: string;
  /** Expected repository-relative files or directory prefixes. Empty: the scope is unknown. */
  paths: string[];
}

export interface WorktreeResult {
  key: string;
  repo: string;
  /** A successful worker with no committed changes is empty, not integrated or complete. */
  status: 'running' | 'ready' | 'dirty' | 'empty' | 'conflict' | 'error' | 'interrupted' | 'integrated';
  branch?: string;
  baseBranch?: string;
  /** At most one owned checkout exists for a task. */
  path?: string;
  base?: string;
  head?: string;
  changedPaths?: string[];
  /** Device-owned verification directory left intact because its contents are not known to the daemon. */
  retainedScratch?: string;
  reason?: string;
  /** 체크아웃을 열지 못해 작업자를 시작하지 않았다. transient: 손대지 않아도 풀릴 수 있다. 이 값을 모르는 기기는 path 없는 error만 보낸다. */
  unopened?: 'transient' | 'permanent';
}

export interface RunSpec {
  runId: string;
  backend: BackendId;
  model?: string;
  effort?: string;
  /** chat: 총괄의 대화. work: 폴더에서 일하는 작업. 둘은 같은 환경에서 돈다. image: 빈 폴더에서 그림 한 장. */
  mode: 'chat' | 'work' | 'image';
  /** 등록된 폴더의 id. chat은 없으면 projectId의 빈 디렉터리에서 돈다. */
  folderId?: string;
  worktree?: WorktreeSpec;
  /** 허브가 읽기로 보고 배정했다. 그사이 폴더의 권한이 올라가도 읽기로만 돈다. */
  readOnly?: true;
  /** Device-inspected original checkout; checked again before launch. */
  workspace?: Workspace;
  /** chat에서만 쓴다. 폴더가 없을 때 CLI가 돌 디렉터리의 이름. */
  projectId?: string;
  /** 받은 시안을 두는 자리의 이름. API 실행이 그 사본을 읽는다. */
  delivery?: { pid: string; owner: string };
  /** 이어 갈 세션. 없으면 새로 연다. */
  session?: string;
  system?: string;
  prompt: string;
}

export interface Tokens {
  /** 캐시에서 읽지도 쓰지도 않은 입력 */
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
}

export interface LimitWindow { name: string; usedPercent: number; resetsAt: number | null }

export type RunFailure = 'transient' | 'permission' | 'interrupted' | 'subscription';

export interface DefaultCheckout { path: string; branch?: string; detached?: true }

export type RunEvent =
  | { t: 'checkout'; checkout: DefaultCheckout }
  | { t: 'session'; id: string; model?: string; permissionMode?: string; cliVersion?: string; cliCwd?: string }
  /** CLI/제공자가 보고한 모델 ID. 실행 옵션으로 넘긴 이름과는 다를 수 있다. */
  | { t: 'model'; model: string }
  | { t: 'permission'; folderAccess: Access; requestedPermissionMode: ClaudePermissionMode; executable: string; launcher: 'cmd' | 'direct'; launchCwd: string }
  | { t: 'text'; delta: string }
  | { t: 'tool'; name: string; detail: string }
  | { t: 'limits'; windows: LimitWindow[] }
  /** 보고 시각을 붙인 개별 API 응답. tokens=null이면 응답의 사용량을 얻지 못했다. 실행 합계와는 별개다. */
  | { t: 'usage-part'; at: number; tokens: Tokens | null; model?: string; costUsd?: number }
  | {
      t: 'usage';
      /** 기기가 실행 합계를 받은 시각. 재전송해도 바뀌지 않는다. */
      at?: number;
      tokens: Tokens;
      /** 세션 누적값이면 허브가 직전 값과의 차이를 쓴다. */
      cumulative: boolean;
      costUsd?: number;
      costCumulative?: boolean;
      /** 마지막 API 요청의 문맥 크기 */
      context?: number;
      /** 모델의 문맥 한도 */
      window?: number;
      model?: string;
      ttl?: '5m' | '1h';
    }
  /** base64로 담은 그림 파일 */
  | { t: 'image'; data: string }
  | { t: 'worktree'; worktree: WorktreeResult }
  | { t: 'end'; ok: boolean; text: string; terminalText?: true; error?: string; failure?: RunFailure; blocked?: boolean; permissionDenials?: PermissionDenial[] };

export const noTokens = (): Tokens => ({ input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 });
export const hasTokenCounts = (usage: Record<string, unknown> | undefined, ...keys: string[]): boolean => keys.some((key) => Number.isFinite(usage?.[key]));

export interface Launch { args: string[]; stdin: string; env?: Record<string, string>; permissionMode?: ClaudePermissionMode }

/** 한 번의 실행에서 나온 stdout 줄을 이벤트로 바꾼다. */
export interface Parser {
  line(json: any): RunEvent[];
  /** 프로세스가 끝난 뒤 한 번. 끝 이벤트를 만들 결과. */
  result(): { text: string; error?: string; done: boolean; failure?: RunFailure; permissionDenials?: PermissionDenial[] };
}

export interface Adapter {
  id: CliId;
  label: string;
  launch(spec: RunSpec, ctx: { access: Access; claudePermissionMode?: ClaudeFullPermissionMode; newSession: string; version?: string | null }): Launch;
  parser(spec: RunSpec, newSession: string, access: Access): Parser;
}
