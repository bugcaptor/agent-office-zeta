import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { eventually, fixture, root, type Daemon } from './fixture.ts';

const timeout = 55_000;
const task = async (hub: Daemon, id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
const place = async (hub: Daemon, id: number) => { const t = await task(hub, id); return [t.label, t.device_id, t.folder_id]; };
const count = async (hub: Daemon, id: string) => (await hub.api('GET', `/projects/${id}`)).tasks.length as number;
const done = (hub: Daemon, id: number) => eventually(async () => (await task(hub, id)).status === 'done', `작업 ${id} 완료`);

// 이름순과 우선순위가 같도록 이름을 붙인다. 저장된 순서를 쓰든 이름순을 쓰든 같은 것을 확인한다.
test('폴더를 정하지 않은 새 작업만 우선순위로 고르고, 총괄은 순서와 바뀐 순서를 안다', { timeout }, async (t) => {
  const f = fixture(t);
  // 총괄이 폴더를 빼고 맡기는 말을 대역에 더한다.
  const script = join(f.home, 'claude.cjs'), anchor = "if (message === '빈 답')", source = readFileSync(join(root, 'e2e', 'fixture-claude.cjs'), 'utf8');
  assert.ok(source.includes(anchor));
  writeFileSync(script, source.replace(anchor, `if (message === '알아서 맡기기') return actions('골라서 맡겼습니다.', [{ do: 'task.start', title: '고른 작업', instructions: 'Fixture job: lead-auto' }]);\n    ${anchor}`));
  f.shim('claude', script);
  // 허브에만 OpenRouter 키가 있다.
  const hub = await f.daemon('hub', { url: 'http://127.0.0.1:1', key: 'fixture' }), device = await f.daemon('device');
  await hub.api('POST', '/setup', { done: true });
  const local = (await hub.api('GET', '/state')).devices[0].id as string, remote = (await device.api('GET', '/state')).devices[0].id as string;
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const online = (value: boolean) => eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online === value), `기기 online=${value}`);
  await online(true);
  const add = async (device_id: string, name: string, access: string) => {
    const path = join(f.home, name); mkdirSync(path);
    return { device_id, path, folder_id: (await hub.api('POST', `/devices/${device_id}/call`, { method: 'folders.add', params: { path, access } })).id as string };
  };
  const far = await add(remote, 'far', 'work'), docs = await add(local, 'docs', 'read'), near = await add(local, 'near', 'work');
  const link = (...list: [string, typeof far][]) => list.map(([label, { device_id, folder_id }]) => ({ label, device_id, folder_id }));
  const { id } = await hub.api('POST', '/projects', { name: '우선순위', backend: 'claude', device_id: local, folders: link(['1-far', far], ['2-docs', docs], ['3-near', near]) });
  const start = async (job: string, more: object = {}) => (await hub.api('POST', `/projects/${id}/tasks`, { title: job, instructions: `Fixture job: ${job}`, ...more })).id as number;
  const refused = (more: object, status: number) => hub.api('POST', `/projects/${id}/tasks`, { title: '거절', instructions: 'Fixture job: refused', ...more }, status).then((r) => r.error as string);
  const at = (label: string, x: typeof far) => [label, x.device_id, x.folder_id];
  const ran = (job: string) => JSON.parse(readFileSync(join(f.gates, `${job}.started`), 'utf8')).cwd as string;
  const said = async (text: string, reply = text) => {
    await hub.api('POST', `/projects/${id}/messages`, { text });
    const answer = await eventually(async () => (await hub.api('GET', `/projects/${id}`)).messages.find((m: any) => m.role === 'assistant' && m.body.includes(reply)), `총괄의 답: ${reply}`);
    return { answer, lead: JSON.parse(readFileSync(join(f.gates, 'lead.started'), 'utf8')) };
  };

  // 총괄은 대화 기기의 첫 폴더에 그대로 있고, 더 앞선 원격 폴더를 안다.
  const first = await said('순서를 아는지');
  assert.equal(first.lead.cwd, docs.path);
  const shown = JSON.stringify(first.lead);
  assert.match(shown, /In priority order, highest first:\\n1\. 1-far: [^\n]*?access work, online\\n2\. 2-docs: [^\n]*?access read, online, you are here\\n3\. 3-near: /);
  for (const rule of ['ranks above the one you are in', 'Name the folder whenever the person chose one', 'not because their names or paths look alike', 'Leave folder out only when']) assert.ok(shown.includes(rule), rule);

  // 총괄이 폴더를 빼면 고른 폴더가 기록과 다음 턴에 남는다.
  const { answer } = await said('알아서 맡기기', '골라서 맡겼습니다');
  const picked = (await hub.api('GET', `/projects/${id}`)).tasks.find((x: any) => x.title === '고른 작업').id as number;
  await done(hub, picked);
  assert.equal(ran('lead-auto'), far.path);
  assert.deepEqual((await hub.api('GET', `/projects/${id}`)).messages.find((m: any) => m.id === answer.id).meta.actions, [`task.start 1-far: 고른 작업 (task ${picked})`]);
  await eventually(async () => readFileSync(join(f.gates, 'lead.started'), 'utf8').includes('picked by priority'), '다음 턴에 알린 폴더');
  assert.ok(JSON.parse(readFileSync(join(f.gates, 'lead.started'), 'utf8')).prompt.includes(`you started task ${picked} "고른 작업" in folder "1-far", picked by priority`));

  // 정한 폴더는 우선순위와 권한에 상관없이 그대로 쓰고, 틀린 값은 바꾸지 않는다.
  await hub.api('PUT', '/task-queue', { paused: true });
  assert.deepEqual(await place(hub, await start('named', { folder: '3-near' })), at('3-near', near));
  assert.deepEqual(await place(hub, await start('reads', { folder: '2-docs' })), at('2-docs', docs));
  const before = await count(hub, id);
  for (const folder of ['없는 폴더', '', null]) assert.match(await refused({ folder }, 400), /no linked folder/);
  assert.equal(await count(hub, id), before);

  // 첫 폴더의 기기에는 키가 없고, 둘째는 읽기 권한이다.
  const other = { backend: 'openrouter', model: 'fixture/model' };
  assert.deepEqual(await place(hub, await start('by-backend', other)), at('3-near', near));
  assert.deepEqual(await place(hub, await start('named-backend', { ...other, folder: '1-far' })), at('1-far', far));

  // 기기가 꺼지면 새 작업만 차순위로 간다. 이미 정해진 작업과 폴더를 정한 작업은 기다린다.
  const early = await start('early');
  assert.deepEqual(await place(hub, early), at('1-far', far));
  await device.stop();
  await online(false);
  const next = await start('next');
  assert.deepEqual(await place(hub, next), at('3-near', near));
  assert.deepEqual(await place(hub, await start('waits', { folder: '1-far' })), at('1-far', far));

  // 고를 폴더가 하나도 없으면 만들지 않고 까닭을 모두 알린다.
  await hub.api('POST', `/devices/${local}/call`, { method: 'folders.update', params: { id: near.folder_id, access: 'read' } });
  const held = await count(hub, id);
  let why = await refused({}, 409);
  assert.match(why, /1-far: .*오프라인/); assert.match(why, /2-docs: 읽기 권한/); assert.match(why, /3-near: 읽기 권한/);
  await hub.api('POST', `/devices/${local}/call`, { method: 'folders.update', params: { id: near.folder_id, access: 'work' } });
  const gone = await add(local, 'gone', 'work');
  const { id: lost } = await hub.api('POST', '/projects', { name: '풀린 폴더', backend: 'claude', folders: link(['1-gone', gone]) });
  await hub.api('POST', `/devices/${local}/call`, { method: 'folders.remove', params: { id: gone.folder_id } });
  why = (await hub.api('POST', `/projects/${lost}/tasks`, { instructions: 'Fixture job: lost' }, 409)).error;
  assert.match(why, /1-gone: .*등록이 해제된/);
  const { id: bare } = await hub.api('POST', '/projects', { name: '빈 프로젝트', backend: 'claude' });
  assert.match((await hub.api('POST', `/projects/${bare}/tasks`, { instructions: 'Fixture job: bare' }, 409)).error, /연결된 폴더가 없습니다/);
  assert.equal(await count(hub, id), held);

  await device.start();
  await online(true);
  await hub.api('PUT', '/task-queue', { paused: false });
  for (const x of [early, next]) await done(hub, x);
  assert.equal(ran('early'), far.path);
  assert.equal(ran('next'), near.path);

  // 순서를 바꾸면 총괄에게 알리고, 끝난 작업을 이어도 원래 폴더에서 한다.
  await hub.api('PUT', `/projects/${id}/folders`, { folders: link(['1-near', near], ['2-docs', docs], ['3-far', far]) });
  const { lead } = await said('바뀐 순서');
  assert.equal(lead.cwd, near.path);
  assert.match(JSON.stringify(lead), /highest first:\\n1\. 1-near: [^\n]*?\\n2\. 2-docs: [^\n]*?\\n3\. 3-far: /);
  await hub.api('POST', `/tasks/${early}/send`, { text: 'Fixture job: again' });
  await done(hub, early);
  assert.equal(ran('again'), far.path);
  assert.deepEqual((await place(hub, early)).slice(1), [far.device_id, far.folder_id]);
  const last = await start('last');
  await done(hub, last);
  assert.equal(ran('last'), near.path);
  await hub.api('PATCH', `/projects/${id}`, { instructions: '새 지침' });
  await hub.api('PUT', `/projects/${id}/folders`, { folders: link(['1-near', near], ['2-far', far], ['3-docs', docs]) });
  const told = (await said('이어지는 대화에서 바뀐 순서')).lead.prompt as string;
  assert.match(told, /project settings are now:\n[^]*highest first:\n1\. 1-near: .*\n2\. 2-far: .*\n3\. 3-docs: /);
  assert.equal(existsSync(join(f.gates, 'refused.started')), false);
});

test('업데이트 중이거나 안전하게 실행할 수 없는 기기는 자동으로 고르지 않는다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const local = (await hub.api('GET', '/state')).devices[0].id as string, path = join(f.home, 'near');
  mkdirSync(path);
  const { id: near } = await hub.api('POST', `/devices/${local}/call`, { method: 'folders.add', params: { path, access: 'work' } });
  // 상태를 마음대로 알리는 기기. 실행은 받지 않는다.
  const ready = { id: 'dev-fake', name: '가짜 기기', platform: 'linux', version: '0', backends: [{ id: 'claude', label: 'Claude Code', kind: 'cli', ready: true, detail: null }],
    folders: [{ id: 'far', name: 'far', path: '/far', access: 'full' }], claudeFolderPermissions: true, worktrees: true, workspaceLeases: 1 };
  const { code } = await hub.api('POST', '/pair-code');
  const { token } = await (await fetch(`${hub.origin}/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aoz': '1' }, body: JSON.stringify({ code, info: ready }) })).json() as { token: string };
  const ws = new WebSocket(`${hub.origin.replace('http', 'ws')}/device`, { headers: { authorization: `Bearer ${token}`, 'x-aoz-device': ready.id } });
  t.after(() => ws.terminate());
  await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
  let version = 0;
  const report = async (change: object) => {
    const now = String(++version);
    ws.send(JSON.stringify({ t: 'info', info: { ...ready, ...change, version: now } }));
    await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === ready.id && d.online && d.version === now), '기기 상태');
  };
  await report({});
  await hub.api('PUT', '/task-queue', { paused: true });
  const { id } = await hub.api('POST', '/projects', { name: '안전장치', backend: 'claude', folders: [{ device_id: ready.id, folder_id: 'far', label: '1-far' }, { device_id: local, folder_id: near, label: '2-near' }] });
  const pick = async (more: object = {}) => (await task(hub, (await hub.api('POST', `/projects/${id}/tasks`, { instructions: 'Fixture job: pick', ...more })).id)).label;
  const isolated = { worktree: true, paths: ['src'] }, at = Date.now();
  assert.equal(await pick(), '1-far');
  assert.equal(await pick(isolated), '1-far');
  for (const [label, change] of Object.entries({
    '업데이트 중': { holding: 1 },
    'CLI 없음': { backends: [{ ...ready.backends[0], ready: false }] },
    '로그인 풀림': { health: { on: true, hours: 24, autoUpdate: false, at, next: null, busy: false, clis: { claude: { at, problem: '로그인되어 있지 않습니다', blocked: true } } } },
    '권한 모드를 모르는 옛 기기의 full': { claudeFolderPermissions: undefined },
    '읽기 권한': { folders: [{ ...ready.folders[0], access: 'read' }] },
  })) {
    await report(change);
    assert.equal(await pick(), '2-near', label);
    assert.equal(await pick({ folder: '1-far' }), '1-far', `${label}: 정한 폴더는 그대로`);
  }
  await report({ worktrees: undefined });
  assert.equal(await pick(isolated), '2-near', 'Worktree를 모르는 기기');
  assert.equal(await pick(), '1-far');
});
