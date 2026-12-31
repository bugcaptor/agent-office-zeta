import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve, sep, matchesGlob } from 'node:path';
import ignore from 'ignore';
import { parseDocument } from 'yaml';
import { SKILL_NAME, SKILL_PAGE, skillHint, type SkillIssue, type SkillItem } from '../cli/skills.ts';
import { HttpError, sha256 } from '../util.ts';

const FRONT = 8192, FILE = 128 * 1024, CONFIG = 64 * 1024, ENTRIES = 1536, FILES = 192, DEPTH = 12;
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
const fault = (issue: SkillIssue) => Object.assign(new Error(issue), { issue });
const issueOf = (e: unknown): SkillIssue => (e as { issue?: SkillIssue })?.issue ?? 'unreadable';
const sig = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const inode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const posix = (s: string) => s.split(sep).join('/');
const within = (base: string, path: string) => { const r = relative(base, path); return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r); };

/** Reject links at every component, including replaced registered roots and Windows junctions. */
function plain(path: string): BigIntStats {
  const root = parse(path).root;
  if (!root || normalize(path) !== path) throw fault('unsupported-source');
  let at = root, info = lstatSync(at, { bigint: true });
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    if (!info.isDirectory()) throw fault('unreadable');
    at = join(at, part);
    info = lstatSync(at, { bigint: true });
    if (info.isSymbolicLink()) throw fault('link-skipped');
  }
  if (relative(path, realpathSync.native(path))) throw fault('link-skipped');
  return info;
}

/** Check the opened inode before reading bytes. Never open pipes/devices or multi-link files as metadata. */
function localFile(path: string, cap: number, prefix = cap): { bytes: Buffer; signature: string } | null {
  let before: BigIntStats;
  try { before = plain(path); } catch (e) { if (missing(e)) return null; throw e; }
  if (!before.isFile() || before.nlink !== 1n) throw fault('unsupported-source');
  if (before.size > BigInt(cap)) throw fault('limit-reached');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true }), signature = sig(before);
    if (!opened.isFile() || opened.nlink !== 1n || sig(opened) !== signature || sig(plain(path)) !== signature) throw fault('unreadable');
    const bytes = Buffer.alloc(Math.min(Number(opened.size), prefix));
    let n = 0;
    while (n < bytes.length) {
      const read = readSync(fd, bytes, n, bytes.length - n, n);
      if (!read) throw fault('unreadable');
      n += read;
    }
    if (sig(fstatSync(fd, { bigint: true })) !== signature || sig(plain(path)) !== signature) throw fault('unreadable');
    return { bytes, signature };
  } finally { closeSync(fd); }
}

function json(path: string): Record<string, unknown> {
  const file = localFile(path, CONFIG);
  if (!file) return {};
  const value: unknown = JSON.parse(file.bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('unreadable');
  return value as Record<string, unknown>;
}

type Rule = { disabled: (path: string, base: string) => boolean };
function rules(settings: Record<string, unknown>, issues: Set<SkillIssue>): Rule {
  if (settings.packages !== undefined && (!Array.isArray(settings.packages) || settings.packages.length)) issues.add('unsupported-source');
  const entries = settings.skills ?? [];
  if (!Array.isArray(entries) || entries.length > 128 || !entries.every((e) => typeof e === 'string' && e.length <= 300)) throw fault('unreadable');
  const patterns = entries as string[];
  if (patterns.some((e) => !/^[!+-]/.test(e))) issues.add('unsupported-source');
  // Match the common Pi exclusions without evaluating attacker-sized extglob/brace combinations.
  const excludes = patterns.filter((e) => e.startsWith('!')).map((e) => e.slice(1));
  if (excludes.some((p) => /[[\]{}()|]/.test(p) || (p.match(/[*?]/g)?.length ?? 0) > 16)) throw fault('unsupported-source');
  // Pi overrides: !glob, +exact, -exact. Plain custom paths/packages are never traversed.
  return { disabled(path, base) {
    const paths = [posix(relative(base, path)), posix(path)], names = [basename(path)];
    if (basename(path) === 'SKILL.md') { paths.push(posix(relative(base, dirname(path))), posix(dirname(path))); names.push(basename(dirname(path))); }
    const exact = (e: string) => paths.includes(posix(normalize(e.slice(1))));
    if (patterns.some((e) => e.startsWith('-') && exact(e))) return true;
    if (patterns.some((e) => e.startsWith('+') && exact(e))) return false;
    return excludes.some((e) => [...paths, ...names].some((p) => matchesGlob(p, posix(normalize(e)))));
  } };
}

interface Candidate extends SkillItem { path: string; source: string; key: string; signature: string }
interface Scan { entries: Candidate[]; issues: Set<SkillIssue>; incomplete: boolean }
class Budget {
  entries = 0;
  files = 0;
  until = performance.now() + 1200;
  check(depth = 0) {
    if (performance.now() > this.until || this.entries > ENTRIES || this.files > FILES || depth > DEPTH) throw fault('limit-reached');
  }
}

function frontmatter(path: string) {
  const file = localFile(path, FILE, FRONT);
  if (!file) throw fault('unreadable');
  // Only parse the leading YAML. No alias expansion, custom tags, or skill body evaluation.
  const text = file.bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const end = text.indexOf('\n---', 3);
  if (!text.startsWith('---\n') || end < 4 || (text[end + 4] !== '\n' && (end + 4 !== text.length || file.bytes.length === FRONT))) {
    if (basename(path) === 'SKILL.md') throw fault('invalid-metadata');
    return null;
  }
  const doc = parseDocument(text.slice(4, end));
  if (doc.errors.length || doc.warnings.length) throw fault('invalid-metadata');
  const name = doc.get('name') ?? basename(dirname(path)), description = doc.get('description'), disabled = doc.get('disable-model-invocation');
  if (description === undefined && basename(path) !== 'SKILL.md') return null;
  if (typeof name !== 'string' || !SKILL_NAME.test(name) || typeof description !== 'string' || !description.trim() || description.length > 1024 ||
      (disabled !== undefined && typeof disabled !== 'boolean')) throw fault('invalid-metadata');
  return { name, description: skillHint(description), disabled: disabled === true, signature: file.signature };
}

interface Source { root: string; base: string; scope: SkillItem['scope']; mode: 'pi' | 'agents'; label: string; rules: Rule }
function scanRoot(source: Source, budget: Budget, scan: Scan) {
  const { root, base, label, scope, mode } = source, ignored = ignore();
  const note = (e: unknown) => {
    const issue = issueOf(e);
    scan.issues.add(issue);
    if (issue === 'limit-reached' || issue === 'unreadable') scan.incomplete = true;
  };
  const add = (path: string) => {
    budget.files++;
    budget.check();
    try {
      const info = frontmatter(path);
      if (!info) return;
      const { disabled, ...meta } = info;
      scan.entries.push({ ...meta, path, source: label, key: posix(relative(root, path)), scope,
        state: disabled || source.rules.disabled(path, base) ? 'disabled' : 'candidate' });
    } catch (e) { note(e); }
  };
  const visit = (dir: string, depth: number) => {
    budget.check(depth);
    let before: BigIntStats;
    try { before = plain(dir); } catch (e) { if (missing(e) && !depth) return; throw e; }
    if (!before.isDirectory()) throw fault('unreadable');
    const parts: Dirent[] = [], handle = opendirSync(dir, { bufferSize: 16 });
    try {
      if (!inode(plain(dir), before)) throw fault('unreadable');
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        budget.entries++;
        budget.check(depth);
        parts.push(entry);
      }
    } finally { handle.closeSync(); }
    if (sig(plain(dir)) !== sig(before)) throw fault('unreadable');
    const prefix = dir === root ? '' : `${posix(relative(root, dir))}/`;
    for (const name of ['.gitignore', '.ignore', '.fdignore']) {
      const file = localFile(join(dir, name), FRONT);
      if (!file) continue;
      const lines = file.bytes.toString('utf8').split(/\r?\n/);
      if (lines.length > 256 || lines.some((line) => line.length > 300 || (line.match(/[*?]/g)?.length ?? 0) > 16)) throw fault('limit-reached');
      ignored.add(lines.map((line) => {
        const p = line.trim();
        if (!p || p.startsWith('#')) return '';
        const negate = p.startsWith('!');
        const pattern = (negate ? p.slice(1) : p).replace(/^\//, '');
        return `${negate ? '!' : ''}${prefix}${pattern}`;
      }));
    }
    const declared = parts.find((e) => e.name === 'SKILL.md');
    if (declared && !ignored.ignores(`${prefix}SKILL.md`)) {
      if (declared.isFile()) { add(join(dir, 'SKILL.md')); return; }
      if (declared.isSymbolicLink()) { scan.issues.add('link-skipped'); return; }
    }
    for (const entry of parts) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'SKILL.md') continue;
      if (entry.isSymbolicLink()) { scan.issues.add('link-skipped'); continue; }
      const path = join(dir, entry.name);
      if (ignored.ignores(`${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`)) continue;
      if (entry.isDirectory()) visit(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.md') && (mode === 'pi' ? !depth : !!depth)) add(path);
    }
  };
  try { visit(root, 0); } catch (e) { note(e); }
}

/** Only native conventional paths within HOME and the registered cwd. No git/CLI/package commands. */
function piSkills(cwd: string, env: NodeJS.ProcessEnv): Scan {
  const scan: Scan = { entries: [], issues: new Set(), incomplete: false }, budget = new Budget();
  const { issues } = scan;
  try {
    if (!plain(cwd).isDirectory()) throw fault('unreadable');
    const rawHome = env.HOME || homedir();
    if (!isAbsolute(rawHome)) throw fault('unsupported-source');
    const home = realpathSync.native(rawHome);
    const agentEnv = env.PI_CODING_AGENT_DIR;
    const defaultAgent = join(home, '.pi', 'agent');
    const agent = !agentEnv ? defaultAgent : agentEnv.startsWith('~/') ? resolve(home, agentEnv.slice(2)) :
      isAbsolute(agentEnv) && within(rawHome, agentEnv) ? resolve(home, relative(rawHome, agentEnv)) : '';
    // Don't follow custom absolute paths outside the daemon account's home or relative paths from config.
    if (!agent || !within(home, agent)) throw fault('unsupported-source');
    const global = json(join(agent, 'settings.json')), globalRules = rules(global, issues);
    const trust = json(join(agent, 'trust.json'));
    if (Object.values(trust).some((v) => v !== true && v !== false && v !== null)) throw fault('unreadable');
    let decision: boolean | undefined;
    for (let at = cwd;; at = dirname(at)) {
      const match = Object.entries(trust).find(([p, v]) => isAbsolute(p) && !relative(p, at) && typeof v === 'boolean');
      if (match) { decision = match[1] as boolean; break; }
      if (dirname(at) === at) break;
    }
    const sources: Source[] = [];
    const add = (base: string, scope: Source['scope'], mode: Source['mode'], label: string, rules: Rule) => {
      sources.push({ root: join(base, 'skills'), base, scope, mode, label, rules });
    };
    if (decision ?? global.defaultProjectTrust === 'always') {
      const project = join(cwd, '.pi'), projectRules = rules(json(join(project, 'settings.json')), issues);
      add(project, 'project', 'pi', 'project-pi', projectRules);
      if (cwd !== home) add(join(cwd, '.agents'), 'project', 'agents', 'project-agents', projectRules);
    } else {
      for (const path of [join(cwd, '.pi', 'skills'), ...(cwd !== home ? [join(cwd, '.agents', 'skills')] : [])]) {
        try { plain(path); issues.add('project-not-trusted'); } catch (e) { if (!missing(e)) issues.add(issueOf(e)); }
      }
    }
    add(agent, 'user', 'pi', 'user-pi', globalRules);
    add(join(home, '.agents'), 'user', 'agents', 'user-agents', globalRules);
    for (const source of sources) scanRoot(source, budget, scan);
    // A project registered at HOME (or at the agent dir) can alias the same conventional root.
    scan.entries = [...new Map(scan.entries.map((s) => [s.path, s])).values()];
    const counts = new Map<string, number>();
    for (const entry of scan.entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    // Don't guess Pi's first-wins tie-break or let a disabled model-invocation skill shadow a selectable one.
    for (const entry of scan.entries) if (entry.state === 'candidate' && counts.get(entry.name)! > 1) entry.state = 'ambiguous';
  } catch (e) { issues.add(issueOf(e)); scan.incomplete = true; }
  return scan;
}

const binding = (target: string, cwd: string, s: Candidate) => sha256(JSON.stringify([target, cwd, s.source, s.path, s.name, s.signature])).slice(0, 48);
export function listPiSkills(target: string, cwd: string, query: string, offset: number, env = process.env) {
  const { entries, issues, incomplete } = piSkills(cwd, env);
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = entries.filter((s) => terms.every((word) => `${s.name} ${s.description}`.toLowerCase().includes(word)))
    .sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  return { status: incomplete ? 'unverified' : issues.size ? 'partial' : 'ok', issues: [...issues],
    skills: matches.slice(offset, offset + SKILL_PAGE).map((s): SkillItem => ({ name: s.name, scope: s.scope, state: s.state,
      ...(s.state === 'candidate' ? { description: s.description, ...(!incomplete ? { id: binding(target, cwd, s) } : {}) } : {}) })),
    next: offset + SKILL_PAGE < matches.length ? offset + SKILL_PAGE : null };
}

export const skillUnavailable = () => new HttpError(409, '선택한 스킬이 바뀌었거나 이 실행 환경에서 확인되지 않았습니다. 스킬을 다시 조회하세요');
export function verifyPiSkill(target: string, registered: string, cwd: string, id: string, env = process.env): { name: string; path: string } {
  const scan = piSkills(registered, env);
  const pinned = !scan.incomplete && scan.entries.find((s) => s.state === 'candidate' && binding(target, registered, s) === id);
  if (!pinned) throw skillUnavailable();
  if (registered === cwd) return pinned;
  const actual = piSkills(cwd, env);
  const match = !actual.incomplete && actual.entries.find((s) => s.state === 'candidate' && s.source === pinned.source && s.key === pinned.key && s.name === pinned.name);
  if (!match) throw skillUnavailable();
  if (pinned.scope === 'user') {
    if (pinned.path !== match.path || pinned.signature !== match.signature) throw skillUnavailable();
  } else {
    // Only in an authorized worker launch. Compare the actual checkout copy locally; never copy an
    // untracked/ignored skill or settings from the original checkout, and never relay either body.
    try {
      const a = localFile(pinned.path, FILE), b = localFile(match.path, FILE);
      if (!a || !b || a.signature !== pinned.signature || b.signature !== match.signature || !a.bytes.equals(b.bytes)) throw skillUnavailable();
    } catch { throw skillUnavailable(); }
  }
  return match;
}
