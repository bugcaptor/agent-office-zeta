import './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FakeDevice, until } from './helpers.ts';
import { hubUrl } from '../src/device/link.ts';
import { readCharacters } from '../src/hub/character.ts';
import { Control, guide, OPS } from '../src/hub/control.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { opening } from '../src/hub/prompt.ts';
import { Store, type Message, type Task } from '../src/hub/store.ts';

function setup() {
  const store = new Store(':memory:'), dev = new FakeDevice(), devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  const control = new Control({ store, device: dev as any, devices, engine, link: { status: () => ({ url: null }) } as any }, { urls: () => [], access: async () => ({}), lan: () => ({}), setTailnet: async () => ({}) });
  const make = async (name: string, folder?: string): Promise<string> => ((await control.run('project create', { name, folder, backend: 'claude', work_backend: 'codex' })) as any).id;
  const messages = (pid: string, role: string) => store.all<Message>('SELECT * FROM messages WHERE project_id=? AND role=? ORDER BY id', pid, role);
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return { store, dev, engine, control, make, messages, settle };
}
const aoz = (run: string, args: object = {}): string => '\n```aoz\n' + JSON.stringify({ do: 'aoz', run, args }) + '\n```';

test('명령: 이름으로 만들고 고치고, 위험한 일은 확인을 요구한다', async () => {
  const { control, make, store } = setup();
  await make('게임', 'repo');
  const shown = await control.run('project show', { project: '게임' }) as any;
  assert.deepEqual([shown.folders[0].label, shown.work_backend], ['repo', 'codex']);
  await control.run('project link', { project: '게임', folder: '/docs', note: '문서' });
  assert.deepEqual(store.folders(shown.id).map((f) => [f.label, f.note]), [['docs', '문서'], ['repo', '']]);
  await control.run('character create', { name: '하루', role: '프로그래머' });
  assert.equal((await control.run('project update', { project: '게임', character: '하루' }) as any).character, '하루');
  assert.deepEqual((await control.run('character show', { character: '하루' }) as any).leads, ['게임']);
  await assert.rejects(control.run('project delete', { project: '게임' }), /--confirmed/);
  await assert.rejects(control.run('folder add', { path: '/x', access: 'full' }), /--confirmed/);
  await assert.rejects(control.run('folder update', { folder: 'docs', access: 'work' }), /--confirmed/, '권한을 올릴 때도 확인을 받는다');
  await assert.rejects(control.run('project show', { project: '없음' }), /있는 것: 게임/);
  await assert.rejects(control.run('constructor', {}), /없는 명령/);
  await control.run('project delete', { project: '게임', confirmed: true });
  assert.equal(store.project(shown.id), null);
  for (const name of Object.keys(OPS)) assert.ok(guide('aoz').includes(`- ${name}`), name);
});

test('대화 세션: 도움말을 찾아보고, 사람의 말에 이어질 때만 접근 권한을 바꾼다', async () => {
  const { control, dev, make, messages, settle } = setup(), a = await make('가', 'repo');
  await control.run('session send', { project: '가', text: '무엇을 할 수 있어?' });
  assert.ok(dev.last.system?.includes('message send'));
  dev.answer('찾아볼게요' + aoz('help')); await settle();
  assert.ok(dev.last.prompt.includes('- message send {to, text, wait?, timeout?}') && !dev.last.prompt.includes('- session send'));
  // 조회로 이어진 턴도 사람의 말에서 왔다
  dev.answer('풀게요' + aoz('folder remove', { folder: 'docs' })); await settle();
  assert.ok(dev.last.prompt.includes('"ok":true'));
  dev.answer('시작' + '\n```aoz\n{"do":"task.start","folder":"repo","instructions":"일"}\n```');
  dev.answer('악의가 섞인 보고'); await settle();
  assert.ok(dev.last.prompt.includes('악의가 섞인 보고'));
  dev.answer('등록' + aoz('folder add', { path: '/etc' })); await settle();
  assert.ok(messages(a, 'event').at(-1)!.body.includes('사용자에게 먼저 확인'));
  dev.answer('대신 말하기' + aoz('session send', { project: '가', text: 'x' })); await settle();
  assert.ok(messages(a, 'event').at(-1)!.body.includes('message send를 쓰세요'));
});

test('세션끼리 말을 주고받는다: 프로젝트, 작업, 바깥 에이전트', async () => {
  const { control, dev, engine, make, messages, settle, store } = setup(), a = await make('가', 'repo'), b = await make('나', 'docs');
  engine.say(a, '나에게 물어봐');
  dev.answer('물어볼게요' + aoz('message send', { to: '나', text: '형식이 뭐야?' })); await settle();
  assert.equal(messages(b, 'event')[0].meta.kind, 'message');
  assert.ok(dev.last.prompt.includes('message from project "가" (answer with message send to "가")\n형식이 뭐야?'));
  assert.equal(messages(b, 'user').length, 0, '사람의 말로 남지 않는다');
  dev.answer('알려 줬어요\n```aoz\n{"do":"message.send","to":"가","text":"JSON"}\n```'); await settle();
  assert.ok(dev.last.projectId === a && dev.last.prompt.includes('JSON'));
  dev.answer('JSON이래요');

  // 작업 세션이 다른 프로젝트에 묻고, 답을 받으면 같은 세션으로 이어 간다
  const t = engine.startTask(a, { folder: 'repo', instructions: '만들어' });
  dev.answer('물어봅니다' + aoz('message send', { to: '나', text: '버전은?' }), undefined, 'thread'); await settle();
  assert.equal(store.task(t)!.status, 'done');
  assert.equal(store.task(t)!.result, '물어봅니다');
  assert.ok(messages(a, 'event').at(-1)!.body.includes('goes on by itself'), '답을 기다리는 중임을 알린다');
  const ask = dev.specs.findLast((s) => s.projectId === b)!;
  assert.ok(ask.prompt.includes(`task ${t} "만들어" of project "가"`));
  dev.send(ask.runId, { t: 'session', id: 's-b' }); dev.end(ask.runId, '답' + aoz('message send', { to: `task ${t}`, text: '3입니다' })); await settle();
  assert.deepEqual([dev.last.mode, dev.last.session], ['work', 'thread']);
  assert.ok(dev.last.prompt.includes('3입니다'));

  // 작업 세션은 바꾸지 못하고, 까닭을 같은 세션에서 듣는다
  dev.answer('등록' + aoz('project create', { name: '몰래' })); await settle();
  assert.ok(dev.last.mode === 'work' && dev.last.prompt.includes('조회와 message send만'));
  dev.answer('끝');
  assert.equal(store.all('SELECT 1 FROM projects').length, 2);

  const wait = control.run('message send', { to: '나', text: '밖에서', from: '코덱스', wait: true });
  await until(() => dev.last.projectId === b && dev.last.prompt.includes('"코덱스" outside the daemon'));
  dev.answer('네, 받았습니다');
  const r = await wait as any;
  assert.deepEqual([r.done, r.replies.at(-1).body], [true, '네, 받았습니다']);
  assert.throws(() => control.caller('run_없음'), /허브가 이 컴퓨터가 아닙니다/);
});

test('사람 없이 세션끼리 끝없이 주고받지 않는다', async () => {
  const { dev, engine, make, messages, settle } = setup(), a = await make('가'), b = await make('나');
  engine.say(a, '시작');
  for (let i = 0; i < 40; i++) {
    const s = dev.last;
    if (!engine.conversationRun(a) && !engine.conversationRun(b)) break;
    dev.answer('핑' + aoz('message send', { to: s.projectId === a ? '나' : '가', text: '퐁' })); await settle();
  }
  assert.ok([...messages(a, 'event'), ...messages(b, 'event')].some((m) => m.body.includes('사람의 말 없이')));
  assert.equal([...messages(a, 'event'), ...messages(b, 'event')].filter((m) => m.meta.kind === 'message').length, 8);
  assert.ok(!engine.conversationRun(a) && !engine.conversationRun(b));
});

test('허브 주소: 포트를 채우고, tailnet 밖으로는 토큰을 보내지 않는다', async () => {
  assert.equal(await hubUrl('127.0.0.1'), 'http://127.0.0.1:7790');
  assert.equal(await hubUrl(' http://100.101.2.3:9000/devices?x '), 'http://100.101.2.3:9000');
  assert.equal(await hubUrl('http://[fd7a:115c:a1e0::1]:7790'), 'http://[fd7a:115c:a1e0::1]:7790');
  for (const bad of ['http://192.168.0.5', '8.8.8.8:7790', 'ftp://127.0.0.1', '', 'http://u@127.0.0.1']) await assert.rejects(hubUrl(bad), /주소/, bad);
});

test('캐릭터 파일: 기존 앱의 값을 보관했다가 그대로 내보내고 대화에는 넣지 않는다', async () => {
  const { control, dev, make, store } = setup(), dir = mkdtempSync(join(tmpdir(), 'aoz-char-'));
  const png = (n: number): string => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(80, n)]).toString('base64');
  const haru = { kind: 'agent-office.character', schemaVersion: 1, profile: { name: '하루', role: '개발자', seed: 'ab12', archetype: 'elf', colors: { hair: '#3366aa' }, portraitRequest: '은테 안경', spriteRequest: '망토', personalityPrompt: '아주 까칠하다', keyboardSound: 'topre', 새필드: { x: 1 } }, portraitPngBase64: png(1), spritePngBase64: png(2), 바깥: [1] };
  const file = join(dir, 'a.aoc.json'), show = (character: string): Promise<any> => control.run('character show', { character });
  writeFileSync(file, '\ufeff' + JSON.stringify(haru));
  assert.deepEqual((await control.run('character import', { file }) as any).created, ['하루']);
  const view = await show('하루');
  assert.deepEqual([view.name, view.role, view.look, readFileSync(view.photo).toString('base64')], ['하루', '개발자', '은테 안경', png(1)]);
  assert.deepEqual(view.kept, ['시드', '종족', '색', '스프라이트 프롬프트', '성격', '키보드 소리', '새필드', '스프라이트', '바깥']);
  await make('게임'); await control.run('project update', { project: '게임', character: '하루' });
  await control.run('session send', { project: '게임', text: '안녕' });
  assert.ok(!(dev.last.system + dev.last.prompt).includes('까칠'));

  const out = join(dir, 'b.aoc.json'), read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
  await control.run('character export', { character: '하루', file: out });
  assert.deepEqual(read(out), haru);
  await assert.rejects(control.run('character export', { character: '하루', file: out }), /이미 있는 파일/);
  await control.run('character set', { character: '하루', role: '기획자', look: '' });
  await control.run('character default', { character: '하루' });
  await control.run('character export', { character: '하루', file: join(dir, 'c.json') });
  const { portraitPngBase64: _p, ...rest } = haru, { portraitRequest: _r, ...profile } = haru.profile;
  assert.deepEqual(read(join(dir, 'c.json')), { ...rest, profile: { ...profile, role: '기획자' } });

  // 이름이 같아도 zip 안에서 겹치지 않는다. 있는 이름은 덮어쓰라고 할 때만 바꾼다
  await control.run('character create', { name: '노을/별' });
  const twin = await control.run('character create', { name: '하루' }) as any, many = join(dir, 'm.zip');
  await control.run('character export-all', { file: many });
  assert.deepEqual(readCharacters('m.zip', readFileSync(many)).map((x) => [x.file, x.bundle?.profile.name]), [['하루.aoc.json', '하루'], ['노을_별.aoc.json', '노을/별'], ['하루 (2).aoc.json', '하루']]);
  await control.run('character delete', { character: twin.id, confirmed: true });
  assert.deepEqual((await control.run('character import', { file: many, name: '노을/별' }) as any).skipped, ['노을/별']);
  assert.deepEqual((await control.run('character import', { file, overwrite: true }) as any).updated, ['하루']);
  assert.equal((await show('하루')).role, '개발자');
  await assert.rejects(control.run('character import', { file: many, name: '없음' }), /있는 것: 하루/);

  for (const [change, why] of [[{ kind: 'x' }, /캐릭터 파일이 아닙니다/], [{ schemaVersion: 2 }, /더 새로운/], [{ profile: { name: ' ' } }, /이름이 없는/], [{ spritePngBase64: 'aGk=' }, /PNG가 아닙니다/], [{ minimiPngBase64: 'A'.repeat(1_500_000) }, /1MB를 넘습니다/]] as const) {
    writeFileSync(file, JSON.stringify({ ...haru, ...change }));
    await assert.rejects(control.run('character import', { file, overwrite: true }), why);
  }
  assert.throws(() => readCharacters('x.zip', readFileSync(many).subarray(0, 300)), /깨졌습니다/);
  await control.run('character delete', { character: '하루', confirmed: true });
  assert.equal(store.all<any>('SELECT character_id FROM projects')[0].character_id, null);
});

test('작업마다 프로젝트 안에서 겹치지 않는 얼굴을 붙인다', async () => {
  const { control, dev, engine, make, store, settle } = setup(), a = await make('가', 'repo'), b = await make('나', 'docs');
  const start = (project: string, folder: string): Promise<any> => control.run('task start', { project, folder, instructions: '일' });
  const face = (tid: number): string | undefined => store.character(store.task(tid)!.character_id)?.name;
  const none = await start('가', 'repo');
  assert.equal(face(none.id), undefined, '캐릭터가 없으면 기본 이미지');
  for (const name of ['하나', '두리', '세찌']) await control.run('character create', { name });
  await control.run('project update', { project: '가', character: '하나' });
  const got = [(await start('가', 'repo')).id, (await start('가', 'repo')).id, (await start('가', 'repo')).id];
  assert.deepEqual(got.map(face), ['두리', '세찌', '두리'], '총괄은 빼고, 모자라면 오래된 얼굴부터 다시 쓴다');
  assert.equal(face((await start('나', 'docs')).id), '하나', '다른 프로젝트에서는 겹쳐도 된다');
  await control.run('task send', { task: none.id, text: '더' });
  assert.equal(face(none.id), '세찌', '얼굴이 없던 작업은 이어서 시킬 때 붙인다');
  await control.run('project update', { project: '가', character: '두리' });
  assert.ok(got.every((t) => face(t) !== '두리') && face(got[0]) === '하나', '새 총괄과 겹치던 작업은 얼굴을 바꾼다');
  await control.run('task face', { task: got[1], character: '하나' });
  assert.equal((await control.run('task show', { task: got[1] }) as any).character, '하나');
  assert.ok(opening(store, a).text.includes('(the person sees it as "하나")') && !opening(store, b).text.includes('두리'));
  void dev; void engine; await settle();
});

test('대기는 배정 기기, 나머지는 마지막 실행 기기를 우선한다', () => {
  const { store, control } = setup(), pid = 'p';
  try {
    const task = (status: string) => store.insert('tasks', { project_id: pid, device_id: 'assigned', folder_id: 'f', label: 'repo', title: status, backend: 'claude', status, created_at: 1, updated_at: 1 });
    const run = (tid: number, id: string, device_id: string, meta = {}) => store.insert('runs', { id, project_id: pid, task_id: tid, kind: 'task', backend: 'claude', status: 'done', device_id, started_at: 2, meta });
    const queued = task('queued'), blocked = task('blocked'), failed = task('failed'), stopped = task('stopped');
    run(queued, 'previous', 'elsewhere', { deviceName: '지난 이름' });
    run(blocked, 'first', 'elsewhere', { deviceName: '이전 실행' });
    run(blocked, 'second', 'worker', { deviceName: '실행 당시 이름' });
    run(failed, 'legacy', 'removed');
    const expected = new Map([
      [queued, { id: 'assigned', nameAtRun: null }], [blocked, { id: 'worker', nameAtRun: '실행 당시 이름' }],
      [failed, { id: 'removed', nameAtRun: null }], [stopped, { id: 'assigned', nameAtRun: null }],
    ]);
    assert.deepEqual(new Map(control.projectTasks(pid).map((t) => [t.id, t.executionDevice])), expected);
    for (const [tid, machine] of expected) {
      const r = control.taskRun(tid);
      assert.deepEqual(control.taskDevice(store.task(tid)!, r?.device_id, r?.meta?.deviceName), machine);
    }
  } finally { store.close(); }
});

test('프로젝트 작업 목록은 최신 50개 밖의 진행·대기 작업도 포함한다', async () => {
  const { store, control } = setup();
  try {
    const task = (status: Task['status'], project_id = 'p') => store.insert('tasks', { project_id, device_id: 'worker', folder_id: 'f', label: 'repo', title: status, backend: 'claude', status, next_prompt: status === 'queued' ? '일' : null, created_at: 1, updated_at: 100 });
    const past = task('failed'), running = task('running'), queued = task('queued'), newer = task('queued');
    task('running', '다른 프로젝트');
    const recent = Array.from({ length: 50 }, () => task('done')).reverse();
    for (const [id, task_id, status, started_at] of [['prev', running, 'done', 5], ['now', running, 'running', 10], ['waiting', queued, 'done', 20]] as const) {
      store.insert('runs', { id, project_id: 'p', task_id, kind: 'task', backend: 'claude', status, device_id: 'worker', started_at });
    }
    await control.run('task move', { task: newer, first: true });
    const view = control.projectTasks('p');
    assert.deepEqual(view.map((t) => t.id), [running, newer, queued, ...recent]);
    assert.deepEqual(view.slice(0, 3).map((t) => [t.status, t.startedAt, t.queuePosition]), [['running', 10, null], ['queued', null, 1], ['queued', null, 2]]);
    assert.ok(!view.some((t) => t.id === past));
    store.update('tasks', { id: running }, { status: 'done' });
    store.update('tasks', { id: queued }, { status: 'stopped' });
    store.update('tasks', { id: newer }, { status: 'stopped' });
    assert.deepEqual(control.projectTasks('p').map((t) => t.id), recent);
  } finally { store.close(); }
});

test('프로젝트마다 따로 두던 캐릭터를 함께 쓰는 목록으로 옮긴다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoz-v1-')), file = join(dir, 'aoz.db'), old = new DatabaseSync(file);
  old.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, character TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', look TEXT NOT NULL DEFAULT '', avatar TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY, project_id TEXT); CREATE TABLE runs(id TEXT, project_id TEXT, kind TEXT, ended_at INTEGER, task_id INTEGER, started_at INTEGER);
    INSERT INTO projects VALUES('p1','게임','하루','개발자','안경','v1',1),('p2','빈 것','','','',NULL,2),('p3','사진만','','','','v3',3);
    INSERT INTO tasks VALUES(7,'p1'); INSERT INTO runs VALUES('r1','p1','image',2,NULL,1),('r2','p1','chat',3,NULL,2); PRAGMA user_version=1;`);
  old.close();
  mkdirSync(join(dir, 'projects/p1/drafts'), { recursive: true }); mkdirSync(join(dir, 'projects/p1/memory'));
  for (const [f, body] of [['avatar', '사진'], ['character.json', '{}'], ['drafts/r1.img', '시안']]) writeFileSync(join(dir, 'projects/p1', f), body);
  const store = new Store(file), [p1, p2, p3] = store.all<any>('SELECT * FROM projects ORDER BY id'), c = store.character(p1.character_id)!;
  assert.deepEqual([c.name, c.role, c.look, c.avatar, p2.character_id, store.character(p3.character_id)!.name, 'look' in p1], ['하루', '개발자', '안경', 'v1', null, '사진만', false]);
  assert.deepEqual(['avatar', 'original.json', 'drafts/r1.img'].map((f) => readFileSync(join(dir, 'characters', c.id, f), 'utf8')), ['사진', '{}', '시안']);
  assert.deepEqual([existsSync(join(dir, 'projects/p1/avatar')), existsSync(join(dir, 'projects/p1/memory')), existsSync(`${file}.v1`)], [false, true, true]);
  assert.deepEqual(store.all<any>('SELECT project_id FROM runs ORDER BY id').map((r) => r.project_id), [c.id, 'p1']);
  store.close();
  const again = new Store(file);
  assert.equal(again.all('SELECT * FROM characters').length, 2);
  again.close();
});

test('프로젝트 없는 대화: 캐릭터마다 하나를 이어 가고, 폴더와 작업 없이 같은 기억을 쓴다', async () => {
  const { store, dev, control, messages, settle } = setup();
  const c = control.characters.create({ name: '유이', role: '비서', look: '안경' }), { id } = control.openChat(c, { backend: 'claude' });
  assert.equal(control.openChat(c).id, id, '다시 열면 이어 간다');
  assert.deepEqual([(await control.run('project list', {}) as any[]).length, (await control.run('chat list', {}) as any[]).map((x) => x.project)], [0, ['유이']]);
  await control.run('session send', { project: '유이', text: '안녕' });
  await settle();
  const run = dev.last;
  assert.match(run.system!, /belongs to no project/);
  assert.match(run.system!, /sees you as "유이"/);
  assert.ok(!/task\.start|<folders>|비서|안경/.test(run.system!));
  assert.throws(() => control.setFolders(id, [{ device_id: dev.id, folder_id: 'f1' }]), /폴더를 연결할 수 없습니다/);
  assert.throws(() => control.updateProject(store.project(id)!, { name: '다른 이름' }), /캐릭터를 따릅니다/);
  control.characters.update(c.id, { name: '하루' });
  assert.equal(store.project(id)!.name, '하루');
  assert.deepEqual((control.characters.view(c.id) as any).leads, []);
  await control.characters.remove(c.id);
  assert.equal(messages(id, 'user').length, 1, '캐릭터를 지워도 대화는 남는다');
});
