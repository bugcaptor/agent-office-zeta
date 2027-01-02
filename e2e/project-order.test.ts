import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { browser } from './browser.ts';
import { eventually, fixture, project, type Daemon } from './fixture.ts';

const timeout = 55_000;
const create = async (hub: Daemon, name: string) => (await hub.api('POST', '/projects', { name, backend: 'claude' })).id as string;
const chat = async (hub: Daemon, name: string) => {
  const { id: character_id } = await hub.api('POST', '/characters', { name });
  return (await hub.api('POST', '/chats', { character_id, backend: 'claude' })).id as string;
};
const archive = (hub: Daemon, id: string, archived: boolean) => hub.api('PATCH', `/projects/${id}`, { archived });
const order = (hub: Daemon, ids: unknown, expected?: number) => hub.api('PUT', '/projects/order', { ids }, expected);
async function shown(hub: Daemon) {
  const { projects } = await hub.api('GET', '/state'), ids = (pick: (p: any) => boolean) => projects.filter(pick).map((p: any) => p.id);
  return { active: ids((p) => !p.solo && !p.archived), chats: ids((p) => p.solo && !p.archived), stored: ids((p) => p.archived) };
}
function sql<T>(hub: Daemon, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(hub.data, 'aoz.db'));
  try { return run(db); } finally { db.close(); }
}
const rows = (hub: Daemon) => sql(hub, (db) => db.prepare('SELECT * FROM projects ORDER BY id').all().map((r) => ({ ...r })));

test('활성 프로젝트의 순서를 저장하고 추가·보관·복원·삭제와 재시작에도 지킨다', { timeout }, async (t) => {
  const hub = await fixture(t).daemon('hub');
  assert.deepEqual(await order(hub, []), { ok: true }, '프로젝트가 없으면 빈 순서가 맞다');
  const a = await create(hub, '가'), talk = await chat(hub, '하나'), b = await create(hub, '나'), c = await create(hub, '다'), talk2 = await chat(hub, '둘'), d = await create(hub, '라');
  const is = async (active: string[], stored: string[] = []) => assert.deepEqual(await shown(hub), { active, chats: [talk, talk2], stored });
  await is([a, b, c, d]);

  assert.deepEqual(await order(hub, [d, b, a, c]), { ok: true });
  await is([d, b, a, c]);
  const e = await create(hub, '마'), f = await create(hub, '바');
  await is([d, b, a, c, e, f]);

  await archive(hub, b, false);
  await archive(hub, b, true);
  await is([d, a, c, e, f], [b]);
  await archive(hub, b, false);
  await is([d, b, a, c, e, f]);

  // 보관한 사이에 순서를 바꿔도 복원한 프로젝트는 있던 자리로 오고, 보관함은 만든 순서를 지킨다.
  await archive(hub, e, true); await archive(hub, b, true);
  await is([d, a, c, f], [b, e]);
  await order(hub, [f, c, a, d]);
  await is([f, c, a, d], [b, e]);
  await hub.stop(); await hub.start();
  await is([f, c, a, d], [b, e]);
  await archive(hub, b, false); await archive(hub, e, false);
  await is([f, b, c, a, e, d]);

  await hub.api('DELETE', `/projects/${c}`);
  await is([f, b, a, e, d]);
  const g = await create(hub, '사');
  await is([f, b, a, e, d, g]);
  await order(hub, [g, d, e, a, b, f]);
  await hub.stop(); await hub.start();
  await is([g, d, e, a, b, f]);
});

test('잘못된 순서와 권한 없는 요청은 아무것도 바꾸지 않고 거절한다', { timeout }, async (t) => {
  const hub = await fixture(t).daemon('hub');
  const a = await create(hub, '가'), b = await create(hub, '나'), c = await create(hub, '다'), stored = await create(hub, '보관'), talk = await chat(hub, '하나');
  await archive(hub, stored, true);
  await order(hub, [c, a, b]);
  const before = rows(hub);
  for (const ids of [undefined, null, 'x', {}, [a, b, 1], [a, b, null], [a, b, ''], [a, b, [c]]]) await order(hub, ids, 400);
  assert.match((await order(hub, [a, b, c, a], 400)).error, /두 번/);
  assert.match((await order(hub, [a, b, c, talk], 400)).error, /대화/);
  await order(hub, [a, b, talk], 400);
  for (const ids of [[], [a, b], [a, b, c, stored], [a, b, stored], [a, b, c, 'prj_none'], [a, b, 'prj_none']]) assert.match((await order(hub, ids, 409)).error, /목록이 바뀌었습니다/);

  const put = (headers: Record<string, string>) => hub.request('PUT', '/projects/order', { ids: [a, b, c] }, headers).then((r) => r.status);
  assert.equal(await put({ 'x-aoz-run': 'run_x' }), 403, '작업 세션');
  assert.equal(await put({ 'x-aoz': '' }), 403, 'x-aoz 헤더 없음');
  assert.equal(await put({ origin: 'http://other.invalid' }), 403, '다른 사이트');
  assert.deepEqual(rows(hub), before);

  // 저장하는 도중에 실패하면 앞서 적은 자리도 되돌린다.
  sql(hub, (db) => db.exec(`CREATE TRIGGER broken BEFORE UPDATE OF position ON projects WHEN new.id='${c}' BEGIN SELECT raise(ABORT, '시험'); END`));
  await order(hub, [a, b, c], 500);
  assert.deepEqual(rows(hub), before);
  sql(hub, (db) => db.exec('DROP TRIGGER broken'));

  // 목록을 읽은 뒤 다른 화면에서 프로젝트를 만들면 충돌이다.
  const late = await create(hub, '라');
  await order(hub, [a, b, c], 409);
  assert.deepEqual((await shown(hub)).active, [c, a, b, late]);
});

test('순서가 없던 DB는 만든 순서로 시작하고 작업 대기열은 순서를 따르지 않는다', { timeout }, async (t) => {
  const fx = fixture(t), hub = await fx.daemon('hub'), host = (await hub.api('GET', '/state')).devices[0].id as string;
  const made: string[] = [];
  for (const name of ['가', '나', '다']) { const path = join(fx.home, `dir${made.length}`); mkdirSync(path); made.push((await project(hub, host, path, name)).id); }
  const [a, b, c] = made, stored = await create(hub, '보관');
  await archive(hub, stored, true);
  await hub.api('PUT', '/task-queue', { paused: true });
  for (const id of [c, a, b, a]) await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', instructions: 'Fixture job: after' });

  await hub.stop();
  const plain = (hubRows: any[]) => hubRows.map(({ position: _, ...r }) => r), old = plain(rows(hub));
  const version = () => sql(hub, (db) => (db.prepare('PRAGMA user_version').get() as any).user_version), was = version();
  sql(hub, (db) => db.exec('ALTER TABLE projects DROP COLUMN position'));
  await hub.start();
  assert.deepEqual(plain(rows(hub)), old, '열을 더할 뿐 기존 값은 그대로다');
  assert.equal(version(), was);
  assert.deepEqual(await shown(hub), { active: [a, b, c], chats: [], stored: [stored] });

  const tasks = () => sql(hub, (db) => JSON.stringify([db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM task_log ORDER BY id').all()]));
  const queues = async () => JSON.stringify(await Promise.all(made.map(async (id) => (await hub.api('GET', `/projects/${id}`)).tasks.map((x: any) => [x.id, x.status, x.queuePosition]))));
  const before = { tasks: tasks(), queues: await queues() };
  await order(hub, [c, b, a]);
  assert.deepEqual({ tasks: tasks(), queues: await queues() }, before);
  assert.deepEqual(plain(rows(hub)), old);
  await hub.stop(); await hub.start();
  assert.deepEqual((await shown(hub)).active, [c, b, a], '전환은 한 번만 한다');
  await archive(hub, stored, false);
  assert.deepEqual((await shown(hub)).active, [c, b, a, stored]);
});

test('프로젝트 순서를 바꿔도 작업은 대기열에서 정한 차례로 실행된다', { timeout }, async (t) => {
  const fx = fixture(t), hub = await fx.daemon('hub'), host = (await hub.api('GET', '/state')).devices[0].id as string, ids: string[] = [], queues: number[][] = [];
  for (const name of ['가', '나', '다']) { const path = join(fx.home, `dir${ids.length}`); mkdirSync(path); ids.push((await project(hub, host, path, name)).id); }
  await hub.api('PUT', '/task-queue', { paused: true });
  for (const id of ids) {
    const made: number[] = [];
    for (let i = 0; i < 3; i++) made.push((await hub.api('POST', `/projects/${id}/tasks`, { folder: 'repo', instructions: 'Fixture job: after' })).id);
    await hub.api('POST', `/tasks/${made[2]}/move`, { first: true });
    queues.push([made[2], made[0], made[1]]);
  }
  await order(hub, [...ids].reverse());
  await hub.stop(); await hub.start();
  await hub.api('PUT', '/task-queue', { paused: false });
  const ran = (id: string) => sql(hub, (db) => db.prepare('SELECT task_id, ended_at FROM runs WHERE project_id=? AND task_id IS NOT NULL ORDER BY started_at, rowid').all(id) as any[]);
  await eventually(() => ids.every((id) => { const runs = ran(id); return runs.length === 3 && runs.every((r) => r.ended_at); }), '모든 작업이 끝남', 20_000);
  assert.deepEqual(ids.map((id) => ran(id).map((r) => r.task_id)), queues);
  assert.deepEqual((await shown(hub)).active, [...ids].reverse());
});

test('순서를 바꾸면 열려 있는 다른 브라우저의 목록도 바로 바뀐다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const a = await create(hub, '가'), b = await create(hub, '나'), c = await create(hub, '다');
  const stop = new AbortController(), events: any[] = [];
  t.after(() => stop.abort());
  const stream = await fetch(`${hub.origin}/api/events`, { signal: stop.signal });
  void (async () => {
    let text = '';
    for await (const part of stream.body!.pipeThrough(new TextDecoderStream())) {
      const lines = (text += part).split('\n');
      text = lines.pop()!;
      for (const l of lines) if (l.startsWith('data: ')) events.push(JSON.parse(l.slice(6)));
    }
  })().catch(() => {});
  await browser(f.home, hub.origin, async (page) => {
    const names = (list: string[]) => page.wait(`JSON.stringify([...document.querySelectorAll('nav.side ul.projects b')].map(e => e.textContent)) === ${JSON.stringify(JSON.stringify(list))}`, `목록 ${list}`);
    await page.open('/');
    await names(['가', '나', '다']);
    await page.js('window.kept = true');
    events.length = 0;
    await order(hub, [c, a, b]);
    await names(['다', '가', '나']);
    assert.equal(await page.js('window.kept'), true, '새로 고치지 않고 바뀐다');
    await eventually(() => events.some((e) => e.type === 'project'), '프로젝트 이벤트');
    events.length = 0;
    await order(hub, [a, b], 409);
    await hub.api('GET', '/state');
    assert.equal(events.some((e) => e.type === 'project'), false, '거절한 요청은 알리지 않는다');
  });
});
