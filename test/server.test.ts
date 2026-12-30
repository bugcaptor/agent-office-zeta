import { cleanup, home } from './helpers.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { networks } from '../src/server/lan.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), WINDOWS = process.platform === 'win32';
const bin = join(home, 'bin'), children: ChildProcess[] = [];
mkdirSync(bin);
/** 받은 말을 되돌려주는 가짜 claude. 새로 온 말에 "느리게"가 있으면 멈출 때까지 돈다. */
const FAKE = `const a=process.argv.slice(2);if(a.includes('--version')){console.log('9.9.9');process.exit()}
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const id=a[a.indexOf('--resume')+1&&a.includes('--resume')?a.indexOf('--resume')+1:a.indexOf('--session-id')+1];
const o=x=>console.log(JSON.stringify(x));o({type:'system',subtype:'init',session_id:id,model:'claude-haiku-5-5',permissionMode:a.includes('--permission-mode')?a[a.indexOf('--permission-mode')+1]:undefined});
const fin=()=>o({type:'result',subtype:'success',result:(a.includes('--resume')?'이어서 ':'처음 ')+(/<person message="#\\d+">\\n([^]*?)\\n<\\/person>/g.exec(s)?.[1]??s.slice(0,40)),session_id:id,total_cost_usd:0.01,usage:{input_tokens:3,cache_read_input_tokens:100,output_tokens:5}});
if(s.replace(/<not_delivered_earlier>[^]*<\\/not_delivered_earlier>/,'').includes('느리게'))setTimeout(()=>process.exit(1),90000);else fin()});`;
writeFileSync(join(bin, 'fake.cjs'), FAKE);
if (WINDOWS) writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "%~dp0fake.cjs" %*\r\n`);
else { writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'fake.cjs')}" "$@"\n`); chmodSync(join(bin, 'claude'), 0o755); }

function daemon(name: string, port: number, env: Record<string, string> = {}, ...flags: string[]): ChildProcess {
  const child = spawn(process.execPath, [join(ROOT, 'bin/aoz.mjs'), 'serve', '--port', String(port), ...flags], { env: { ...process.env, ...env, AOZ_HOME: join(home, name), PATH: bin + delimiter + process.env.PATH }, stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  return child;
}
cleanup.push(async () => { for (const c of children) c.kill(); await Promise.all(children.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise((r) => c.once('exit', r)) : null))); });
const client = (port: number) => async (method: string, path: string, body?: unknown): Promise<any> => {
  const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { 'x-aoz': '1' }, body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body) });
  const v: any = await r.json();
  if (!r.ok) throw new Error(`${r.status} ${v.error}`);
  return v;
};
async function waitFor<T>(get: () => Promise<T | false | undefined | null>, what: string): Promise<T> {
  for (let i = 0; i < 300; i++) { try { const v = await get(); if (v) return v; } catch { /* 아직 */ } await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`시간 초과: ${what}`);
}

test('데몬 두 대: 페어링, 원격 작업, 끊김과 재접속, 멈추기', { timeout: 60_000 }, async () => {
  const [A, B] = [17790 + (process.pid % 1000), 18790 + (process.pid % 1000)], hub = client(A), dev = client(B);
  daemon('hub', A);
  let remote = daemon('dev', B);
  const hubState = await waitFor(() => hub('GET', '/state'), '허브'), devState = await waitFor(() => dev('GET', '/state'), '기기');
  await hub('POST', `/devices/${hubState.devices[0].id}/call`, { method: 'device.rename', params: { name: 'hub-pc' } });
  await dev('POST', `/devices/${devState.devices[0].id}/call`, { method: 'device.rename', params: { name: 'laptop-a' } });

  const { code } = await hub('POST', '/pair-code');
  await assert.rejects(dev('POST', '/link', { url: `http://127.0.0.1:${A}`, code: code === '00000000' ? '1' : '00000000' }), /403/);
  await dev('POST', '/link', { url: `http://127.0.0.1:${A}`, code });
  await assert.rejects(dev('POST', '/link', { url: `http://127.0.0.1:${A}`, code }), /403/, '코드는 한 번만');
  const d = await waitFor(async () => (await hub('GET', '/state')).devices.find((x: any) => !x.self && x.online), '연결');

  const repo = join(home, 'repo');
  mkdirSync(repo);
  const folder = await hub('POST', `/devices/${d.id}/call`, { method: 'folders.add', params: { path: repo } });
  await assert.rejects(hub('POST', `/devices/${d.id}/call`, { method: 'run.start', params: {} }), /400/);
  const { id: pid } = await hub('POST', '/projects', { name: '원격', backend: 'claude' });
  await hub('PUT', `/projects/${pid}/folders`, { folders: [{ device_id: d.id, folder_id: folder.id, label: 'repo' }] });

  const assigned = { id: d.id, nameAtRun: null }, executed = { id: d.id, nameAtRun: 'laptop-a' };
  const checkTaskMachine = async (tid: number, status: string, machine: { id: string; nameAtRun: string | null } = executed) => {
    const list = (await hub('GET', `/projects/${pid}`)).tasks.find((t: any) => t.id === tid);
    const { task } = await hub('GET', `/tasks/${tid}`);
    assert.deepEqual([list.status, list.executionDevice], [status, machine]);
    assert.deepEqual([task.status, task.executionDevice], [status, machine]);
  };
  const { id: t1 } = await hub('POST', `/projects/${pid}/tasks`, { folder: 'repo', title: '빠름', instructions: '작업 하나' });
  await waitFor(async () => (await hub('GET', `/tasks/${t1}`)).task.status === 'done', '작업 완료');
  const { task: applied } = await hub('GET', `/tasks/${t1}`);
  assert.deepEqual([applied.folderAccess, applied.requestedPermissionMode, applied.permissionMode], ['work', 'auto', 'auto']);
  const view = await waitFor(async () => { const v = await hub('GET', `/projects/${pid}`); return v.messages.some((m: any) => m.role === 'assistant') && v; }, '결과 전달');
  assert.equal(view.messages[0].meta.taskId, t1);
  assert.equal(view.project.device_id, hubState.devices[0].id);
  await checkTaskMachine(t1, 'done');

  await hub('POST', `/projects/${pid}/messages`, { text: '두 번째' });
  await waitFor(async () => (await hub('GET', `/projects/${pid}`)).messages.some((m: any) => m.body === '이어서 두 번째'), '이어진 대화');
  const u = await hub('GET', `/usage?project=${pid}`);
  assert.ok(Math.abs(u.total.cost - 0.02) < 1e-9, `세션마다 누적 비용의 차이만 센다: ${u.total.cost}`);

  const update = (params: object) => hub('POST', `/devices/${d.id}/call`, { method: 'folders.update', params: { id: folder.id, ...params } });
  const readMode = async (tid: number, access: string, mode: string) => {
    const { task } = await hub('GET', `/tasks/${tid}`);
    assert.deepEqual([task.status, task.folderAccess, task.requestedPermissionMode, task.permissionMode], ['done', access, mode, mode]);
  };
  await assert.rejects(update({ claudePermissionMode: 'bypassPermissions' }), /400.*full/);
  assert.equal((await update({ access: 'full' })).claudePermissionMode, undefined);
  const { id: full } = await hub('POST', `/projects/${pid}/tasks`, { folder: 'repo', instructions: 'full 기본값' });
  await waitFor(async () => (await hub('GET', `/tasks/${full}`)).task.status === 'done', '원격 full');
  await readMode(full, 'full', 'auto');
  assert.equal((await update({ claudePermissionMode: 'bypassPermissions' })).claudePermissionMode, 'bypassPermissions');
  const publishedMode = async () => (await hub('GET', '/state')).devices.find((x: any) => x.id === d.id).folders.find((f: any) => f.id === folder.id).claudePermissionMode;
  await waitFor(async () => await publishedMode() === 'bypassPermissions', '원격 권한 설정 동기화');
  await hub('POST', `/tasks/${full}/send`, { text: '원격에서 권한 변경 후 재개' });
  await waitFor(async () => (await hub('GET', `/tasks/${full}`)).task.status === 'done', '원격 재개');
  await readMode(full, 'full', 'bypassPermissions');

  const { id: t2 } = await hub('POST', `/projects/${pid}/tasks`, { folder: 'repo', instructions: '느리게' });
  await waitFor(async () => (await hub('GET', `/tasks/${t2}`)).task.native_id === null && (await hub('GET', `/tasks/${t2}`)).task.status === 'running', '실행');
  await checkTaskMachine(t2, 'running');
  await hub('POST', `/tasks/${t2}/stop`);
  await waitFor(async () => (await hub('GET', `/tasks/${t2}`)).task.status === 'stopped', '중단');
  await checkTaskMachine(t2, 'stopped');

  const { id: t3 } = await hub('POST', `/projects/${pid}/tasks`, { folder: 'repo', instructions: '느리게 다시' });
  await waitFor(async () => (await hub('GET', `/tasks/${t3}`)).task.status === 'running', '실행');
  // 데몬만 죽으면 CLI는 계속 돈다. 다시 켜면 그것만 멈추고, 사람이 연 같은 CLI와 번호를 물려받은 프로그램은 둔다.
  const kids = join(home, 'dev/children');
  await waitFor(async () => readdirSync(kids).some((f) => f.endsWith('.json')), '실행 기록');
  const orphan = JSON.parse(readFileSync(join(kids, readdirSync(kids).find((f) => f.endsWith('.json'))!), 'utf8'));
  const own = spawn(process.execPath, [join(bin, 'fake.cjs'), '--session-id', 'x'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  children.push(own); own.stdin!.end('느리게');
  writeFileSync(join(kids, 'run_old-1.json'), JSON.stringify({ ...orphan, runId: 'run_old', pid: own.pid, from: Date.now() - 3_600_000, to: Date.now() - 3_600_000 }));
  await new Promise((r) => setTimeout(r, WINDOWS ? 6_000 : 300));
  remote.kill('SIGKILL');
  await waitFor(async () => !(await hub('GET', '/state')).devices.find((x: any) => x.id === d.id).online, '끊김');
  const { id: t4 } = await hub('POST', `/projects/${pid}/tasks`, { folder: 'repo', instructions: '나중에' });
  await checkTaskMachine(t3, 'running');
  await checkTaskMachine(t4, 'queued', assigned);
  assert.equal((await hub('GET', '/state')).devices.find((x: any) => x.id === assigned.id).name, 'laptop-a', '오프라인 배정 기기의 이름도 남는다');
  if (!WINDOWS) process.kill(orphan.pid, 0); // 아직 돌고 있다
  remote = daemon('dev', B);
  await waitFor(async () => (await hub('GET', `/tasks/${t3}`)).task.status === 'failed', '끊긴 작업 정리');
  await waitFor(async () => (await hub('GET', `/tasks/${t4}`)).task.status === 'done', '기다리던 작업');
  await checkTaskMachine(t3, 'failed');
  assert.equal(await publishedMode(), 'bypassPermissions', '기기 재시작 후에도 설정 전달');
  await readMode(t4, 'full', 'bypassPermissions');
  const lives = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.deepEqual([lives(orphan.pid), lives(own.pid!)], [false, true]);
  assert.deepEqual(readdirSync(kids).filter((f) => f.endsWith('.json')), []);

  // 사진과 접근 제한
  const png = readFileSync(join(ROOT, 'web/default-avatar.jpg'));
  const { id: cid } = await hub('POST', '/characters', { name: '하루' });
  await hub('PUT', `/characters/${cid}/avatar`, new Uint8Array(png));
  await hub('PATCH', `/projects/${pid}`, { character_id: cid });
  const seen = await hub('GET', '/state');
  assert.ok(seen.characters[0].avatar && seen.projects[0].character_id === cid);
  await assert.rejects(hub('PUT', `/characters/${cid}/avatar`, new Uint8Array(Buffer.from('<svg onload=alert(1)>'))), /400/);
  const raw = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${A}${path}`, init).then((r) => r.status);
  assert.equal(await raw('/api/pair-code', { method: 'POST' }), 403);
  assert.equal(await raw('/api/pair-code', { method: 'POST', headers: { 'x-aoz': '1', origin: 'http://evil.com' } }), 403);
  assert.equal(await raw('/%2e%2e/package.json'), 404);
  assert.equal(await raw('/..%2fpackage.json'), 404);

  // aoz 명령을 실제 프로세스로
  const run = (args: string[], env = {}) => { const r = spawnSync(process.execPath, [join(ROOT, 'bin/aoz.mjs'), ...args], { encoding: 'utf8', timeout: 20_000, input: '표준\u2028입력으로', env: { ...process.env, AOZ_RUN: '', AOZ_HOME: join(home, 'hub'), ...env } }); return { ...r, json: () => JSON.parse(r.stdout) }; };
  // 끊긴 작업의 이름에 "느리게"가 있어 그 보고를 받은 대화가 멈추지 않는다
  await waitFor(async () => (await hub('GET', `/projects/${pid}`)).status.running?.kind === 'event', '보고를 읽는 중');
  assert.equal(run(['session', 'show', '원격']).json().state, 'answering');
  assert.deepEqual(run(['session', 'stop', '원격']).json(), { ok: true });
  await waitFor(async () => run(['session', 'show', '원격']).json().state === 'idle', '멈춤');
  assert.equal(run(['session', 'send', '원격', '-', '--wait']).json().replies[0].body, '이어서 표준\u2028입력으로', 'JSON 안의 줄 구분 문자로 줄을 나누지 않는다');
  assert.equal(run(['status', '--json']).json().devices.length, 2);
  assert.match(run(['status']).stdout, /^Agent Office Zeta .*\nhttp:/);
  assert.deepEqual(run(['project', 'show', '원격', '--hub'], { AOZ_HOME: join(home, 'dev') }).json().folders[0].label, 'repo', '기기에서 허브의 명령을 쓴다');
  const refused = run(['project', 'delete', '원격']);
  assert.ok(refused.status === 1 && refused.stderr.includes('--confirmed') && !refused.stdout);
  assert.ok(run(['task', 'start', '--help']).stdout.includes('--instructions'));
  assert.match(run(['folder', 'update', '--help']).stdout, /--claude-permission-mode/);
  const choice = ['folder', 'update', folder.id, '--claude-permission-mode', 'bypassPermissions'];
  assert.match(run(choice).stderr, /--confirmed/);
  assert.equal(run([...choice, '--confirmed']).json().claudePermissionMode, 'bypassPermissions');
  assert.equal(run(['folder', 'update', folder.id, '--claude-permission-mode', 'auto']).json().claudePermissionMode, 'auto');
  const localFolder = join(home, 'local-full');
  mkdirSync(localFolder);
  assert.equal(run(['folder', 'add', localFolder, '--access', 'full', '--claude-permission-mode', 'bypassPermissions', '--confirmed']).json().claudePermissionMode, 'bypassPermissions');
  assert.ok(run(['guide'], { AOZ_HOME: join(home, 'none') }).stdout.includes('project create'));
  assert.ok(run(['project', 'list'], { AOZ_RUN: 'run_x' }).stderr.includes('aoz 블록'));

  // 처음에는 localhost에만 열려 있고, 설정을 마치기 전이다
  const first = await hub('GET', '/state');
  assert.deepEqual([first.setup, first.here, first.urls.length, (await dev('GET', '/state')).setup], [false, true, 1, true]);
  await hub('POST', '/setup', { done: true });
  assert.equal((await hub('GET', '/state')).setup, true);

  await hub('POST', `/devices/${d.id}/call`, { method: 'device.rename', params: { name: 'laptop-b' } });
  await waitFor(async () => (await hub('GET', '/state')).devices.some((x: any) => x.id === d.id && x.name === 'laptop-b'), '기기 이름 변경');
  await checkTaskMachine(t1, 'done');
  await hub('DELETE', `/devices/${d.id}`);
  await waitFor(async () => (await dev('GET', '/state')).link.state === 'off', '허브가 뺀 기기');
  await checkTaskMachine(t1, 'done');
});

test('OpenRouter: 도구를 돌리고, 이어 가고, 키를 화면에 돌려주지 않는다', { timeout: 30_000 }, async () => {
  const seen: any[] = [];
  const fake = createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    if (req.url === '/key') { res.end(JSON.stringify({ data: { usage_daily: 1, usage_weekly: 1, usage_monthly: 1 } })); return; }
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'anthropic/x', context_length: 50_000, supported_parameters: ['tools'] }] })); return; }
    const body = JSON.parse(b), last = body.messages.at(-1), text = typeof last.content === 'string' ? last.content : last.content[0].text;
    seen.push(body);
    const out = (o: object): void => { res.write(`data: ${JSON.stringify(o)}\n\n`); };
    if (seen.length === 1) { res.statusCode = 503; res.end('{}'); return; } // 한 번은 다시 시도해야 한다
    if (body.tools && last.role === 'user') {
      out({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"ou' } }] } }] });
      out({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 't.txt","content":"hi"}' } }] }, finish_reason: 'tool_calls' }] });
    } else out({ model: 'anthropic/routed-x', choices: [{ delta: { content: `답: ${text.slice(-20)}` }, finish_reason: 'stop' }] });
    out({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, cost: 0.001, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 } } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  after(() => { fake.close(); fake.closeAllConnections(); });
  const port = 19790 + (process.pid % 1000), api = client(port);
  daemon('or', port, { OPENROUTER_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}`, OPENROUTER_API_KEY: '' });
  const self = await waitFor(async () => (await api('GET', '/state')).devices[0], '데몬');
  await api('POST', `/devices/${self.id}/call`, { method: 'secrets.set', params: { backend: 'openrouter', key: 'sk-test-123' } });
  assert.ok(!JSON.stringify(await api('GET', '/state')).includes('sk-test-123'));

  const dir = join(home, 'orbox');
  mkdirSync(dir);
  const f = await api('POST', `/devices/${self.id}/call`, { method: 'folders.add', params: { path: dir } });
  const dirs = (params: object): Promise<any> => api('POST', `/devices/${self.id}/call`, { method: 'dirs.list', params });
  mkdirSync(join(dir, '.hidden')); mkdirSync(join(dir, 'sub'));
  const start = await dirs({ start: true });
  assert.deepEqual([start.recent, start.path], [[f.path], dirname(f.path)], '마지막에 등록한 폴더의 옆에서 시작한다');
  assert.ok(!(await dirs({ path: dir })).dirs.includes('.hidden') && (await dirs({ path: dir, hidden: true })).dirs.includes('.hidden'));
  const { id: pid } = await api('POST', '/projects', { name: 'or', backend: 'openrouter', model: 'anthropic/x', effort: 'medium', work_model: 'anthropic/x' });
  await api('PUT', `/projects/${pid}/folders`, { folders: [{ device_id: self.id, folder_id: f.id, label: 'box' }] });
  const { id: t } = await api('POST', `/projects/${pid}/tasks`, { folder: 'box', instructions: '파일을 써라' });
  await waitFor(async () => (await api('GET', `/tasks/${t}`)).task.status === 'done', '작업');
  assert.equal(readFileSync(join(dir, 'out.txt'), 'utf8'), 'hi');
  const { usage } = await api('GET', `/tasks/${t}`);
  assert.deepEqual([usage.input, usage.cache_read, usage.cache_write, usage.output, usage.cost], [60, 120, 20, 10, 0.002]);
  await waitFor(async () => (await api('GET', `/projects/${pid}`)).messages.some((m: any) => m.role === 'assistant'), '보고');
  await api('POST', `/projects/${pid}/messages`, { text: '이어서' });
  await waitFor(async () => (await api('GET', `/projects/${pid}`)).messages.filter((m: any) => m.role === 'assistant').length === 2, '이어진 답');
  const chat = seen.at(-1);
  assert.deepEqual(chat.messages.map((m: any) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(chat.messages.at(-1).content[0].cache_control.ttl, '1h');
  assert.equal(chat.session_id, seen.at(-2).session_id);
  assert.deepEqual(chat.reasoning, { effort: 'medium' });
  const { status: { orchestrator } } = await api('POST', `/projects/${pid}/chat-view`, {});
  assert.deepEqual([orchestrator.backend, orchestrator.model, orchestrator.effort, orchestrator.reported.id], ['openrouter', 'anthropic/x', 'medium', 'anthropic/routed-x']);
  const since = Date.now() - 60_000;
  assert.deepEqual(await api('GET', `/projects/${pid}/today-cost?since=${since}`), { costUsd: 0.004, incomplete: false });
  const { id: another } = await api('POST', '/projects', { name: '빈 프로젝트' });
  assert.deepEqual(await api('GET', `/projects/${another}/today-cost?since=${since}`), { costUsd: 0, incomplete: false });
  await assert.rejects(api('GET', `/projects/${pid}/today-cost?since=NaN`), /400/);
});

test('지키는 데몬은 죽으면 다시 켜지고, 그만두라고 하면 꺼진 채로 있다', { timeout: 40_000 }, async () => {
  const port = 20790 + (process.pid % 1000), hub = client(port), keeper = daemon('kept', port, {}, '--keep');
  const first = (await waitFor(() => hub('GET', '/state'), '켜짐')).pid;
  assert.notEqual(first, keeper.pid);
  process.kill(first, 'SIGKILL');
  const second = await waitFor(async () => { const { pid } = await hub('GET', '/state'); return pid !== first && pid; }, '다시 켜짐');
  rmSync(join(home, 'kept/keeper'));
  process.kill(second, 'SIGKILL');
  await new Promise((r) => (keeper.exitCode === null ? keeper.once('exit', r) : r(0)));
  assert.equal(keeper.exitCode, 0);
  await assert.rejects(hub('GET', '/state'));
});

test('대화 미디어: 선택 파일을 이 프로젝트에 저장하고 기록·HEAD·범위 요청으로 연다', { timeout: 20_000 }, async () => {
  const port = 23590 + (process.pid % 1000), hub = client(port);
  daemon('media', port);
  await waitFor(() => hub('GET', '/state'), '미디어 데몬');
  const { id: pid } = await hub('POST', '/projects', { name: '미디어' });
  const { id: other } = await hub('POST', '/projects', { name: '별도 프로젝트' });
  const url = (path: string): string => `http://127.0.0.1:${port}${path}`;
  const img = readFileSync(join(ROOT, 'web/default-avatar.jpg'));
  const upload = `/projects/${pid}/media?name=${encodeURIComponent('사진 (1).jpg')}`;
  assert.equal((await fetch(url(`/api${upload}`), { method: 'POST', body: img })).status, 403);
  await assert.rejects(hub('POST', upload, new TextEncoder().encode('<html>내용 불일치</html>')), /415/);
  const sent = await hub('POST', upload, img);
  const list = await hub('GET', `/projects/${pid}/messages`);
  const message = list.find((m: any) => m.id === sent.id);
  assert.equal(message.role, 'user');
  const path = /<([^>]+)>/.exec(message.body)![1];
  assert.match(path, new RegExp(`/api/projects/${pid}/media/[a-f0-9]{32}/`));
  assert.equal(decodeURIComponent(path.split('/').at(-1)!), '사진 (1).jpg');
  assert.deepEqual((await hub('GET', `/projects/${pid}`)).messages.find((m: any) => m.id === sent.id).body, message.body);

  const head = await fetch(url(path), { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), String(img.length));
  assert.equal(head.headers.get('content-type'), 'image/jpeg'); assert.equal(head.headers.get('accept-ranges'), 'bytes');
  const partial = await fetch(url(path), { headers: { range: 'bytes=2-11' } });
  assert.equal(partial.status, 206); assert.equal(partial.headers.get('content-range'), `bytes 2-11/${img.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), img.subarray(2, 12));
  const invalid = await fetch(url(path), { headers: { range: `bytes=${img.length}-` } });
  assert.equal(invalid.status, 416); assert.equal(invalid.headers.get('content-range'), `bytes */${img.length}`);
  for (const missing of [path.replace(pid, other), path.slice(0, path.lastIndexOf('/') + 1) + '..%2Fdefault-avatar.jpg']) {
    assert.equal((await fetch(url(missing))).status, 404);
  }
  const svg = await hub('POST', `/projects/${pid}/media?name=그림.svg`, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  const m = (await hub('GET', `/projects/${pid}/messages`)).find((m: any) => m.id === svg.id);
  const safe = await fetch(url(/<([^>]+)>/.exec(m.body)![1]));
  assert.equal(safe.status, 200);
  assert.equal(safe.headers.get('content-disposition'), 'attachment');
  assert.equal(safe.headers.get('x-content-type-options'), 'nosniff');
  assert.match(safe.headers.get('content-security-policy')!, /sandbox; default-src 'none'/);
  assert.match(await safe.text(), /^<svg/);
  await waitFor(async () => !(await hub('GET', `/projects/${pid}`)).status.running, '응답 완료');
  await hub('DELETE', `/projects/${pid}`);
  assert.equal((await fetch(url(path))).status, 404);
});

const lans = networks();
test('LAN: 등록한 브라우저와 연결한 기기만 HTTPS로 들어온다', { timeout: 40_000, skip: !lans.length && '붙어 있는 LAN이 없다' }, async () => {
  const port = 20990 + (process.pid % 90), hub = client(port), dev = client(port + 100);
  daemon('lan-hub', port); daemon('lan-device', port + 100);
  await waitFor(() => hub('GET', '/state'), '허브'); await waitFor(() => dev('GET', '/state'), '기기');
  const url = `https://${lans[0].ips[0]}:${port}`;
  const call = (path: string, o: { method?: string; headers?: Record<string, string>; body?: string; ca?: string } = {}): Promise<{ status: number; cookie: string; text: string }> => new Promise((ok, no) => {
    const r = request(url + path, { method: o.method, headers: o.headers, ca: o.ca, agent: false, ...(o.headers?.host ? { checkServerIdentity: () => undefined } : {}) }, (res) => { let text = ''; res.on('data', (d) => (text += d)).on('end', () => ok({ status: res.statusCode!, cookie: String(res.headers['set-cookie'] ?? ''), text })); });
    r.on('error', no).end(o.body);
  });
  await assert.rejects(call('/'), '처음에는 닫혀 있다');
  assert.equal((await hub('PUT', '/lan', { open: true })).networks.some((n: any) => n.url === url), true);
  const ca = await (await fetch(`http://127.0.0.1:${port}/ca.crt`)).text(), post = { method: 'POST', headers: { 'x-aoz': '1' }, ca };
  await assert.rejects(call('/'), /certificate/i);
  assert.equal((await call('/', { ca })).status, 200);
  assert.equal((await call('/api/state', { ca })).status, 401);
  assert.equal((await call('/api/state', { ca, headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await fetch(`${url.replace('https', 'http')}/api/state`)).status, 403, '암호화하지 않은 요청');
  const { code } = await hub('POST', '/lan/code');
  assert.equal((await call('/api/login', { ...post, body: '{"code":"0"}' })).status, 403);
  const login = await call('/api/login', { ...post, body: JSON.stringify({ code }) });
  assert.match(login.cookie, /^__Host-aoz=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.equal((await call('/api/login', { ...post, body: JSON.stringify({ code }) })).status, 403, '코드는 한 번만');
  const cookie = login.cookie.split(';')[0], mine = { ca, headers: { cookie } };
  assert.equal(JSON.parse((await call('/api/state', mine)).text).lan, true);
  const { id: pid } = await hub('POST', '/projects', { name: 'LAN 미디어' });
  const { id: mid } = await hub('POST', `/projects/${pid}/media?name=lan.svg`, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  const m = (await hub('GET', `/projects/${pid}/messages`)).find((m: any) => m.id === mid);
  const file = /<([^>]+)>/.exec(m.body)![1];
  assert.equal((await call(file, { ca, method: 'HEAD' })).status, 401);
  assert.equal((await call(file, { ...mine, method: 'HEAD' })).status, 200);
  assert.equal((await call('/api/lan/code', { ...post, headers: { ...post.headers, cookie } })).status, 403, '등록된 브라우저가 다른 브라우저를 들이지 못한다');
  const [b] = (await hub('GET', '/lan')).browsers;
  await hub('DELETE', `/browsers/${b.id}`);
  assert.equal((await call('/api/state', mine)).status, 401, '해제하면 바로 막힌다');

  const pair = await hub('POST', '/pair-code'), at = pair.hubs.find((h: any) => h.kind === 'lan').url;
  await assert.rejects(dev('POST', '/link', { url: at.replace(/.{22}$/, 'A'.repeat(22)), code: pair.code }), /인증서가 주소에 적힌 것과 다릅니다/);
  await dev('POST', '/link', { url: at, code: pair.code });
  await waitFor(async () => (await hub('GET', '/state')).devices.filter((d: any) => d.online).length === 2, 'LAN으로 연결');
  await hub('PUT', '/lan', { open: false });
  await waitFor(async () => (await dev('GET', '/state')).link.state !== 'online', '닫으면 연결도 끊긴다');
  await assert.rejects(call('/', { ca }));
});
