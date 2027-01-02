import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { WorktreeSpec } from '../src/cli/types.ts';
import * as device from '../src/device/worktree.ts';
import { fixture } from './fixture.ts';

// Windows에서 Node의 realpathSync는 등록한 드라이브 문자(e:)를 남기고 Git은 대문자(E:)로 답한다. 저장소와 AOZ 데이터는 모두 임시 폴더에 있다.
// 같은 시험을 두 곳에서 돌린다. Windows에서는 진짜 드라이브로, 다른 곳에서는 진짜 Git과 파일에 드라이브 표기만 입혀서.
const timeout = 120_000, WINDOWS = process.platform === 'win32';
const OWN = /ownership could not be verified/, MANUAL = /requires manual recovery/;

type Module = typeof device;
interface World { Trees: Module['DeviceWorktrees']; path: typeof path.win32; home: string; repo: string; real: (p: string) => string }

const DRIVE = /^([a-z]):(?=[\\/]|$)/i;
let drives = '', virtual: Promise<Module> | undefined;
const mounted = (letter: string) => path.join(drives, letter.toLowerCase());
const toReal = (p: string) => { const m = DRIVE.exec(p); return m ? path.join(mounted(m[1]), ...p.slice(2).split(/[\\/]/)) : p; };
/** 실제 경로를 드라이브 표기로. like와 같은 드라이브면 Node처럼 그 문자를 그대로 둔다. */
const toDrive = (p: string, like: string) => {
  const rel = path.relative(drives, p), letter = rel[0], given = DRIVE.exec(like)?.[1];
  return !rel || rel.startsWith('..') ? p : `${given?.toLowerCase() === letter ? given : letter.toUpperCase()}:\\${rel.slice(2).replaceAll('/', '\\')}`;
};
/** Git이 적은 경로는 늘 대문자 드라이브와 /를 쓴다. */
const gitText = (s: string) => s.replaceAll(new RegExp(`${drives.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([a-z])(?=/|$)`, 'gm'), (_, letter: string) => `${letter.toUpperCase()}:`);

/** src/device/worktree.ts를 node:path는 win32로, node:fs와 node:child_process는 드라이브를 푸는 대역으로 바꿔 읽는다. */
function onDrives(): Promise<Module> {
  return virtual ??= (async () => {
    const disk: Record<string, unknown> = { ...fs };
    for (const [name, value] of Object.entries(fs)) if (typeof value === 'function' && name.endsWith('Sync')) disk[name] = (...args: unknown[]) => {
      const result = (value as (...a: unknown[]) => unknown)(...args.map((a) => typeof a === 'string' ? toReal(a) : a)), at = args[0];
      if (typeof at !== 'string' || !DRIVE.test(at)) return result;
      if (name === 'realpathSync' || name === 'mkdtempSync') return toDrive(result as string, at);
      return name === 'readFileSync' && /[\\/]gitdir$/.test(at) ? gitText(String(result)) : result;
    };
    const run = { ...childProcess,
      execFile: (file: string, args: string[], o: { cwd: string }, done: (e: Error | null, out: Buffer, err: Buffer) => void) =>
        childProcess.execFile(file, args.map(toReal), { ...o, cwd: toReal(o.cwd), encoding: 'buffer' }, (e, out, err) => done(e, Buffer.from(gitText(out.toString('latin1')), 'latin1'), err)),
      spawn: (file: string, args: string[], o: { cwd: string }) => childProcess.spawn(file, args, { ...o, cwd: toReal(o.cwd) }) };
    const stands: Record<string, object> = { 'node:fs': disk, 'node:child_process': run, 'node:path': { ...path.win32 } };
    (globalThis as Record<string, unknown>).aozDrives = stands;
    const hooks = registerHooks({ resolve(specifier, context, next) {
      if (!context.parentURL?.endsWith('.ts?drives')) return next(specifier, context);
      const stand = stands[specifier];
      if (stand) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(`export const { ${Object.keys(stand).filter((k) => /^\w+$/.test(k) && k !== 'default').join(', ')} } = globalThis.aozDrives['${specifier}'];`)}` };
      const found = next(specifier, context);
      return specifier.endsWith('/util.ts') ? { ...found, url: `${found.url}?drives` } : found;
    } });
    try { return await import(`${new URL('../src/device/worktree.ts', import.meta.url)}?drives`) as Module; } finally { hooks.deregister(); }
  })();
}

const WORLDS: { name: string; skip: string | false; enter: (home: string, letter: (s: string) => string) => Promise<World> }[] = [
  { name: '드라이브 대역', skip: WINDOWS && '진짜 드라이브로 시험한다', enter: async (home, letter) => {
    drives = path.join(home, 'drives');
    for (const d of ['c', 'e']) mkdirSync(mounted(d), { recursive: true });
    const { DeviceWorktrees: Trees } = await onDrives(), p = path.win32;
    return { Trees, path: p, home: 'C:\\aoz data', repo: p.join(`${letter('e')}:\\`, 'gitea', 'zelengine [원본]'), real: toReal };
  } },
  { name: 'Windows 실기', skip: !WINDOWS && 'Windows에서만 돈다', enter: async (home, letter) => {
    const long = realpathSync.native(home), root = letter(long[0]) + long.slice(1);
    assert.match(root, DRIVE, '임시 폴더가 드라이브에 있어야 한다');
    return { Trees: device.DeviceWorktrees, path, home: path.join(long, 'aoz data'), repo: path.join(root, 'gitea', 'zelengine [원본]'), real: (p) => p };
  } },
];
const LETTERS = [['소문자', (s: string) => s.toLowerCase()], ['대문자', (s: string) => s.toUpperCase()]] as const;

async function lab(t: TestContext, world: (typeof WORLDS)[number], letter: (s: string) => string, branch = 'main') {
  const f = fixture(t), w = await world.enter(f.home, letter), { join } = w.path, { repo, real } = w;
  const git = (cwd: string, ...args: string[]) => f.git(real(cwd), ...args);
  const init = (at: string) => {
    mkdirSync(real(at), { recursive: true });
    git(at, 'init', '--quiet', `--initial-branch=${branch}`, '--template=');
    for (const name of ['left', 'right']) writeFileSync(real(join(at, `${name}.txt`)), `before ${name}\n`);
    git(at, 'add', '.'); git(at, 'commit', '-qm', 'base');
  };
  init(repo);
  const trees = new w.Trees(() => w.home);
  const spec = (...paths: string[]): WorktreeSpec => ({ key: `wt-${randomUUID()}`, repo: join(repo, '.git'), paths });
  const at = (s: WorktreeSpec) => join(repo, '.worktrees', s.key), admin = (s: WorktreeSpec) => join(repo, '.git', 'worktrees', s.key);
  const journal = (s: WorktreeSpec) => real(join(w.home, 'worktrees', 'journal', `${s.key}.json`));
  const read = (s: WorktreeSpec) => JSON.parse(readFileSync(journal(s), 'utf8'));
  const list = (p: string) => existsSync(real(p)) ? readdirSync(real(p)).sort() : [];
  return { ...w, join, git, init, trees, spec, at, admin, journal, read,
    open: (s: WorktreeSpec) => trees.open('folder', repo, s),
    integrate: (s: WorktreeSpec, head: string) => trees.integrate('folder', repo, s, head),
    /** 워크트리를 만든 뒤 소유 확인에서 멈춘 옛 데몬이 남긴 기록 */
    interrupt: (s: WorktreeSpec) => { const { gitDir: _, ...j } = read(s); writeFileSync(journal(s), JSON.stringify({ ...j, phase: 'creating' })); },
    commit: (s: WorktreeSpec, name: string) => { appendFileSync(real(join(at(s), name)), 'after\n'); git(at(s), 'commit', '-qam', `edit ${name}`); return git(at(s), 'rev-parse', 'HEAD'); },
    state: () => ({ trees: list(join(repo, '.worktrees')), admins: list(join(repo, '.git', 'worktrees')), refs: git(repo, 'for-each-ref', '--format=%(refname) %(objectname)'),
      head: git(repo, 'symbolic-ref', 'HEAD'), status: git(repo, 'status', '--porcelain'), journals: list(join(w.home, 'worktrees', 'journal')).map((name) => readFileSync(real(join(w.home, 'worktrees', 'journal', name)), 'utf8')) }) };
}

test('드라이브 문자의 대소문자만 등록 표기에 맞추고, 그 밖의 차이는 그대로 둔다', () => {
  const { onDriveOf } = device;
  assert.equal(onDriveOf('e:\\gitea\\repo', 'E:\\gitea\\repo\\.git'), 'e:\\gitea\\repo\\.git');
  assert.equal(onDriveOf('E:\\gitea\\repo', 'e:\\gitea\\repo\\.git'), 'E:\\gitea\\repo\\.git');
  for (const other of ['F:\\gitea\\repo', 'E:gitea', '\\\\E\\gitea', '\\\\?\\E:\\gitea', '/E:/gitea', '/gitea', ''])
    assert.equal(onDriveOf('e:\\gitea\\repo', other), other);
  assert.equal(onDriveOf('e:\\gitea\\repo', 'E:\\Gitea\\Repo'), 'e:\\Gitea\\Repo', '폴더 이름의 대소문자는 맞추지 않는다');
  for (const posix of ['/srv/repo', '/e:/repo']) assert.equal(onDriveOf(posix, 'E:\\repo'), 'E:\\repo');
});

for (const world of WORLDS) for (const [label, letter] of LETTERS) {
  const options = { skip: world.skip, timeout }, name = `${world.name}, ${label} 등록`;

  for (const branch of ['main', 'work/side']) test(`${name}, ${branch}: 만들고 잇고 통합하고 치운다`, options, async (t) => {
    const l = await lab(t, world, letter, branch), task = l.spec('left.txt'), empty = l.spec(), base = l.git(l.repo, 'rev-parse', 'HEAD');
    const seen = await l.trees.inspect(l.repo, true);
    assert.deepEqual([seen.reason, seen.repo], [undefined, task.repo]);
    for (const s of [task, empty]) {
      const made = await l.open(s);
      assert.deepEqual([made.path, made.resumed, made.running.base, made.running.baseBranch], [l.at(s), false, base, branch]);
      const j = l.read(s);
      assert.deepEqual([j.phase, j.root, j.repo, j.gitDir], ['owned', l.repo, s.repo, l.admin(s)], '기록은 등록한 표기를 쓴다');
      assert.equal(made.releaseScratch(), undefined);
      const again = await l.open(s);
      assert.deepEqual([again.path, again.resumed], [l.at(s), true]);
      again.releaseScratch();
      assert.equal(await l.trees.checkout('folder', l.repo, s), l.at(s));
    }
    const answer = l.git(l.at(task), 'rev-parse', '--absolute-git-dir'); // 이 기기의 Git이 실제로 적는 표기
    t.diagnostic(`등록 ${l.repo.slice(0, 2)}, Git ${WINDOWS ? answer.slice(0, 2) : 'E:(대역)'}`);

    await l.trees.discard('folder', l.repo, empty);
    assert.deepEqual([l.state().trees, l.state().admins], [[task.key], [task.key]]);

    // 원본이 앞서 나가도 통합한다.
    appendFileSync(l.real(l.join(l.repo, 'right.txt')), 'direct\n'); l.git(l.repo, 'commit', '-qam', 'direct');
    const head = l.commit(task, 'left.txt'), resumed = await l.open(task), ready = await resumed.finish();
    resumed.releaseScratch();
    assert.deepEqual([ready.status, ready.reason, ready.head, ready.path], ['ready', undefined, head, l.at(task)]);
    const merged = await l.integrate(task, head);
    assert.deepEqual([merged.status, merged.reason, merged.path, merged.baseBranch], ['integrated', undefined, undefined, branch]);
    const end = l.state();
    assert.deepEqual([end.trees, end.admins, end.head, end.status], [[], [], `refs/heads/${branch}`, '']);
    assert.equal(end.refs, `refs/heads/${branch} ${merged.head}`, '작업 브랜치까지 치운다');
    assert.equal(readFileSync(l.real(l.join(l.repo, 'left.txt')), 'utf8'), 'before left\nafter\n');
  });

  test(`${name}: 소유 확인에서 멈춘 creating 기록을 새로 만들지 않고 이어 통합까지 마친다`, options, async (t) => {
    const l = await lab(t, world, letter, 'work/side'), task = l.spec('left.txt'), others = [l.spec('right.txt'), l.spec('right.txt')];
    for (const s of [task, ...others]) { (await l.open(s)).releaseScratch(); l.interrupt(s); }
    const { base } = l.read(task), made = statSync(l.real(l.at(task)), { bigint: true }).ino, left = others.map((s) => readFileSync(l.journal(s), 'utf8'));
    appendFileSync(l.real(l.join(l.repo, 'right.txt')), 'direct\n'); l.git(l.repo, 'commit', '-qam', 'direct');
    const retried = await l.open(task);
    retried.releaseScratch();
    assert.deepEqual([retried.resumed, retried.running.base, l.read(task).phase, l.read(task).gitDir], [false, base, 'owned', l.admin(task)]);
    assert.equal(statSync(l.real(l.at(task)), { bigint: true }).ino, made, '남은 체크아웃을 그대로 쓴다');
    const head = l.commit(task, 'left.txt');
    assert.equal((await retried.finish()).status, 'ready');
    const merged = await l.integrate(task, head);
    assert.deepEqual([merged.status, merged.reason], ['integrated', undefined]);
    assert.deepEqual(l.state().trees, others.map((s) => s.key).sort(), '다른 작업이 남긴 것은 건드리지 않는다');
    assert.deepEqual(others.map((s) => readFileSync(l.journal(s), 'utf8')), left);
  });

  for (const phase of ['owned', 'creating'] as const) test(`${name}: 다른 워크트리나 변조된 연결은 ${phase} 단계에서 거절하고 아무것도 바꾸지 않는다`, options, async (t) => {
    const l = await lab(t, world, letter), mine = l.spec('left.txt'), other = l.spec('right.txt'), foreign = l.join(l.repo, '..', 'foreign'), aside = l.join(l.repo, '..', 'aside');
    l.init(foreign);
    l.git(foreign, 'worktree', 'add', '--quiet', '-b', `aoz/${mine.key}`, l.real(l.join(foreign, 'linked')));
    const opened = await l.open(mine);
    opened.releaseScratch(); (await l.open(other)).releaseScratch();
    // creating 단계의 체크아웃에는 아직 작업이 없다.
    const head = phase === 'owned' ? l.commit(mine, 'left.txt') : '';
    if (head) assert.equal((await opened.finish()).status, 'ready'); else l.interrupt(mine);

    const link = l.join(l.at(mine), '.git'), back = l.join(l.admin(mine), 'gitdir');
    // Windows의 Git은 .git을 숨김 파일로 만들고, 숨김 파일은 덮어쓸 수 없다.
    const rewrite = (file: string, body: string | Buffer) => { unlinkSync(l.real(file)); writeFileSync(l.real(file), body); };
    const text = (file: string, body: string) => () => {
      const before = readFileSync(l.real(file)); rewrite(file, body);
      return () => rewrite(file, before);
    };
    const move = (from: string, put: () => void, drop: () => void) => () => {
      renameSync(l.real(from), l.real(aside)); put();
      return () => { drop(); renameSync(l.real(aside), l.real(from)); };
    };
    const recorded = (gitDir: string) => text(l.join(l.home, 'worktrees', 'journal', `${mine.key}.json`), JSON.stringify({ ...l.read(mine), gitDir }));
    const REPLACED = /missing or replaced/;
    const cases: [string, () => () => void, RegExp][] = [
      ['.git이 같은 저장소의 다른 워크트리를 가리킴', text(link, `gitdir: ${l.real(l.admin(other))}\n`), OWN],
      ['.git이 다른 저장소의 워크트리를 가리킴', text(link, `gitdir: ${l.real(l.join(foreign, '.git', 'worktrees', 'linked'))}\n`), OWN],
      ['되돌아오는 연결이 다른 워크트리를 가리킴', text(back, `${l.real(l.join(l.at(other), '.git'))}\n`), OWN],
      // 대소문자를 가리는 파일시스템에서는 없는 경로가 된다.
      ['되돌아오는 연결의 폴더 이름이 대소문자만 다름', text(back, `${l.real(l.join(l.repo, '.WORKTREES', mine.key, '.git'))}\n`), /ownership could not be verified|ENOENT/],
      ['공통 폴더가 다른 저장소', text(l.join(l.admin(mine), 'commondir'), `${l.real(l.join(foreign, '.git'))}\n`), OWN],
      ['체크아웃을 링크로 바꿈', move(l.at(mine), () => symlinkSync(l.real(aside), l.real(l.at(mine)), 'junction'), () => unlinkSync(l.real(l.at(mine)))), REPLACED],
      ['.git을 폴더로 바꿈', move(link, () => mkdirSync(l.real(link)), () => rmSync(l.real(link), { recursive: true })), REPLACED],
      ['전용 브랜치가 아님', () => { l.git(l.at(mine), 'checkout', '--quiet', '-b', 'elsewhere'); return () => { l.git(l.at(mine), 'checkout', '--quiet', `aoz/${mine.key}`); l.git(l.repo, 'branch', '-D', 'elsewhere'); }; }, head ? /no longer on its dedicated branch/ : MANUAL],
      ['잠금', () => { writeFileSync(l.real(l.join(l.admin(mine), 'locked')), ''); return () => unlinkSync(l.real(l.join(l.admin(mine), 'locked'))); }, head ? OWN : /Git has not finished this checkout/],
      ...head ? [
        ['기록이 다른 워크트리를 가리킴', recorded(l.admin(other)), OWN],
        ['기록의 드라이브가 다름', recorded(l.admin(mine).replace(/^./, 'q')), OWN],
      ] satisfies [string, () => () => void, RegExp][] : [
        ['커밋하지 않은 파일', () => { const file = l.real(l.join(l.at(mine), 'loose.txt')); writeFileSync(file, ''); return () => unlinkSync(file); }, MANUAL],
      ] satisfies [string, () => () => void, RegExp][],
    ];
    for (const [what, tamper, reason] of cases) {
      const undo = tamper(), before = l.state();
      await assert.rejects(l.open(mine), reason, what);
      if (head) {
        const refused = await l.integrate(mine, head);
        assert.equal(refused.status, 'error', what); assert.match(refused.reason!, reason, what);
        await assert.rejects(l.trees.discard('folder', l.repo, mine), reason, what);
      }
      assert.deepEqual(l.state(), before, what);
      undo();
    }
    if (head) {
      const loose = l.real(l.join(l.at(mine), 'loose.txt'));
      writeFileSync(loose, '');
      assert.equal((await l.integrate(mine, head)).status, 'dirty');
      unlinkSync(loose);
      assert.equal((await l.integrate(mine, head)).status, 'integrated', '되돌리면 통합한다');
    } else { (await l.open(mine)).releaseScratch(); assert.equal(l.read(mine).phase, 'owned', '되돌리면 잇는다'); }
    assert.ok(existsSync(l.real(l.at(other))));
  });
}
