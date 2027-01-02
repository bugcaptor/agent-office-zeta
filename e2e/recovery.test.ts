import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { eventually, fixture, project, type Daemon } from './fixture.ts';
import { taskNumber } from '../web/task-number.js';

const timeout = 55_000;
const task = async (hub: Daemon, id: number) => (await hub.api('GET', `/tasks/${id}`)).task;
const messages = async (hub: Daemon, id: string): Promise<any[]> => (await hub.api('GET', `/projects/${id}`)).messages;
const answer = (hub: Daemon, id: string, text: string) => eventually(async () => (await messages(hub, id)).find((m) => m.role === 'assistant' && m.body.includes(text)), `총괄의 답: ${text}`);
const say = (hub: Daemon, id: string, text: string) => hub.api('POST', `/projects/${id}/messages`, { text });

async function pair(f: ReturnType<typeof fixture>) {
  const hub = await f.daemon('hub'), device = await f.daemon('device');
  await hub.api('POST', '/setup', { done: true });
  const remote = (await device.api('GET', '/state')).devices[0].id as string;
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const online = (value: boolean) => eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online === value), `기기 online=${value}`);
  await online(true);
  const repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id } = await project(hub, remote, repo, '기기 유실');
  const start = async (job: string) => (await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', title: job, instructions: `Fixture job: ${job}` })).id as number;
  return { hub, device, remote, online, id, start };
}

test('죽은 기기의 실행은 중단하거나 기기를 빼면 끝난다', { timeout }, async (t) => {
  const f = fixture(t), { hub, device, remote, online, id, start } = await pair(f);
  const stopped = await start('hold');
  await eventually(() => existsSync(join(f.gates, 'hold.started')), '첫 실행 시작');
  await device.signal('SIGKILL');
  await online(false);
  await hub.api('POST', `/tasks/${stopped}/stop`);
  assert.equal((await task(hub, stopped)).status, 'stopped');

  // 다시 켜진 기기는 그 실행을 모른다. 그래도 새 일은 바로 받는다.
  await device.start();
  await online(true);
  const lost = await start('worker-stop');
  await eventually(() => existsSync(join(f.gates, 'worker-stop.started')), '돌아온 기기의 새 실행');
  await device.signal('SIGKILL');
  await online(false);
  await hub.api('DELETE', `/projects/${id}`, undefined, 409);
  await hub.api('DELETE', `/devices/${remote}`);
  const ended = await task(hub, lost);
  assert.equal(ended.status, 'blocked');
  assert.match(ended.goal.reason, /기기를 허브에서 뺐습니다/);
  await answer(hub, id, '작업 결과를 받았습니다');
  await hub.api('DELETE', `/projects/${id}`);
});

test('연결이 끊긴 사이에 멈춘 실행이 기기에서 끝난 뒤에 다음 일을 시작한다', { timeout, skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t), { hub, device, online, start } = await pair(f), held = await start('hold');
  await eventually(() => existsSync(join(f.gates, 'hold.started')), '첫 실행 시작');
  // 기기는 살아 있지만 답하지 못한다. 허브만 다시 켜서 연결이 끊긴 상태를 만든다.
  device.signal('SIGSTOP');
  try {
    await hub.stop();
    await hub.start();
    await online(false);
    await hub.api('POST', `/tasks/${held}/stop`);
    assert.equal((await task(hub, held)).status, 'stopped');
    const next = await start('after');
    assert.equal((await task(hub, next)).status, 'queued');
    device.signal('SIGCONT');
    await eventually(async () => (await task(hub, next)).status === 'done', '남은 실행이 멈춘 뒤의 새 실행');
    assert.ok(!existsSync(join(f.gates, 'hold.release')), '앞 실행은 스스로 끝난 것이 아니다');
  } finally { device.signal('SIGCONT'); }
});

test('총괄은 맡긴 작업의 번호를 알고, 한 블록에서 이름으로 잇는다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id } = await project(hub, (await hub.api('GET', '/state')).devices[0].id, repo, '번호');
  await say(hub, id, '이어지는 작업 맡기기');
  const { meta } = await answer(hub, id, '두 작업을 맡겼습니다'), { tasks } = await hub.api('GET', `/projects/${id}`);
  const [first, second] = ['앞 작업', '뒤 작업'].map((title) => tasks.find((x: any) => x.title === title).id as number);
  assert.deepEqual(meta.actions.slice(0, 2), [`task.start repo: 앞 작업 (task ${first})`, `task.start repo: 뒤 작업 (task ${second})`]);
  assert.deepEqual((await task(hub, second)).dependencies.map((d: any) => [d.id, d.ok]), [[first, false]]);
  const lead = () => JSON.parse(readFileSync(join(f.gates, 'lead.started'), 'utf8')).prompt as string;
  await say(hub, id, '번호를 알려 줘');
  await answer(hub, id, '번호를 알려 줘');
  assert.match(lead(), new RegExp(`you started task ${first} "앞 작업" \\(the person sees it as ${taskNumber(first)}\\)\\nyou started task ${second} "뒤 작업"`));
  await say(hub, id, '한 번만 알린다');
  await answer(hub, id, '한 번만 알린다');
  assert.doesNotMatch(lead(), /you started task/);
  f.release('hold');
  await eventually(async () => (await task(hub, second)).status === 'done', '이름으로 이은 작업');
});

test('빈 답은 실패로 알리고, 유실된 pi 세션은 앞 대화를 들고 새로 연다', { timeout }, async (t) => {
  const f = fixture(t);
  f.shim('pi', join(import.meta.dirname, 'fixture-pi.cjs'));
  const hub = await f.daemon('hub'), repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id } = await project(hub, (await hub.api('GET', '/state')).devices[0].id, repo, '빈 답');
  await say(hub, id, '빈 답');
  const notice = await eventually(async () => (await messages(hub, id)).find((m) => m.role === 'notice'), '실패 알림');
  assert.match(notice.body, /빈 답을 받았습니다/);
  assert.equal(notice.meta.retry, true);
  assert.ok(!(await messages(hub, id)).some((m) => m.role === 'assistant'));

  await hub.api('PATCH', `/projects/${id}`, { backend: 'pi' });
  const turn = async (text: string) => {
    const before = (await messages(hub, id)).length;
    await say(hub, id, text);
    return eventually(async () => (await messages(hub, id)).slice(before).find((m) => m.role === 'assistant')?.body, text);
  };
  assert.match(await turn('하나'), /^처음/);
  assert.equal(await turn('둘'), '이어서: 앞 대화 없음');
  for (const name of readdirSync(f.gates).filter((x) => x.endsWith('.session'))) unlinkSync(join(f.gates, name));
  assert.equal(await turn('셋'), '처음: 앞 대화 있음');
  await hub.stop();
  const db = new DatabaseSync(join(hub.data, 'aoz.db'), { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) n FROM runs WHERE json_extract(meta,'$.seen') IS NOT NULL").get()!.n, 0); } finally { db.close(); }
});
