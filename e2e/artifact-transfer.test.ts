import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { eventually, fixture, pretend, project, root, type Daemon } from './fixture.ts';
import { useTool } from '../src/api/tools.ts';
import { CHUNK, deliveryDir, KEEP_DAYS, Transfers, type Place } from '../src/device/transfers.ts';

const timeout = 90_000, windows = process.platform === 'win32';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>\n';

/**
 * 정해 준 차례대로 일하는 작업자. 한 턴에 한 걸음씩, 파일을 만들고 셸 명령을 돌린 뒤 정해 준 블록이나 보고로 끝낸다.
 * {path}, {id}, {markdown}은 바로 앞의 결과에서, {verify}는 기기가 알려 준 확인용 폴더에서 채운다.
 */
const WORKER = `
const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
(async () => {
  const args = process.argv.slice(2), gates = process.env.AOZ_FIXTURE_GATES, flag = (n) => args.includes(n) ? args[args.indexOf(n) + 1] : undefined;
  if (args.includes('--version')) return console.log('9.9.9');
  if (args[0] === 'auth') return console.log('{"loggedIn":true}');
  let prompt = '';
  for await (const c of process.stdin.setEncoding('utf8')) prompt += c;
  const session = flag('--resume') ?? flag('--session-id'), emit = (e) => console.log(JSON.stringify(e));
  emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-haiku-5-5', permissionMode: 'auto', cwd: process.cwd() });
  const finish = (result) => emit({ type: 'result', subtype: 'success', session_id: session, result });
  const fence = (list) => '\\n\\n\`\`\`aoz\\n' + list.map((a) => JSON.stringify(a)).join('\\n') + '\\n\`\`\`';
  if (!/^End your final message with a fenced aoz block/m.test(prompt)) {
    const shown = /!\\[[^\\]]*\\]\\(<[^>]+>\\)/.exec(prompt.slice(prompt.lastIndexOf('<event>')));
    writeFileSync(join(gates, 'lead.txt'), prompt);
    return finish(shown ? '시안을 받았습니다.\\n\\n' + shown[0] : '확인했습니다.');
  }
  const file = join(gates, session + '.json'), told = /^PROGRAM (.+)$/m.exec(prompt);
  const state = existsSync(file) ? JSON.parse(readFileSync(file)) : { at: 0, ...JSON.parse(told[1]) };
  const step = state.steps[state.at++], last = (k) => [...prompt.matchAll(new RegExp('"' + k + '":("(?:[^"\\\\\\\\]|\\\\\\\\.)*")', 'g'))].map((m) => JSON.parse(m[1])).at(-1);
  const known = { verify: /OUTSIDE the task checkout: ("[^\\n]*?")\\. Use/.exec(prompt)?.[1], path: last('path'), id: last('id'), markdown: last('markdown') };
  if (known.verify) known.verify = JSON.parse(known.verify);
  const fill = (v) => typeof v === 'string' ? v.replace(/\\{(verify|path|id|markdown)\\}/g, (_, k) => known[k]) : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
  writeFileSync(join(gates, state.name + '-' + state.at + '.txt'), prompt);
  writeFileSync(file, JSON.stringify(state));
  for (const [from, to] of fill(step.copy ?? [])) copyFileSync(from, to);
  for (const [to, text] of fill(step.write ?? [])) writeFileSync(to, text);
  for (const [cmd, ...rest] of fill(step.run ?? [])) writeFileSync(join(gates, state.name + '-run.txt'), execFileSync(cmd === 'node' ? process.execPath : cmd, rest, { encoding: 'utf8' }));
  finish('걸음 ' + state.at + ' ' + (fill(step.say) ?? '') + fence(fill(step.block ?? [{ do: 'task.result', status: 'success' }])));
})().catch((e) => { console.error(e); process.exitCode = 1; });
`;

interface Step { copy?: [string, string][]; write?: [string, string][]; run?: string[][]; say?: string; block?: object[] }
const put = (file: string, more = {}) => ({ do: 'aoz', run: 'artifact put', args: { file, ...more } });
const get = (id: string) => ({ do: 'aoz', run: 'artifact get', args: { id } });

function setup(t: TestContext) {
  const f = fixture(t), script = join(f.home, 'worker.cjs');
  writeFileSync(script, WORKER);
  f.shim('claude', script);
  const folder = (name: string): string => { const path = join(f.home, name); mkdirSync(path); return realpathSync(path); };
  const task = async (hub: Daemon, pid: string, label: string, name: string, steps: Step[], more: object = {}): Promise<number> =>
    (await hub.api('POST', `/projects/${pid}/tasks`, { folder: label, title: name, instructions: `PROGRAM ${JSON.stringify({ name, steps })}`, ...more })).id;
  const settled = (hub: Daemon, id: number) => eventually(async () => { const { task } = await hub.api('GET', `/tasks/${id}`); return ['done', 'blocked', 'failed', 'stopped'].includes(task.status) && task.goal?.reason !== '데몬 명령의 결과를 기다립니다' && task; }, `작업 ${id} 종료`, 30_000);
  const said = (name: string, turn: number): string => readFileSync(join(f.gates, `${name}-${turn}.txt`), 'utf8');
  const aoz = async (hub: Daemon, ...args: string[]): Promise<any> => JSON.parse((await promisify(execFile)(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], { env: { ...f.env, AOZ_HOME: hub.data, AOZ_PORT: new URL(hub.origin).port } })).stdout);
  return { f, folder, task, settled, said, aoz };
}
const view = (text: string): any => JSON.parse(/artifact (?:put|get)[^\n]* →\n(\{.*\})/.exec(text)![1]);

test('로컬·원격 작업자가 시안을 등록하고 다른 기기에서 가져와 고치며, 총괄이 대화에 보인다', { timeout }, async (t) => {
  const { f, folder, task, settled, said, aoz } = setup(t), hub = await f.daemon('hub'), remote = await f.daemon('remote');
  const { code } = await hub.api('POST', '/pair-code');
  await remote.api('POST', '/link', { url: hub.origin, code });
  const away = (await remote.api('GET', '/state')).devices[0].id, online = (yes: boolean) => eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === away && d.online === yes), '원격 기기 연결');
  await online(true);

  const repo = folder('repo'), near = folder('near'), far = folder('far');
  writeFileSync(join(repo, 'a.txt'), 'before\n');
  f.git(repo, 'init', '-qb', 'main'); f.git(repo, 'add', '.'); f.git(repo, 'commit', '-qm', 'base');
  const p = await project(hub, away, repo, '시안'), local = (await hub.api('GET', '/state')).devices[0].id;
  const add = async (device: string, path: string) => (await hub.api('POST', `/devices/${device}/call`, { method: 'folders.add', params: { path, access: 'work' } })).id;
  await hub.api('PUT', `/projects/${p.id}/folders`, { folders: [{ device_id: away, folder_id: p.folder, label: 'repo' }, { device_id: local, folder_id: await add(local, near), label: 'near' }, { device_id: away, folder_id: await add(away, far), label: 'far' }] });
  await hub.api('PUT', `/projects/${p.id}/worktree`, { enabled: true });

  // 원격 Worktree: 확인용 폴더에 만든 것을 올린다. 체크아웃은 깨끗하게 남아 통합할 수 있다.
  const source = join(f.home, 'big.png'), big = Buffer.concat([PNG, randomBytes(2 * CHUNK + 12_345)]);
  writeFileSync(source, big);
  const first = await settled(hub, await task(hub, p.id, 'repo', 'remote', [
    { copy: [[source, '{verify}/제목 시안.png']], write: [['a.txt', 'after\n']], run: [['git', 'add', 'a.txt'], ['git', 'commit', '-qm', 'change']], block: [put('{verify}/제목 시안.png')] },
    { say: '{markdown}' },
  ], { worktree: true, paths: ['a.txt'] }));
  assert.equal(first.goal.outcome, 'integration', JSON.stringify(first.goal));
  const made = view(said('remote', 2));
  assert.match(made.id, /^[0-9a-f]{32}$/);
  assert.equal(made.size, big.length);
  assert.equal(made.markdown, `![제목 시안.png](<${made.url}>)`);
  assert.ok(made.url.startsWith(`/api/projects/${p.id}/artifacts/${made.id}/`));

  // 총괄은 보고로 받은 마크다운을 자기 말로 붙인다. 사용자의 말은 생기지 않는다.
  const messages = () => hub.api('GET', `/projects/${p.id}/messages`);
  await eventually(async () => (await messages()).some((m: any) => m.role === 'assistant' && m.body.includes(made.markdown)), '총괄의 시안 표시');
  assert.ok(!(await messages()).some((m: any) => m.role === 'user'));
  assert.match(readFileSync(join(f.gates, 'lead.txt'), 'utf8'), /artifact put/, '총괄의 안내');

  // 만든 기기가 꺼져 있어도 보이고, 허브의 작업자가 가져와 고친다.
  await remote.stop();
  await online(false);
  assert.deepEqual((await aoz(hub, 'artifact', 'list', '--project', '시안')).map((a: any) => a.id), [made.id]);
  const second = await settled(hub, await task(hub, p.id, 'near', 'local', [
    { block: [get(made.id), get(made.url)] },
    { copy: [['{path}', 'got.png'], [source, 'edited.png']], run: [['node', join(root, 'bin/aoz.mjs'), 'artifact', 'put', './edited.png', '--name', '고친 시안.png']] },
  ]));
  assert.equal(second.status, 'done', second.result);
  const copies = [...said('local', 2).matchAll(/"path":("[^"]+")/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(copies.map((c) => c.split(/[\\/]/).at(-1)), ['제목 시안.png', '제목 시안-2.png'], '같은 이름은 덮지 않는다');
  for (const c of copies) assert.ok(c.startsWith(realpathSync(hub.data)) && readFileSync(c).equals(big));
  assert.ok(readFileSync(join(near, 'got.png')).equals(big));
  const edited = JSON.parse(readFileSync(join(f.gates, 'local-run.txt'), 'utf8'));
  assert.equal(edited.name, '고친 시안.png');

  // 허브에서 원격으로. 사용자의 폴더에는 작업자가 옮기기 전까지 아무것도 생기지 않는다.
  await remote.start();
  await online(true);
  const third = await settled(hub, await task(hub, p.id, 'far', 'back', [{ block: [get(edited.id), { do: 'aoz', run: 'artifact list' }] }, {}]));
  assert.equal(third.status, 'done', third.result);
  const back = view(said('back', 2)).path;
  assert.ok(back.startsWith(realpathSync(remote.data)) && readFileSync(back).equals(big));
  assert.deepEqual(readdirSync(far), []);
  assert.match(said('back', 2), new RegExp(`artifact list[^]*${edited.id}[^]*${made.id}`), '새것부터');
  for (const d of [hub, remote]) assert.ok(!readdirSync(join(d.data, 'transfers', p.id), { recursive: true }).some((n) => String(n).endsWith('.part')));
});

test('세션의 자리 밖, 링크, 다른 프로젝트, 미디어가 아닌 파일은 주고받지 않는다', { timeout }, async (t) => {
  const { f, folder, task, settled, said, aoz } = setup(t), hub = await f.daemon('hub'), here = (await hub.api('GET', '/state')).devices[0].id;
  const mine = folder('mine'), other = folder('other'), closed = folder('closed'), outside = join(f.home, 'outside.png');
  for (const file of [outside, join(hub.data, 'inside-data.png'), join(closed, 'seen.png')]) writeFileSync(file, PNG);
  mkdirSync(join(mine, '.git')); writeFileSync(join(mine, '.git', 'x.png'), PNG);
  writeFileSync(join(mine, 'secret.png'), 'API_KEY=1'); writeFileSync(join(mine, 'notes.txt'), 'x'); writeFileSync(join(mine, 'empty.png'), '');
  writeFileSync(join(mine, 'twice.png'), PNG); linkSync(join(mine, 'twice.png'), join(mine, 'again.png'));
  const links = !windows;
  if (links) { symlinkSync(outside, join(mine, 'link.png')); symlinkSync(f.home, join(mine, 'up')); }
  const a = await project(hub, here, mine, '가'), b = await project(hub, here, other, '나'), r = await project(hub, here, closed, '읽기', 'read');

  await settled(hub, await task(hub, b.id, 'repo', 'theirs', [{ write: [['own.svg', SVG]], block: [put('own.svg')] }, {}]));
  const theirs = view(said('theirs', 2));
  const tries = [outside, '../outside.png', join(hub.data, 'inside-data.png'), '.git/x.png', 'secret.png', 'notes.txt', 'empty.png', 'twice.png', 'none.png', '.', ...(links ? ['link.png', 'up/outside.png'] : [])];
  const done = await settled(hub, await task(hub, a.id, 'repo', 'bad', [
    { block: [...tries.map((x) => put(x)), get(theirs.id), get(theirs.url), get('../../etc/passwd'), { do: 'aoz', run: 'artifact list', args: { project: '나' } }, { do: 'aoz', run: 'project update', args: { project: '가', name: '다' } }] }, {}]));
  assert.equal(done.status, 'done', done.result);
  const text = said('bad', 2);
  assert.equal(text.match(/^aoz artifact [^\n]* failed: /gm)?.length, tries.length + 4, text);
  assert.ok(!text.includes('→'));
  assert.match(text, /secret\.png failed: 파일의 내용이 확장자와/);
  assert.match(text, /twice\.png failed: [^\n]*하드 링크/);
  assert.match(text, /project update[^\n]* failed: 작업 세션은/);
  assert.deepEqual(await aoz(hub, 'artifact', 'list', '--project', '가'), []);
  assert.equal((await aoz(hub, 'artifact', 'list', '--project', '나')).length, 1);

  // 읽기 폴더의 작업은 만든 것이 있을 수 없다.
  await settled(hub, await task(hub, r.id, 'repo', 'reader', [{ block: [put('seen.png'), get(theirs.id)] }, {}]));
  assert.match(said('reader', 2), /seen\.png failed: 읽기 전용/);

  // 사람이나 바깥의 셸, 끝난 실행의 이름으로는 올리지 못한다.
  await assert.rejects(aoz(hub, 'artifact', 'put', outside), /프로젝트 대화에서만/);
  const { task: last } = await hub.api('GET', `/tasks/${done.id}`), stale = (await hub.api('GET', '/usage')).recent.find((x: any) => x.task_id === last.id).id;
  writeFileSync(join(mine, 'late.png'), PNG);
  await hub.api('POST', '/control', { op: 'artifact put', params: { file: join(mine, 'late.png') }, run: stale }, 409);
});

test('옛 버전, 잘못된 조각, 끊김과 중단은 이유를 알리고 반쯤 온 시안을 남기지 않는다', { timeout }, async (t) => {
  const { f, settled, aoz } = setup(t), hub = await f.daemon('hub');
  type Answer = (m: any) => object | null;
  const scene = async (name: string, more: object, answer: Answer) => {
    const calls: string[] = [], runs: { id: string; prompt: string }[] = [];
    const folder = { id: 'dir_0123456789ab', name, path: `/work/${name}`, access: 'work' };
    const ws = await pretend(t, hub, `dev_${name}`, { backends: [{ id: 'claude', label: 'Claude', kind: 'cli', ready: true, detail: '1' }], folders: [folder], ...more }, (m) => {
      calls.push(m.method);
      if (m.method === 'run.start') {
        const turn = runs.push({ id: m.params.runId, prompt: m.params.prompt });
        const text = `\`\`\`aoz\n${JSON.stringify(turn === 1 ? put('mock.png') : { do: 'task.result', status: 'partial' })}\n\`\`\``;
        setTimeout(() => { for (const [i, event] of [{ t: 'session', id: `s-${name}` }, { t: 'end', ok: true, text }].entries()) ws.send(JSON.stringify({ t: 'event', runId: m.params.runId, seq: i + 1, event })); }, 20);
        return { value: null };
      }
      return m.method.startsWith('artifact.') ? answer(m) : { value: null };
    });
    const { id: pid } = await hub.api('POST', '/projects', { name, backend: 'claude', folders: [{ device_id: `dev_${name}`, folder_id: folder.id, label: 'repo' }] });
    const { id } = await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title: name, instructions: '시안' });
    const nothing = async () => assert.deepEqual(await aoz(hub, 'artifact', 'list', '--project', name), []);
    return { ws, calls, runs, id, nothing };
  };
  const opened = (size: number) => ({ value: { id: 'x'.repeat(32), name: 'mock.png', size } });

  const old = await scene('old', {}, () => assert.fail('옛 기기에 보내지 않는다'));
  await settled(hub, old.id);
  assert.match(old.runs[1].prompt, /실행 기기의 AOZ를 업데이트하세요/);
  await old.nothing();

  const short = await scene('short', { artifacts: 1 }, (m) => m.method === 'artifact.send' ? opened(5000) : m.method === 'artifact.read' ? { value: { data: PNG.toString('base64') } } : { value: null });
  await settled(hub, short.id);
  assert.match(short.runs[1].prompt, /조각의 크기가 맞지 않습니다/);
  await short.nothing();

  // 한도를 넘는 파일은 한 조각도 읽지 않고, 기기에 연 것은 닫는다.
  const huge = await scene('huge', { artifacts: 1 }, (m) => m.method === 'artifact.send' ? opened(2 ** 50) : { value: null });
  await settled(hub, huge.id);
  assert.match(huge.runs[1].prompt, /artifact put mock\.png failed: /);
  assert.ok(!huge.calls.includes('artifact.read'));
  await eventually(() => huge.calls.includes('artifact.close'), '거절한 뒤 닫기');

  const cut = await scene('cut', { artifacts: 1 }, (m) => { if (m.method === 'artifact.send') return opened(3 * CHUNK); if (m.method === 'artifact.read') cut.ws.terminate(); return null; });
  await eventually(async () => (await hub.api('GET', `/tasks/${cut.id}`)).log.some((l: any) => l.kind === 'host' && /연결이 끊겼습니다/.test(l.body)), '끊긴 까닭');
  await cut.nothing();

  // 옮기는 중에 작업을 멈추면 다음 조각을 부르지 않는다.
  let hold: any, reads = 0;
  const stop = await scene('stop', { artifacts: 1 }, (m) => { if (m.method === 'artifact.send') return opened(3 * CHUNK); if (m.method === 'artifact.read') { reads++; hold = m; return null; } return { value: null }; });
  await eventually(() => hold, '첫 조각 요청');
  await hub.api('POST', `/tasks/${stop.id}/stop`);
  stop.ws.send(JSON.stringify({ t: 'result', n: hold.n, value: { data: Buffer.concat([PNG, Buffer.alloc(CHUNK - PNG.length)]).toString('base64') } }));
  await eventually(() => stop.calls.includes('artifact.close'), '중단한 뒤 닫기');
  assert.equal(reads, 1);
  await stop.nothing();
  assert.equal((await hub.api('GET', `/tasks/${stop.id}`)).task.status, 'stopped');
});

/** 이 프로세스에서 기기 쪽만 돌린다. 데이터 폴더와 시계는 끝나면 되돌린다. */
function device(t: TestContext) {
  const f = fixture(t), before = process.env.AOZ_HOME, clock = Date.now, data = join(f.home, 'data');
  process.env.AOZ_HOME = data;
  t.after(() => { Date.now = clock; if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before; });
  return { f, clock, data };
}

test('기기는 옮기는 동안 바뀐 파일과 권한, 원래 있던 파일을 가려내고 조각을 치운다', async (t) => {
  const { f, clock } = device(t), work = join(f.home, 'work'), file = join(work, 'a.png'), desk = new Transfers(), pid = 'prj_0123456789ab';
  mkdirSync(work); writeFileSync(file, Buffer.concat([PNG, Buffer.alloc(2 * CHUNK)]));
  let allowed = true;
  const place: Place = { folder: work, extra: [deliveryDir(pid, '7')], check: () => { if (!allowed) throw new Error('권한 없음'); } };
  const send = (age = 1000) => desk.send(place, { file: 'a.png', age });

  const one = await send();
  assert.equal(Buffer.from((await desk.read(one.id, 0)).data, 'base64').length, CHUNK);
  truncateSync(file, CHUNK + 10);
  await assert.rejects(desk.read(one.id, CHUNK), /파일이 바뀌었습니다/);
  await assert.rejects(desk.read(one.id, CHUNK), /이미 끝났거나/);

  const two = await send();
  allowed = false;
  await assert.rejects(desk.read(two.id, 0), /권한 없음/);
  await assert.rejects(send(), /권한 없음/);
  allowed = true;
  assert.equal(desk.active, false);

  Date.now = () => clock() + 3_600_000;
  await assert.rejects(send(), /원래 있던 파일/);
  await desk.close((await send(7_200_000)).id);
  Date.now = clock;

  const receive = (name = 'b.png', size = 20) => desk.receive(place, { pid, owner: '7', name, size });
  const dir = deliveryDir(pid, '7'), bit = Buffer.alloc(10, 1).toString('base64');
  const half = await receive();
  await desk.write(half.id, 0, bit);
  await assert.rejects(desk.finish(half.id), /끝까지 받지 못했습니다/);
  const over = await receive();
  await desk.write(over.id, 0, bit);
  await assert.rejects(desk.write(over.id, 10, Buffer.alloc(11).toString('base64')), /위치가 맞지/);
  assert.deepEqual(readdirSync(dir), [], '그만둔 조각은 남지 않는다');
  for (const name of ['../../../evil.png', 'CON.png', '.hidden.png']) {
    const r = await receive(name, 10);
    await desk.write(r.id, 0, bit);
    const { path } = await desk.finish(r.id);
    assert.equal(dirname(path), realpathSync(dir));
    assert.ok(lstatSync(path).isFile() && lstatSync(path).nlink === 1);
  }
  await assert.rejects(receive('run.sh'), /그림, 영상, 소리/);

  // API 작업자도 받은 사본을 읽는다. 그 밖의 자리는 여전히 폴더 밖이다.
  const drawn = await receive('c.svg', Buffer.byteLength(SVG));
  await desk.write(drawn.id, 0, Buffer.from(SVG).toString('base64'));
  const { path: copy } = await desk.finish(drawn.id), look = (path: string) => useTool('read_file', { path }, work, 'work', new AbortController().signal, undefined, false, dir);
  assert.match(await look(copy), /<svg/);
  await assert.rejects(look(join(f.home, 'data', 'aoz.db')), /폴더 밖/);
  await assert.rejects(useTool('write_file', { path: copy, content: 'x' }, work, 'work', new AbortController().signal, undefined, false, dir), /폴더 밖/);

  await assert.rejects(desk.receive(place, { pid: '../x', owner: '7', name: 'b.png', size: 1 }), /자리가 올바르지/);

  const open = await Promise.all([receive(), receive(), receive(), receive()]);
  await assert.rejects(receive(), /다른 시안을 옮기는 중/);
  desk.closeAll();
  await eventually(() => !readdirSync(dir).some((n) => n.endsWith('.part')), '모두 닫기');
  assert.equal(open.length, 4);
  assert.ok(!existsSync(join(f.home, 'evil.png')));
});

test('오래된 사본의 정리는 받은 그대로인 사본과 남은 조각만 지우고, 나머지는 모두 남긴다', async (t) => {
  const { f, clock, data } = device(t), desk = new Transfers(), pid = 'prj_0123456789ab', dir = deliveryDir(pid, '7');
  const receive = async (name: string, owner = '7'): Promise<string> => {
    const { id } = await desk.receive({ extra: [], check: () => {} }, { pid, owner, name, size: PNG.length });
    await desk.write(id, 0, PNG.toString('base64'));
    return (await desk.finish(id)).path;
  };
  const same = await receive('same.png'), chat = await receive('chat.png', 'chat'), marked = await receive('marked.png');
  chmodSync(marked, 0o644); // 내용은 그대로다
  const edited = await receive('edited.png'), swapped = await receive('swapped.png'), linked = await receive('linked.png'), renamed = await receive('renamed.png');
  const times = lstatSync(edited);
  writeFileSync(edited, Buffer.from(PNG).fill(7, 60)); utimesSync(edited, times.atime, times.mtime); // 크기와 시각까지 같은 수정
  copyFileSync(swapped, `${swapped}.new`); renameSync(`${swapped}.new`, swapped);
  linkSync(linked, join(f.home, 'kept.png'));
  renameSync(renamed, join(dir, 'mine.png'));

  // 사용자가 넣은 것. 이름과 자리가 AOZ의 것과 비슷해도 기록에 없다.
  const root = join(data, 'transfers'), users = [join(dir, 'user.png'), join(dir, '.0123456789abcdef.part'), join(root, pid, '8', 'user.png'), join(root, pid, '임의', 'user.png'), join(root, 'prj_ffffffffffff', '1', 'user.png'), join(root, 'memo.txt'), join(dir, 'sub', 'user.png')];
  for (const file of users) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, PNG); utimesSync(file, 1, 1); }

  // 앞선 데몬이 받다가 꺼졌다. 지금 데몬이 받는 조각은 그대로 둔다.
  await new Transfers().receive({ extra: [], check: () => {} }, { pid, owner: '7', name: 'cut.png', size: 99 });
  const left = readdirSync(dir).filter((n) => n.endsWith('.part') && !users.includes(join(dir, n)));
  assert.equal(left.length, 1);
  const live = await desk.receive({ extra: [], check: () => {} }, { pid, owner: '7', name: 'live.png', size: PNG.length });
  await desk.sweep();
  assert.ok(!existsSync(join(dir, left[0])));
  for (const file of [same, chat, marked, edited]) assert.ok(existsSync(file), '기한 전에는 지우지 않는다');
  await desk.write(live.id, 0, PNG.toString('base64'));
  const fresh = (await desk.finish(live.id)).path;

  const later = clock() + (KEEP_DAYS + 1) * 86_400_000;
  Date.now = () => later;
  const recent = await receive('recent.png');
  await desk.sweep();
  for (const file of [same, chat, marked, fresh]) assert.ok(!existsSync(file), file);
  for (const file of [edited, swapped, linked, join(dir, 'mine.png'), join(f.home, 'kept.png'), recent, ...users]) assert.ok(existsSync(file), file);
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'transfers.json'), 'utf8')).map((r: any) => r.name), ['recent.png'], '남긴 것은 더 보지 않는다');

  // 손대거나 깨진 기록으로는 자리 밖을 지우지 못한다.
  const victim = join(f.home, 'victim.png'), ino = (p: string) => String(lstatSync(p, { bigint: true }).ino), hash = createHash('sha256').update(PNG).digest('hex');
  writeFileSync(victim, PNG);
  const forged = { pid, owner: '7', name: 'x.png', ino: ino(victim), at: 1, size: PNG.length, hash };
  writeFileSync(join(data, 'transfers.json'), JSON.stringify([{ ...forged, name: '../../../../victim.png' }, { ...forged, pid: '../..', owner: '7' }, { ...forged, owner: '..' }, { ...forged, name: '../../../../victim.png', hash: undefined }, null, 3]));
  await desk.sweep();
  writeFileSync(join(data, 'transfers.json'), '{');
  await desk.sweep();
  assert.ok(existsSync(victim) && existsSync(recent));
});

test('AOZ의 자리가 링크로 바뀌면 그 너머로 올리지도 받지도 지우지도 않는다', { skip: windows && '링크를 만들 권한이 필요하다' }, async (t) => {
  const { f, clock, data } = device(t), desk = new Transfers(), pid = 'prj_0123456789ab', dir = deliveryDir(pid, '7'), out = join(f.home, 'out');
  const work = join(f.home, 'work'), place = (...extra: string[]): Place => ({ folder: work, extra, check: () => {} });
  const get = async (name: string) => { const { id } = await desk.receive(place(), { pid, owner: '7', name, size: PNG.length }); await desk.write(id, 0, PNG.toString('base64')); return desk.finish(id); };
  mkdirSync(work); mkdirSync(out);
  const { path } = await get('a.png');
  await desk.close((await desk.send(place(dir), { file: path, age: 1000 })).id);

  // 같은 파일을 밖으로 옮기고 그 자리를 링크로 바꾼다. 마지막 폴더와 그 위의 폴더를 모두 본다.
  for (const level of [dir, dirname(dir), join(data, 'transfers')]) {
    const moved = join(out, 'moved');
    renameSync(level, moved); symlinkSync(moved, level);
    await assert.rejects(desk.send(place(dir), { file: path, age: 1000 }), /링크나 다른 것으로 바뀌어/, level);
    await assert.rejects(desk.send(place(dir), { file: realpathSync(path), age: 1000 }), /링크나 다른 것으로 바뀌어/);
    await assert.rejects(get('b.png'), /링크나 다른 것으로 바뀌어/);
    await assert.rejects(useTool('read_file', { path }, work, 'work', new AbortController().signal, undefined, false, dir), /폴더 밖/);
    const saved = readFileSync(join(data, 'transfers.json'));
    Date.now = () => clock() + (KEEP_DAYS + 1) * 86_400_000;
    await desk.sweep();
    Date.now = clock;
    assert.ok(existsSync(path), '링크 너머의 파일은 지우지 않는다');
    writeFileSync(join(data, 'transfers.json'), saved);
    rmSync(level); renameSync(moved, level);
  }
  // 대화의 빈 폴더와 확인용 폴더도 같고, 데이터 폴더 밖은 자리가 될 수 없다.
  for (const name of ['chat', 'worktrees']) {
    mkdirSync(join(data, name)); writeFileSync(join(out, 'x.png'), PNG); symlinkSync(out, join(data, name, 'here'));
    await assert.rejects(desk.send({ extra: [join(data, name, 'here')], check: () => {} }, { file: 'x.png', age: 1000 }), /링크나 다른 것으로 바뀌어/);
  }
  await assert.rejects(desk.send(place(out), { file: join(out, 'x.png'), age: 1000 }), /AOZ가 만든 폴더가 아닙니다/);
  // 데이터 폴더 자체를 다른 드라이브로 이어 둔 것은 사용자의 설정이다.
  renameSync(data, join(f.home, 'disk')); symlinkSync(join(f.home, 'disk'), data);
  await desk.close((await desk.send(place(dir), { file: (await get('c.png')).path, age: 1000 })).id);
});
