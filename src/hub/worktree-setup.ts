import type { WorktreeSpec } from '../cli/types.ts';

/**
 * 배정한 뒤 기기가 체크아웃을 열지 못한 작업의 기록. 작업자를 시작하지 않았으므로 작업은 대기열에 남고, 원본에서 대신 실행하지 않는다.
 * 통합의 단계(integrationPhase)와는 따로다. 그것은 일을 마친 커밋을 기다리는 것이고, 이것은 일을 시작하지 못한 것이다.
 */
export interface Setup {
  /** 아직 한 번도 열지 못한 Worktree. 다시 만들 때도 같은 키를 써서 만들다 만 것을 잇고, 새로 더 만들지 않는다. */
  spec?: WorktreeSpec;
  /** 잇따라 실패한 횟수. 재시작해도 이어서 센다. */
  attempts: number;
  /** 다시 시도할 때 */
  next?: number;
  /** 저절로는 다시 시도하지 않는다. 누가 까닭을 풀어야 한다. */
  attention?: true;
  reason?: string;
}
/** 실패한 뒤 다시 시도하기까지. 다 쓰면 멈추고 조치를 기다린다. */
export const BACKOFF = [10_000, 30_000, 120_000, 600_000];
export const LIMIT = BACKOFF.length + 1;

export function failed(before: Setup | undefined, spec: WorktreeSpec | undefined, reason: string, transient: boolean, now = Date.now()): Setup {
  const attempts = (before?.attempts ?? 0) + 1, wait = transient ? BACKOFF[attempts - 1] : undefined;
  return { ...(spec ? { spec } : {}), attempts, reason, ...(wait === undefined ? { attention: true as const } : { next: now + wait }) };
}
/** 횟수를 처음부터 다시 센다. 만들다 만 것을 이을 키는 지킨다. */
export const restarted = (s: Setup | undefined): Setup | undefined => s?.spec && { spec: s.spec, attempts: 0 };

const REMEDY: [RegExp, string][] = [
  [/No space left|ENOSPC|quota|EDQUOT|disk/i, '실행 기기의 디스크 공간을 비우세요'],
  [/Permission denied|EACCES|EPERM|Operation not permitted|Read-only file system|EROFS/i, '실행 기기에서 원본 폴더와 .git에 쓸 수 있는지 권한을 확인하세요'],
  [/manual recovery|already occupies/i, '만들다 만 체크아웃과 작업 브랜치에 필요한 것이 있는지 보고, 없으면 git worktree remove와 git branch -D로 치우세요'],
  [/missing or replaced|ownership could not|no longer on its dedicated branch/i, '이 작업의 Worktree와 작업 브랜치를 원래 자리로 되돌리세요. 되돌릴 수 없으면 작업을 중단하고 새로 맡기세요'],
  [/\.lock|in progress|is busy|active operation/i, '원본에서 진행 중인 Git 조작을 끝내세요. 쓰는 Git이 없는데 잠금 파일이 남았으면 확인하고 지우세요'],
  [/timed out|ETIMEDOUT/i, '실행 기기의 부하와 디스크 상태를 확인하세요'],
];
/** 대기 사유. 무엇이 문제이고 저절로 풀리는지, 아니면 무엇을 해야 하는지 적는다. */
export function setupWait(s: Setup): string {
  const reason = s.reason ?? '까닭을 알 수 없습니다', why = `Worktree를 만들지 못해 시작하지 않았습니다. 원본에서 대신 실행하지 않습니다: ${reason.replace(/[.\s]+$/, '')}`;
  if (!s.attention) return `${why}. ${LIMIT}번 가운데 ${s.attempts}번 시도했고, 잠시 뒤 저절로 다시 시도합니다`;
  return `${why}. ${REMEDY.find(([r]) => r.test(reason))?.[1] ?? '실행 기기의 원본에서 원인을 해결하세요'}. 해결한 뒤 task run이나 작업 화면의 "Worktree 다시 만들기"로 다시 시도합니다`;
}
