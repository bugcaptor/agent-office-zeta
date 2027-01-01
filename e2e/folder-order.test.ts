import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { opHelp } from '../src/hub/control.ts';
import { eventually, fixture, type Daemon } from './fixture.ts';

const timeout = 55_000;
type Link = { device_id: string; folder_id: string; label?: string; note?: string };

async function setup(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t), hub = await f.daemon('hub'), device = await f.daemon('device');
  const host = (await hub.api('GET', '/state')).devices[0].id as string, remote = (await device.api('GET', '/state')).devices[0].id as string;
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const online = () => eventually(async () => (await hub.api('GET', '/state')).devices.find((d: any) => d.id === remote)?.online, '기기 연결');
  await online();
  const add = async (target: string, name: string): Promise<Link> => {
    const path = join(f.home, name);
    mkdirSync(path);
    return { device_id: target, folder_id: (await hub.api('POST', `/devices/${target}/call`, { method: 'folders.add', params: { path, access: 'work' } })).id };
  };
  return { f, hub, host, remote, online, add };
}

const op = (hub: Daemon, name: string, params: object, expected?: number) => hub.api('POST', '/control', { op: name, params }, expected);
const folders = async (hub: Daemon, pid: string): Promise<Required<Link>[]> => (await hub.api('GET', `/projects/${pid}`)).folders;
const put = (hub: Daemon, pid: string, list: Link[]) => hub.api('PUT', `/projects/${pid}/folders`, { folders: list });
/** 화면이 읽는 응답과 CLI의 show, list가 모두 같은 순서여야 한다. */
async function ordered(hub: Daemon, pid: string, labels: string[]) {
  assert.deepEqual((await folders(hub, pid)).map((x) => x.label), labels);
  assert.deepEqual((await op(hub, 'project show', { project: pid })).folders.map((x: any) => x.label), labels);
  assert.deepEqual((await op(hub, 'project list', {})).find((p: any) => p.id === pid).folders, labels);
}
function sql<T>(hub: Daemon, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(hub.data, 'aoz.db'));
  try { return run(db); } finally { db.close(); }
}

test('연결 폴더의 우선순위를 저장하고 추가·해제·메모 수정과 재시작에도 지킨다', { timeout }, async (t) => {
  const { hub, host, remote, online, add } = await setup(t);
  const [one, two, far, late] = [await add(host, 'one'), await add(host, 'two'), await add(remote, 'far'), await add(remote, 'late')];
  const create = async (name: string, list: Link[]) => (await hub.api('POST', '/projects', { name, backend: 'claude', folders: list })).id as string;
  // 만들 때 준 차례가 우선순위다. 같은 폴더를 다른 별칭으로 두 번 연결한다.
  const a = await create('가', [{ ...two, label: 'm', note: '둘째' }, { ...far, label: 'z', note: '먼 기기' }, { ...one, label: 'b' }, { ...one, label: 'a', note: '같은 폴더의 별칭' }]);
  const b = await create('나', [{ ...one, label: 'z' }, { ...far, label: 'a' }, { ...two, label: 'm' }]);
  await ordered(hub, a, ['m', 'z', 'b', 'a']);
  await ordered(hub, b, ['z', 'a', 'm']);

  await hub.api('PUT', '/task-queue', { paused: true });
  const { id: task } = await hub.api('POST', `/projects/${a}/tasks`, { folder: 'b', instructions: 'Fixture job: after' });
  const assigned = () => sql(hub, (db) => ({ ...db.prepare('SELECT * FROM tasks WHERE id=?').get(task) })), before = assigned();

  const by = Object.fromEntries((await folders(hub, a)).map((x) => [x.label, x]));
  const order = async (...labels: string[]) => { await put(hub, a, labels.map((l) => by[l])); await ordered(hub, a, labels); };
  await order('a', 'z', 'm', 'b');
  await order('z', 'b', 'a', 'm');
  assert.deepEqual(await folders(hub, a), [by.z, by.b, by.a, by.m], '순서만 바뀌고 기기, 폴더, 별칭, 메모는 그대로다');

  await put(hub, a, (await folders(hub, a)).map((x) => (x.label === 'b' ? { ...x, note: '고친 메모' } : x)));
  by.b = { ...by.b, note: '고친 메모' };
  assert.deepEqual(await folders(hub, a), [by.z, by.b, by.a, by.m]);

  const linked = await op(hub, 'project link', { project: a, folder: late.folder_id, device: remote, label: '0', note: '새 폴더' });
  assert.deepEqual(linked.folders.map((x: any) => x.label), ['z', 'b', 'a', 'm', '0'], '이름순으로 앞서도 새 폴더는 끝에 붙는다');
  by['0'] = { project_id: a, ...late, label: '0', note: '새 폴더' } as typeof by.a;
  await op(hub, 'project link', { project: a, folder: one.folder_id, device: host });
  await ordered(hub, a, ['z', 'b', 'a', 'm', '0', 'one']);
  const unlinked = await op(hub, 'project unlink', { project: a, label: 'a' });
  assert.deepEqual(unlinked.folders.map((x: any) => x.label), ['z', 'b', 'm', '0', 'one']);
  await op(hub, 'project unlink', { project: a, label: 'one' });
  await op(hub, 'project unlink', { project: a, label: '없는 이름' }, 404);
  await hub.api('PUT', `/projects/${a}/folders`, { folders: [by.z, by.z] }, 400);
  assert.deepEqual(await folders(hub, a), [by.z, by.b, by.m, by['0']], '실패한 저장은 순서를 바꾸지 않는다');

  await hub.stop(); await hub.start(); await online();
  await ordered(hub, a, ['z', 'b', 'm', '0']);
  assert.deepEqual(await folders(hub, a), [by.z, by.b, by.m, by['0']]);
  await ordered(hub, b, ['z', 'a', 'm']);
  assert.deepEqual(assigned(), before, '이미 맡긴 작업의 기기와 폴더는 그대로다');
});

test('순서가 없던 DB는 이름순을 우선순위로 옮기고 다시 켜도 바꾼 순서를 지킨다', { timeout }, async (t) => {
  const { hub, host, remote, online, add } = await setup(t);
  const one = await add(host, 'one'), far = await add(remote, 'far');
  const create = async (name: string, labels: string[]) => (await hub.api('POST', '/projects', { name, backend: 'claude',
    folders: labels.map((label, i) => ({ ...(i % 2 ? far : one), label, note: `${label} 메모` })) })).id as string;
  const a = await create('가', ['나', 'b', 'B', 'a10', 'a2']), b = await create('나', ['z', 'y', 'x']);
  const rows = (pid: string) => sql(hub, (db) => db.prepare('SELECT project_id,device_id,folder_id,label,note FROM project_folders WHERE project_id=? ORDER BY label').all(pid).map((r) => ({ ...r })));
  const old = { a: rows(a), b: rows(b) };

  await hub.stop();
  sql(hub, (db) => db.exec('ALTER TABLE project_folders DROP COLUMN position'));
  await hub.start(); await online();
  await ordered(hub, a, ['B', 'a10', 'a2', 'b', '나']);
  await ordered(hub, b, ['x', 'y', 'z']);
  assert.deepEqual(await folders(hub, a), old.a);
  assert.deepEqual(await folders(hub, b), old.b);

  const list = await folders(hub, a), next = [3, 0, 4, 2, 1].map((i) => list[i]);
  await put(hub, a, next);
  await hub.stop(); await hub.start(); await online();
  assert.deepEqual(await folders(hub, a), next, '전환은 한 번만 한다');
  assert.deepEqual(await folders(hub, b), old.b);
});

test('task start는 폴더를 빼도 되고 도움말이 고르는 기준을 알린다', { timeout }, async (t) => {
  const hub = await fixture(t).daemon('hub'), { id } = await hub.api('POST', '/projects', { name: '가', backend: 'claude' });
  const help = opHelp('task start');
  assert.match(help, /<project> \[--folder …\] <instructions>/);
  assert.match(help, /--folder .*생략하면 .*우선순위가 가장 높은/);
  assert.match((await op(hub, 'task start', { project: id }, 400)).error, /--instructions/);
});
