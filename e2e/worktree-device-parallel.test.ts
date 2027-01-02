import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RunEvent, WorktreeResult, WorktreeSpec } from '../src/cli/types.ts';
import { Device } from '../src/device/device.ts';
import { DeviceWorktrees, inspectWorkspace } from '../src/device/worktree.ts';
import { eventually, fixture } from './fixture.ts';

// 허브 없이 기기만 본다. 저장소와 AOZ 데이터는 모두 시험이 만든 임시 폴더에 있다.
const timeout = 60_000, BUSY = /busy with another device run or integration/, MANUAL = /requires manual recovery/;
const SKIP = process.platform === 'win32' && 'Git 대역은 POSIX 셸을 쓴다';

function lab(t: TestContext) {
  const f = fixture(t), before = { ...process.env }, data = join(f.home, 'data'), repo = join(f.home, 'repo [원본]');
  for (const key of Object.keys(process.env)) if (/^(?:GIT_|AOZ_)/.test(key)) delete process.env[key];
  Object.assign(process.env, f.env, { AOZ_HOME: data });
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); });
  mkdirSync(repo);
  f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  for (const name of ['left', 'right', 'mixed', 'staged', 'plain']) writeFileSync(join(repo, `${name}.txt`), `before ${name}\n`);
  f.git(repo, 'add', '.'); f.git(repo, 'commit', '-qm', 'base');
  const write = (name: string, text: string) => writeFileSync(join(repo, name), text);
  const head = (cwd = repo, ref = 'HEAD') => f.git(cwd, 'rev-parse', ref);
  const spec = (...paths: string[]): WorktreeSpec => ({ key: `wt-${randomUUID()}`, repo: join(repo, '.git'), paths });
  /** 스테이징, 스테이징 뒤의 수정, 삭제, 새 파일이 섞인 원본 */
  const dirty = () => {
    write('staged.txt', 'staged\n'); write('mixed.txt', 'index\n'); write('added.txt', 'added\n'); f.git(repo, 'add', '.');
    write('mixed.txt', 'index\nworking\n'); write('untracked.txt', 'untracked\n'); rmSync(join(repo, 'plain.txt'));
  };
  const index = join(repo, '.git', 'index');
  /** 원본의 파일과 인덱스. 인덱스는 내용뿐 아니라 다시 쓰였는지도 본다. */
  const state = () => ({ status: f.git(repo, '--no-optional-locks', 'status', '--porcelain=v2', '--untracked-files=all'), staged: f.git(repo, '--no-optional-locks', 'diff', '--cached'), unstaged: f.git(repo, '--no-optional-locks', 'diff'),
    index: readFileSync(index, 'hex'), written: statSync(index, { bigint: true }).mtimeNs, inode: statSync(index).ino, head: head(), branch: f.git(repo, 'symbolic-ref', 'HEAD'), stash: f.git(repo, 'stash', 'list') });
  const trees = new DeviceWorktrees(() => data), journal = (s: WorktreeSpec) => join(data, 'worktrees', 'journal', `${s.key}.json`);
  const open = (s: WorktreeSpec) => trees.open('folder', repo, s);
  const at = (s: WorktreeSpec) => join(repo, '.worktrees', s.key);
  return { ...f, data, repo, write, head, spec, dirty, state, trees, journal, open, at };
}

test('기기는 미커밋 원본을 그대로 둔 채 원본 작업과 Worktree를 어느 순서로든 함께 돌리고, 통합은 배타적으로 한다', { timeout }, async (t) => {
  const l = lab(t), device = new Device(), events = new Map<string, RunEvent[]>();
  t.after(() => device.stopAll());
  device.onEvent = (run, _seq, event) => { events.set(run, [...(events.get(run) ?? []), event]); };
  assert.equal(device.info().worktreeParallel, 1);
  const folder = device.addFolder({ path: l.repo }), base = l.head();
  const start = (job: string, worktree?: WorktreeSpec) => {
    const runId = `run_${randomUUID()}`;
    device.start({ runId, backend: 'claude', mode: 'work', folderId: folder.id, worktree, prompt: `Fixture job: ${job}\nEnd your final message with a fenced aoz block` } as Parameters<Device['start']>[0]);
    return runId;
  };
  const end = (run: string) => eventually(() => events.get(run)?.find((e) => e.t === 'end'), `${run} 끝`);
  const result = (run: string) => events.get(run)!.filter((e) => e.t === 'worktree').at(-1)!.worktree;
  const started = (job: string) => eventually((): { cwd: string } => JSON.parse(readFileSync(join(l.gates, `${job}.started`), 'utf8')), `${job} 시작`);
  const integrate = (worktree: WorktreeSpec, head: string) => device.call('worktree.integrate', { folderId: folder.id, worktree, head }) as Promise<WorktreeResult>;

  l.dirty();
  const before = l.state(), left = l.spec('left.txt'), right = l.spec('right.txt');
  assert.equal(((await device.call('worktree.inspect', { folderId: folder.id })) as { reason?: string }).reason, undefined, '미커밋 변경은 새 Worktree를 막지 않는다');

  // 원본 작업이 도는 동안 Worktree를 만든다.
  const hold = start('hold');
  assert.equal((await started('hold')).cwd, l.repo);
  const leftRun = start('edit-left', left);
  assert.equal((await started('edit-left')).cwd, l.at(left));
  assert.equal((await end(start('second'))).error?.match(BUSY)?.length, 1, '원본 작업끼리는 함께 돌지 않는다');
  assert.equal(result(leftRun).base, base);
  assert.equal(result(leftRun).baseBranch, 'main');
  for (const name of ['mixed', 'staged', 'plain']) assert.equal(readFileSync(join(l.at(left), `${name}.txt`), 'utf8'), `before ${name}\n`);
  for (const name of ['added.txt', 'untracked.txt']) assert.ok(!existsSync(join(l.at(left), name)), `${name}을 가져오지 않는다`);
  assert.deepEqual(l.state(), before, '생성하고 실행해도 원본의 파일과 인덱스가 그대로다');
  l.release('edit-left'); await end(leftRun);
  const ready = result(leftRun);
  assert.equal(ready.status, 'ready', ready.reason);
  const refused = await integrate(left, ready.head!);
  assert.equal(refused.status, 'error'); assert.match(refused.reason!, BUSY, '원본 작업 중에는 통합하지 않는다');

  // 반대로 Worktree가 도는 동안 원본 작업을 시작한다.
  const rightRun = start('edit-right', right);
  await started('edit-right');
  l.release('hold'); assert.equal((await end(hold)).ok, true);
  const direct = start('worker-stop');
  assert.equal((await started('worker-stop')).cwd, l.repo);
  assert.ok(!events.get(rightRun)!.some((e) => e.t === 'end'), '두 작업이 함께 돈다');
  l.release('worker-stop'); assert.equal((await end(direct)).ok, true);
  assert.match((await integrate(left, ready.head!)).reason!, BUSY, '다른 Worktree가 도는 동안에도 통합하지 않는다');
  l.release('edit-right'); await end(rightRun);
  assert.equal(result(rightRun).status, 'ready');

  assert.match((await integrate(left, ready.head!)).reason!, /original Git checkout is not clean/);
  assert.deepEqual(l.state(), before, '막힌 통합은 원본을 건드리지 않는다');
  l.git(l.repo, 'add', '-A'); l.git(l.repo, 'commit', '-qm', 'direct work');
  for (const [s, run] of [[left, leftRun], [right, rightRun]] as const) {
    const merged = await integrate(s, result(run).head!);
    assert.equal(merged.status, 'integrated', merged.reason);
    assert.equal(merged.reason, undefined);
    assert.ok(!existsSync(l.at(s)));
  }
  assert.equal(readFileSync(join(l.repo, 'left.txt'), 'utf8'), 'after left\n');
  assert.equal(readFileSync(join(l.repo, 'mixed.txt'), 'utf8'), 'index\nworking\n');
  assert.equal(l.git(l.repo, 'status', '--porcelain'), '');
});

test('원본 주 체크아웃의 작업만 Worktree와 함께 돌고, 다른 위치의 작업과 통합은 계속 막는다', { timeout }, async (t) => {
  const l = lab(t), src = join(l.repo, 'src'), linked = join(l.home, 'linked'), within = join(l.repo, '.worktrees', 'loose');
  mkdirSync(src); mkdirSync(within, { recursive: true });
  l.git(l.repo, 'worktree', 'add', '--quiet', '-b', 'linked', linked);
  const direct = async (path: string, known = true) => ({ kind: 'direct' as const, path, workspace: known ? await inspectWorkspace(path) : undefined });
  const worktree = () => { const s = l.spec('left.txt'); return { kind: 'worktree' as const, path: l.repo, repo: s.repo, key: s.key }; };
  const both = (a: Parameters<DeviceWorktrees['claim']>[0], b: typeof a, label: string, together: boolean) => {
    for (const [first, second] of [[a, b], [b, a]]) {
      const release = l.trees.claim(first);
      try {
        if (together) l.trees.claim(second)(); else assert.throws(() => l.trees.claim(second), BUSY, label);
      } finally { release(); }
    }
  };
  both(await direct(l.repo), worktree(), '원본', true);
  both(await direct(src), worktree(), '원본의 하위 폴더', true);
  both(worktree(), worktree(), 'Worktree끼리', true);
  both(await direct(l.repo, false), worktree(), '확인하지 못한 원본', false);
  both(await direct(linked), worktree(), '연결된 다른 체크아웃', false);
  both(await direct(within), worktree(), '.worktrees 안', false);
  both(await direct(l.home), worktree(), '상위 폴더', false);
  both(await direct(l.repo), await direct(src), '원본 작업끼리', false);
  const integration = () => ({ ...worktree(), kind: 'integration' as const });
  both(integration(), await direct(l.repo), '통합과 원본', false);
  both(integration(), worktree(), '통합과 Worktree', false);
  both(integration(), integration(), '통합끼리', false);
});

test('일시 잠금은 정해진 만큼만 기다리고, 남은 잠금과 위험한 Git 상태는 지우지 않고 막는다', { timeout }, async (t) => {
  const l = lab(t), lock = join(l.repo, '.git', 'index.lock');
  l.dirty();
  const before = l.state();
  writeFileSync(lock, '');
  const waiting = l.open(l.spec('left.txt'));
  setTimeout(() => rmSync(lock), 500);
  assert.equal((await waiting).running.base, before.head);

  writeFileSync(lock, '');
  const stuck = l.spec('left.txt'), began = Date.now();
  await assert.rejects(l.open(stuck), /Git operation in progress: index\.lock/);
  assert.ok(Date.now() - began < 20_000);
  const seen = await l.trees.inspect(l.repo, true);
  assert.match(seen.reason!, /index\.lock/); assert.equal(seen.busy, true);
  assert.ok(existsSync(lock), '남의 잠금을 지우지 않는다');
  let asked = 0;
  await assert.rejects(l.trees.open('folder', l.repo, stuck, () => { asked++; throw new Error('중단됨'); }), /중단됨/);
  assert.equal(asked, 1, '기다리는 동안 중단하면 바로 멈춘다');
  rmSync(lock);

  const blocked = async (reason: RegExp) => {
    const s = l.spec('left.txt');
    await assert.rejects(l.open(s), reason);
    assert.match((await l.trees.inspect(l.repo, true)).reason!, reason);
    assert.ok(!existsSync(l.at(s)) && !existsSync(l.journal(s)));
  };
  const merge = join(l.repo, '.git', 'MERGE_HEAD');
  writeFileSync(merge, `${before.head}\n`); await blocked(/in progress: MERGE_HEAD/); rmSync(merge);
  l.git(l.repo, 'config', 'filter.x.smudge', 'cat'); await blocked(/Unsupported Git configuration/); l.git(l.repo, 'config', '--remove-section', 'filter.x');
  l.git(l.repo, 'checkout', '--quiet', '--detach'); await blocked(/must be on a named branch/); l.git(l.repo, 'checkout', '--quiet', 'main');
  l.git(l.repo, 'update-index', '--assume-unchanged', 'left.txt'); await blocked(/Unsupported Git index state/); l.git(l.repo, 'update-index', '--no-assume-unchanged', 'left.txt');
  const after = l.state();
  assert.deepEqual([after.status, after.staged, after.unstaged], [before.status, before.staged, before.unstaged]);
});

test('.worktrees에 남이 둔 미커밋 파일은 제외 규칙으로 가리지 않고, AOZ 체크아웃만 있으면 규칙을 되살린다', { timeout }, async (t) => {
  const l = lab(t), exclude = join(l.repo, '.git', 'info', 'exclude'), dir = join(l.repo, '.worktrees');
  mkdirSync(dir); writeFileSync(join(dir, 'note.txt'), 'mine\n');
  for (const stage of [false, true]) {
    if (stage) l.git(l.repo, 'add', '.');
    await assert.rejects(l.open(l.spec('left.txt')), /reserved \.worktrees directory has uncommitted files/);
    assert.ok(!existsSync(exclude));
    assert.match(l.git(l.repo, 'status', '--porcelain', '--untracked-files=all'), /\.worktrees\/note\.txt/);
  }
  assert.equal(readFileSync(join(dir, 'note.txt'), 'utf8'), 'mine\n');
  l.git(l.repo, 'rm', '--quiet', '--cached', '.worktrees/note.txt'); rmSync(join(dir, 'note.txt'));

  await l.open(l.spec('left.txt'));
  assert.equal(l.git(l.repo, 'status', '--porcelain'), '', '만든 Worktree는 원본의 변경으로 보이지 않는다');
  writeFileSync(exclude, '# 사용자 규칙\n*.tmp');
  await l.open(l.spec('right.txt'));
  assert.equal(readFileSync(exclude, 'utf8'), '# 사용자 규칙\n*.tmp\n/.worktrees/\n');
  l.write('.gitignore', '!/.worktrees/\n');
  await assert.rejects(l.open(l.spec('mixed.txt')), /ignore rules override/);
});

test('생성하는 사이 원본이 커밋하거나 브랜치를 바꿔도 확정한 커밋에서 만들고, Git 잠금에 걸린 생성은 잇는다', { skip: SKIP, timeout }, async (t) => {
  const l = lab(t), script = join(l.home, 'on-add'), real = l.env.AOZ_FIXTURE_GIT!, quote = (s: string) => `'${s}'`;
  /** Git이 체크아웃을 만들려는 순간에 한 번 끼어든다. */
  const intervene = (body: string) => writeFileSync(script, `mv ${quote(script)} ${quote(`${script}.done`)}\n${body}\n`);
  writeFileSync(join(l.bin, 'git'), `#!/bin/sh\nlast=\nfor arg do\n  if [ "$last:$arg" = worktree:add ] && [ -f ${quote(script)} ]; then . ${quote(script)}; fi\n  last=$arg\ndone\nexec ${quote(real)} "$@"\n`, { mode: 0o700 });
  const base = l.head(), g = `${quote(real)} -C ${quote(l.repo)}`;
  l.write('mixed.txt', 'working\n');
  intervene(`${g} checkout --quiet -b other && ${g} commit -qam moved`);
  const first = l.spec('left.txt'), made = await l.open(first);
  assert.ok(existsSync(`${script}.done`));
  assert.deepEqual([made.running.base, made.running.baseBranch, l.head(made.path)], [base, 'main', base]);
  assert.equal(readFileSync(join(made.path, 'mixed.txt'), 'utf8'), 'before mixed\n');
  assert.equal(l.git(l.repo, 'branch', '--show-current'), 'other');
  writeFileSync(join(made.path, 'left.txt'), 'after\n'); l.git(made.path, 'commit', '-qam', 'work');
  const done = await made.finish();
  assert.equal(done.status, 'ready', done.reason);
  assert.match((await l.trees.integrate('folder', l.repo, first, done.head!)).reason!, /on a different branch/, '다른 브랜치에는 통합하지 않는다');
  l.git(l.repo, 'checkout', '--quiet', 'main');
  assert.equal((await l.trees.integrate('folder', l.repo, first, done.head!)).status, 'integrated');

  // 브랜치까지 만든 뒤 다른 잠금에 걸린 경우
  const locked = l.spec('right.txt'), tip = l.head();
  intervene(`${g} branch aoz/${locked.key} ${tip}; echo "fatal: Unable to create '${join(l.repo, '.git', 'packed-refs.lock')}': File exists." >&2; exit 128`);
  const resumed = await l.open(locked);
  assert.deepEqual([resumed.running.base, l.head(resumed.path), l.git(resumed.path, 'branch', '--show-current')], [tip, tip, `aoz/${locked.key}`]);

  // 잠금이 아닌 실패는 되풀이하지 않는다.
  intervene('echo "fatal: disk full" >&2; exit 128');
  const failed = l.spec('mixed.txt');
  await assert.rejects(l.open(failed), /disk full/);
  assert.ok(!existsSync(l.at(failed)));
});

test('기기는 만들지 못한 Worktree가 저절로 풀릴 수 있는지 알리고, 작업자를 시작하지 않으며, 같은 배정을 다시 받으면 새로 더 만들지 않고 잇는다', { timeout }, async (t) => {
  const l = lab(t), device = new Device(), events = new Map<string, RunEvent[]>(), lock = join(l.repo, '.git', 'index.lock');
  t.after(() => device.stopAll());
  device.onEvent = (run, _seq, event) => { events.set(run, [...(events.get(run) ?? []), event]); };
  const folder = device.addFolder({ path: l.repo }), worktree = l.spec('left.txt');
  const attempt = async () => {
    const runId = `run_${randomUUID()}`;
    device.start({ runId, backend: 'claude', mode: 'work', folderId: folder.id, worktree, prompt: 'Fixture job: look\nEnd your final message with a fenced aoz block' } as Parameters<Device['start']>[0]);
    await eventually(() => events.get(runId)?.some((e) => e.t === 'end'), '실행 끝');
    return events.get(runId)!.filter((e) => e.t === 'worktree').map((e) => e.worktree);
  };
  const nothing = () => assert.deepEqual([existsSync(join(l.gates, 'look.started')), existsSync(l.at(worktree)), l.git(l.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')], [false, false, 'main']);
  writeFileSync(lock, '');
  const [busy, ...more] = await attempt();
  assert.deepEqual([busy.status, busy.path, busy.unopened, more.length], ['error', undefined, 'transient', 0]);
  nothing(); rmSync(lock);
  l.git(l.repo, 'config', 'filter.x.smudge', 'cat');
  assert.deepEqual((await attempt()).map((x) => [x.status, x.unopened]), [['error', 'permanent']]);
  nothing(); l.git(l.repo, 'config', '--remove-section', 'filter.x');
  const opened = await attempt();
  assert.deepEqual([opened[0].status, opened[0].path, opened.at(-1)!.unopened], ['running', l.at(worktree), undefined], '실패가 잠금을 남기지 않아 같은 키로 만든다');
  assert.equal(l.git(l.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length, 2);
});

test('중단된 생성은 확인한 곳부터 잇고, 확실하지 않으면 아무것도 지우지 않고 멈춘다', { timeout }, async (t) => {
  const l = lab(t), base = l.head();
  const again = () => new DeviceWorktrees(() => l.data); // 데몬을 다시 켠 것과 같다.
  /** 기록은 creating이고 Git이 `made`까지 해 둔 상태 */
  const crashed = (made: 'nothing' | 'branch' | 'checkout') => {
    const s = l.spec('left.txt');
    writeFileSync(l.journal(s), JSON.stringify({ ...s, folderId: 'folder', root: l.repo, branch: 'refs/heads/main', base, phase: 'creating' }));
    if (made === 'branch') l.git(l.repo, 'branch', `aoz/${s.key}`, base);
    if (made === 'checkout') l.git(l.repo, 'worktree', 'add', '--quiet', '-b', `aoz/${s.key}`, l.at(s), base);
    return s;
  };
  await l.open(l.spec('right.txt')); // 저널 폴더를 만든다.
  const nothing = crashed('nothing'), branch = crashed('branch'), checkout = crashed('checkout'), changed = crashed('checkout'), half = crashed('checkout'), moved = crashed('branch');
  l.write('mixed.txt', 'committed later\n'); l.git(l.repo, 'commit', '-qam', 'main moved'); l.write('mixed.txt', 'uncommitted\n');
  const now = l.head(), before = l.state();

  const fresh = await again().open('folder', l.repo, nothing);
  assert.deepEqual([fresh.running.base, l.head(fresh.path)], [now, now], '만든 것이 없으면 지금 커밋에서 새로 시작한다');
  for (const s of [branch, checkout]) {
    const opened = await again().open('folder', l.repo, s);
    assert.deepEqual([opened.resumed, opened.running.base, l.head(opened.path)], [false, base, base], '기록한 커밋을 지킨다');
    assert.equal(JSON.parse(readFileSync(l.journal(s), 'utf8')).phase, 'owned');
  }

  writeFileSync(join(l.at(changed), 'left.txt'), 'someone wrote\n');
  await assert.rejects(again().open('folder', l.repo, changed), MANUAL);
  assert.equal(readFileSync(join(l.at(changed), 'left.txt'), 'utf8'), 'someone wrote\n');
  const lock = join(l.repo, '.git', 'worktrees', half.key, 'locked');
  writeFileSync(lock, 'initializing');
  await assert.rejects(again().open('folder', l.repo, half), MANUAL);
  assert.ok(existsSync(lock) && existsSync(l.at(half)));
  l.git(l.repo, 'branch', '-f', `aoz/${moved.key}`, now);
  await assert.rejects(again().open('folder', l.repo, moved), MANUAL);
  assert.equal(l.head(l.repo, `aoz/${moved.key}`), now);

  const foreign = l.spec('left.txt'), taken = l.spec('left.txt');
  mkdirSync(l.at(foreign)); writeFileSync(join(l.at(foreign), 'data'), 'unknown');
  await assert.rejects(again().open('folder', l.repo, foreign), /already occupies/);
  assert.equal(readFileSync(join(l.at(foreign), 'data'), 'utf8'), 'unknown');
  l.git(l.repo, 'branch', `aoz/${taken.key}`);
  await assert.rejects(again().open('folder', l.repo, taken), MANUAL, '기록에 없는 브랜치는 이어 쓰지 않는다');
  // 저장소를 통째로 바꿔치기하면 등록된 저장소로 보지 않는다.
  assert.deepEqual(l.state(), before);
  renameSync(join(l.repo, '.git'), join(l.home, 'moved.git')); writeFileSync(join(l.repo, '.git'), `gitdir: ${join(l.home, 'moved.git')}\n`);
  await assert.rejects(again().open('folder', l.repo, l.spec('left.txt')), /primary Git checkout/);
});

test('범위를 적지 않은 Worktree도 만들어 확인하고, 커밋도 변경도 없는 것만 치운다', { timeout }, async (t) => {
  const l = lab(t), blind = l.spec(), empty = l.spec('left.txt'), base = l.head();
  const a = await l.open(blind), b = await l.open(empty);
  writeFileSync(join(l.at(blind), 'left.txt'), 'changed\n');
  const release = l.trees.claim({ kind: 'worktree', repo: blind.repo, path: l.repo, key: empty.key });
  await assert.rejects(l.trees.discard('folder', l.repo, empty), /active operation|busy/, '도는 작업의 것은 치우지 않는다');
  release();
  assert.equal((await a.finish()).status, 'dirty');
  a.releaseScratch(); b.releaseScratch();
  assert.equal((await b.finish()).status, 'empty');
  await assert.rejects(l.trees.discard('folder', l.repo, blind), /not empty/);
  assert.equal(readFileSync(join(l.at(blind), 'left.txt'), 'utf8'), 'changed\n');
  l.git(l.at(blind), 'commit', '-qam', 'work');
  await assert.rejects(l.trees.discard('folder', l.repo, blind), /not empty/, '커밋이 있는 작업');
  await assert.rejects(l.trees.discard('other', l.repo, empty), '다른 폴더의 작업');
  await l.trees.discard('folder', l.repo, empty);
  await l.trees.discard('folder', l.repo, empty);
  assert.deepEqual([existsSync(l.at(empty)), existsSync(l.at(blind)), l.head()], [false, true, base]);
  assert.equal(l.git(l.repo, 'for-each-ref', 'refs/heads').split('\n').length, 2, '원래 브랜치와 남긴 작업의 브랜치');
  await assert.rejects(l.open(empty), '치운 Worktree는 다시 열지 않는다');
});

test('허브가 읽기로 배정한 실행은 그사이 폴더가 쓰기로 바뀌어도 읽기로만 돈다', { timeout }, async (t) => {
  const l = lab(t), device = new Device(), events: RunEvent[] = [];
  t.after(() => device.stopAll());
  device.onEvent = (_run, _seq, event) => { events.push(event); };
  assert.equal(device.info().isolation, 1);
  const script = join(l.home, 'args.cjs');
  writeFileSync(script, readFileSync(join(import.meta.dirname, 'fixture-claude.cjs'), 'utf8').replace("mark(job, { cwd, runId", "mark(job, { args, cwd, runId"));
  l.shim('claude', script);
  for (const access of ['work', 'full'] as const) {
    const path = join(l.home, access), from = events.length;
    mkdirSync(path);
    const folder = device.addFolder({ path, access });
    device.start({ runId: `run_${randomUUID()}`, backend: 'claude', mode: 'work', folderId: folder.id, readOnly: true, prompt: `Fixture job: ${access}\nEnd your final message with a fenced aoz block` } as Parameters<Device['start']>[0]);
    await eventually(() => events.slice(from).some((e) => e.t === 'end'), '실행 끝');
    const { args } = JSON.parse(readFileSync(join(l.gates, `${access}.started`), 'utf8')) as { args: string[] };
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk', access);
    assert.ok(!/Write|Edit|Bash/.test(args.join(' ')), args.join(' '));
  }
});
