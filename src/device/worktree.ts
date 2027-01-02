import { execFile, spawn } from 'node:child_process';
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { inheritedGitRedirect, which } from '../cli/process.ts';
import type { DefaultCheckout, WorktreeResult, WorktreeSpec } from '../cli/types.ts';
import { foldPath, pathOverlap, validEditPath, workspaceOverlap, type Workspace } from '../cli/workspace.ts';
import { clip, errorText, writeAtomic } from '../util.ts';

interface Repo { root: string; common: string; gitDir: string }
interface Snapshot { branch: string; head: string }
interface Journal extends WorktreeSpec {
  folderId: string;
  root: string;
  branch: string;
  base: string;
  gitDir?: string;
  phase: 'creating' | 'owned' | 'integrating' | 'integrated';
  verified?: string;
  applying?: { from: string; target: string };
  result?: WorktreeResult;
}
export interface WorktreeInspection { repo?: string; reason?: string; unsupported?: boolean; workspace?: Workspace;
  /** reason이 원본에서 진행 중인 Git 조작 때문이다. 그 조작이 끝나면 저절로 풀린다 */
  busy?: true }
export interface WorktreeCheckout {
  path: string;
  resumed: boolean;
  scratch: string;
  releaseScratch(): string | undefined;
  running: WorktreeResult;
  finish(accept?: () => void): Promise<WorktreeResult>;
  fail(reason: string): WorktreeResult;
}
interface Lease { kind: 'direct' | 'worktree' | 'integration'; path: string; repo?: string; key?: string; workspace?: Workspace }

const KEY = /^wt-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const WORKTREE_DIR = '.worktrees';
const EXCLUDE_RULE = `/${WORKTREE_DIR}/`;
const taskBranch = (key: string): string => `aoz/${key}`;
const taskRef = (key: string): string => `refs/heads/${taskBranch(key)}`;
const INSIDE_OPERATIONS = ['MERGE_HEAD', 'MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'AUTO_MERGE',
  'BISECT_START', 'BISECT_LOG', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock', 'HEAD.lock', 'config.lock'];
const UNSAFE_CONFIG = /^(?:include(?:if)?\.|filter\.|merge\.|worktree\.|diff\.external$|diff\..+\.(?:command|textconv)$|branch\..+\.mergeoptions$|remote\..+\.(?:promisor|partialclonefilter)$|extensions\.(?:partialclone|worktreeconfig|refstorage)$|core\.(?:worktree|sparsecheckout|sparsecheckoutcone|ignorestat|checkstat|trustctime|splitindex)$|index\.sparse$)/i;
const GIT_CONFIG = ['core.attributesFile=/dev/null', 'core.fsmonitor=false', 'core.untrackedCache=false', 'core.ignoreStat=false',
  'core.protectHFS=true', 'core.protectNTFS=true', 'core.commitGraph=false', 'gc.auto=0', 'maintenance.auto=false',
  'submodule.recurse=false', 'commit.gpgSign=false', 'protocol.allow=never', ...(process.platform === 'win32' ? ['core.longpaths=true'] : [])];
const gitFile = () => { const file = which('git'); return file && !/\.(?:cmd|bat)$/i.test(file) ? file : undefined; };

class GitError extends Error {
  readonly code: number | string | null;
  constructor(code: number | string | null, command: string, stderr: string) {
    super(`git ${command}: ${clip(stderr.trim(), 500) || (code === null ? 'timed out or was interrupted' : `failed (${code})`)}`);
    this.code = code;
  }
}

/** 원본에서 일하는 작업자의 Git이나 기기의 다른 실행과 잠깐 부딪혔다. 조금 뒤에는 풀릴 수 있다. */
class GitBusy extends Error {}
const isBusy = (e: unknown): boolean => e instanceof GitBusy ||
  (e instanceof GitError && /\.lock'?: File exists|could not lock config file [^\n]*: File exists/.test(e.message));
const PASSING_CODES = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EIO', 'EMFILE', 'ENFILE', 'ENOMEM', 'ENOSPC', 'EDQUOT', 'ETIMEDOUT']);
const PASSING = /No space left on device|Disk quota exceeded|Resource temporarily unavailable|Device or resource busy|Too many open files|Cannot allocate memory|Input\/output error|Interrupted system call/i;
/** 그대로 다시 해 볼 만한 실패인지. 모르는 실패는 되풀이하지 않는다. code가 null인 Git은 시간을 넘겼거나 끊긴 것이다. */
export function transient(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return isBusy(e) || (e instanceof GitError && code === null) || (typeof code === 'string' && PASSING_CODES.has(code)) || PASSING.test(errorText(e));
}
const BUSY_RETRIES = 20, BUSY_WAIT = 150, ADD_TIMEOUT = 120_000;
/** 정해진 횟수만 기다린다. 남은 잠금을 지우지 않고, 끝나지 않는 조작은 그대로 오류가 된다. */
async function whenIdle<T>(attempt: () => Promise<T>, authorize?: () => void): Promise<T> {
  for (let left = BUSY_RETRIES; ; left--) {
    try { return await attempt(); }
    catch (e) { if (!left || !isBusy(e)) throw e; }
    await sleep(BUSY_WAIT);
    authorize?.();
  }
}

function gitCommand(args: string[], inspectUserConfig = false) {
  const executable = gitFile();
  if (!executable) throw new Error('Git executable not available');
  const binary = realpathSync(executable);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  Object.assign(env, { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Agent Office', GIT_AUTHOR_EMAIL: 'agent-office@localhost',
    GIT_COMMITTER_NAME: 'Agent Office', GIT_COMMITTER_EMAIL: 'agent-office@localhost' });
  if (inspectUserConfig) {
    // Only rev-parse uses this path; it must see the same checkout config as an ordinary worker.
    for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
      if (process.env[key] === undefined) delete env[key]; else env[key] = process.env[key];
    }
  }
  // An executable is not a directory. Git won't find any hooks under this path.
  return { binary, env, argv: ['-c', `core.hooksPath=${binary}`, ...GIT_CONFIG.flatMap((c) => ['-c', c]), ...args] };
}

const git = (cwd: string, ...args: string[]): Promise<string> => callGit(cwd, args);
const discoverGit = (cwd: string, ...args: string[]): Promise<string> => callGit(cwd, ['rev-parse', ...args], true);

async function callGit(cwd: string, args: string[], inspectUserConfig = false, timeout = 15_000): Promise<string> {
  const { binary, env, argv } = gitCommand(args, inspectUserConfig);
  return new Promise((ok, no) => {
    execFile(binary, argv,
      { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer', windowsHide: true }, (e, stdout, stderr) => {
        if (e) no(new GitError(e.code ?? null, args[0], stderr.toString()));
        else {
          try { ok(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout)); }
          catch { no(new Error('Git returned a path or metadata that is not UTF-8')); }
        }
      });
  });
}

// 실행 위치의 HEAD만 읽는다. --short는 같은 이름의 태그가 있을 때 heads/를 남길 수 있다.
export async function defaultCheckout(path: string): Promise<DefaultCheckout> {
  if (inheritedGitRedirect()) return { path };
  try {
    const ref = line(await callGit(path, ['symbolic-ref', '--quiet', 'HEAD'], false, 1500));
    const branch = /^refs\/heads\/([^\s\x00-\x1f\x7f]+)$/.exec(ref)?.[1];
    return branch ? { path, branch } : { path };
  } catch (e) {
    return e instanceof GitError && e.code === 1 ? { path, detached: true } : { path };
  }
}

const records = (s: string): string[] => s ? s.slice(0, -1).split('\0') : [];
const line = (s: string): string => s.endsWith('\r\n') && process.platform === 'win32' ? s.slice(0, -2) : s.endsWith('\n') ? s.slice(0, -1) : s;
const oid = (s: string): string => {
  if (!OID.test(s)) throw new Error('Git did not return an object ID');
  return s;
};
const inside = (parent: string, path: string): boolean => {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
/**
 * Windows의 Git은 드라이브 문자를 대문자로 적고 Node의 realpathSync는 받은 표기를 그대로 둔다.
 * 언제나 같은 드라이브를 뜻하는 그 한 글자만 reference에 맞춘다. 나머지 경로는 대소문자를 가릴 수 있으므로 그대로 둔다.
 */
export function onDriveOf(reference: string, path: string): string {
  const drive = /^[a-z]:\\/i;
  return drive.test(reference) && drive.test(path) && reference[0].toLowerCase() === path[0].toLowerCase() ? reference[0] + path.slice(1) : path;
}
function treeOverlap(a: string[], b: string[]): boolean {
  const fold = (name: string) => name.normalize('NFC').toLowerCase();
  function* parents(path: string) {
    for (let i = path.lastIndexOf('/'); i > 0; i = path.lastIndexOf('/', i - 1)) yield path.slice(0, i);
  }
  const files = new Set(a.map(fold)), dirs = new Set<string>();
  for (const name of files) for (const parent of parents(name)) dirs.add(parent);
  return b.map(fold).some((name) => files.has(name) || dirs.has(name) || [...parents(name)].some((parent) => files.has(parent)));
}
function stat(path: string) {
  try { return lstatSync(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}
function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('Unsafe worktree storage directory');
  return path;
}
export function validateWorktreeSpec(spec: WorktreeSpec): void {
  if (!spec || typeof spec.key !== 'string' || !KEY.test(spec.key) || typeof spec.repo !== 'string' || !isAbsolute(spec.repo) ||
      !Array.isArray(spec.paths) || spec.paths.length > 40 || !spec.paths.every(validEditPath)) throw new Error('Invalid worktree specification');
}

/** The common directory is available for overlap detection even for linked, bare and nested registrations. */
export async function worktreeRepo(path: string): Promise<string | undefined> {
  return commonRepo(path, () => git(path, 'rev-parse', '--git-common-dir'));
}

async function commonRepo(path: string, probe: () => Promise<string>): Promise<string | undefined> {
  try { return realpathSync(resolve(path, line(await probe()))); }
  catch (e) {
    if (e instanceof GitError && e.code === 128 && /not a git repository/.test(e.message)) return undefined;
    throw e;
  }
}

const physicalId = ({ dev, ino }: { dev: bigint; ino: bigint }): string => {
  if (ino <= 0n) throw new Error('파일시스템에서 물리 경로를 확인할 수 없습니다');
  return `${dev}:${ino}`;
};

export async function inspectWorkspace(path: string): Promise<Workspace> {
  // The read-only probe intentionally strips Git environment variables. If an ordinary CLI
  // would inherit a redirect, this proof would describe the wrong checkout or index.
  if (inheritedGitRedirect()) throw new Error('공유 Git 경로를 바꾸는 환경 변수 때문에 독립성을 확인할 수 없습니다');
  const folderPath = realpathSync(path), folder = lstatSync(folderPath, { bigint: true });
  if (!folder.isDirectory()) throw new Error('등록된 폴더를 확인할 수 없습니다');
  const repo = await commonRepo(folderPath, () => discoverGit(folderPath, '--git-common-dir')), folderId = physicalId(folder);
  if (!repo) return { folderPath, folderId };
  const [root, admin, index, ...extra] = line(await discoverGit(folderPath, '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-path', 'index')).split(/\r?\n/);
  if (extra.length || ![root, admin, index].every((p) => p && isAbsolute(p))) throw new Error('Git 작업 경로를 확인할 수 없습니다');
  const checkout = realpathSync(root), gitDir = realpathSync(admin);
  if (resolve(index) !== join(gitDir, 'index')) throw new Error('Git 인덱스 경로가 다릅니다');
  plainGitFile(gitDir, 'index'); // A linked/special index is not an independent writer.
  plainGitFile(gitDir, 'HEAD');
  return { folderPath, folderId, checkout, gitDir, repo, repoId: physicalId(lstatSync(repo, { bigint: true })) };
}

async function primary(path: string, common: string): Promise<Repo> {
  const root = realpathSync(path);
  if (root !== resolve(path) || !stat(join(root, '.git'))?.isDirectory() || realpathSync(join(root, '.git')) !== common || common !== join(root, '.git'))
    throw new Error('Worktrees require the registered root of a primary Git checkout');
  if (line(await git(root, 'rev-parse', '--is-inside-work-tree')) !== 'true') throw new Error('Not a Git working tree');
  return { root, common, gitDir: common };
}

function plainGitFile(dir: string, name: string): void {
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || /[\\:\x00-\x1f\x7f]/.test(p))) throw new Error('Unsafe Git metadata path');
  for (let i = 0; i < parts.length; i++) {
    const path = join(dir, ...parts.slice(0, i + 1)), entry = stat(path);
    if (!entry) return;
    if (i + 1 === parts.length ? (!entry.isFile() || entry.nlink !== 1) : (!entry.isDirectory() || realpathSync(path) !== path))
      throw new Error(`Unsafe Git metadata file: ${name}`);
  }
}
function plainBranch(repo: Repo, ref: string): void {
  if (!ref.startsWith('refs/heads/')) throw new Error('The original checkout must be on a local branch');
  plainGitFile(repo.common, ref);
  plainGitFile(repo.common, `logs/${ref}`);
}
async function safeConfig(repo: Repo): Promise<void> {
  for (const name of ['worktrees', 'objects', 'objects/info', 'refs', 'refs/heads', 'refs/heads/aoz', 'logs', 'logs/refs', 'logs/refs/heads', 'logs/refs/heads/aoz']) {
    const path = join(repo.common, name), entry = stat(path);
    if (entry && (!entry.isDirectory() || realpathSync(path) !== path)) throw new Error(`Unsafe Git directory: ${name}`);
  }
  if (!stat(join(repo.common, 'config'))?.isFile()) throw new Error('Unsafe Git configuration file');
  for (const name of ['config', 'packed-refs', 'logs/HEAD']) plainGitFile(repo.common, name);
  for (const name of ['HEAD', 'index', 'logs/HEAD']) plainGitFile(repo.gitDir, name);
  if (readdirSync(join(repo.common, 'objects'), { withFileTypes: true }).some((e) => e.isSymbolicLink())) throw new Error('Unsafe linked Git object storage');
  const config = await git(repo.root, 'config', '--local', '--no-includes', '--name-only', '--null', '--list');
  const unsafe = records(config).find((key) => UNSAFE_CONFIG.test(key));
  if (unsafe) throw new Error(`Unsupported Git configuration: ${unsafe}`);
  for (const path of ['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'shallow']) {
    if (stat(join(repo.common, path))) throw new Error(`Unsupported Git repository state: ${path}`);
  }
}
function idle(repo: Repo, ownHeadLock = false): void {
  for (const path of INSIDE_OPERATIONS) if (!(ownHeadLock && path === 'HEAD.lock') && stat(join(repo.gitDir, path))) throw new GitBusy(`Git operation in progress: ${path}`);
}
/** 인덱스에 오른 경로. 충돌이 남았거나 변경을 숨기는 표시가 있으면 거절한다. 인덱스를 고치지 않는다. */
async function indexed(repo: Repo): Promise<string[]> {
  const rows = records(await git(repo.root, 'ls-files', '-v', '-z'));
  if (rows.some((row) => !row.startsWith('H '))) throw new Error('Unsupported Git index state');
  return rows.map((row) => row.slice(2));
}
async function clean(repo: Repo, ignored: boolean, ownHeadLock = false): Promise<boolean> {
  idle(repo, ownHeadLock);
  await indexed(repo);
  return !(await git(repo.root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', ...(ignored ? ['--ignored=matching'] : [])));
}
const reserved = (name: string): boolean => name.split('/')[0].replace(/[. ]+$/, '').toLowerCase() === WORKTREE_DIR;
async function tree(repo: Repo, head: string): Promise<string> {
  const entries = await git(repo.root, 'ls-tree', '-r', '-z', head);
  for (const row of records(entries)) {
    const name = row.slice(row.indexOf('\t') + 1);
    if (row.startsWith('160000 ') || /(?:^|\/)\.gitmodules$/i.test(name)) throw new Error('Submodules are not supported for worktrees');
    if (reserved(name)) throw new Error('The reserved .worktrees directory is tracked');
  }
  return entries;
}
function worktreeRoot(repo: Repo): string {
  const root = join(repo.root, WORKTREE_DIR), entry = stat(root);
  if (entry && (!entry.isDirectory() || realpathSync(root) !== root)) throw new Error('Unsafe reserved .worktrees path');
  return root;
}
function excludeFile(repo: Repo): string {
  const info = join(repo.common, 'info'), file = join(info, 'exclude'), dir = stat(info), entry = stat(file);
  if ((dir && (!dir.isDirectory() || realpathSync(info) !== info)) || (entry && (!entry.isFile() || entry.nlink !== 1)))
    throw new Error('Unsafe Git info/exclude path');
  return file;
}
async function excludeWorktrees(repo: Repo): Promise<void> {
  const file = excludeFile(repo);
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Unsafe Git info/exclude file');
    const content = readFileSync(fd);
    const text = content.toString('latin1');
    if (!text.split(/\r?\n/).includes(EXCLUDE_RULE)) {
      if (text.includes('\0')) throw new Error('Invalid Git info/exclude file');
      const newline = text.includes('\r\n') ? '\r\n' : '\n';
      appendFileSync(fd, `${text && !text.endsWith('\n') ? newline : ''}${EXCLUDE_RULE}${newline}`);
    }
  } finally { closeSync(fd); }
  await git(repo.root, 'check-ignore', '--quiet', '--no-index', '--', `${WORKTREE_DIR}/`).catch((e) => {
    if (e instanceof GitError && e.code === 1) throw new Error('Repository ignore rules override the reserved .worktrees exclusion');
    throw e;
  });
}
async function checkedOut(repo: Repo, ownHeadLock = false): Promise<string> {
  const branch = line(await git(repo.root, 'symbolic-ref', '--quiet', 'HEAD').catch(() => {
    idle(repo, ownHeadLock); // A rebase detaches HEAD only until it ends.
    throw new Error('The original checkout must be on a named branch');
  }));
  plainBranch(repo, branch);
  return branch;
}
/**
 * 새 Worktree의 기준이 되는 브랜치와 그 커밋. 원본의 미커밋 변경은 막지도 가져오지도 않는다.
 * HEAD가 아니라 읽은 브랜치의 커밋을 확정하므로, 그사이 브랜치가 바뀌어도 둘이 어긋나지 않는다.
 */
async function committed(repo: Repo): Promise<Snapshot> {
  await safeConfig(repo);
  idle(repo);
  const branch = await checkedOut(repo);
  const head = oid(line(await git(repo.root, 'rev-parse', '--verify', `${branch}^{commit}`)));
  await tree(repo, head);
  // The exclusion rule must not hide someone else's uncommitted files. Our own checkouts may be listed if the rule was removed.
  const loose = records(await git(repo.root, 'ls-files', '--others', '--exclude-standard', '-z', '--', `:(icase)${WORKTREE_DIR}`));
  if ((await indexed(repo)).some(reserved) || loose.some((name) => { const [dir, key, rest] = name.split('/'); return dir !== WORKTREE_DIR || !KEY.test(key) || rest !== ''; }))
    throw new Error('The reserved .worktrees directory has uncommitted files');
  idle(repo);
  if (await checkedOut(repo) !== branch) throw new GitBusy('The original checkout switched branches while the worktree base was being read');
  return { branch, head };
}
async function snapshot(repo: Repo, ownHeadLock = false): Promise<Snapshot> {
  await safeConfig(repo);
  idle(repo, ownHeadLock);
  const branch = await checkedOut(repo, ownHeadLock);
  const head = oid(line(await git(repo.root, 'rev-parse', '--verify', 'HEAD^{commit}')));
  await tree(repo, head);
  if (!await clean(repo, false, ownHeadLock)) throw new Error('The original Git checkout is not clean');
  return { branch, head };
}
/** The ref transaction takes Git's locks on the exact old branch tip and its symbolic HEAD before any checkout updates. */
async function fastForward(repo: Repo, pinned: Snapshot, target: string, authorize?: () => void): Promise<void> {
  const { binary, env, argv } = gitCommand(['update-ref', '-m', 'AOZ worktree fast-forward', '--stdin']);
  const p = spawn(binary, argv, { cwd: repo.root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 60_000 });
  const replies = createInterface({ input: p.stdout, crlfDelay: Infinity }), lines = replies[Symbol.asyncIterator]();
  let stderr = '', exited = false;
  p.stderr.setEncoding('utf8').on('data', (s: string) => { stderr = (stderr + s).slice(-2000); });
  p.stdin.on('error', () => {});
  const exit = new Promise<boolean>((ok) => {
    p.on('error', (e) => { stderr ||= e.message; exited = true; ok(false); });
    p.on('close', (code) => { exited = true; ok(code === 0); });
  });
  const expect = async (text: string) => {
    const result = await Promise.race([lines.next(), exit.then(() => ({ value: undefined }))]);
    if (result.value !== text) throw new Error(`Git ref transaction failed: ${clip(stderr.trim(), 500) || text}`);
  };
  try {
    p.stdin.write(`start\nupdate ${pinned.branch} ${target} ${pinned.head}\nprepare\n`);
    await expect('start: ok');
    await expect('prepare: ok');
    // Files-backend Git also locks HEAD when preparing an update to its current referent.
    // When that guarantee is unavailable, refuse to touch the checkout.
    if (!stat(join(repo.gitDir, 'HEAD.lock'))?.isFile()) throw new Error('Git did not lock the checked-out branch');
    const locked = await snapshot(repo, true);
    if (locked.branch !== pinned.branch || locked.head !== pinned.head || exited) throw new Error('The original checkout moved during integration');
    const incoming = await diffPaths(repo, pinned.head, target);
    const ignored = records(await git(repo.root, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')).map((name) => name.replace(/\/$/, ''));
    if (treeOverlap(ignored, incoming)) throw new Error('The integration would overwrite ignored files in the original checkout');
    if (exited) throw new Error('Git ref transaction ended before applying the checkout');
    authorize?.();
    // Two-tree checkout preserves Git's staged and unstaged change checks without a reset or force.
    await git(repo.root, 'read-tree', '-m', '-u', pinned.head, target);
    await git(repo.root, 'diff', '--cached', '--quiet', '--no-ext-diff', target, '--');
    await git(repo.root, 'diff', '--quiet', '--no-ext-diff', '--');
    if (exited) throw new Error('Git ref transaction ended before the checkout was published');
    p.stdin.end('commit\n');
    if (!await exit) throw new Error(`Git ref transaction failed: ${clip(stderr.trim(), 500)}`);
  } finally {
    if (!exited && !p.stdin.writableEnded) p.stdin.end('abort\n');
    await exit;
    replies.close();
  }
}
async function diffPaths(repo: Repo, from: string, to: string): Promise<string[]> {
  return records(await git(repo.root, 'diff-tree', '-r', '--no-commit-id', '--name-only', '--no-renames', '-z', from, to));
}
async function changed(repo: Repo, from: string, to: string, paths: string[]): Promise<string[]> {
  const files = await diffPaths(repo, from, to);
  const outside = files.find((file) => !validEditPath(file) || (paths.length > 0 && !paths.some((scope) => file === scope || file.startsWith(`${scope}/`))));
  if (outside) throw new Error(`Changed path is outside the expected scope: ${outside}`);
  const changedSet = new Set(files);
  for (const row of records(await tree(repo, to))) {
    if (row.startsWith('120000 ') && changedSet.has(row.slice(row.indexOf('\t') + 1))) throw new Error('Creating or changing symbolic links is not supported for worktrees');
  }
  return files;
}
async function taskChanges(repo: Repo, journal: Journal, head: string): Promise<string[]> {
  if (head === journal.base) return [];
  const history = (await git(repo.root, 'rev-list', '--first-parent', '--parents', `${journal.base}..${head}`)).trim().split('\n');
  let child = head;
  for (const row of history) {
    const [commit, parent, extra] = row.split(' ');
    if (commit !== child || !parent || extra || !OID.test(parent)) throw new Error('Worktree commits must form a linear history from the recorded base');
    await changed(repo, parent, child, journal.paths);
    child = parent;
  }
  if (child !== journal.base) throw new Error('Worktree commits do not descend from the recorded base');
  return changed(repo, journal.base, head, journal.paths);
}

/**
 * 원본 주 체크아웃에서 바로 하는 작업은 같은 저장소의 Worktree와 파일도 인덱스도 나눠 쓰지 않는다.
 * 연결된 다른 체크아웃, 상위 폴더, .worktrees 안, 확인하지 못한 폴더에서 하는 작업은 여기 들지 않는다.
 */
export function besideWorktrees(direct: Workspace | undefined, original: Workspace | undefined): boolean {
  if (!direct?.repo || !direct.repoId || !direct.checkout || !direct.gitDir || !original?.repo || direct.repoId !== original.repoId) return false;
  const [folder, root, repo, admin, otherRoot, otherRepo] = [direct.folderPath, direct.checkout, direct.repo, direct.gitDir, original.folderPath, original.repo].map(foldPath);
  return repo === `${root}/.git` && admin === repo && otherRepo === repo && otherRoot === root &&
    (folder === root || (folder.startsWith(`${root}/`) && !reserved(folder.slice(root.length + 1))));
}

/** One process owns the device. These leases cover managed runs, not shell users or worker subprocesses. */
export class DeviceWorktrees {
  private leases = new Set<Lease>();
  private creations = new Map<string, Promise<void>>();
  readonly home: () => string;
  constructor(home: () => string) { this.home = home; }

  claim(lease: Lease): () => void {
    const path = realpathSync(lease.path);
    const entry = { ...lease, path, workspace: lease.workspace ?? (lease.repo ? { folderPath: path, repo: lease.repo, repoId: physicalId(lstatSync(lease.repo, { bigint: true })) } : undefined) };
    for (const active of this.leases) {
      if (lease.key && active.key === lease.key) throw new GitBusy('This worktree already has an active operation on the device');
      if (entry.kind === 'worktree' && active.kind === 'worktree') continue; // Existing Worktree allocation policy is enforced by the hub.
      if (entry.kind === 'direct' && active.kind === 'worktree' && besideWorktrees(entry.workspace, active.workspace)) continue;
      if (entry.kind === 'worktree' && active.kind === 'direct' && besideWorktrees(active.workspace, entry.workspace)) continue;
      if (!entry.workspace || !active.workspace || pathOverlap(path, active.path) || workspaceOverlap(entry.workspace, active.workspace))
        throw new GitBusy('The repository is busy with another device run or integration');
    }
    this.leases.add(entry);
    return () => { this.leases.delete(entry); };
  }

  private async claimCreation(repo: Repo): Promise<() => void> {
    // Git can enumerate another add's .git/worktrees entry before its commondir exists.
    // Queue only new checkout creation in this repository, not worker execution.
    const previous = this.creations.get(repo.common);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.creations.set(repo.common, promise);
    await previous;
    return () => {
      resolve();
      if (this.creations.get(repo.common) === promise) this.creations.delete(repo.common);
    };
  }

  private storageHome(repo: Repo): string {
    const home = resolve(this.home());
    // Reject even a not-yet-created storage root inside the checkout, without writing ignore rules.
    let existing = home;
    for (; !stat(existing) && dirname(existing) !== existing; existing = dirname(existing)) { /* find physical parent */ }
    const physicalHome = resolve(realpathSync(existing), relative(existing, home));
    if (inside(repo.root, physicalHome)) throw new Error('The device worktree journal must be outside the original Git checkout');
    return physicalHome;
  }

  private journals(repo: Repo): string {
    const physicalHome = this.storageHome(repo);
    mkdirSync(physicalHome, { recursive: true, mode: 0o700 });
    return privateDir(join(privateDir(join(realpathSync(physicalHome), 'worktrees')), 'journal'));
  }

  async inspect(path: string, writeAllowed: boolean): Promise<WorktreeInspection> {
    if (!gitFile()) return { unsupported: true, reason: 'Git executable not available' };
    const version = /^git version (\d+)\.(\d+)/.exec(await git(path, '--version').catch(() => ''));
    if (!version) return { unsupported: true, reason: 'Git executable not available' };
    const repo = await worktreeRepo(path);
    if (!repo) return { reason: 'The registered folder is not a Git repository' };
    try {
      if (Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 38))
        return { repo, unsupported: true, reason: 'Worktree isolation requires Git 2.38 or newer' };
      const checkout = await primary(path, repo);
      if (!writeAllowed) throw new Error('Read-only folders cannot use worktrees');
      this.storageHome(checkout);
      worktreeRoot(checkout);
      excludeFile(checkout);
      await whenIdle(() => committed(checkout));
      return { repo, workspace: await inspectWorkspace(checkout.root).catch(() => undefined) };
    } catch (e) { return { repo, reason: errorText(e), ...(isBusy(e) ? { busy: true } : {}) }; }
  }

  private readJournal(file: string, repo: Repo, folderId: string, spec: WorktreeSpec): Journal | undefined {
    const entry = stat(file);
    if (!entry) return undefined;
    if (!entry.isFile()) throw new Error('Unsafe worktree journal');
    const j: Journal = JSON.parse(readFileSync(file, 'utf8'));
    validateWorktreeSpec(j);
    if (j.key !== spec.key || j.repo !== spec.repo || j.folderId !== folderId || j.root !== repo.root ||
        JSON.stringify(j.paths) !== JSON.stringify(spec.paths) || !OID.test(j.base) || !j.branch?.startsWith('refs/heads/'))
      throw new Error('The worktree does not belong to this registered folder and task');
    return j;
  }

  private async owned(repo: Repo, path: string, journal?: Journal): Promise<Repo> {
    if (!stat(path)?.isDirectory() || realpathSync(path) !== path || !stat(join(path, '.git'))?.isFile()) throw new Error('Owned worktree checkout is missing or replaced');
    // path and repo.common keep the registered drive letter; so must everything Git reports, including the returned gitDir.
    const registered = (found: string) => onDriveOf(repo.common, found);
    const gitDir = registered(realpathSync(line(await git(path, 'rev-parse', '--absolute-git-dir'))));
    const admin = join(repo.common, 'worktrees');
    if (dirname(gitDir) !== admin || (journal && gitDir !== journal.gitDir) || registered(await worktreeRepo(path) ?? '') !== repo.common ||
        registered(realpathSync(line(await git(path, 'rev-parse', '--show-toplevel')))) !== path ||
        registered(realpathSync(line(readFileSync(join(gitDir, 'gitdir'), 'utf8')))) !== join(path, '.git') || stat(join(gitDir, 'locked')))
      throw new Error('Git worktree ownership could not be verified');
    return { root: path, common: repo.common, gitDir };
  }

  private async verify(repo: Repo, journal: Journal, path: string): Promise<WorktreeResult> {
    const checkout = await this.owned(repo, path, journal);
    await safeConfig(checkout);
    plainBranch(repo, taskRef(journal.key));
    idle(checkout);
    if (line(await git(checkout.root, 'symbolic-ref', '--quiet', 'HEAD')) !== taskRef(journal.key)) throw new Error('The task worktree is no longer on its dedicated branch');
    const head = oid(line(await git(checkout.root, 'rev-parse', '--verify', 'HEAD^{commit}')));
    const metadata = { key: journal.key, repo: journal.repo, path, branch: taskBranch(journal.key), base: journal.base, baseBranch: journal.branch.slice('refs/heads/'.length), head };
    let changedPaths: string[];
    try {
      changedPaths = await taskChanges(checkout, journal, head);
      await git(checkout.root, 'diff', '--check', '--no-ext-diff', '--no-textconv', journal.base, head, '--');
    } catch (e) { return { ...metadata, status: 'error', reason: errorText(e) }; }
    if (!await clean(checkout, true)) return { ...metadata, status: 'dirty', reason: 'The task worktree has staged, unstaged, untracked or ignored files' };
    const finalHead = oid(line(await git(checkout.root, 'rev-parse', '--verify', 'HEAD^{commit}')));
    if (finalHead !== head || line(await git(checkout.root, 'symbolic-ref', '--quiet', 'HEAD')) !== taskRef(journal.key))
      return { ...metadata, head: finalHead, status: 'error', reason: 'The task branch or HEAD changed during device verification' };
    return { ...metadata, status: changedPaths.length ? 'ready' : 'empty', changedPaths: changedPaths.slice(0, 100), ...(!changedPaths.length ? { reason: 'The worker produced no committed changes' } : {}) };
  }

  /**
   * 새 체크아웃을 기록에 확정한 커밋에서 만든다. 잠금에 걸리거나 데몬이 죽어 다시 불리면 기록을 읽고, 확인한 곳부터 잇는다.
   * 만들다 만 것은 지우지 않는다.
   */
  private async create(repo: Repo, folderId: string, spec: WorktreeSpec, file: string, path: string, authorize?: () => void): Promise<Journal> {
    const ref = taskRef(spec.key), admin = join(repo.common, 'worktrees', spec.key), manual = `An interrupted worktree operation requires manual recovery (checkout ${path}, branch ${taskBranch(spec.key)})`;
    const pin = await committed(repo);
    let j = this.readJournal(file, repo, folderId, spec);
    if (j && j.phase !== 'creating') throw new Error(manual);
    plainBranch(repo, ref);
    // A symbolic task branch never equals a commit ID here.
    const tip = line(await git(repo.root, 'for-each-ref', '--format=%(objectname)%(symref)', '--', ref));
    if (stat(path) && (!j || !tip)) throw new Error(`A checkout already occupies the worktree path ${path}; inspect it without removing it`);
    if (tip || stat(admin)) {
      if (!j || tip !== j.base) throw new Error(manual);
      await git(repo.root, 'merge-base', '--is-ancestor', j.base, j.branch).catch(() => { throw new Error(manual); });
    }
    authorize?.();
    await excludeWorktrees(repo);
    authorize?.();
    privateDir(worktreeRoot(repo));
    if (!tip) {
      // Nothing exists under this key yet, so an earlier pin has no user.
      j = { ...spec, folderId, root: repo.root, branch: pin.branch, base: pin.head, phase: 'creating' };
      writeAtomic(file, JSON.stringify(j));
    }
    if (!j) throw new Error(manual);
    if (stat(path) || stat(admin)) {
      if (stat(join(admin, 'locked'))) throw new GitBusy(`${manual}: Git has not finished this checkout`);
      const made = await this.owned(repo, path);
      await safeConfig(made);
      if (made.gitDir !== admin || line(await git(path, 'symbolic-ref', '--quiet', 'HEAD')) !== ref || !await clean(made, true)) throw new Error(manual);
    } else {
      await callGit(repo.root, ['-c', 'branch.autoSetupMerge=false', 'worktree', 'add', ...(tip ? [] : ['-b', taskBranch(spec.key)]), '--', path, tip ? taskBranch(spec.key) : j.base], false, ADD_TIMEOUT);
    }
    return { ...j, gitDir: (await this.owned(repo, path)).gitDir, phase: 'owned' };
  }

  async open(folderId: string, folderPath: string, spec: WorktreeSpec, authorize?: () => void): Promise<WorktreeCheckout> {
    validateWorktreeSpec(spec);
    const repo = await primary(folderPath, spec.repo);
    const root = worktreeRoot(repo);
    plainBranch(repo, taskRef(spec.key));
    const file = join(this.journals(repo), `${spec.key}.json`), path = join(root, spec.key);
    let j = this.readJournal(file, repo, folderId, spec);
    if (j?.phase === 'integrated') throw new Error('The worktree has already finished integration');
    const resumed = j?.phase === 'owned';
    if (resumed && j) {
      await safeConfig(repo);
      const existing = await this.owned(repo, path, j);
      await safeConfig(existing);
      idle(existing);
      if (line(await git(existing.root, 'symbolic-ref', '--quiet', 'HEAD')) !== taskRef(spec.key)) throw new Error('The task worktree is no longer on its dedicated branch');
      await tree(existing, oid(line(await git(existing.root, 'rev-parse', '--verify', 'HEAD^{commit}'))));
    } else {
      const releaseCreation = await this.claimCreation(repo);
      try { j = await whenIdle(() => this.create(repo, folderId, spec, file, path, authorize), authorize); }
      finally { releaseCreation(); }
    }
    const journal = j;
    delete journal.verified;
    writeAtomic(file, JSON.stringify(journal));
    const metadata = { key: spec.key, repo: spec.repo, path, branch: taskBranch(spec.key), base: journal.base, baseBranch: journal.branch.slice('refs/heads/'.length) };
    authorize?.();
    const scratch = mkdtempSync(join(dirname(this.journals(repo)), 'verify-'));
    const scratchId = physicalId(lstatSync(scratch, { bigint: true }));
    return {
      path, resumed, scratch, running: { ...metadata, status: 'running' },
      releaseScratch: () => {
        try {
          if (realpathSync(scratch) === scratch && physicalId(lstatSync(scratch, { bigint: true })) === scratchId) {
            rmdirSync(scratch); // Never recurse or touch files, even inside this allocation.
            return;
          }
        } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; }
        return scratch;
      },
      finish: async (accept) => {
        const result = await this.verify(repo, journal, path);
        accept?.();
        if (result.status === 'ready') {
          journal.verified = result.head;
          writeAtomic(file, JSON.stringify(journal));
        }
        return result;
      },
      fail: (reason) => ({ ...metadata, status: 'error', reason }),
    };
  }

  /** 이 작업이 소유한 체크아웃의 경로. 작업자가 댄 경로가 아니라 기록으로 찾는다. */
  async checkout(folderId: string, folderPath: string, spec: WorktreeSpec): Promise<string> {
    validateWorktreeSpec(spec);
    const repo = await primary(folderPath, spec.repo);
    const j = this.readJournal(join(this.journals(repo), `${spec.key}.json`), repo, folderId, spec);
    if (!j || j.phase === 'creating' || j.phase === 'integrated') throw new Error('The task has no worktree checkout');
    return (await this.owned(repo, join(worktreeRoot(repo), spec.key), j)).root;
  }
  /** 앞서 만든 확인용 폴더인지 본다. 기기가 알려 준 것을 허브가 돌려준 값이다. */
  scratch(path: unknown): string | undefined {
    if (typeof path !== 'string' || !/^verify-[\w-]{6}$/.test(basename(path))) return undefined;
    try { return dirname(path) === join(realpathSync(this.home()), 'worktrees') && stat(path)?.isDirectory() ? path : undefined; } catch { return undefined; }
  }

  /** 커밋도 변경도 없는 체크아웃과 그 브랜치를 치운다. 다시 확인해 하나라도 남아 있으면 그대로 두고 거절한다. */
  async discard(folderId: string, folderPath: string, spec: WorktreeSpec, authorize?: () => void): Promise<void> {
    validateWorktreeSpec(spec);
    const repo = await primary(folderPath, spec.repo), release = this.claim({ kind: 'worktree', repo: repo.common, path: repo.root, key: spec.key });
    try {
      const path = join(worktreeRoot(repo), spec.key), file = join(this.journals(repo), `${spec.key}.json`), j = this.readJournal(file, repo, folderId, spec);
      if (j?.phase === 'integrated') return;
      if (j?.phase !== 'owned') throw new Error('No worktree is owned by this task');
      const releaseCreation = await this.claimCreation(repo);
      try {
        const result = await this.verify(repo, j, path);
        if (result.status !== 'empty' || result.head !== j.base) throw new Error(`The worktree is not empty: ${result.reason ?? result.status}`);
        authorize?.();
        await git(repo.root, 'worktree', 'remove', '--', path);
        // Nothing can be resumed or integrated under this key any more, even if the branch stays behind.
        writeAtomic(file, JSON.stringify({ ...j, phase: 'integrated', result: { ...result, path: undefined } }));
        await git(repo.root, 'update-ref', '-d', taskRef(spec.key), j.base);
      } finally { releaseCreation(); }
    } finally { release(); }
  }

  private async complete(repo: Repo, j: Journal, file: string, path: string, result: WorktreeResult, target: string, authorize?: () => void): Promise<WorktreeResult> {
    const worker = j.verified!;
    const landed = await snapshot(repo);
    if (landed.branch !== j.branch || landed.head !== target) throw new Error('The original checkout changed unexpectedly during integration');
    // Persist success before attempting optional cleanup (safe to replay the same approval).
    j.phase = 'integrated';
    delete j.applying;
    const integrated: WorktreeResult = { ...result, status: 'integrated', head: target, reason: 'Integrated; checkout and branch cleanup not confirmed' };
    j.result = integrated;
    writeAtomic(file, JSON.stringify(j));
    try {
      const final = await this.verify(repo, j, path);
      if (final.status !== 'ready' || final.head !== worker) throw new Error('The worktree changed after integration');
      authorize?.();
      await git(repo.root, 'worktree', 'remove', '--', path);
      delete integrated.path;
      // Delete only the exact approved branch head once it is reachable from the still-checked-out base.
      if (line(await git(repo.root, 'symbolic-ref', '--quiet', 'HEAD')) !== j.branch ||
          oid(line(await git(repo.root, 'rev-parse', '--verify', taskRef(j.key)))) !== worker)
        throw new Error('The original or task branch changed during cleanup');
      await git(repo.root, 'merge-base', '--is-ancestor', worker, 'HEAD');
      authorize?.();
      await git(repo.root, 'branch', '-d', '--', taskBranch(j.key));
      delete integrated.reason;
    } catch (e) { integrated.reason = `Integrated; cleanup incomplete: ${errorText(e)}`; }
    writeAtomic(file, JSON.stringify(j));
    return integrated;
  }

  async integrate(folderId: string, folderPath: string, spec: WorktreeSpec, approvedHead: string, authorize?: () => void): Promise<WorktreeResult> {
    validateWorktreeSpec(spec);
    if (typeof approvedHead !== 'string' || !OID.test(approvedHead)) throw new Error('Integration requires the reviewed worktree head');
    let release: (() => void) | undefined, j: Journal | undefined, ownedPath: string | undefined;
    try {
      const repo = await primary(folderPath, spec.repo);
      release = this.claim({ kind: 'integration', repo: repo.common, path: repo.root, key: spec.key });
      const path = join(worktreeRoot(repo), spec.key), file = join(this.journals(repo), `${spec.key}.json`);
      j = this.readJournal(file, repo, folderId, spec);
      if (!j) throw new Error('No worktree is owned by this task');
      if (j.phase === 'integrated' && j.result && j.verified === approvedHead) return j.result;
      if (j.phase !== 'owned' && j.phase !== 'integrating') throw new Error('An interrupted worktree operation requires manual recovery');
      ownedPath = path;
      if (j.verified !== approvedHead) throw new Error('The approved head is not the successfully verified worktree head');
      const result = await this.verify(repo, j, path);
      if (result.status !== 'ready') {
        if (j.phase === 'integrating') throw new Error('The checkout must be verified before reconciling interrupted integration');
        return result;
      }
      if (!result.head || result.head !== j.verified) throw new Error('The verified worktree head has changed');
      const original = await snapshot(repo);
      if (original.branch !== j.branch) throw new Error('The original checkout is on a different branch');
      if (j.phase === 'integrating') {
        const applying = j.applying;
        if (!applying || !OID.test(applying.from) || !OID.test(applying.target)) throw new Error('An interrupted integration requires manual recovery');
        if (original.head === applying.target) {
          await git(repo.root, 'merge-base', '--is-ancestor', j.verified, applying.target);
          return await this.complete(repo, j, file, path, result, applying.target, authorize);
        }
        if (original.head !== applying.from) throw new Error('The original branch moved after an interrupted integration');
        j.phase = 'owned';
        delete j.applying;
        writeAtomic(file, JSON.stringify(j));
      }
      await git(repo.root, 'merge-base', '--is-ancestor', j.base, original.head).catch(() => { throw new Error('The original branch no longer descends from the recorded base'); });
      const worker = result.head;
      let target = worker;
      if (original.head !== j.base) {
        // An overlap is not independent even if Git could auto-merge separate hunks or use a union driver.
        if (treeOverlap(await diffPaths(repo, j.base, original.head), await diffPaths(repo, j.base, worker)))
          return { ...result, status: 'conflict', reason: 'The task and the original branch changed overlapping paths' };
        let merged: string;
        try { merged = oid(line(await git(repo.root, 'merge-tree', '--write-tree', original.head, worker))); }
        catch (e) {
          if (e instanceof GitError && e.code === 1) return { ...result, status: 'conflict', reason: 'The worktree conflicts with changes already on the original branch' };
          throw e;
        }
        const files = await changed(repo, original.head, merged, spec.paths);
        if (!files.length) throw new Error('The worktree has no remaining changes to integrate');
        await git(repo.root, 'diff', '--check', '--no-ext-diff', '--no-textconv', original.head, merged, '--');
        target = oid(line(await git(repo.root, 'commit-tree', merged, '-p', original.head, '-p', worker, '-m', `Integrate task ${spec.key}`)));
      }
      const pinned = await snapshot(repo);
      if (pinned.branch !== original.branch || pinned.head !== original.head) throw new Error('The original checkout moved during integration');
      const reverified = await this.verify(repo, j, path);
      if (reverified.status !== 'ready' || reverified.head !== worker) throw new Error('The task worktree changed during integration');
      const head = oid(line(await git(repo.root, 'rev-parse', '--verify', 'HEAD^{commit}')));
      if (head !== pinned.head || line(await git(repo.root, 'symbolic-ref', '--quiet', 'HEAD')) !== pinned.branch) throw new Error('The original checkout moved during integration');
      authorize?.();
      j.phase = 'integrating';
      j.applying = { from: pinned.head, target };
      writeAtomic(file, JSON.stringify(j));
      try {
        await fastForward(repo, pinned, target, authorize);
      } catch (e) {
        const still = await snapshot(repo).catch(() => undefined);
        if (still?.branch === pinned.branch && still.head === pinned.head) {
          j.phase = 'owned';
          delete j.applying;
          writeAtomic(file, JSON.stringify(j));
        }
        throw e;
      }
      return await this.complete(repo, j, file, path, result, target, authorize);
    } catch (e) {
      return { key: spec.key, repo: spec.repo, status: j?.phase === 'integrating' ? 'interrupted' : 'error', ...(j ? { base: j.base } : {}), ...(ownedPath ? { path: ownedPath } : {}), reason: errorText(e) };
    } finally { release?.(); }
  }
}
