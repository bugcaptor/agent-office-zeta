import { spawn } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, opendirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { track } from '../cli/orphans.ts';
import { childEnv, kill } from '../cli/process.ts';
import type { Access } from '../cli/types.ts';
import type { ScopedEdit } from '../cli/workspace.ts';
import { scopedFile } from '../device/worktree.ts';

const MAX_OUTPUT = 30_000;
const SKIP = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', '__pycache__']);

const str = (description: string) => ({ type: 'string', description });
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });

const READ = [
  tool('read_file', 'Read a text file. Lines are numbered.', { path: str('Path relative to the folder'), offset: { type: 'integer', description: 'First line, from 1' }, limit: { type: 'integer', description: 'Number of lines, default 1000' } }, ['path']),
  tool('list_dir', 'List a directory. Directories end with /.', { path: str('Path relative to the folder, "." for the folder itself') }, ['path']),
  tool('search', 'Search file contents with a JavaScript regular expression. Returns path:line: text.', { pattern: str('Regular expression'), path: str('Directory or file to search, default "."'), glob: str('Only file names ending with this, for example ".ts"') }, ['pattern']),
];
const STRICT_READ = [READ[0], READ[1], tool('search', 'Search for literal text (not a regular expression). Returns path:line: text.', { pattern: str('Literal text'), path: str('Directory or file to search, default "."'), glob: str('Optional filename suffix, for example ".ts"') }, ['pattern'])];
const WRITE = [
  tool('write_file', 'Create or overwrite a file.', { path: str('Path relative to the folder'), content: str('Full content') }, ['path', 'content']),
  tool('edit_file', 'Replace one exact occurrence of old_text in a file.', { path: str('Path relative to the folder'), old_text: str('Exact text that occurs once'), new_text: str('Replacement') }, ['path', 'old_text', 'new_text']),
];
const EXEC = [tool('run_command', 'Run a shell command in the folder. Stops after 10 minutes.', { command: str('Command') }, ['command'])];

/**
 * CLI와 달리 샌드박스가 없으므로, 명령 실행은 full 폴더에만 준다.
 * 파일 도구는 어느 권한에서든 폴더 밖으로 나가지 못한다.
 */
export const toolsFor = (access: Access): unknown[] => [...READ, ...(access === 'read' ? [] : WRITE), ...(access === 'full' ? EXEC : [])];
export const readOnlyTools = (): unknown[] => STRICT_READ;
export const scopedEditTools = (): unknown[] => [...STRICT_READ, ...WRITE];

/** Do not delegate a scoped write to the generic dispatcher (it can create files or execute commands). */
export function useScopedEditTool(name: string, args: any, scope: ScopedEdit, signal: AbortSignal): string {
  const { workspace: { folderPath }, paths, fileIds } = scope;
  if (name !== 'edit_file' && name !== 'write_file') {
    if (!STRICT_READ.some((t) => t.function.name === name)) throw new Error(`범위 제한 수정에서 쓸 수 없는 도구입니다: ${name}`);
    return useReadOnlyTool(name, args, folderPath, signal);
  }
  signal.throwIfAborted();
  const index = paths.indexOf(args?.path);
  if (index < 0) throw new Error('등록된 수정 파일 밖에는 쓸 수 없습니다');
  const { at, entry, id } = scopedFile(folderPath, paths[index]);
  if (id !== fileIds[index]) throw new Error('확인한 수정 파일이 바뀌었습니다');
  const fd = openSync(at, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const open = fstatSync(fd, { bigint: true });
    if (!open.isFile() || open.nlink !== 1n || open.dev !== entry.dev || open.ino !== entry.ino || realpathSync(at) !== at) throw new Error('수정 파일이 바뀌었습니다');
    let content: unknown = args.content;
    if (name === 'edit_file') {
      if (typeof args.old_text !== 'string' || !args.old_text || typeof args.new_text !== 'string') throw new Error('바꿀 텍스트가 올바르지 않습니다');
      if (open.size > MAX_READ_BYTES) throw new Error('수정 파일의 크기 한도를 넘었습니다');
      const old = readFileSync(fd, 'utf8');
      if (old.split(args.old_text).length !== 2) throw new Error('old_text는 정확히 한 번 나와야 합니다');
      content = old.replace(args.old_text, () => args.new_text);
    }
    if (typeof content !== 'string') throw new Error('저장할 텍스트가 올바르지 않습니다');
    const data = Buffer.from(content);
    for (let offset = 0; offset < data.length;) {
      const wrote = writeSync(fd, data, offset, data.length - offset, offset);
      if (!wrote) throw new Error('파일에 쓸 수 없습니다');
      offset += wrote;
    }
    ftruncateSync(fd, data.length);
    return '저장했습니다';
  } finally { closeSync(fd); }
}

// Separate, exhaustive dispatcher: no fall-through to generic shell/file-write tools.
// Reject symlinks, junctions, special files and Windows device/stream syntax. Never open for writing.
const MAX_READ_BYTES = 2_000_000;
function readPath(root: string, path: unknown, directory?: boolean) {
  if (typeof path !== 'string' || !path || path.length > 4096 || /[\\:\u0000-\u001f]/.test(path) || isAbsolute(path)) throw new Error('폴더 기준 상대 경로를 입력하세요');
  const parts = path === '.' ? [] : path.split('/');
  if (parts.some((p) => !p || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[. ]|$)/i.test(p))) throw new Error('지원하지 않는 상대 경로입니다');
  let at = root;
  for (const part of parts) {
    at = join(at, part);
    if (lstatSync(at).isSymbolicLink()) throw new Error('읽기 전용 도구는 링크를 따라가지 않습니다');
  }
  if (realpathSync(at) !== at) throw new Error('읽기 전용 도구는 리디렉션된 경로를 열지 않습니다');
  const st = lstatSync(at);
  if ((directory !== false && st.isDirectory()) || (directory !== true && st.isFile())) return { at, st };
  throw new Error('일반 파일 또는 디렉터리가 아닙니다');
}
function readText(root: string, path: string): string {
  const { at, st } = readPath(root, path, false);
  if (st.size > MAX_READ_BYTES) throw new Error('읽기 전용 도구의 파일 크기 한도를 넘었습니다');
  const fd = openSync(at, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || st.dev !== opened.dev || st.ino !== opened.ino || realpathSync(at) !== at || opened.size > MAX_READ_BYTES) throw new Error('파일이 바뀌었습니다');
    const data = Buffer.alloc(opened.size);
    return data.subarray(0, readSync(fd, data, 0, data.length, 0)).toString('utf8');
  } finally { closeSync(fd); }
}
function* readEntries(at: string) {
  const dir = opendirSync(at);
  try { for (let entry; (entry = dir.readSync());) yield entry; }
  finally { dir.closeSync(); }
}
function* scan(at: string, depth = 0): Generator<{ path: string; file: boolean }> {
  for (const d of readEntries(at)) {
    const path = join(at, d.name);
    yield { path, file: d.isFile() };
    if (depth < 40 && d.isDirectory() && !SKIP.has(d.name)) yield* scan(path, depth + 1);
  }
}
export function useReadOnlyTool(name: string, args: any, root: string, signal: AbortSignal): string {
  signal.throwIfAborted();
  if (!['read_file', 'list_dir', 'search'].includes(name)) throw new Error(`읽기 전용 실행에서 허용하지 않는 도구입니다: ${name}`);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('도구 인자가 올바르지 않습니다');
  switch (name) {
    case 'read_file': {
      const offset = args.offset ?? 1, limit = args.limit ?? 1000;
      if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('읽을 행 범위가 올바르지 않습니다 (최대 1000행)');
      const lines = readText(root, args.path).split('\n');
      return cut(lines.slice(offset - 1, offset - 1 + limit).map((l, i) => `${offset + i}\t${l}`).join('\n')) + (lines.length - offset + 1 > limit ? '\n… 다음 행이 있습니다' : '');
    }
    case 'list_dir': {
      const names: string[] = [];
      for (const d of readEntries(readPath(root, args.path, true).at)) {
        names.push(d.name + (d.isDirectory() ? '/' : ''));
        if (names.length === 1000) return cut(names.sort().join('\n')) + '\n… 목록 한도에 도달했습니다';
      }
      return cut(names.sort().join('\n') || '(비어 있음)');
    }
    case 'search': {
      if (typeof args.pattern !== 'string' || !args.pattern || args.pattern.length > 1024 || (args.glob !== undefined && typeof args.glob !== 'string')) throw new Error('찾을 텍스트 또는 접미사가 올바르지 않습니다');
      const { at, st } = readPath(root, args.path ?? '.');
      const hits: string[] = [], until = Date.now() + 2_000;
      let count = 0;
      for (const entry of st.isFile() ? [{ path: at, file: true }] : scan(at)) {
        if (++count > 5000 || Date.now() > until) { hits.push('… 탐색 한도에서 멈췄습니다. 범위를 좁히세요.'); break; }
        if (!entry.file || (args.glob && !basename(entry.path).endsWith(args.glob.replace(/^\*/, '')))) continue;
        const path = relative(root, entry.path).split(sep).join('/');
        let text: string;
        try { text = readText(root, path); } catch { continue; }
        if (text.includes('\0')) continue;
        for (const [i, line] of text.split('\n').entries()) {
          if (line.includes(args.pattern)) hits.push(`${path}:${i + 1}: ${line.trim().slice(0, 300)}`);
          if (hits.length >= 200) return cut(hits.join('\n') + '\n… 200건에서 멈췄습니다.');
        }
      }
      return cut(hits.join('\n') || '찾은 것이 없습니다');
    }
    default: throw new Error('허용하지 않는 도구입니다');
  }
}

/** 심볼릭 링크로 폴더를 벗어나는 경로도 막는다. */
export function inside(root: string, path: string): string {
  const full = isAbsolute(path) ? resolve(path) : resolve(root, path);
  let probe = full;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const real = join(realpathSync(probe), relative(probe, full));
  const base = realpathSync(root);
  if (real !== base && !real.startsWith(base.endsWith(sep) ? base : base + sep)) throw new Error(`폴더 밖의 경로입니다: ${path}`);
  return real;
}

const cut = (s: string): string => (s.length <= MAX_OUTPUT ? s : `${s.slice(0, MAX_OUTPUT / 2)}\n… ${s.length - MAX_OUTPUT}자 생략 …\n${s.slice(-MAX_OUTPUT / 2)}`);

function* files(dir: string): Generator<string> {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (d.isDirectory()) { if (!SKIP.has(d.name)) yield* files(join(dir, d.name)); }
    else if (d.isFile()) yield join(dir, d.name);
  }
}

function search(root: string, a: any): string {
  const re = new RegExp(a.pattern), at = inside(root, a.path || '.');
  const hits: string[] = [];
  const until = Date.now() + 15_000;
  for (const file of statSync(at).isFile() ? [at] : files(at)) {
    if (Date.now() > until) { hits.push('… 시간이 길어 여기서 멈췄습니다. 범위를 좁히세요.'); break; }
    if (a.glob && !basename(file).endsWith(String(a.glob).replace(/^\*/, ''))) continue;
    if (statSync(file).size > 2_000_000) continue;
    const text = readFileSync(file, 'utf8');
    if (text.includes('\0')) continue;
    for (const [i, line] of text.split('\n').entries()) if (re.test(line)) hits.push(`${relative(root, file)}:${i + 1}: ${line.trim().slice(0, 300)}`);
    if (hits.length >= 200) { hits.push('… 200건에서 멈췄습니다. 범위를 좁히세요.'); break; }
  }
  return hits.join('\n') || '찾은 것이 없습니다';
}

function run(command: string, cwd: string, signal: AbortSignal, runId = '', worktree = false): Promise<string> {
  return new Promise((done, fail) => {
    const before = Date.now(), child = spawn(command, { cwd, shell: true, env: childEnv({ AOZ_RUN: runId }, worktree), detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (runId) track(child, runId, before);
    let out = '';
    const add = (d: string): void => { out += d; if (out.length > MAX_OUTPUT * 4) out = out.slice(0, MAX_OUTPUT) + out.slice(-MAX_OUTPUT * 2); };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    const stop = (): void => kill(child, true);
    const timer = setTimeout(() => { add('\n[10분이 지나 중단함]'); stop(); }, 600_000);
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', fail);
    child.on('close', (code) => { clearTimeout(timer); signal.removeEventListener('abort', stop); done(`${cut(out)}\n[종료 코드 ${code}]`); });
  });
}

export async function useTool(name: string, args: any, root: string, access: Access, signal: AbortSignal, runId?: string, worktree = false): Promise<string> {
  if (!toolsFor(access).some((t: any) => t.function.name === name)) throw new Error(`이 폴더의 권한(${access})으로는 쓸 수 없는 도구입니다: ${name}`);
  switch (name) {
    case 'read_file': {
      const lines = readFileSync(inside(root, args.path), 'utf8').split('\n');
      const from = Math.max(1, args.offset ?? 1), n = args.limit ?? 1000;
      const more = lines.length - (from - 1 + n);
      return cut(lines.slice(from - 1, from - 1 + n).map((l, i) => `${from + i}\t${l}`).join('\n')) + (more > 0 ? `\n… ${more}줄 더 있음` : '');
    }
    case 'list_dir': return cut(readdirSync(inside(root, args.path), { withFileTypes: true }).map((d) => d.name + (d.isDirectory() ? '/' : '')).sort().join('\n') || '(비어 있음)');
    case 'search': return cut(search(realpathSync(root), args));
    case 'write_file': { const f = inside(root, args.path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, args.content); return '저장했습니다'; }
    case 'edit_file': {
      const f = inside(root, args.path), text = readFileSync(f, 'utf8'), n = text.split(args.old_text).length - 1;
      if (!args.old_text || n !== 1) throw new Error(`old_text가 ${n}번 나옵니다. 정확히 한 번 나와야 합니다.`);
      writeFileSync(f, text.replace(args.old_text, () => args.new_text));
      return '고쳤습니다';
    }
    default: return run(args.command, root, signal, runId, worktree);
  }
}
