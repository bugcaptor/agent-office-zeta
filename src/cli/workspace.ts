/** Physical identity is obtained on the execution device, never from a task label. */
export interface Workspace {
  folderPath: string;
  checkout?: string;
  repo?: string;
  repoId?: string;
  gitDir?: string;
  folderId?: string;
}

export interface ScopedEdit {
  workspace: Workspace;
  paths: string[];
  /** File identities in the same order; aliases cannot get a second lease under a different spelling. */
  fileIds: string[];
}

export const foldPath = (s: string) => s.replaceAll('\\', '/').normalize('NFC').toLowerCase().replace(/\/$/, '');
export const pathOverlap = (a: string, b: string) => {
  const x = foldPath(a), y = foldPath(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};
export const pathSetsOverlap = (a: string[], b: string[]) => a.some((x) => b.some((y) => pathOverlap(x, y)));
export const validEditPath = (p: unknown): p is string => typeof p === 'string' && !!p && p.length <= 500 &&
  !/[\\:\u0000-\u001f\u007f]/.test(p) && p.split('/').every((v) => v && !/^\.(?:git|worktrees)$/i.test(v) && !/[. ]$/.test(v));

export function workspaceOverlap(a: Partial<Workspace>, b: Partial<Workspace>): boolean {
  return pathSetsOverlap([a.folderPath, a.checkout, a.repo, a.gitDir].filter((x): x is string => !!x), [b.folderPath, b.checkout, b.repo, b.gitDir].filter((x): x is string => !!x)) ||
    (!!a.repoId && a.repoId === b.repoId) || (!!a.folderId && a.folderId === b.folderId);
}

export const sameWorkspace = (a: Workspace, b: Workspace): boolean => a.folderPath === b.folderPath && a.folderId === b.folderId && a.checkout === b.checkout && a.repo === b.repo && a.repoId === b.repoId && a.gitDir === b.gitDir;

/** The sole exception to an exclusive checkout lease: both writers have device-enforced, disjoint file targets. */
export const disjointEdits = (a?: ScopedEdit, b?: ScopedEdit): boolean => !!a && !!b && sameWorkspace(a.workspace, b.workspace) && !pathSetsOverlap(a.paths, b.paths) && !a.fileIds.some((id) => b.fileIds.includes(id));
