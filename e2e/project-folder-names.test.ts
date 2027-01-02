import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { eventually, fixture, root, type Daemon } from './fixture.ts';

// 프로젝트에 연결한 폴더의 표시명과, 그 이름으로 맡긴 작업이 가는 곳을 밖에서만 확인한다.
// 표시명은 사람과 에이전트가 읽는 `aoz project list`의 이름이다. 저장 방식과 응답의 다른 필드는 가정하지 않는다.
const timeout = 55_000;
type Folder = { device_id: string; folder_id: string; path: string };
type Link = { device_id: string; folder_id: string; label?: string; note?: string };

async function setup(t: TestContext) {
  const f = fixture(t), script = join(f.home, 'claude.cjs');
  // 총괄이 사람이 적은 이름 그대로 폴더를 지정하는 말을 대역에 더한다.
  const anchor = "if (message === '빈 답')", source = readFileSync(join(root, 'e2e', 'fixture-claude.cjs'), 'utf8');
  assert.ok(source.includes(anchor));
  writeFileSync(script, source.replace(anchor, `const aimed = /^폴더 지정 ([a-z-]+): (.+)$/.exec(message ?? '');
    if (aimed) return actions('지정해서 맡겼습니다.', [{ do: 'task.start', folder: aimed[2], title: aimed[1], instructions: 'Fixture job: ' + aimed[1] }]);
    ${anchor}`));
  f.shim('claude', script);

  const hub = await f.daemon('hub'), device = await f.daemon('device');
  await hub.api('POST', '/setup', { done: true });
  const host = (await hub.api('GET', '/state')).devices[0].id as string, remote = (await device.api('GET', '/state')).devices[0].id as string;
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const online = () => eventually(async () => (await hub.api('GET', '/state')).devices.find((d: any) => d.id === remote)?.online, '기기 연결');
  await online();
  const call = (target: string, method: string, params: object) => hub.api('POST', `/devices/${target}/call`, { method, params });
  // 같은 컴퓨터에서 띄운 두 데몬은 기기명이 같으므로 늘 직접 정한다.
  const rename = async (target: string, name: string) => {
    await call(target, 'device.rename', { name });
    await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === target && d.name === name), `기기명 ${name}`);
  };
  await rename(host, '서재'); await rename(remote, '거실');
  const add = async (target: string, ...parts: string[]): Promise<Folder> => {
    const path = join(f.home, ...parts);
    mkdirSync(path, { recursive: true });
    return { device_id: target, path, folder_id: (await call(target, 'folders.add', { path, access: 'work' })).id };
  };
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], {
    env: { ...f.env, AOZ_HOME: hub.data, AOZ_PORT: new URL(hub.origin).port }, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const ran = (job: string) => JSON.parse(readFileSync(join(f.gates, `${job}.started`), 'utf8')).cwd as string;
  return { f, hub, device, host, remote, online, rename, add, cli, ran };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const link = ({ device_id, folder_id }: Folder, label?: string): Link => ({ device_id, folder_id, ...(label === undefined ? {} : { label }) });
const create = async (hub: Daemon, folders: Link[]) => (await hub.api('POST', '/projects', { name: '표시명', backend: 'claude', folders })).id as string;
const rows = async (hub: Daemon, pid: string): Promise<Link[]> => (await hub.api('GET', `/projects/${pid}`)).folders;
const save = (hub: Daemon, pid: string, folders: Link[]) => hub.api('PUT', `/projects/${pid}/folders`, { folders });
const pause = (hub: Daemon, paused: boolean) => hub.api('PUT', '/task-queue', { paused });
const place = ({ device_id, folder_id }: Link) => ({ device_id, folder_id });
const at = async (hub: Daemon, id: number) => place((await hub.api('GET', `/tasks/${id}`)).task);
const done = (hub: Daemon, id: number) => eventually(async () => (await hub.api('GET', `/tasks/${id}`)).task.status === 'done', `작업 ${id} 완료`);
const start = async (hub: Daemon, pid: string, folder: string, job = 'named') =>
  (await hub.api('POST', `/projects/${pid}/tasks`, { folder, title: job, instructions: `Fixture job: ${job}` })).id as number;

/** 연결 순서대로의 표시명. 설정을 보는 명령도 같은 이름을 보인다. */
async function names({ hub, cli }: Setup, pid: string): Promise<string[]> {
  const list = cli('project', 'list').find((p: any) => p.id === pid).folders as string[];
  const shown = cli('project', 'show', pid).folders as object[];
  assert.equal(list.length, (await rows(hub, pid)).length);
  assert.equal(shown.length, list.length);
  list.forEach((name, i) => assert.ok(Object.values(shown[i]).includes(name), `project show의 ${i + 1}번째에 ${name}이 없음: ${JSON.stringify(shown[i])}`));
  return list;
}
/** 표시명은 서로 다르고, 하나하나가 정확히 제 기기와 폴더를 가리킨다. 대기열을 멈춘 채로 부른다. */
async function exact(s: Setup, pid: string, expected: Folder[]): Promise<string[]> {
  const list = await names(s, pid);
  assert.deepEqual((await rows(s.hub, pid)).map(place), expected.map(place));
  assert.equal(new Set(list).size, list.length, `표시명이 겹침: ${list.join(', ')}`);
  for (const [i, name] of list.entries()) assert.deepEqual(await at(s.hub, await start(s.hub, pid, name)), place(expected[i]), `${name}으로 맡긴 곳`);
  return list;
}
/** 하나로 정할 수 없는 이름은 아무 폴더에나 맡기지 않고 거절하며, 작업도 남기지 않는다. */
async function refused(hub: Daemon, pid: string, folder: string) {
  const count = async () => (await hub.api('GET', `/projects/${pid}`)).tasks.length as number, before = await count();
  const response = await hub.request('POST', `/projects/${pid}/tasks`, { folder, instructions: 'Fixture job: refused' }), body = await response.text();
  assert.ok(response.status >= 400 && response.status < 500, `"${folder}"을 거절하지 않음: ${response.status} ${body}`);
  assert.equal(await count(), before);
}

test('유일한 폴더는 원래 이름이고, 이름이 같으면 첫 번째까지 모두 폴더명(기기명)이다', { timeout }, async (t) => {
  const s = await setup(t), { hub, host, remote, add } = s;
  const near = await add(host, 'near', 'repo'), far = await add(remote, 'far', 'repo'), docs = await add(host, 'docs');
  await pause(hub, true);
  const pid = await create(hub, [link(near), link(docs)]);
  assert.deepEqual(await exact(s, pid, [near, docs]), ['repo', 'docs']);

  await save(hub, pid, [...await rows(hub, pid), link(far)]);
  assert.deepEqual(await exact(s, pid, [near, docs, far]), ['repo(서재)', 'docs', 'repo(거실)'], '나중에 같은 이름을 더해도 첫 번째까지 바뀐다');
  await refused(hub, pid, 'repo');

  // 처음부터 함께 연결해도, 차례가 달라도 같은 이름이다.
  const both = await create(hub, [link(far), link(near)]);
  assert.deepEqual(await exact(s, both, [far, near]), ['repo(거실)', 'repo(서재)']);
  // 겹치는지는 프로젝트 안에서만 본다.
  assert.deepEqual(await exact(s, await create(hub, [link(far), link(docs)]), [far, docs]), ['repo', 'docs']);
});

test('API, CLI, 총괄이 표시명으로 맡긴 작업은 그 기기의 그 폴더에서 실행된다', { timeout }, async (t) => {
  const s = await setup(t), { f, hub, host, remote, add, cli, ran } = s;
  const near = await add(host, 'near', 'repo'), far = await add(remote, 'far', 'repo');
  const pid = await create(hub, [link(near), link(far)]);

  // 폴더 목록은 대화의 첫 턴에 알린다. 작업 결과로 새 턴이 시작되기 전에 읽는다.
  await hub.api('POST', `/projects/${pid}/messages`, { text: '이름을 아는지' });
  await eventually(async () => (await hub.api('GET', `/projects/${pid}`)).messages.some((m: any) => m.role === 'assistant' && m.body.includes('이름을 아는지')), '총괄의 답');
  const told = readFileSync(join(f.gates, 'lead.started'), 'utf8');
  for (const name of ['repo(서재)', 'repo(거실)']) assert.ok(told.includes(name), `총괄에게 ${name}을 알린다`);

  for (const [job, name, folder] of [['api-far', 'repo(거실)', far], ['api-near', 'repo(서재)', near]] as const) {
    const id = await start(hub, pid, name, job);
    assert.deepEqual(await at(hub, id), place(folder));
    await done(hub, id);
    assert.equal(ran(job), folder.path);
  }
  for (const [job, folder, args] of [['cli-far', far, ['repo(거실)']], ['cli-near', near, ['--folder', 'repo(서재)']]] as const) {
    const { id } = cli('task', 'start', pid, ...args, `Fixture job: ${job}`);
    assert.deepEqual(await at(hub, id), place(folder));
    await done(hub, id);
    assert.equal(ran(job), folder.path);
  }
  assert.throws(() => cli('task', 'start', pid, 'repo', 'Fixture job: refused'), 'CLI도 겹치는 이름을 거절한다');

  for (const [job, name, folder] of [['lead-far', 'repo(거실)', far], ['lead-near', 'repo(서재)', near]] as const) {
    await hub.api('POST', `/projects/${pid}/messages`, { text: `폴더 지정 ${job}: ${name}` });
    const task = await eventually(async () => (await hub.api('GET', `/projects/${pid}`)).tasks.find((x: any) => x.title === job), `총괄이 맡긴 ${job}`);
    assert.deepEqual(await at(hub, task.id), place(folder));
    await done(hub, task.id);
    assert.equal(ran(job), folder.path);
  }
});

test('같은 기기의 같은 이름은 상위 폴더로 구분한다', { timeout }, async (t) => {
  const s = await setup(t), { hub, host, remote, add, rename } = s;
  const left = await add(host, 'left', 'repo'), right = await add(host, 'right', 'repo'), far = await add(remote, 'far', 'repo');
  const has = (name: string, ...parts: string[]) => { for (const part of parts) assert.ok(name.includes(part), `"${name}"에 ${part}이 없음`); };
  await pause(hub, true);
  const pid = await create(hub, [link(left), link(right)]);
  const [a, b] = await exact(s, pid, [left, right]);
  has(a, 'repo', 'left'); has(b, 'repo', 'right');
  await refused(hub, pid, 'repo'); await refused(hub, pid, 'repo(서재)');

  // 다른 기기와도 겹치면 기기까지 구분한다. 그 기기에 하나뿐이면 상위 폴더는 필요 없다.
  await save(hub, pid, [...await rows(hub, pid), link(far)]);
  const [c, d, e] = await exact(s, pid, [left, right, far]);
  has(c, 'repo', 'left', '서재'); has(d, 'repo', 'right', '서재');
  assert.equal(e, 'repo(거실)');
  await refused(hub, pid, 'repo'); await refused(hub, pid, 'repo(서재)');

  // 바로 위 폴더까지 같으면 더 위에서 구분한다.
  const one = await add(host, 'team-one', 'app', 'src'), two = await add(host, 'team-two', 'app', 'src');
  const [g, h] = await exact(s, await create(hub, [link(one), link(two)]), [one, two]);
  has(g, 'src', 'team-one'); has(h, 'src', 'team-two');

  // 기기명까지 같아도 이름은 겹치지 않고 제자리를 가리킨다.
  await rename(remote, '서재');
  await exact(s, await create(hub, [link(left), link(far)]), [left, far]);
});

test('직접 정한 별칭은 그대로이고, 자동 이름과 겹쳐도 다른 폴더로 보내지 않는다', { timeout }, async (t) => {
  const s = await setup(t), { hub, host, remote, online, add, cli } = s;
  const near = await add(host, 'near', 'repo'), far = await add(remote, 'far', 'repo'), app = await add(remote, 'app');
  await pause(hub, true);
  const pid = await create(hub, [link(near, '주력')]);
  assert.deepEqual(await exact(s, pid, [near]), ['주력']);
  cli('project', 'link', pid, app.folder_id, '--device', remote, '--label', '화면', '--note', '별칭 메모');
  await save(hub, pid, [...await rows(hub, pid), link(far)]);
  const alias = async (...expected: Folder[]) => {
    const list = await exact(s, pid, expected);
    assert.deepEqual([near, app].map((x) => list[expected.indexOf(x)]), ['주력', '화면']);
  };
  await alias(near, app, far);
  await save(hub, pid, (await rows(hub, pid)).reverse());
  await alias(far, app, near);
  await save(hub, pid, (await rows(hub, pid)).filter((x) => x.folder_id !== far.folder_id));
  await alias(app, near);
  await hub.stop(); await hub.start(); await online();
  await alias(app, near);

  // 별칭이 다른 폴더의 원래 이름과 같다.
  for (const list of [[link(near, 'app'), link(app)], [link(app), link(near, 'app')]]) {
    const order = list[0].label ? [near, app] : [app, near], shown = await exact(s, await create(hub, list), order);
    assert.equal(shown[order.indexOf(near)], 'app');
  }
  // 별칭이 자동으로 붙을 이름과 같다. 받지 않아도 되지만, 받으면 이름마다 가리키는 곳이 하나여야 한다.
  const other = await add(host, 'other'), list = [link(near), link(far), link(other, 'repo(거실)')];
  const response = await hub.request('POST', '/projects', { name: '겹치는 별칭', backend: 'claude', folders: list }), body = await response.json() as { id: string };
  if (response.ok) assert.equal((await exact(s, body.id, [near, far, other]))[2], 'repo(거실)');
  else assert.ok(response.status >= 400 && response.status < 500, `${response.status}`);
});

test('순서 변경, 재저장, 연결 추가와 해제로 이름이 바뀌어도 이미 맡긴 작업은 제 폴더에 남는다', { timeout }, async (t) => {
  const s = await setup(t), { hub, host, remote, online, add, cli, ran } = s;
  const near = await add(host, 'near', 'repo'), far = await add(remote, 'far', 'repo'), docs = await add(host, 'docs');
  const pid = await create(hub, [link(near), link(docs)]);
  const finished = await start(hub, pid, 'repo', 'first');
  await done(hub, finished);
  await pause(hub, true);
  const waiting = await start(hub, pid, 'repo', 'waiting-near');

  // 겹치는 폴더를 더하면 이름이 바뀐다.
  cli('project', 'link', pid, far.folder_id, '--device', remote);
  const jobs: [number, Folder][] = [[finished, near], [waiting, near]];
  const kept = async () => { for (const [id, folder] of jobs) assert.deepEqual(await at(hub, id), place(folder), `작업 ${id}의 기기와 폴더`); };
  const check = async (order: Folder[], expected: string[]) => { assert.deepEqual(await exact(s, pid, order), expected); await kept(); };
  await check([near, docs, far], ['repo(서재)', 'docs', 'repo(거실)']);
  const away = await start(hub, pid, 'repo(거실)', 'waiting-far');
  jobs.push([away, far]);

  // 읽은 목록을 그대로, 또는 차례나 메모만 바꿔 저장한다.
  await save(hub, pid, await rows(hub, pid));
  await check([near, docs, far], ['repo(서재)', 'docs', 'repo(거실)']);
  await save(hub, pid, (await rows(hub, pid)).reverse());
  await check([far, docs, near], ['repo(거실)', 'docs', 'repo(서재)']);
  await save(hub, pid, (await rows(hub, pid)).map((x) => ({ ...x, note: '고친 메모' })));
  await check([far, docs, near], ['repo(거실)', 'docs', 'repo(서재)']);
  await hub.stop(); await hub.start(); await online();
  await check([far, docs, near], ['repo(거실)', 'docs', 'repo(서재)']);
  await refused(hub, pid, 'repo');

  // 겹치는 이름으로는 풀 수 없고, 표시명으로 풀면 남은 쪽이 원래 이름으로 돌아온다.
  assert.throws(() => cli('project', 'unlink', pid, 'repo'));
  assert.equal((await rows(hub, pid)).length, 3);
  cli('project', 'unlink', pid, 'repo(거실)');
  await check([docs, near], ['docs', 'repo']);
  await refused(hub, pid, 'repo(거실)');

  // 반대쪽만 남으면 같은 이름 repo가 다른 폴더다. 전에 맡긴 작업이 따라가지 않는다.
  await save(hub, pid, [link(far), link(docs)]);
  await check([far, docs], ['repo', 'docs']);
  await refused(hub, pid, 'repo(서재)');

  await save(hub, pid, [...await rows(hub, pid), link(near)]);
  await check([far, docs, near], ['repo(거실)', 'docs', 'repo(서재)']);
  await pause(hub, false);
  await done(hub, waiting); await done(hub, away);
  assert.equal(ran('waiting-near'), near.path);
  assert.equal(ran('waiting-far'), far.path);
  await hub.api('POST', `/tasks/${finished}/send`, { text: 'Fixture job: again' });
  await eventually(() => ran('again'), '이어서 한 작업');
  await done(hub, finished);
  assert.equal(ran('again'), near.path);
  await kept();
});

test('기기명을 바꾸거나 맞바꿔도 표시명은 지금 기기명을 쓰고 제 기기를 가리킨다', { timeout }, async (t) => {
  const s = await setup(t), { hub, device, host, remote, online, add, rename, cli, ran } = s;
  const near = await add(host, 'near', 'repo'), far = await add(remote, 'far', 'repo');
  await pause(hub, true);
  const pid = await create(hub, [link(near), link(far)]), before = await start(hub, pid, 'repo(거실)', 'before-swap');
  const original = await rows(hub, pid);
  await rename(remote, '부엌');
  assert.deepEqual(await exact(s, pid, [near, far]), ['repo(서재)', 'repo(부엌)']);
  assert.deepEqual(await at(hub, await start(hub, pid, 'repo(거실)')), place(far), '아직 겹치지 않는 옛 이름');
  await rename(host, '거실'); await rename(remote, '서재');
  const swapped = ['repo(거실)', 'repo(서재)'];
  assert.deepEqual(await exact(s, pid, [near, far]), swapped, '옛 이름이 다른 기기를 가리키면 안 된다');
  assert.deepEqual(await at(hub, before), place(far));
  await refused(hub, pid, 'repo');

  // 맞바꾸기 전에 읽은 목록을 원격 기기가 꺼진 동안 저장하고 허브를 다시 켠다.
  await device.stop();
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && !d.online), '기기 꺼짐');
  await save(hub, pid, original);
  await hub.stop(); await hub.start();
  assert.deepEqual(await exact(s, pid, [near, far]), swapped);
  assert.deepEqual(await at(hub, await start(hub, pid, 'repo(부엌)')), place(far), '겹치지 않는 옛 이름은 재시작 뒤에도 남는다');
  const { id: after } = cli('task', 'start', pid, '--folder', 'repo(거실)'.normalize('NFD'), 'Fixture job: after-swap');
  assert.deepEqual(await at(hub, after), place(near));
  const queue = cli('task', 'queue', '--project', pid);
  for (const [id, label, folder] of [[before, swapped[1], far], [after, swapped[0], near]] as const) {
    const job = queue.find((x: any) => x.id === id);
    assert.deepEqual([job.folder, job.deviceId, job.folderId], [label, folder.device_id, folder.folder_id]);
  }
  await device.start(); await online();
  assert.deepEqual(await names(s, pid), swapped);
  await hub.api('POST', `/projects/${pid}/messages`, { text: '폴더 지정 lead-swap: repo(서재)' });
  const lead = await eventually(async () => (await hub.api('GET', `/projects/${pid}`)).tasks.find((x: any) => x.title === 'lead-swap'), '총괄이 새 이름으로 맡긴 작업');
  assert.deepEqual(await at(hub, lead.id), place(far));
  const told = readFileSync(join(s.f.gates, 'lead.started'), 'utf8');
  for (const [i, name] of swapped.entries()) assert.ok(told.includes(`${i + 1}. ${name}:`), `총괄이 보는 순위와 이름: ${name}`);
  await pause(hub, false);
  await done(hub, before); await done(hub, after); await done(hub, lead.id);
  assert.equal(ran('before-swap'), far.path);
  assert.equal(ran('after-swap'), near.path);
  assert.equal(ran('lead-swap'), far.path);
  cli('project', 'unlink', pid, 'repo(거실)');
  assert.deepEqual((await rows(hub, pid)).map(place), [place(far)]);
  assert.deepEqual(await names(s, pid), ['repo']);
});
