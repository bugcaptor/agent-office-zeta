import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Workspace } from '../src/cli/workspace.ts';
import { inspectWorkspace } from '../src/device/worktree.ts';
import type { Devices, DeviceView } from '../src/hub/devices.ts';
import { Store } from '../src/hub/store.ts';
import { Worktrees, type WorktreePlan } from '../src/hub/worktrees.ts';
import { eventually, fixture, pretend, project, type Daemon } from './fixture.ts';

// 저장소 잠금은 기기 안에서는 경로와 파일 ID로, 기기 사이에서는 같은 저장소라는 근거로만 건다.

interface Side { device: string; path: string; workspace?: Workspace; /** 통합과 Worktree가 쓰는 공통 Git 디렉터리 */ repo?: string }
const FIRST = ['실행', 'Worktree 실행', '통합'] as const, SECOND = ['실행', 'Worktree 실행', '통합'] as const;
const BUSY = { 실행: '원본/공유 Git 저장소의 작업 완료 대기', 'Worktree 실행': '원본/공유 Git 저장소의 작업 완료 대기', 통합: 'Git 통합 완료 대기' };
const all = (value: boolean) => Object.fromEntries(FIRST.flatMap((a) => SECOND.map((b) => [`${a} → ${b}`, value])));

/** 먼저 잡은 쪽과 나중 쪽을 실제 저장소 기록과 Worktrees로 견준다. 프로젝트와 등록 폴더는 늘 다르다. */
function lab(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-device-lock-'))), before = process.env.AOZ_HOME;
  process.env.AOZ_HOME = join(home, 'data');
  t.after(() => { if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before; rmSync(home, { recursive: true, force: true, maxRetries: 10 }); });
  let count = 0;
  async function waits(first: Side, how: typeof FIRST[number], second: Side, next: typeof SECOND[number]): Promise<boolean> {
    const store = new Store(join(home, `${++count}.db`)), now = Date.now(), calls: string[] = [];
    try {
      const sides = [first, second].map((s, i) => ({ ...s, pid: `project-${i}`, folder: `folder-${i}`, repo: s.repo ?? s.workspace?.repo ?? `${s.path}/.git` }));
      const views = [...new Set(sides.map((s) => s.device))].map((id) => ({ id, name: id, online: true, worktrees: true, workspaceLeases: 1,
        folders: sides.filter((s) => s.device === id).map((s) => ({ id: s.folder, name: s.folder, path: s.path, access: 'work' })) }) as unknown as DeviceView);
      const devices = { get: (id: string) => views.find((v) => v.id === id) ?? null, online: () => true, call: async (id: string, method: string, p: any) => {
        calls.push(`${id} ${method}`);
        return { key: p.worktree.key, repo: p.worktree.repo, status: 'integrated', head: 'b'.repeat(40) };
      } } as unknown as Devices;
      const worktrees = new Worktrees(store, devices, () => {});
      const [a, b] = sides.map((s, i) => {
        const mode = i ? next : how, spec = { key: `wt-${randomUUID()}`, repo: s.repo, paths: ['same.txt'] };
        const id = store.insert('tasks', { project_id: s.pid, device_id: s.device, folder_id: s.folder, label: 'repo', title: 't', backend: 'claude', status: mode === '통합' ? 'blocked' : i ? 'queued' : 'running', created_at: now, updated_at: now });
        const plan: WorktreePlan = { folderPath: s.path, workspace: s.workspace, ...(mode === 'Worktree 실행' ? { spec, repo: s.repo } : {}) };
        if (mode === '통합') worktrees.save(id, { requested: true, paths: spec.paths, dependsOn: [], status: i ? 'ready' : 'integrating', spec, workspace: s.workspace,
          result: { key: spec.key, repo: s.repo, status: 'ready', head: 'a'.repeat(40) } });
        else if (!i) store.insert('runs', { id: `run-${id}`, project_id: s.pid, task_id: id, kind: 'task', backend: 'claude', device_id: s.device, status: 'running', started_at: now,
          meta: { worktree: plan.spec, repo: plan.repo, folderPath: plan.folderPath, workspace: plan.workspace } });
        return { task: store.task(id)!, plan };
      });
      assert.ok(a);
      if (next !== '통합') {
        const reason = worktrees.busy(b.task, b.plan);
        assert.ok(reason === undefined || reason === BUSY[how], reason);
        return reason !== undefined;
      }
      let integrated = false;
      try { await worktrees.integrate(b.task, () => {}, undefined, () => { integrated = true; }); }
      catch (e) {
        assert.match(String(e), /같은 저장소의 실행 또는 통합이 끝난 뒤/);
        assert.deepEqual(calls, [], '막힌 통합은 기기를 부르지 않는다');
        assert.equal(worktrees.record(b.task.id)!.status, 'ready');
        return true;
      }
      assert.ok(integrated);
      return false;
    } finally { store.db.close(); }
  }
  /** 실행·Worktree 실행·통합의 모든 짝을 양쪽 차례로 본다. */
  async function check(label: string, x: Side, y: Side, expected: boolean) {
    for (const [order, a, b] of [['', x, y], [' (차례를 바꿔)', y, x]] as const) {
      const seen: Record<string, boolean> = {};
      for (const how of FIRST) for (const next of SECOND) seen[`${how} → ${next}`] = await waits(a, how, b, next);
      assert.deepEqual(seen, all(expected), label + order);
    }
  }
  return { home, waits, check };
}

const windows = (path: string, ids: [string, string]): Workspace => ({ folderPath: path, folderId: ids[0], checkout: path, gitDir: `${path}\\.git`, repo: `${path}\\.git`, repoId: ids[1] });
const side = (device: string, workspace: Workspace): Side => ({ device, path: workspace.folderPath, workspace });

test('다른 기기의 독립 저장소는 경로 문자열이나 파일 ID가 우연히 같아도 서로 기다리지 않는다', async (t) => {
  const { check } = lab(t), engine = 'C:\\Users\\fixture\\dev\\engine';
  const one = windows(engine, ['3221:281474976710701', '3221:281474976710744']);
  await check('같은 경로', side('a', one), side('b', windows(engine, ['9017:562949953421412', '9017:562949953421490'])), false);
  await check('같은 볼륨 번호와 경로', side('a', one), side('b', windows(engine, ['3221:562949953421412', '3221:562949953421490'])), false);
  await check('다른 경로의 같은 파일 ID', side('a', one), side('b', windows('D:\\work\\other', [one.folderId!, one.repoId!])), false);
  await check('상하위 경로', side('a', one), side('b', windows(`${engine}\\plugins\\tool`, ['9017:11', '9017:12'])), false);
  await check('Git이 아닌 상위 폴더', side('a', one), side('b', { folderPath: 'C:\\Users\\fixture\\dev', folderId: '9017:13' }), false);
  await check('같은 이름의 Git 아닌 폴더', side('a', { folderPath: '/srv/work', folderId: '2049:77' }), side('b', { folderPath: '/srv/work', folderId: '2049:78' }), false);
  for (const host of ['localhost', 'wsl.localhost', 'wsl$', '127.0.0.1', '?', '.']) {
    const path = `\\\\${host}\\${/[?.]$/.test(host) ? 'C:' : 'share'}\\engine`;
    await check(`자기 기기를 가리키는 주소 ${host}`, side('a', windows(path, ['1:21', '1:22'])), side('b', windows(path, ['2:31', '2:32'])), false);
  }
});

test('다른 기기라도 같은 저장소라는 근거가 있으면 하나씩 쓴다', async (t) => {
  const { check } = lab(t), nas = '/mnt/nas/engine';
  const linux = (folderPath: string, dev: number, folder: number, more: Partial<Workspace> = {}): Workspace => ({ folderPath, folderId: `${dev}:${folder}`, checkout: nas, gitDir: `${nas}/.git`, repo: `${nas}/.git`, repoId: `${dev}:9002`, ...more });
  const mounted = side('a', linux(nas, 52, 9001));
  await check('같은 곳에 마운트한 저장소는 기기마다 장치 번호가 다르다', mounted, side('b', linux(nas, 61, 9001)), true);
  await check('공유 저장소의 하위 폴더', mounted, side('b', linux(`${nas}/src`, 61, 9050)), true);
  await check('공유 저장소에 연결한 다른 Worktree', mounted, side('b', linux('/mnt/nas/linked', 61, 9060, { checkout: '/mnt/nas/linked', gitDir: `${nas}/.git/worktrees/linked` })), true);
  await check('공유한 Git 아닌 폴더', side('a', { folderPath: '/mnt/nas/docs', folderId: '52:70' }), side('b', { folderPath: '/mnt/nas/docs', folderId: '61:70' }), true);
  const share = '\\\\NAS\\team\\engine';
  await check('같은 네트워크 주소', side('a', windows(share, ['1:21', '1:22'])), side('b', windows(share.toLowerCase(), ['2:31', '2:32'])), true);
  await check('네트워크 주소의 상하위 폴더', side('a', windows(share, ['1:21', '1:22'])), side('b', { folderPath: `\\\\?\\UNC\\nas\\team\\engine\\docs`, folderId: '2:33' }), true);
  await check('다른 네트워크 공유', side('a', windows(share, ['1:21', '1:22'])), side('b', windows('\\\\nas\\other\\engine', ['1:21', '1:22'])), false);
});

test('작업 범위를 모르면 같은 기기에서는 모두, 다른 기기에서는 겹치는 경로만 기다린다', async (t) => {
  const { check, waits } = lab(t), engine = 'C:\\Users\\fixture\\dev\\engine', known = side('b', windows(engine, ['9:1', '9:2']));
  const unknown = (device: string, path: string): Side => ({ device, path });
  await check('모르는 쪽과 같은 경로', unknown('a', engine), known, true);
  await check('둘 다 모르는 같은 경로', unknown('a', engine), unknown('b', engine), true);
  await check('모르는 쪽이 상위 경로', unknown('a', 'C:\\Users\\fixture\\dev'), known, true);
  await check('모르는 쪽의 다른 경로', unknown('a', '/srv/legacy'), known, false);
  await check('둘 다 모르는 다른 경로', unknown('a', '/srv/legacy'), unknown('b', engine), false);
  await check('파일 ID를 보내지 않은 같은 경로', side('a', { folderPath: engine, repo: `${engine}\\.git` }), known, true);
  // 경로조차 모르면 견줄 것이 없다. 등록이 풀린 폴더의 실행이 남은 때다.
  assert.equal(await waits({ device: 'a', path: '' }, '실행', known, '실행'), true);
  for (const next of SECOND) assert.equal(await waits(unknown('b', '/srv/legacy'), '실행', known, next), true, `같은 기기의 모르는 실행 → ${next}`);
  for (const how of FIRST) assert.equal(await waits(known, how, unknown('b', '/srv/legacy'), '실행'), true, `같은 기기의 ${how} → 모르는 실행`);
});

test('같은 기기의 실제 경로·별칭·상하위·공통 Git 디렉터리는 계속 막고, 한 컴퓨터의 두 데몬도 가린다', async (t) => {
  const { home, check } = lab(t), f = fixture(t), repo = join(home, 'repo'), src = join(repo, 'src'), other = join(home, 'other'), linked = join(home, 'linked'), alias = join(home, 'alias');
  mkdirSync(src, { recursive: true }); mkdirSync(other);
  for (const path of [repo, other]) {
    writeFileSync(join(path, 'file.txt'), 'base\n');
    f.git(path, 'init', '--quiet', '--initial-branch=main', '--template='); f.git(path, 'add', '.'); f.git(path, 'commit', '-qm', 'base');
  }
  f.git(repo, 'worktree', 'add', '--quiet', '-b', 'linked', linked);
  symlinkSync(repo, alias, 'junction');
  const at = async (device: string, path: string): Promise<Side> => ({ device, path, workspace: await inspectWorkspace(path) });
  const original = await at('a', repo);
  assert.equal((await at('a', linked)).workspace!.repo, original.workspace!.repo);
  for (const [label, path] of [['같은 경로', repo], ['별칭', alias], ['하위 폴더', src], ['공통 Git 디렉터리', linked]] as const) {
    await check(label, original, await at('a', path), true);
    await check(`${label} — 한 컴퓨터의 다른 데몬`, original, await at('b', path), true);
  }
  await check('상위 폴더', original, await at('a', home), true);
  // 마운트 별칭처럼 경로는 달라도 파일 ID가 같은 경우는 같은 기기 안에서만 뜻이 있다.
  const mount = { ...original.workspace!, folderPath: '/elsewhere', checkout: '/elsewhere', gitDir: '/elsewhere/.git', repo: '/elsewhere/.git' };
  await check('파일 ID만 같은 별칭', original, side('a', mount), true);
  for (const device of ['a', 'b']) await check(`별도 저장소 ${device}`, original, await at(device, other), false);
});

const task = async (hub: Daemon, id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
const waitTask = (hub: Daemon, id: number, check: (task: any) => boolean, label: string) => eventually(async () => {
  const now = await task(hub, id);
  if (!check(now)) throw new Error(JSON.stringify(now));
  return now;
}, label);
const start = async (hub: Daemon, pid: string, job: string) => (await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}` })).id as number;

test('두 기기의 같은 경로에 있는 저장소의 작업이 프로젝트가 달라도 허브에서 함께 돈다', { timeout: 60_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), path = 'C:\\Users\\fixture\\dev\\engine', runs: string[] = [];
  await hub.api('POST', '/setup', { done: true });
  const join = async (id: string, workspace: Workspace) => {
    await pretend(t, hub, id, { platform: 'win32', workspaceLeases: 1, worktrees: true, claudeFolderPermissions: true, backends: [{ id: 'claude', label: 'Claude Code', kind: 'cli', ready: true, detail: null }], folders: [{ id: 'same', name: 'engine', path, access: 'work' }] },
      (m) => { if (m.method === 'run.start') runs.push(id); return { value: m.method === 'workspace.inspect' ? { workspace } : {} }; });
    await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === id && d.online), `${id} 연결`);
    return (await hub.api('POST', '/projects', { name: id, backend: 'claude', folders: [{ device_id: id, folder_id: 'same', label: 'repo' }] })).id as string;
  };
  const a = await join('sim-a', windows(path, ['3221:101', '3221:102'])), b = await join('sim-b', windows(path, ['9017:201', '9017:202']));
  const first = await start(hub, a, 'first');
  await waitTask(hub, first, (x) => x.status === 'running', '첫 기기의 작업');
  const second = await start(hub, b, 'second');
  await waitTask(hub, second, (x) => x.status === 'running', '다른 기기의 작업');
  // 같은 기기의 같은 폴더는 프로젝트가 달라도 기다린다.
  const { id: again } = await hub.api('POST', '/projects', { name: '같은 기기', backend: 'claude', folders: [{ device_id: 'sim-a', folder_id: 'same', label: 'repo' }] });
  await waitTask(hub, await start(hub, again, 'third'), (x) => x.status === 'queued' && /작업 완료 대기/.test(x.queueWait), '같은 기기의 작업은 대기');
  assert.equal((await task(hub, first)).status, 'running');
  assert.deepEqual(runs, ['sim-a', 'sim-b']);
});

test('실제 저장소 하나를 두 데몬에 등록하면 프로젝트가 달라도 하나씩 돈다', { timeout: 90_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), device = await f.daemon('device'), repo = join(f.home, 'shared');
  await hub.api('POST', '/setup', { done: true });
  mkdirSync(repo); f.git(repo, 'init', '--quiet', '--initial-branch=main', '--template='); f.git(repo, 'commit', '-qm', 'base', '--allow-empty');
  const local = (await hub.api('GET', '/state')).devices[0].id as string, remote = (await device.api('GET', '/state')).devices[0].id as string;
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  await eventually(async () => (await hub.api('GET', '/state')).devices.filter((d: any) => d.online).length === 2, '기기 연결');
  const a = await project(hub, local, repo, '허브 쪽'), b = await project(hub, remote, repo, '기기 쪽');
  const hold = await start(hub, a.id, 'hold');
  await waitTask(hub, hold, (x) => x.status === 'running', '첫 작업');
  const next = await start(hub, b.id, 'next');
  await waitTask(hub, next, (x) => x.status === 'queued' && /작업 완료 대기/.test(x.queueWait), '같은 저장소의 작업은 대기');
  f.release('hold');
  for (const id of [hold, next]) await waitTask(hub, id, (x) => x.status === 'done', '차례로 완료');
});
