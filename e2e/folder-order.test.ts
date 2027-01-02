import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { opHelp } from '../src/hub/control.ts';
import { browser, el } from './browser.ts';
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

const names = async (hub: Daemon, pid: string) => (await folders(hub, pid)).map((x) => x.label);
const rename = (hub: Daemon, id: string, name: string) => hub.api('POST', `/devices/${id}/call`, { method: 'device.rename', params: { name } });

test('이름을 정하지 않은 폴더는 겹칠 때만 기기와 상위 폴더로 나누고, 별칭과 작업의 자리는 지킨다', { timeout }, async (t) => {
  const { f, hub, host, remote, online, add } = await setup(t);
  await rename(hub, host, '허브'); await rename(hub, remote, '노트북');
  await eventually(async () => (await hub.api('GET', '/state')).devices.every((d: any) => ['허브', '노트북'].includes(d.name)), '기기 이름');
  for (const dir of ['a', 'b', 'c']) mkdirSync(join(f.home, dir));
  const near = await add(host, 'a/app'), far = await add(remote, 'b/app'), twin = await add(host, 'c/app'), web = await add(host, 'web');
  await hub.api('PUT', '/task-queue', { paused: true });
  const { id } = await hub.api('POST', '/projects', { name: '가', backend: 'claude', folders: [near, { ...web, label: '별칭' }] });
  await ordered(hub, id, ['app', '별칭']);
  const start = (folder: string, expected?: number) => hub.api('POST', `/projects/${id}/tasks`, { folder, instructions: 'Fixture job: names' }, expected);
  const first = (await start('app')).id as number;
  const task = async (n = first) => (await hub.api('GET', `/tasks/${n}`)).task;
  const place = async (n: number) => { const x = await task(n); return { device_id: x.device_id, folder_id: x.folder_id }; };
  const before = await task();

  await op(hub, 'project link', { project: id, folder: far.folder_id, device: remote });
  await ordered(hub, id, ['app(허브)', '별칭', 'app(노트북)']);
  assert.deepEqual([(await task()).label, (await task()).updated_at], ['app(허브)', before.updated_at], '작업의 이름만 따라 바뀐다');
  assert.equal((await op(hub, 'task queue', { project: id }))[0].folder, 'app(허브)');
  assert.match((await start('app', 409)).error, /app\(허브\), app\(노트북\)/);
  const { id: issue } = await hub.api('POST', `/projects/${id}/issues`, { title: '이슈' });
  await hub.api('POST', `/projects/${id}/issues/${issue}/start`, { title: '이슈', instructions: '지시', folder: 'app' }, 409);
  const { id: made } = await hub.api('POST', `/projects/${id}/issues/${issue}/start`, { title: '이슈', instructions: '지시', folder: 'app(노트북)' });
  assert.deepEqual(await place(made), far);

  await op(hub, 'project link', { project: id, folder: twin.folder_id, device: host });
  await ordered(hub, id, ['a/app(허브)', '별칭', 'app(노트북)', 'c/app(허브)']);
  await start('app(허브)', 409);
  await op(hub, 'project link', { project: id, folder: twin.folder_id, device: host }, 400);

  // 읽은 목록을 그대로 돌려주거나 순서와 메모만 바꿔도 저절로 붙은 이름과 별칭의 구분이 남는다.
  const list = await folders(hub, id);
  await put(hub, id, [...list].reverse().map((x) => ({ ...x, note: '메모' })));
  await ordered(hub, id, ['c/app(허브)', 'app(노트북)', '별칭', 'a/app(허브)']);
  await rename(hub, remote, '새 노트북');
  await eventually(async () => (await names(hub, id)).includes('app(새 노트북)'), '바뀐 기기 이름');
  await ordered(hub, id, ['c/app(허브)', 'app(새 노트북)', '별칭', 'a/app(허브)']);
  assert.equal((await task(made)).label, 'app(새 노트북)');
  assert.deepEqual(await place((await start('app(노트북)')).id), far, '기기의 예전 이름도 같은 폴더를 가리킨다');
  // 바뀌기 전에 읽은 목록을 저장해도 별칭으로 굳지 않는다.
  await put(hub, id, list);
  await ordered(hub, id, ['a/app(허브)', '별칭', 'app(새 노트북)', 'c/app(허브)']);

  // 다른 기기가 쓰던 이름을 이어받았다. 같은 기기에 둘일 때만 상위 폴더가 필요하다.
  await rename(hub, host, '노트북');
  await eventually(async () => !(await names(hub, id)).some((x) => x.includes('허브')), '이어받은 이름');
  await ordered(hub, id, ['a/app(노트북)', '별칭', 'app(새 노트북)', 'c/app(노트북)']);
  await start('app(노트북)', 409);
  await op(hub, 'project unlink', { project: id, label: 'c/app(허브)' });
  await ordered(hub, id, ['app(노트북)', '별칭', 'app(새 노트북)']);
  await start('app', 409);
  assert.deepEqual(await place((await start('app(노트북)')).id), near);
  assert.deepEqual(await place((await start('app(새 노트북)')).id), far);
  assert.deepEqual(await place(made), far, '예전에 노트북에 맡긴 작업은 옮기지 않는다');

  // 두 기기의 이름이 같아도 나뉜다.
  await rename(hub, remote, '노트북');
  await eventually(async () => !(await names(hub, id)).some((x) => x.includes('새 노트북')), '같은 기기 이름');
  const equal = await names(hub, id);
  assert.equal(new Set(equal).size, 3);
  await start('app(노트북)', 409);
  for (const [i, x] of [[0, near], [2, far]] as const) assert.deepEqual(await place((await start(equal[i])).id), x);

  await hub.stop(); await hub.start(); await online();
  assert.deepEqual(await names(hub, id), equal);
  // 기기에서 등록을 풀어도 알던 이름을 지킨다.
  await hub.api('POST', `/devices/${remote}/call`, { method: 'folders.remove', params: { id: far.folder_id } });
  await eventually(async () => !(await hub.api('GET', '/state')).devices.find((d: any) => d.id === remote).folders.some((x: any) => x.id === far.folder_id), '등록 해제');
  assert.deepEqual(await names(hub, id), equal);
  await op(hub, 'project unlink', { project: id, label: equal[2] });
  await ordered(hub, id, ['app', '별칭']);
  await put(hub, id, [{ ...near, label: '' }, { ...web, label: '바꾼 별칭' }]);
  await ordered(hub, id, ['app', '바꾼 별칭']);
  await put(hub, id, [{ ...near, label: '본체' }, { ...web, label: '바꾼 별칭' }]);
  await op(hub, 'project link', { project: id, folder: twin.folder_id, device: host });
  // 본체가 쓰던 이름이므로 새 연결은 기기까지 적는다.
  assert.match((await names(hub, id))[2], /app\(노트북\)$/);
  await start('app', 409);
});

test('예전의 숫자 이름은 번호가 이어질 때만 바꾸고 나머지는 별칭으로 지킨다', { timeout }, async (t) => {
  const { f, hub, host, remote, online, add } = await setup(t);
  await rename(hub, host, '허브'); await rename(hub, remote, '노트북');
  for (const dir of ['a', 'b', 'c']) mkdirSync(join(f.home, dir));
  const near = await add(host, 'a/app'), far = await add(remote, 'b/app'), third = await add(remote, 'c/app'), real = await add(host, 'app-2');
  await hub.api('PUT', '/task-queue', { paused: true });
  const make = async (name: string, list: [string, Link][]) => (await hub.api('POST', '/projects', { name, backend: 'claude', folders: list.map(([label, x]) => ({ ...x, label })) })).id as string;
  const a = await make('이어짐', [['app', near], ['app-2', far], ['서버', third]]);
  const gap = await make('빠짐', [['app', near], ['app-3', far]]);
  const alone = await make('홀로', [['app-2', far]]);
  const mixed = await make('진짜 이름', [['app', near], ['app-2', far], ['app-2-2', real]]);
  const old = (await hub.api('POST', `/projects/${a}/tasks`, { folder: 'app-2', instructions: 'Fixture job: old' })).id as number;
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.name === '노트북'), '기기 이름');
  await hub.stop();
  // 이전 버전의 표에는 이름의 출처가 없다.
  sql(hub, (db) => { for (const c of ['auto', 'known', 'former']) db.exec(`ALTER TABLE project_folders DROP COLUMN ${c}`); });
  await hub.start(); await online();
  await ordered(hub, a, ['app(허브)', 'app(노트북)', '서버']);
  await ordered(hub, gap, ['app', 'app-3']);
  await ordered(hub, alone, ['app-2']);
  await ordered(hub, mixed, ['app(허브)', 'app(노트북)', 'app-2(허브)']);
  const task = async (n: number) => (await hub.api('GET', `/tasks/${n}`)).task, moved = await task(old);
  assert.deepEqual([moved.label, moved.device_id, moved.folder_id], ['app(노트북)', far.device_id, far.folder_id]);
  const by = async (pid: string, folder: string) => (await task((await hub.api('POST', `/projects/${pid}/tasks`, { folder, instructions: 'Fixture job: old' })).id)).folder_id;
  assert.equal(await by(a, 'app-2'), far.folder_id, '예전 이름은 그 폴더만 가리킨다');
  await hub.api('POST', `/projects/${a}/tasks`, { folder: 'app', instructions: 'x' }, 409);
  await hub.api('POST', `/projects/${mixed}/tasks`, { folder: 'app-2', instructions: 'x' }, 409);
  await op(hub, 'project unlink', { project: a, label: 'app-2' });
  await ordered(hub, a, ['app', '서버']);
  await hub.api('POST', `/projects/${a}/tasks`, { folder: 'app-2', instructions: 'x' }, 400);
  await hub.stop(); await hub.start(); await online();
  await ordered(hub, a, ['app', '서버']);
  await ordered(hub, gap, ['app', 'app-3']);
});

test('설정과 이슈 화면은 그사이 이름이 바뀌어도 고른 폴더를 고친다', { timeout }, async (t) => {
  const { f, hub, host, remote, add } = await setup(t);
  await hub.api('POST', '/setup', { done: true });
  await hub.api('PUT', '/task-queue', { paused: true });
  await rename(hub, host, '허브'); await rename(hub, remote, '노트북');
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.name === '노트북'), '기기 이름');
  for (const dir of ['a', 'b']) mkdirSync(join(f.home, dir));
  const near = await add(host, 'a/app'), far = await add(remote, 'b/app'), web = await add(host, 'web');
  const { id } = await hub.api('POST', '/projects', { name: '가', backend: 'claude', folders: [near, { ...web, label: '하나' }, { ...web, label: '둘' }] });
  const { id: issue } = await hub.api('POST', `/projects/${id}/issues`, { title: '이슈' });
  const stored = (want: string[]) => eventually(async () => JSON.stringify(await names(hub, id)) === JSON.stringify(want), `저장된 이름: ${want}`);
  await browser(f.home, hub.origin, async (b) => {
    const shown = (want: string[]) => b.wait(`JSON.stringify([...document.querySelectorAll('.linked li')].map(e => e.dataset.label)) === ${JSON.stringify(JSON.stringify(want))}`, `화면의 이름: ${want}`);
    await b.open(`/p/${id}/settings`);
    await shown(['app', '하나', '둘']);
    await b.js(`${el('.linked input[aria-label="app 설명"]')}.focus()`);
    await b.send('Input.insertText', { text: '쓰던 설명' });
    await b.fill('select[aria-label="폴더 연결"]', `${remote} ${far.folder_id}`, 'change');
    await shown(['app(허브)', '하나', '둘', 'app(노트북)']);
    await rename(hub, host, '새 허브');
    await shown(['app(새 허브)', '하나', '둘', 'app(노트북)']);
    assert.equal(await b.js(`document.activeElement === ${el('.linked input[aria-label="app(새 허브) 설명"]')} && document.activeElement.value`), '쓰던 설명');
    await b.click('button[aria-label="app(새 허브) 아래로"]');
    await shown(['하나', 'app(새 허브)', '둘', 'app(노트북)']);
    await b.click('button[aria-label="하나 연결 풀기"]');
    await shown(['app(새 허브)', '둘', 'app(노트북)']);
    await stored(['app(새 허브)', '둘', 'app(노트북)']);
    assert.equal((await folders(hub, id))[0].note, '쓰던 설명');

    await b.open(`/p/${id}/issues/${issue}`);
    await b.button('.issue-tasks button', '작업으로 전환');
    await b.fill('dialog select', 'app(노트북)', 'change');
    await rename(hub, remote, '새 노트북');
    await b.wait(`${el('dialog select')}.value === 'app(새 노트북)'`, '고른 폴더의 새 이름');
    await rename(hub, host, '노트북');
    await b.wait(`[...${el('dialog select')}.options].some(o => o.value === 'app(노트북)')`, '다른 기기가 이어받은 이름');
    assert.equal(await b.js(`${el('dialog select')}.value`), 'app(새 노트북)', '원래 고른 기기를 유지한다');
    await hub.api('PUT', `/projects/${id}/folders`, { folders: (await folders(hub, id)).filter((x) => x.folder_id !== far.folder_id) });
    await b.wait(`${el('dialog select')}.selectedOptions[0].textContent.includes('연결이 풀림') && ${el('dialog .primary')}.disabled`, '풀린 폴더로는 시작하지 않음');
    await op(hub, 'project link', { project: id, folder: far.folder_id, device: remote });
    await b.wait(`!${el('dialog .primary')}.disabled`, '다시 연결한 폴더');
    await b.button('dialog button', '작업 시작');
    const made = await eventually(async () => (await hub.api('GET', `/projects/${id}`)).tasks[0], '작업');
    assert.deepEqual([made.label, made.device_id, made.folder_id], ['app(새 노트북)', remote, far.folder_id]);
    await b.open(`/p/${id}/tasks/${made.id}`);
    await b.text('.task-meta', 'app(새 노트북)');
  });
});
