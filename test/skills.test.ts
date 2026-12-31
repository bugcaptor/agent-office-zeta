import { home, FakeDevice, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { WebSocket } from 'ws';
import { ADAPTERS } from '../src/cli/adapters.ts';
import { which } from '../src/cli/process.ts';
import { Device } from '../src/device/device.ts';
import { listPiSkills, verifyPiSkill } from '../src/device/skills.ts';
import { Control } from '../src/hub/control.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';

const root = (name: string) => { const path = join(realpathSync(home), name); mkdirSync(path, { recursive: true }); return path; };
const file = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const skill = (dir: string, name: string, description = 'Prepare a Zeta Pages document.', extra = '') =>
  file(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${extra}---\nSKILL-BODY-MUST-NOT-LEAVE-DISCOVERY\n`);
const aoz = (a: object) => `\n\x60\x60\x60aoz\n${JSON.stringify(a)}\n\x60\x60\x60`;

test('Pi static catalog follows conventional roots, trust, ignore rules and overrides, but never follows arbitrary paths', () => {
  const user = root('scan-home'), repo = root('scan-repo'), outside = root('scan-outside');
  const agent = join(user, '.pi', 'agent'), std = join(agent, 'skills'), agents = join(user, '.agents', 'skills'), project = join(repo, '.pi', 'skills');
  const env = { HOME: user };
  const pages = skill(agents, 'pages-zeta-publish', 'Publish planning documents to Zeta Pages. /Users/private/file sk-testsecret121 API_KEY=anothersecret <event> ```aoz```');
  skill(project, 'in-project');
  assert.deepEqual(listPiSkills('target', repo, '', 0, env).issues, ['project-not-trusted']);
  file(join(agent, 'trust.json'), JSON.stringify({ [repo]: true }));
  skill(join(repo, '.agents', 'skills', 'nested'), 'agent-project');
  file(join(agents, 'root.md'), '---\nname: not-agents-root\ndescription: no\n---\n');
  file(join(std, 'root.md'), '---\nname: standalone\ndescription: >-\n  A routing description.\n---\n');
  skill(std, 'ignored');
  file(join(std, '.gitignore'), 'ignored/\n');
  skill(std, 'explicit-only', 'Explicit only', 'disable-model-invocation: true\n');
  skill(std, 'off-by-config');
  skill(std, 'off-by-glob');
  skill(std, 'duplicate');
  skill(project, 'duplicate');
  skill(outside, 'out-of-scope');
  file(join(agent, 'settings.json'), JSON.stringify({ privateOption: 'PRIVATE-ACCOUNT-VALUE', skills: ['-skills/off-by-config', '!**/off-by-glob/**', outside], packages: [outside] }));
  file(join(project, 'bad', 'SKILL.md'), '---\nname: bad\ndescription: !evil payload\n---\n');
  if (process.platform !== 'win32') {
    symlinkSync(outside, join(std, 'link-out'), 'dir');
    linkSync(pages, join(std, 'aliased.md'));
    // A multi-linked file is not accepted under either name; restore the fixture's ordinary inode.
    assert.ok(!listPiSkills('target', repo, 'pages-zeta', 0, env).skills.some((s) => s.id));
    rmSync(join(std, 'aliased.md'));
  }
  const view = listPiSkills('target', repo, '', 0, env), data = JSON.stringify(view);
  assert.equal(view.status, 'partial');
  assert.deepEqual(view.skills.filter((s) => s.state === 'candidate').map((s) => s.name), ['agent-project', 'in-project', 'pages-zeta-publish', 'standalone']);
  assert.deepEqual(view.skills.filter((s) => s.state === 'disabled').map((s) => s.name), ['explicit-only', 'off-by-config', 'off-by-glob']);
  assert.equal(view.skills.filter((s) => s.state === 'ambiguous' && !s.id).length, 2);
  for (const no of [pages, user, 'SKILL-BODY', 'PRIVATE-ACCOUNT', 'anothersecret', 'testsecret', '/Users', '<event>', '```', 'out-of-scope'])
    assert.ok(!data.includes(String(no)), String(no));
  const id = listPiSkills('target', repo, 'pages-zeta-publish', 0, env).skills[0].id!;
  assert.equal(verifyPiSkill('target', repo, repo, id, env).path, pages);
  assert.throws(() => verifyPiSkill('different-target', repo, repo, id, env), /다시 조회/);
  appendFileSync(pages, 'changed after selection');
  assert.throws(() => verifyPiSkill('target', repo, repo, id, env), /다시 조회/);
  assert.equal(listPiSkills('target', repo, '', 0, { ...env, PI_CODING_AGENT_DIR: outside }).status, 'unverified');
  const custom = join(user, 'profile');
  skill(join(custom, 'skills'), 'profile-skill');
  assert.equal(listPiSkills('target', repo, 'profile', 0, { ...env, PI_CODING_AGENT_DIR: '~/profile' }).skills[0].name, 'profile-skill');
  file(join(std, 'oversized', 'SKILL.md'), 'x'.repeat(129 * 1024));
  const limited = listPiSkills('target', repo, '', 0, env);
  assert.equal(limited.status, 'unverified');
  assert.ok(limited.issues.includes('limit-reached') && limited.skills.every((s) => !s.id));
});

test('Pi catalog bounds the directory walk, candidate pages and query scope', () => {
  const user = root('bounded-home'), repo = root('bounded-repo'), std = join(user, '.pi', 'agent', 'skills');
  for (let n = 0; n < 20; n++) skill(std, `lookup-${n}`);
  const env = { HOME: user }, first = listPiSkills('a', repo, 'lookup', 0, env), next = listPiSkills('a', repo, 'lookup', first.next!, env);
  assert.equal(first.skills.length, 16);
  assert.equal(next.skills.length, 4);
  assert.equal(next.next, null);
  assert.equal(new Set([...first.skills, ...next.skills].map((s) => s.id)).size, 20);
  const crowded = join(std, 'crowded');
  mkdirSync(crowded);
  for (let n = 0; n < 1537; n++) writeFileSync(join(crowded, String(n)), '');
  const bounded = listPiSkills('a', repo, '', 0, env);
  assert.equal(bounded.status, 'unverified');
  assert.ok(bounded.issues.includes('limit-reached') && bounded.skills.every((s) => !s.id));
});

function fixture(t: TestContext, name: string) {
  const base = root(name), user = join(base, 'home'), repo = join(base, 'project'), bin = join(base, 'bin'), seen = join(base, 'calls.jsonl');
  for (const dir of [user, repo, bin]) mkdirSync(dir);
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.HOME = user;
  process.env.PATH = `${bin}${delimiter}${prev.PATH ?? ''}`;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => { for (const [key, value] of Object.entries(prev)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const global = skill(join(user, '.agents', 'skills'), 'pages-zeta-publish');
  const override = join(base, 'rpc-path');
  const worker = file(join(bin, 'worker.cjs'), `
    const fs = require('node:fs'), { createInterface } = require('node:readline');
    const { join } = require('node:path');
    const args = process.argv.slice(2), cwd = fs.realpathSync(process.cwd());
    const record = (value) => fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify(value)+'\\n');
    const send = (value) => console.log(JSON.stringify(value));
    record({ cwd, args });
    if (!args.includes('rpc')) process.exit(99);
    createInterface({ input: process.stdin }).on('line', (line) => {
      const m = JSON.parse(line);
      record(m);
      if (m.type === 'get_state') {
        send({ type: 'response', command: m.type, id: m.id, success: true, data: { model: { provider: 'fixture', id: 'default' } } });
      } else if (m.type === 'get_commands') {
        const override = ${JSON.stringify(override)};
        const path = fs.existsSync(override) ? fs.readFileSync(override, 'utf8') : ${JSON.stringify(global)};
        const selected = path === ':local:' ? join(cwd, '.pi', 'skills', 'local-fixture', 'SKILL.md') : path;
        send({ type: 'response', command: m.type, id: m.id, success: true, data: { commands: [{ name: path === ':local:' ? 'skill:local-fixture' : 'skill:pages-zeta-publish', source: 'skill', sourceInfo: { path: selected } }] } });
      } else if (m.type === 'prompt') {
        send({ type: 'response', command: m.type, id: m.id, success: true, data: { disposition: 'started' } });
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixture only; no external action.' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled' });
      }
    });
  `);
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  if (process.platform === 'win32') file(join(bin, 'pi.cmd'), `@"${process.execPath}" "%~dp0worker.cjs" %*\r\n`);
  else writeFileSync(join(bin, 'pi'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(worker)} "$@"\n`, { mode: 0o700 });
  const store = new Store(':memory:'), chat = new FakeDevice('dev_hub'), remote = new Device(true), devices = new Devices(store, chat as any), engine = new Engine(store, devices);
  t.after(async () => { engine.pause(); remote.stopAll(); await until(() => !remote.busy()); store.close(); });
  const ws = new EventEmitter() as EventEmitter & { send: (msg: string) => void };
  const rpc: any[] = [];
  ws.send = (msg) => {
    const m = JSON.parse(msg);
    if (m.t === 'replay') remote.replay(m.runId, m.seq);
    if (m.t !== 'call') return;
    rpc.push(m);
    void remote.call(m.method, m.params).then((value) => ws.emit('message', JSON.stringify({ t: 'result', n: m.n, value })), (e) => ws.emit('message', JSON.stringify({ t: 'result', n: m.n, error: e.message, status: e.status })));
  };
  remote.onEvent = (runId, seq, event) => ws.emit('message', JSON.stringify({ t: 'event', runId, seq, event }));
  const folder = remote.addFolder({ path: repo, name: 'remote repo', access: 'work' });
  const view = remote.info();
  devices.pair(devices.newCode().code, view);
  devices.attach(remote.id, ws as unknown as WebSocket);
  const info = (value: object = remote.info()) => ws.emit('message', JSON.stringify({ t: 'info', info: value }));
  info();
  remote.onChange = () => { info(); };
  const control = new Control({ store, device: chat as any, devices, engine, link: {} as any }, {} as any);
  const { id: pid } = control.createProject({ name: 'skill-fixture', backend: 'claude', work_backend: 'pi', folders: [{ label: 'remote', device_id: remote.id, folder_id: folder.id }] });
  const list = (args: object = {}) => control.run('skill list', { project: pid, folder: 'remote', ...args }) as Promise<any>;
  const read = () => (existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s)) : []);
  return { user, global, repo, seen, override, rpc, folder, store, engine, chat, control, remote, devices, pid, ws, info, list, read };
}

test('lookup → orchestrator delegation → exact native selection on a paired device, including resume and refusal paths', { timeout: 20_000 }, async (t) => {
  const f = fixture(t, 'pair');
  const p = () => f.store.project(f.pid)!;
  assert.equal((await f.list({ folder: undefined })).targets[0].device, f.remote.id);
  assert.equal((await f.list({ backend: 'claude' })).status, 'unsupported');
  const call = f.remote.call.bind(f.remote);
  f.remote.call = async (method, args) => method === 'skills.list' ? { status: 'not-installed' } : call(method, args);
  assert.equal((await f.list()).status, 'not-installed');
  f.remote.call = async (method, args) => method === 'skills.list' ? { status: 'partial', issues: ['/private/error'], skills: [
    { name: 'sensible', scope: 'user', state: 'candidate', description: 'API_KEY="secret-value" /private/path', path: '/private/path', body: 'DO NOT EXPOSE' },
    { name: '../../secret', scope: 'user', state: 'candidate' },
  ] } : call(method, args);
  const sanitized = JSON.stringify(await f.list());
  assert.match(sanitized, /sensible/);
  assert.doesNotMatch(sanitized, /private|secret-value|DO NOT EXPOSE|\.\.\//);
  f.remote.call = call;
  await assert.rejects(f.list({ folder: f.repo }), /라벨/);
  await assert.rejects(f.control.run('skill list', { project: 'other' }, { kind: 'project', project: p(), chain: { depth: 0, hops: 0, person: true } }), /자기 프로젝트/);
  await assert.rejects(f.remote.call('skills.list', { folderId: 'nope', path: f.repo, backend: 'pi' }), /등록되지/);
  assert.equal(f.read().length, 0, 'no CLI was started to discover skills');
  const choice = (await f.list()).skills[0];
  assert.equal(choice.name, 'pages-zeta-publish');
  assert.equal(f.read().length, 0);
  const start = { folder: 'remote', device: f.remote.id, backend: 'pi', skill: choice.id, instructions: 'Use the sample fixture; no publishing or external actions.' };
  const opt = { access: 'work' as const, systemFile: '/fake/system-file', newSession: 'session' };
  const chatArgs = ADAPTERS.pi.launch({ backend: 'pi', mode: 'chat', prompt: '', runId: 'chat' }, opt).args;
  for (const flag of ['--no-tools', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-mcp']) assert.ok(chatArgs.includes(flag));
  assert.throws(() => f.engine.startTask(f.pid, { ...start, device: 'wrong' }), /기기 id/);
  assert.throws(() => f.engine.startTask(f.pid, start, 1, false), /사용자가 요청/);
  f.store.update('projects', { id: f.pid }, { work_backend: 'claude' });
  assert.throws(() => f.engine.startTask(f.pid, start), /confirmed/);
  f.store.update('projects', { id: f.pid }, { work_backend: 'pi' });

  f.engine.say(f.pid, 'Fixture task, no external action.');
  assert.match(f.chat.last.system!, /skill list/);
  f.chat.answer('Ready');
  const seen = f.store.session(f.pid)!.seen;
  f.store.update('sessions', { project_id: f.pid }, { seen: { ...seen, settings: 'pre-feature settings' } });
  f.engine.say(f.pid, 'Use the locally installed sample skill');
  assert.ok(f.chat.last.session && f.chat.last.prompt.includes('skill list'), 'old native session receives the new guide through settings delta');
  f.chat.answer(aoz({ do: 'aoz', run: 'skill list', args: { folder: 'remote' } }));
  await until(() => f.chat.last.prompt.includes(choice.id), 'lookup result in resumed chat');
  assert.ok(!f.chat.last.prompt.includes(f.global));
  f.chat.answer(aoz({ do: 'task.start', ...start }));
  await until(() => f.store.task(1)?.status === 'done', 'worker finished');
  assert.equal(f.store.taskSkill(1), choice.id);
  const first = f.read();
  assert.deepEqual(first.map((m) => m.type), [undefined, 'get_commands', 'prompt']);
  assert.ok(first[0].args.includes('rpc') && first[0].args.includes('--offline') && !first[0].args.includes('--no-extensions') && !first[0].args.includes('--no-skills'));
  assert.equal(first[0].cwd, f.repo);
  assert.match(first[2].message, /^\/skill:pages-zeta-publish /);
  assert.match(first[2].message, /no publishing or external actions/);
  assert.ok(!first[2].message.includes(f.global));
  assert.equal(f.rpc.find((m) => m.method === 'run.start')!.params.skill, choice.id);
  assert.throws(() => f.engine.sendTask(f.store.task(1)!, 'colleague followup', 1, false), /사용자에게 확인/);
  f.engine.sendTask(f.store.task(1)!, 'User followup only');
  await until(() => f.store.task(1)?.status === 'done', 'resumed worker');
  const second = f.read().slice(3);
  assert.deepEqual(second.map((m) => m.type), [undefined, 'get_commands', 'prompt']);
  assert.deepEqual(second[0].args, first[0].args, 'same native session id');
  assert.match(second[2].message, /User followup only/);

  // Native registry may differ due to user packages, extensions, or a different Pi build.
  file(f.override, join(f.repo, 'not-this-skill', 'SKILL.md'));
  f.engine.sendTask(f.store.task(1)!, 'Never pass this to the wrong skill');
  await until(() => f.store.task(1)?.status === 'failed', 'native mismatch');
  assert.deepEqual(f.read().slice(6).map((m) => m.type), [undefined, 'get_commands']);
  assert.match(f.store.task(1)!.result!, /확인하지 못했습니다/);
  appendFileSync(f.global, 'edited');
  f.engine.sendTask(f.store.task(1)!, 'Do not start if the selected file changed');
  await until(() => f.store.task(1)?.status === 'failed', 'changed skill');
  assert.equal(f.read().length, 8, 'no new CLI started when selection became stale');
  f.remote.updateFolder({ id: f.folder.id, access: 'read' });
  assert.equal((await f.list()).status, 'permission-required');
  assert.throws(() => f.engine.startTask(f.pid, start), /work 또는 full/);
  f.remote.updateFolder({ id: f.folder.id, access: 'work' });
  f.info({ ...f.remote.info(), skillCatalog: undefined });
  assert.equal((await f.list()).status, 'unverified');
  await assert.rejects(f.devices.call(f.remote.id, 'run.start', { ...start, mode: 'work', folderId: f.folder.id, runId: 'legacy-test' }), /업데이트/);
  assert.throws(() => f.engine.startTask(f.pid, start), /스킬 지원/);
  f.info();
  rmSync(f.override);
  const fresh = (await f.list()).skills[0].id;
  const modelTask = f.engine.startTask(f.pid, { ...start, skill: fresh, model: 'other-provider/expected', confirmed: true });
  await until(() => f.store.task(modelTask)?.status === 'failed', 'silent model fallback refused');
  assert.deepEqual(f.read().slice(8).map((m) => m.type), [undefined, 'get_state']);
  f.ws.emit('close');
  assert.equal((await f.list()).status, 'offline');
  assert.throws(() => f.engine.startTask(f.pid, start), /연결되어 있지/);
});

test('skill binding survives queueing, rejects backend substitution and rechecks the actual worktree', { timeout: 20_000 }, async (t) => {
  const f = fixture(t, 'checkout');
  const gitBin = which('git');
  assert.ok(gitBin);
  const git = (...args: string[]) => execFileSync(gitBin, args, { cwd: f.repo, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(f.user, 'none'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  } });
  file(join(f.user, '.pi', 'agent', 'settings.json'), '{"defaultProjectTrust":"always"}');
  const local = join(f.repo, '.pi', 'skills');
  skill(local, 'local-fixture');
  git('init', '--quiet', '--initial-branch=main', '--template=');
  git('add', '.'); git('commit', '-qm', 'Fixture base');
  f.engine.setWorktreePolicy(f.pid, { enabled: true });
  const candidate = (await f.list({ query: 'local-fixture' })).skills[0];
  const start = { folder: 'remote', device: f.remote.id, backend: 'pi', skill: candidate.id, instructions: 'Fixture only', worktree: true, paths: ['change.txt'] };
  file(f.override, ':local:');
  const tid = f.engine.startTask(f.pid, start);
  await assert.rejects(f.engine.changeTaskExecution(tid, { backend: 'codex', confirmed: true }), /다른 CLI\/API로 바꿀 수 없습니다/);
  await assert.rejects(f.engine.approveSwitch(f.store.task(tid)!, { to: 'openrouter' }), /다른 CLI\/API로 바꿀 수 없습니다/);
  await until(() => !['queued', 'running'].includes(f.store.task(tid)!.status), 'worktree worker finished with no commit');
  assert.equal(f.store.task(tid)?.status, 'failed', JSON.stringify(f.engine.worktrees.view(tid)));
  assert.match(f.engine.worktrees.view(tid)!.reason!, /no committed changes/);
  const first = f.read();
  assert.equal(first[0].cwd.startsWith(join(f.repo, '.worktrees')), true);
  assert.match(first[2].message, /^\/skill:local-fixture /);
  // A skill present only in the registered checkout must not be copied into or run in a worktree.
  appendFileSync(join(f.repo, '.git', 'info', 'exclude'), '\n/.pi/skills/untracked-fixture/\n');
  skill(local, 'untracked-fixture');
  const untracked = (await f.list({ query: 'untracked-fixture' })).skills[0];
  const tid2 = f.engine.startTask(f.pid, { ...start, skill: untracked.id });
  await until(() => f.store.task(tid2)?.status === 'failed', 'untracked selection safely rejected');
  assert.equal(f.read().length, 3);
  assert.match(f.store.task(tid2)!.result!, /다시 조회/);

  f.engine.pause();
  const tid3 = f.engine.startTask(f.pid, { ...start, worktree: false, paths: undefined });
  f.control.setFolders(f.pid, []);
  f.engine.start();
  await until(() => f.store.task(tid3)?.status === 'blocked', 'unlinked queued task rejected');
  assert.equal(f.read().length, 3);
});