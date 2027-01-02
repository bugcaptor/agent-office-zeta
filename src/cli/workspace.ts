/** Physical identity is obtained on the execution device, never from a task label. */
export interface Workspace {
  folderPath: string;
  checkout?: string;
  repo?: string;
  repoId?: string;
  gitDir?: string;
  folderId?: string;
}

export const foldPath = (s: string) => s.replaceAll('\\', '/').normalize('NFC').toLowerCase().replace(/\/$/, '');
export const pathOverlap = (a: string, b: string) => {
  const x = foldPath(a), y = foldPath(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};
export const pathSetsOverlap = (a: string[], b: string[]) => a.some((x) => b.some((y) => pathOverlap(x, y)));
/** 수정 범위가 겹칠 수 있는지. 적지 않은 범위는 어디든 고칠 수 있다고 본다. */
export const scopesOverlap = (a: string[], b: string[]) => !a.length || !b.length || pathSetsOverlap(a, b);
export const validEditPath = (p: unknown): p is string => typeof p === 'string' && !!p && p.length <= 500 &&
  !/[\\:\u0000-\u001f\u007f]/.test(p) && p.split('/').every((v) => v && !/^\.(?:git|worktrees)$/i.test(v) && !/[. ]$/.test(v));

const places = (w: Partial<Workspace>) => [w.folderPath, w.checkout, w.repo, w.gitDir].filter((x): x is string => !!x);

/** 한 기기 안에서 견준다. 경로와 파일 ID는 그 기기에서만 뜻이 있다. 기기 사이는 sharedAcrossDevices로 본다. */
export function workspaceOverlap(a: Partial<Workspace>, b: Partial<Workspace>): boolean {
  return pathSetsOverlap(places(a), places(b)) ||
    (!!a.repoId && a.repoId === b.repoId) || (!!a.folderId && a.folderId === b.folderId);
}

/** 어느 기기에서 보아도 같은 곳을 가리키는 UNC 주소. 자기 기기를 가리키는 이름은 뺀다. */
const networkPaths = (w: Partial<Workspace>) => places(w).map((p) => foldPath(p).replace(/^\/\/\?\/unc\//, '//'))
  .filter((p) => /^\/\/[^/]+\/[^/]/.test(p) && !/^\/\/(?:[?.]|localhost|127\.0\.0\.1|wsl\$|wsl\.localhost)\//.test(p));
/** 파일 ID의 장치 번호는 기기가 마운트할 때 붙이므로 기기 사이에서는 파일 번호만 견준다. */
const samePlace = (a?: string, aId?: string, b?: string, bId?: string) => !!a && !!b && foldPath(a) === foldPath(b) && !!aId && aId.split(':')[1] === bId?.split(':')[1];

/**
 * 서로 다른 기기의 작업 영역이 실제로 같은 곳인지. 기기마다 파일시스템이 따로이므로 경로나 파일 ID 하나만 같아서는 같다고 보지 않는다.
 * 같은 네트워크 주소이거나, 같은 경로의 파일 번호까지 같으면 공유(또는 한 컴퓨터의 두 데몬)다. 파일 ID를 모르면 겹치는 경로를 공유로 본다.
 * 기기마다 다른 경로로 마운트한 공유 저장소는 구분할 수 없다.
 */
export function sharedAcrossDevices(a: Partial<Workspace>, b: Partial<Workspace>): boolean {
  if (pathSetsOverlap(networkPaths(a), networkPaths(b))) return true;
  const known = (w: Partial<Workspace>) => !!w.folderId && (!w.repo || !!w.repoId);
  if (!known(a) || !known(b)) return !places(a).length || !places(b).length || pathSetsOverlap(places(a), places(b));
  return a.repo && b.repo ? samePlace(a.repo, a.repoId, b.repo, b.repoId) : samePlace(a.folderPath, a.folderId, b.folderPath, b.folderId);
}

export const sameWorkspace = (a: Workspace, b: Workspace): boolean => a.folderPath === b.folderPath && a.folderId === b.folderId && a.checkout === b.checkout && a.repo === b.repo && a.repoId === b.repoId && a.gitDir === b.gitDir;
