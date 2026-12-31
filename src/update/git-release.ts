import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { privateDir } from './git-runtime.ts';
import type { GitCandidate, GitRepository } from './git.ts';
import { bounded, syncDirectory, verifyTree, type Release } from './release.ts';

export interface GitRelease { tip: GitCandidate; artifact: Release }

export function verifiedGitRelease(root: string, { tip, artifact }: GitRelease): string {
  const dir = join(root, 'releases', `${tip.sha}-${artifact.sha256}`);
  privateDir(dir);
  const m = JSON.parse(bounded(join(dir, '.verified.json'), 3 * 1024 * 1024).toString('utf8'));
  if (m.version !== tip.version || m.sha256 !== artifact.sha256) throw new Error('준비한 Git 릴리스의 무결성 표시가 맞지 않습니다');
  verifyTree(dir, m.paths, artifact);
  return dir;
}

export async function stageGitRelease(root: string, git: GitRepository, tip: GitCandidate): Promise<GitRelease> {
  const releases = join(root, 'releases'), temp = join(releases, `.git-stage-${randomUUID().replaceAll('-', '')}`);
  try {
    const artifact = await git.stage(temp, tip), staged = { tip, artifact };
    const dest = join(releases, `${tip.sha}-${artifact.sha256}`);
    if (!existsSync(dest)) {
      const flush = (dir: string): void => { for (const ent of readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) flush(join(dir, ent.name)); syncDirectory(dir); };
      flush(temp);
      renameSync(temp, dest);
      syncDirectory(releases);
    }
    verifiedGitRelease(root, staged);
    return staged;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
