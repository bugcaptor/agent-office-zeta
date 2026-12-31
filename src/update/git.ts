import { spawn } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { devNull, homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitSha } from './daemon.ts';
import { owned, removeTree, WINDOWS } from './platform.ts';
import { bounded, durable, MAX_BUNDLE, PACKAGE, safePath, sha, stable, verifyTree, type Release } from './release.ts';

export interface GitSource { source: string; remote: string; branch: string | null; localIdentity?: string }
export interface GitCandidate { sha: string; version: string; branch: string }
const COMMAND = fileURLToPath(new URL('./git-command.ts', import.meta.url));
const noFollow = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const gitBranch = (v: string): boolean => v.length > 0 && v.length <= 200 && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(v) &&
  !v.includes('..') && !v.endsWith('.') && v.split('/').every((s) => s && !s.startsWith('.') && !s.endsWith('.lock'));
const MAX_GIT = 512 * 1024 * 1024;
const MAX_CONFIG = 256 * 1024;
const MAX_OUTPUT = 1024 * 1024;
const CHARS = /^[\x20-\x7e]+$/;
const privateDirectory = (path: string): void => {
  const s = lstatSync(path);
  if (!s.isDirectory() || !owned(s, 0o022)) throw new Error('로컬 Git 디렉터리는 현재 사용자 소유이며 다른 사용자가 쓸 수 없어야 합니다');
};

interface CommandOptions { input?: Buffer; limit?: number; timeout?: number; disk?: () => void; allowFailure?: boolean; signal?: AbortSignal; ssh?: boolean }
/** Do not include process output, repository strings, environment settings or command arguments in status/logs. */
async function run(program: 'git' | 'npm', args: string[], cwd: string, home: string, options: CommandOptions = {}): Promise<{ out: Buffer; code: number }> {
  if (options.signal?.aborted) throw new Error('Git 관리 프로그램이 종료 중입니다');
  // Git for Windows cannot open Node's name for the null device.
  const none = WINDOWS ? '/dev/null' : devNull;
  const environment: NodeJS.ProcessEnv = {
    // Its ssh finds known_hosts and keys through HOME, not through the account, and cannot reach the
    // Windows agent. Only for SSH, use the user's own .ssh there.
    PATH: process.env.PATH, HOME: WINDOWS && options.ssh ? homedir() : home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, TMPDIR: home, ...(WINDOWS ? { TEMP: home, TMP: home } : {}),
    LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: none, GIT_CONFIG_GLOBAL: none,
    GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_CEILING_DIRECTORIES: dirname(cwd),
    // 키와 별칭은 사용자의 ssh 설정을 따른다. git push가 되는 저장소면 여기서도 읽힌다. 명령줄에 준 값이 설정보다 앞선다.
    GIT_SSH_COMMAND: 'ssh -o ControlMaster=no -o ControlPath=none -o PermitLocalCommand=no -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ConnectTimeout=12 -o ClearAllForwardings=yes',
    GIT_SSH_VARIANT: 'ssh', SSH_AUTH_SOCK: program === 'git' ? process.env.SSH_AUTH_SOCK : undefined,
  };
  return await new Promise((ok, no) => {
    const child = spawn(process.execPath, [COMMAND, program, ...args], { cwd, env: environment, stdio: ['pipe', 'pipe', 'ignore', 'ipc'], windowsHide: true });
    const output: Buffer[] = [];
    let size = 0, reason: string | undefined;
    const stop = (message: string): void => {
      if (reason) return;
      reason = message;
      if (child.connected) child.disconnect();
    };
    const abort = (): void => stop('관리 프로그램이 종료 중입니다');
    options.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('시간 제한을 넘었습니다'), options.timeout ?? 30_000);
    const disk = options.disk && setInterval(() => { try { options.disk!(); } catch { stop('저장소 크기 한도를 넘었습니다'); } }, 500);
    const done = (): void => { options.signal?.removeEventListener('abort', abort); clearTimeout(timer); if (disk) clearInterval(disk); };
    child.stdin!.on('error', () => {});
    child.stdin!.end(options.input);
    child.stdout!.on('data', (chunk: Buffer) => {
      if (reason) return;
      size += chunk.length;
      if (size > (options.limit ?? MAX_OUTPUT)) stop('출력 한도를 넘었습니다');
      else output.push(chunk);
    });
    child.once('error', () => { done(); no(new Error(`${program} 실행 파일 또는 실행 환경을 확인하세요`)); });
    child.once('close', (code) => {
      done();
      if (reason || code === null || (code !== 0 && !options.allowFailure)) no(new Error(`${program}: ${reason ?? '명령이 실패했습니다 (연결, 권한 또는 저장소 상태 확인)'}`));
      else ok({ out: Buffer.concat(output), code });
    });
  });
}
const settings = (home: string): string[] => ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always',
  '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'credential.helper=', '-c', 'core.askPass=',
  '-c', `core.hooksPath=${join(home, 'no-hooks')}`, '-c', 'init.templateDir=', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
  '-c', 'fetch.fsckObjects=true', '-c', 'fetch.unpackLimit=1', '-c', 'fetch.recurseSubmodules=false', ...(WINDOWS ? ['-c', 'core.longpaths=true'] : [])];
const git = (args: string[], cwd: string, home: string, options?: CommandOptions) => run('git', [...settings(home), ...args], cwd, home, options);

function localOrigin(path: string): string {
  const dot = join(path, '.git');
  if (!existsSync(dot)) { privateDirectory(path); return join(path, 'config'); } // bare checkout
  const st = lstatSync(dot);
  if (st.isDirectory()) { privateDirectory(dot); return join(dot, 'config'); }
  const gitdir = /^gitdir: ([^\r\n\u0000]+)\r?\n?$/.exec(bounded(dot, 4096).toString('utf8'))?.[1];
  if (!gitdir) throw new Error('로컬 Git 체크아웃의 gitdir가 올바르지 않습니다');
  let common = resolve(path, gitdir);
  privateDirectory(common);
  if (existsSync(join(common, 'commondir'))) {
    const entry = /^([^\r\n\u0000]+)\r?\n?$/.exec(bounded(join(common, 'commondir'), 4096).toString('utf8'))?.[1];
    if (!entry) throw new Error('로컬 Git 체크아웃의 공유 경로가 올바르지 않습니다');
    common = resolve(common, entry); privateDirectory(common);
  }
  return join(common, 'config');
}

function localFile(url: URL): Pick<GitSource, 'remote' | 'localIdentity'> {
  if (url.hostname || url.username || url.password || url.search || url.hash) throw new Error('file URL은 이 기기의 로컬 bare Git 경로여야 합니다');
  const path = realpathSync(fileURLToPath(url));
  privateDirectory(path); privateDirectory(join(path, 'objects'));
  const head = bounded(join(path, 'HEAD'), 1024).toString('utf8').trim();
  if (!/^ref: refs\/heads\/.+$/.test(head) && !gitSha(head)) throw new Error('file URL에서 bare Git 저장소 HEAD를 찾지 못했습니다');
  const s = lstatSync(path, { bigint: true });
  return { remote: pathToFileURL(path).href, localIdentity: `${s.dev}:${s.ino}` };
}

const remotePath = (p: string): boolean => /^\/?[A-Za-z0-9._~@+-]+(?:\/[A-Za-z0-9._~@+-]+)*\/?$/.test(p) &&
  p.split('/').every((s) => s !== '.' && s !== '..');
function canonicalRemote(raw: string, checkout?: string): Pick<GitSource, 'remote' | 'localIdentity'> {
  if (!raw || raw.length > 4096 || /[\x00-\x1F\x7F]/.test(raw)) throw new Error('Git 원격 주소 형식이 맞지 않습니다');
  if (/^file:\/\/\//i.test(raw)) return localFile(new URL(raw));
  if (checkout && (isAbsolute(raw) || /^\.{1,2}\//.test(raw))) return localFile(pathToFileURL(resolve(checkout, raw)));
  if (/^(https|ssh):\/\//i.test(raw)) {
    // Validate the original URL components before URL normalization can erase credentials or dot segments.
    const parsed = /^(https|ssh):\/\/([^/]+)(\/.*)$/i.exec(raw);
    if (!parsed || !remotePath(parsed[3])) throw new Error('Git 원격에는 일반 HTTPS/SSH 저장소 경로만 사용할 수 있습니다');
    const [, scheme, authority, path] = parsed;
    const protocol = scheme.toLowerCase();
    const host = /^(?:([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})@)?(\[[a-fA-F0-9:]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)(?::([0-9]{1,5}))?$/.exec(authority);
    if (!host || (protocol === 'https' && host[1]) || (host[3] && (Number(host[3]) < 1 || Number(host[3]) > 65535))) throw new Error('Git 원격 주소에 비밀번호·HTTPS 사용자명 또는 올바르지 않은 호스트를 넣을 수 없습니다');
    const port = host[3] ? Number(host[3]) : null;
    return { remote: `${protocol}://${host[1] ? `${host[1]}@` : ''}${host[2].toLowerCase()}${port && port !== (protocol === 'https' ? 443 : 22) ? `:${port}` : ''}${path}` };
  }
  const scp = /^(?:([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})@)?([A-Za-z0-9][A-Za-z0-9.-]*):([^:]+)$/.exec(raw);
  if (scp && remotePath(scp[3])) return { remote: `${scp[1] ? `${scp[1]}@` : ''}${scp[2].toLowerCase()}:${scp[3]}` };
  if (checkout && !raw.includes(':')) return localFile(pathToFileURL(resolve(checkout, raw)));
  throw new Error('지원하지 않는 Git 원격입니다 (HTTPS, SSH 또는 이 기기의 file:// bare 저장소만 허용)');
}

export async function resolveGitSource(source: string, branch: string | null, signal?: AbortSignal): Promise<GitSource> {
  if (typeof source !== 'string' || !source || source.length > 4096 || /[\x00-\x1f\x7f]/.test(source) || (branch !== null && (typeof branch !== 'string' || !gitBranch(branch)))) throw new Error('Git 공급원 또는 브랜치 형식이 맞지 않습니다');
  if (!isAbsolute(source)) {
    const remote = canonicalRemote(source);
    return { source: remote.remote, ...remote, branch };
  }
  const path = realpathSync(source);
  privateDirectory(path);
  const config = localOrigin(path), home = mkdtempSync(join(tmpdir(), 'aoz-git-config-'));
  try {
    const { out } = await git(['config', '--file', '-', '--no-includes', '--null', '--get-all', 'remote.origin.url'], home, home,
      { limit: 8192, input: bounded(config, MAX_CONFIG), signal });
    const fields = out.toString('utf8').split('\0');
    if (fields.length !== 2 || fields[1] !== '') throw new Error('로컬 Git 저장소에는 단일 origin URL이 필요합니다');
    return { source: path, ...canonicalRemote(fields[0], path), branch };
  } finally { removeTree(home); }
}

function packSize(objects: string): number {
  const dir = join(objects, 'pack');
  let total = 0;
  for (const name of readdirSync(dir)) {
    let st;
    try { st = lstatSync(join(dir, name)); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
    if (!st.isFile()) throw new Error('Git 팩이 올바른 일반 파일이 아닙니다');
    total += st.size;
    if (total > MAX_GIT) throw new Error('Git 객체 저장소 크기 한도를 넘었습니다');
  }
  return total;
}

function npmSize(root: string): void {
  const pending = [root]; let bytes = 0, entries = 0;
  for (let i = 0; i < pending.length; i++) {
    let names;
    try { names = readdirSync(pending[i], { withFileTypes: true }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
    for (const ent of names) {
      const path = join(pending[i], ent.name);
      if (++entries > 40_000) throw new Error('npm 저장소 파일 개수 한도를 넘었습니다');
      if (ent.isDirectory()) pending.push(path);
      else if (ent.isFile()) {
        try { bytes += lstatSync(path).size; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        if (bytes > MAX_GIT) throw new Error('npm 저장소 크기 한도를 넘었습니다');
      }
    }
  }
}

/** The file transport must never execute upload-pack against a repository-controlled config,
 *  hook, or alternates. Recreate only plain objects and branch refs in an initialized sandbox. */
function localSnapshot(source: string, target: string): void {
  const old = fileURLToPath(source);
  let size = 0, entries = 0;
  const buffer = Buffer.alloc(64 * 1024);
  const copy = (from: string, to: string, limit: number): void => {
    const fd = openSync(from, noFollow);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > limit || (size += st.size) > MAX_GIT || ++entries > 100_000) throw new Error('로컬 Git 원격 객체의 형식 또는 한도가 맞지 않습니다');
      const out = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
      try {
        let left = st.size;
        while (left > 0) {
          const n = readSync(fd, buffer, 0, Math.min(buffer.length, left), null);
          if (!n) throw new Error('로컬 Git 원격 객체가 복사 중 바뀌었습니다');
          left -= n;
          for (let pos = 0; pos < n;) pos += writeSync(out, buffer, pos, n - pos);
        }
        if (readSync(fd, buffer, 0, 1, null)) throw new Error('로컬 Git 원격 객체가 복사 중 바뀌었습니다');
      } finally { closeSync(out); }
    } finally { closeSync(fd); }
  };
  const refs = (prefix: string, depth = 0): void => {
    if (depth > 32) throw new Error('로컬 Git 원격 참조의 깊이 한도를 넘었습니다');
    const from = join(old, prefix), to = join(target, prefix);
    if (!existsSync(from)) return;
    privateDirectory(from);
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const ent of readdirSync(from, { withFileTypes: true })) {
      if (++entries > 100_000) throw new Error('로컬 Git 원격 참조의 개수 한도를 넘었습니다');
      if (!gitBranch(ent.name)) continue; // skip obsolete locks and invalid names
      if (ent.isDirectory()) refs(`${prefix}/${ent.name}`, depth + 1);
      else if (ent.isFile()) copy(join(from, ent.name), join(to, ent.name), 1024);
    }
  };
  copy(join(old, 'HEAD'), join(target, 'HEAD'), 1024);
  if (existsSync(join(old, 'packed-refs'))) copy(join(old, 'packed-refs'), join(target, 'packed-refs'), MAX_OUTPUT);
  if (existsSync(join(old, 'refs'))) { privateDirectory(join(old, 'refs')); refs('refs/heads'); }
  for (const pack of readdirSync(join(old, 'objects'), { withFileTypes: true })) {
    if ((!/^[a-f0-9]{2}$/.test(pack.name) && pack.name !== 'pack') || !pack.isDirectory()) continue;
    const from = join(old, 'objects', pack.name), to = join(target, 'objects', pack.name);
    privateDirectory(from);
    mkdirSync(to, { mode: 0o700, recursive: true });
    for (const ent of readdirSync(from, { withFileTypes: true })) {
      if (!(pack.name === 'pack' ? /^pack-[a-f0-9]{40}\.(pack|idx)$/.test(ent.name) : /^[a-f0-9]{38}$/.test(ent.name))) continue;
      copy(join(from, ent.name), join(to, ent.name), MAX_GIT);
    }
  }
}

function tip(out: Buffer, branch: string | null): { branch: string; sha: string } {
  const lines = out.toString('utf8').trimEnd().split('\n');
  if (branch === null) {
    const symbolic = /^ref: refs\/heads\/([^\t]+)\tHEAD$/.exec(lines[0])?.[1];
    if (!symbolic || !gitBranch(symbolic)) throw new Error('원격 기본 브랜치를 자동으로 확인하지 못했습니다');
    branch = symbolic;
    if (lines.length !== 2 || !lines[1].endsWith('\tHEAD')) throw new Error('원격 기본 브랜치 끝이 올바르지 않습니다');
    lines[0] = lines[1].replace(/\tHEAD$/, `\trefs/heads/${branch}`); lines.length = 1;
  }
  const [oid, ref, extra] = lines[0].split('\t');
  if (lines.length !== 1 || !gitSha(oid) || extra !== undefined || ref !== `refs/heads/${branch}`) throw new Error('원격 브랜치에서 확인할 커밋을 찾지 못했습니다');
  return { branch, sha: oid };
}

const plain = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const npmName = (v: string): boolean => v.length <= 214 && /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/.test(v) && !['constructor', 'prototype'].includes(v);
const npmVersion = (v: unknown): v is string => typeof v === 'string' && v.length < 120 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.\-]+)?(?:\+[0-9A-Za-z.\-]+)?$/.test(v);
const depPath = (v: string): boolean => v.startsWith('node_modules/') && v.slice(13).split('/node_modules/').every(npmName);
const depKeys = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
function dependencyMap(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!plain(value) || !Object.entries(value).every(([key, range]) => npmName(key) && typeof range === 'string' && range.length < 130 && /^[0-9xXvV.*^~<>=| +\-]+$/.test(range))) throw new Error('잠금 파일에는 npm 레지스트리의 버전 범위만 허용합니다');
  return value;
}
function projection(value: any): Record<string, unknown> {
  return Object.fromEntries(depKeys.map((k) => [k, Object.fromEntries(Object.entries(dependencyMap(value[k])).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))]));
}
function locked(pkg: any, lock: any): { pkg: any; lock: any } {
  if (!plain(pkg) || !plain(lock) || pkg.name !== PACKAGE || !stable(pkg.version) || lock.name !== PACKAGE || lock.version !== pkg.version || lock.lockfileVersion !== 3 ||
      !plain(lock.packages) || Object.keys(lock.packages).length > 2048 || !plain(lock.packages['']) || lock.packages[''].name !== PACKAGE || lock.packages[''].version !== pkg.version ||
      JSON.stringify(projection(pkg)) !== JSON.stringify(projection(lock.packages[''])) || pkg.workspaces || pkg.overrides || pkg.bundleDependencies || pkg.bundledDependencies) throw new Error('실행 패키지와 npm v3 잠금 파일이 일치하지 않거나 지원하지 않는 기능을 사용합니다');
  const root = { name: pkg.name, version: pkg.version, private: true, ...projection(pkg) };
  const packages: Record<string, unknown> = { '': root };
  for (const [path, item] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!depPath(path) || !safePath(path) || !plain(item) || item.link || item.inBundle || item.hasShrinkwrap || item.bundleDependencies || item.bundledDependencies || item.name || !npmVersion(item.version) ||
        typeof item.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)) throw new Error('잠금 파일의 npm 패키지 경로, 출처 또는 무결성 값이 올바르지 않습니다');
    const name = path.slice(13).split('/node_modules/').at(-1)!;
    if (item.resolved !== `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${item.version}.tgz`) throw new Error('npm 공개 레지스트리의 고정 tarball만 허용합니다');
    const flags = ['dev', 'optional', 'devOptional', 'peer', 'hasInstallScript'].filter((k) => item[k] === true).map((k) => [k, true]);
    const arrays = ['os', 'cpu', 'libc'].filter((k) => item[k] !== undefined).map((k) => {
      if (!Array.isArray(item[k]) || !item[k].every((u: unknown) => typeof u === 'string' && /^!?[a-z0-9_]{1,80}$/.test(u))) throw new Error('잠금 npm 플랫폼 조건이 올바르지 않습니다');
      return [k, item[k]];
    });
    const peers = item.peerDependenciesMeta;
    if (peers !== undefined && (!plain(peers) || !Object.entries(peers).every(([k, v]) => npmName(k) && plain(v) && typeof v.optional === 'boolean'))) throw new Error('잠금 npm peer 조건이 올바르지 않습니다');
    packages[path] = { version: item.version, resolved: item.resolved, integrity: item.integrity, ...projection(item), ...Object.fromEntries([...flags, ...arrays]),
      ...(peers === undefined ? {} : { peerDependenciesMeta: Object.fromEntries(Object.entries<Record<string, unknown>>(peers).map(([k, v]) => [k, { optional: v.optional }])) }) };
  }
  return { pkg: root, lock: { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages } };
}

/** One private, isolated Git object store per managed installation. Never invokes Git in a user's checkout. */
export class GitRepository {
  private readonly workDir: string;
  private readonly home: string;
  private readonly repo: string;
  private readonly signal: AbortSignal | undefined;
  private ready: Promise<unknown> | undefined;
  constructor(workDir: string, signal?: AbortSignal) {
    this.workDir = resolve(workDir);
    this.signal = signal;
    this.home = join(this.workDir, 'home');
    this.repo = join(this.workDir, 'objects.git');
  }
  private init(): Promise<unknown> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      mkdirSync(this.workDir, { recursive: true, mode: 0o700 }); privateDirectory(this.workDir);
      mkdirSync(this.home, { recursive: true, mode: 0o700 }); privateDirectory(this.home);
      if (existsSync(this.repo)) privateDirectory(this.repo);
      else await git(['init', '--bare', '--object-format=sha1', this.repo], this.workDir, this.home, { signal: this.signal });
    })().catch((e) => { this.ready = undefined; throw e; });
    return this.ready;
  }
  private cmd(args: string[], options?: CommandOptions) { return git(['--git-dir', this.repo, ...args], this.workDir, this.home, { ...options, signal: this.signal }); }
  private async blob(spec: string, limit: number): Promise<Buffer> { return (await this.cmd(['cat-file', 'blob', spec], { limit })).out; }
  private async commit(candidate: string): Promise<void> {
    if (!gitSha(candidate) || (await this.cmd(['rev-parse', '--verify', `${candidate}^{commit}`], { limit: 256 })).out.toString().trim() !== candidate) throw new Error('확인한 Git 커밋과 객체가 일치하지 않습니다');
  }
  async check(pinned: GitSource): Promise<GitCandidate> {
    await this.init();
    const source = await resolveGitSource(pinned.source, pinned.branch, this.signal);
    if (source.remote !== pinned.remote || source.localIdentity !== pinned.localIdentity) throw new Error('설정한 Git origin이 바뀌었습니다. 로컬 관리자 신뢰 승인이 필요합니다');
    let remote = pinned.remote, scratch: string | undefined;
    const ssh = !/^(?:https|file):/.test(remote);
    try {
      if (remote.startsWith('file://')) {
        scratch = mkdtempSync(join(this.workDir, 'file-'));
        await git(['init', '--bare', '--object-format=sha1', scratch], this.workDir, this.home, { signal: this.signal });
        localSnapshot(remote, scratch);
        const current = localFile(new URL(remote));
        if (current.localIdentity !== pinned.localIdentity) throw new Error('설정한 로컬 Git 원격이 바뀌었습니다');
        remote = pathToFileURL(scratch).href;
      }
      const ref = source.branch === null ? 'HEAD' : `refs/heads/${source.branch}`;
      const listed = await this.cmd(['ls-remote', '--symref', '--', remote, ref], { limit: 8192, ssh });
      const found = tip(listed.out, source.branch);
      const budget = (): void => { packSize(join(this.repo, 'objects')); };
      budget();
      await this.cmd(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', '--', remote,
        `+${found.sha}:refs/aoz/fetched`], { timeout: 60_000, disk: budget, ssh });
      budget();
      const fetched = (await this.cmd(['rev-parse', '--verify', 'refs/aoz/fetched'], { limit: 256 })).out.toString().trim();
      if (fetched !== found.sha) throw new Error('원격에서 확인한 Git SHA와 가져온 참조가 일치하지 않습니다');
      await this.commit(found.sha);
      const pkg = JSON.parse((await this.blob(`${found.sha}:package.json`, MAX_CONFIG)).toString('utf8'));
      if (pkg?.name !== PACKAGE || !stable(pkg?.version)) throw new Error('확인한 Git 커밋에 올바른 AOZ 패키지 이름과 버전이 없습니다');
      return { ...found, version: pkg.version };
    } finally { if (scratch) removeTree(scratch); }
  }
  async isAncestor(older: string, newer: string): Promise<boolean> {
    if (!gitSha(older) || !gitSha(newer)) return false;
    await this.init();
    return (await this.cmd(['merge-base', '--is-ancestor', older, newer], { allowFailure: true, limit: 8192 })).code === 0;
  }
  async stage(target: string, candidate: GitCandidate): Promise<Release> {
    await this.init(); await this.commit(candidate.sha);
    const listing = (await this.cmd(['ls-tree', '-r', '-z', candidate.sha, '--', 'bin', 'src', 'web', 'package.json', 'package-lock.json'])).out.toString('utf8').split('\0');
    if (listing.pop() !== '' || listing.length > 10_000) throw new Error('Git 실행 파일 목록이 올바르지 않습니다');
    const seen = new Set<string>();
    const entries = listing.map((line) => {
      const entry = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
      if (!entry) throw new Error('Git 릴리스에는 링크, 서브모듈, 특수 파일을 넣을 수 없습니다');
      const [, oid, name] = entry;
      if (!(name === 'package-lock.json' || (safePath(name) && !name.startsWith('node_modules/'))) || seen.has(name.toLowerCase()) || !CHARS.test(name) || /\.(?:node|dll|dylib|so)$/i.test(name)) throw new Error('Git 실행 파일 경로를 지원하지 않거나 이름이 겹칩니다');
      seen.add(name.toLowerCase());
      return { oid, name };
    });
    if (!['package.json', 'package-lock.json', 'bin/aoz.mjs', 'src/main.ts', 'src/util.ts', 'web/index.html'].every((f) => entries.some((e) => e.name === f))) throw new Error('Git 커밋에 필수 실행 파일이 없습니다');
    const all = (await this.cmd(['cat-file', '--batch'], { limit: MAX_BUNDLE, input: Buffer.from(entries.map((e) => e.oid + '\n').join('')) })).out;
    let index = 0;
    const contents = new Map<string, Buffer>();
    for (const { oid, name } of entries) {
      const end = all.indexOf(10, index);
      const m = /^([a-f0-9]{40}) blob (\d+)$/.exec(all.toString('ascii', index, end));
      if (end < 0 || m?.[1] !== oid) throw new Error('Git 커밋의 파일 객체가 일치하지 않습니다');
      const size = Number(m[2]), last = end + 1 + size;
      if (!Number.isSafeInteger(size) || last >= all.length || all[last] !== 10) throw new Error('Git 파일 객체 길이가 올바르지 않습니다');
      contents.set(name, all.subarray(end + 1, last)); index = last + 1;
    }
    if (index !== all.length) throw new Error('Git 파일 목록과 객체가 일치하지 않습니다');
    const pkg = JSON.parse(contents.get('package.json')!.toString('utf8'));
    const version = /^export const VERSION = ['"]([^'"\r\n]+)['"];?\r?$/m.exec(contents.get('src/util.ts')!.toString('utf8'))?.[1];
    if (!stable(candidate.version) || pkg?.version !== candidate.version || version !== candidate.version) throw new Error('Git 커밋의 표시 버전과 실행 버전이 일치하지 않습니다');
    const npm = locked(pkg, JSON.parse(contents.get('package-lock.json')!.toString('utf8')));
    contents.delete('package-lock.json');
    const install = mkdtempSync(join(this.workDir, 'npm-'));
    try {
      writeFileSync(join(install, 'package.json'), JSON.stringify(npm.pkg), { mode: 0o600 });
      writeFileSync(join(install, 'package-lock.json'), JSON.stringify(npm.lock), { mode: 0o600 });
      const noDeps = Object.entries<any>(npm.lock.packages).every(([name, item]) => !name || item.dev);
      await run('npm', ['ci', '--ignore-scripts', '--omit=dev', '--bin-links=false', '--no-audit', '--no-fund', '--no-update-notifier',
        '--registry=https://registry.npmjs.org/', `--userconfig=${join(install, 'user.npmrc')}`, `--globalconfig=${join(install, 'global.npmrc')}`, `--cache=${join(install, 'cache')}`,
        '--fetch-retries=0', '--fetch-timeout=30000', '--loglevel=error', '--logs-max=0', ...(noDeps ? ['--offline'] : [])], install, this.home,
        { timeout: 120_000, disk: () => npmSize(install), signal: this.signal });
      npmSize(install);
      let budget = MAX_BUNDLE;
      const walk = (name: string, depth = 0): void => {
        if (depth > 32 || (name !== 'node_modules' && (!safePath(name) || /\.(?:node|dll|dylib|so)$/i.test(name)))) throw new Error('지원하지 않는 npm 실행 파일 경로입니다');
        const file = join(install, name), st = lstatSync(file);
        if (st.isDirectory()) {
          for (const ent of readdirSync(file)) if (!(name === 'node_modules' && ent === '.package-lock.json')) walk(`${name}/${ent}`, depth + 1);
        } else if (st.isFile() && !contents.has(name) && !seen.has(name.toLowerCase()) && contents.size < 10_000 && st.size <= budget) {
          const data = bounded(file, budget);
          seen.add(name.toLowerCase()); contents.set(name, data); budget -= data.length;
        } else throw new Error('npm 실행 파일의 형식 또는 크기가 올바르지 않습니다');
      };
      if (existsSync(join(install, 'node_modules'))) walk('node_modules');
      const packageFiles = new Set<string>();
      const installed = (prefix: string, depth = 0): void => {
        if (depth > 16) throw new Error('잠금 npm 패키지 깊이 한도를 넘었습니다');
        const modules = join(install, prefix);
        if (!existsSync(modules)) return;
        const packageDir = (name: string): void => {
          const path = `${prefix}/${name}`, file = `${path}/package.json`, item = npm.lock.packages[path];
          const data = contents.get(file), manifest = data && JSON.parse(data.toString('utf8'));
          if (!npmName(name) || !item || item.dev || manifest?.name !== name || manifest?.version !== item.version) throw new Error('잠금 파일과 설치된 npm 패키지 버전이나 경로가 일치하지 않습니다');
          packageFiles.add(path);
          installed(`${path}/node_modules`, depth + 1);
        };
        for (const f of readdirSync(modules, { withFileTypes: true })) {
          if (f.name === '.package-lock.json') continue;
          if (!f.isDirectory()) throw new Error('npm 패키지 경로가 일반 디렉터리가 아닙니다');
          if (f.name.startsWith('@')) {
            for (const name of readdirSync(join(modules, f.name))) packageDir(`${f.name}/${name}`);
          } else packageDir(f.name);
        }
      };
      installed('node_modules');
      for (const [name, item] of Object.entries<any>(npm.lock.packages)) {
        if (name && !item.dev && !item.optional && !packageFiles.has(name)) throw new Error('잠금 파일에 필요한 npm 패키지가 설치되지 않았습니다');
      }
      const paths = [...contents.keys()].sort();
      let bytes = 2;
      for (const name of paths) bytes += 4 * Math.ceil(contents.get(name)!.length / 3) + name.length + 9;
      if (bytes > MAX_BUNDLE) throw new Error('Git 실행 파일 묶음 크기 한도를 넘었습니다');
      const release = { version: candidate.version, sha256: sha(Buffer.from(JSON.stringify(paths.map((name) => [name, contents.get(name)!.toString('base64')])))) };
      mkdirSync(target, { mode: 0o700 });
      try {
        for (const name of paths) {
          const file = join(target, name);
          mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
          writeFileSync(file, contents.get(name)!, { mode: 0o600, flag: 'wx', flush: true });
        }
        durable(join(target, '.verified.json'), { ...release, paths });
        verifyTree(target, paths, release);
        return release;
      } catch (e) { removeTree(target); throw e; }
    } finally { removeTree(install); }
  }
}
