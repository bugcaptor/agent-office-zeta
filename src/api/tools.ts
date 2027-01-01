import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { track } from '../cli/orphans.ts';
import { childEnv, kill } from '../cli/process.ts';
import type { Access } from '../cli/types.ts';
import { ownedDir } from '../device/transfers.ts';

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

export async function useTool(name: string, args: any, root: string, access: Access, signal: AbortSignal, runId?: string, worktree = false, delivery?: string): Promise<string> {
  if (!toolsFor(access).some((t: any) => t.function.name === name)) throw new Error(`이 폴더의 권한(${access})으로는 쓸 수 없는 도구입니다: ${name}`);
  switch (name) {
    case 'read_file': {
      // 가져온 시안은 폴더 밖의 이 작업 자리에 있다. 읽기만 한다.
      let copy: string | undefined;
      if (delivery && isAbsolute(args.path)) try { const dir = ownedDir(delivery); if (dir) copy = inside(dir, args.path); } catch { /* 폴더 안의 경로로 본다 */ }
      const lines = readFileSync(copy ?? inside(root, args.path), 'utf8').split('\n');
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
