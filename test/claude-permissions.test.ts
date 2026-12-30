import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { home } from './helpers.ts';
import { ADAPTERS } from '../src/cli/adapters.ts';
import type { Access, RunSpec } from '../src/cli/types.ts';
import { Device } from '../src/device/device.ts';
import { Control } from '../src/hub/control.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';

const spec: RunSpec = { runId: 'r', backend: 'claude', mode: 'work', folderId: 'f', prompt: 'test' };
const option = (args: string[], flag: string): string | undefined => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

test('Claude 작업 권한: 첫 실행과 재개에서 동일한 매핑을 하고 알 수 없는 값은 읽기로 제한한다', () => {
  for (const session of [undefined, 'previous']) {
    for (const [access, want] of [['full', 'bypassPermissions'], ['work', 'auto'], ['read', 'dontAsk'], ['unknown', 'dontAsk']] as const) {
      const { args, permissionMode } = ADAPTERS.claude.launch({ ...spec, session }, { access: access as Access, systemFile: null, newSession: 'new' });
      assert.equal(option(args, session ? '--resume' : '--session-id'), session ?? 'new');
      assert.equal(permissionMode, want);
      assert.equal(option(args, '--permission-mode'), want);
      assert.equal(option(args, '--permission-prompts'), 'none');
      assert.equal(args.includes('--allow-dangerously-skip-permissions'), access === 'full');
      if (want === 'dontAsk') {
        assert.equal(option(args, '--tools'), 'Read,Grep,Glob');
        assert.equal(option(args, '--allowedTools'), 'Read,Grep,Glob');
        assert.equal(option(args, '--setting-sources'), '');
        for (const flag of ['--safe-mode', '--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome']) assert.ok(args.includes(flag), flag);
        assert.equal(option(args, '--settings'), undefined, 'do not replace managed hook policy');
      } else {
        assert.equal(option(args, '--setting-sources'), 'user,project,local');
        assert.equal(option(args, '--allowedTools'), undefined, 'AOZ does not add a blanket command rule');
      }
    }
  }
});

test('Claude 거부와 복구: 같은 입력의 이후 성공만 거부를 해소한다', () => {
  const input = { file_path: 'x', content: 'one' };
  const tools = (id: string, input: object) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Write', input }] } });
  const result = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });
  const denials = { type: 'result', subtype: 'success', result: '완료했다고 주장', permission_denials: [{ tool_name: 'Write', tool_use_id: 'refused', tool_input: input }] };
  const refused = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'refused', is_error: true }] },
    tool_result_meta: [{ id: 'refused', non_execution_kind: 'permission-rule', permission_decision: { decision: 'reject', source: 'config', reason_type: 'asyncAgent' }, denial_words: { advice: 'private file and command' } }] };
  const detail = { tool: 'Write', category: 'permission-rule', source: 'config', reason: 'asyncAgent' };
  for (const [retry, expected] of [[{ content: 'one', file_path: 'x' }, undefined], [{ ...input, content: 'different' }, [detail]]] as const) {
    const p = ADAPTERS.claude.parser(spec, 'new', 'work');
    for (const line of [tools('earlier', input), result('earlier'), tools('refused', input), refused, tools('retry', retry), result('retry'), denials]) p.line(line);
    assert.deepEqual(p.result().permissionDenials, expected);
  }
});

test('Claude 도구 차단: permission_denials가 비어 있어도 명시적으로 비활성화된 도구만 거부로 본다', () => {
  for (const disabled of [true, false]) {
    const p = ADAPTERS.claude.parser(spec, 'new', 'full');
    p.line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: "node -p '2+3'" } }] } });
    p.line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true,
      content: `<tool_use_error>Error: No such tool available: Bash.${disabled ? ' Bash is disabled for this session, in subagents as well as here.' : ''}</tool_use_error>` }] },
      tool_result_meta: [{ id: 'b', call_ended: 'target_unavailable' }] });
    p.line({ type: 'result', subtype: 'success', result: '처리했습니다', permission_denials: [] });
    assert.deepEqual(p.result().permissionDenials, disabled ? [{ tool: 'Bash', category: 'tool_disabled' }] : undefined);
  }
});

/** 실제 기기→spawn→stream-json→허브 경로. CLI만 대역이라 로그인/네트워크가 필요 없다. */
function fakeClaude(bin: string): void {
  const cli = join(bin, 'fake-claude.mjs');
  writeFileSync(cli, `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2), opt = k => args.includes(k) ? args[args.indexOf(k) + 1] : undefined;
    const prompt = readFileSync(0, 'utf8'), session = opt('--resume') ?? opt('--session-id');
    let mode = opt('--permission-mode');
    assert.ok(session);
    if (mode === 'bypassPermissions') assert.ok(args.includes('--allow-dangerously-skip-permissions'));
    if (mode === 'dontAsk') {
      assert.equal(opt('--tools'), 'Read,Grep,Glob');
      assert.equal(opt('--setting-sources'), '');
      for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(args.includes(flag));
      assert.equal(opt('--settings'), undefined);
    }
    if (prompt.includes('POLICY_DOWNGRADE')) mode = 'manual';
    const emit = o => console.log(JSON.stringify(o));
    emit({ type: 'system', subtype: 'init', session_id: session, permissionMode: mode, claude_code_version: '2.1.358', cwd: process.cwd() });
    if (prompt.includes('LOST_SESSION') && opt('--resume')) {
      emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: ' + session] });
    } else {
      const permission_denials = [], tag = opt('--resume') ? 'resume' : 'new';
      const rules = opt('--setting-sources') === 'user,project,local'
        ? ['.claude/settings.json', '.claude/settings.local.json'].filter(existsSync).flatMap(p => JSON.parse(readFileSync(p, 'utf8')).permissions?.allow ?? []) : [];
      const tool = (id, name, input, use) => {
        emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
        const disabled = name === 'Bash' && prompt.includes('POLICY_DISABLED');
        const allowed = name === 'Read' || (!disabled && !prompt.includes('POLICY_DENIAL')
          && (mode === 'bypassPermissions' || (mode === 'auto' && (name === 'Write' || rules.includes('Bash(' + input.command + ')')))));
        if (allowed) use();
        else if (!disabled && mode !== 'dontAsk') permission_denials.push({ tool_name: name, tool_use_id: id, tool_input: input });
        // 전체 도구 거부나 read에서 목록에 없는 도구는 permission_denials에 들어가지 않는다.
        emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !allowed,
          ...(disabled ? { content: '<tool_use_error>Error: No such tool available: Bash. Bash is disabled for this session, in subagents as well as here.</tool_use_error>' } : {}) }] },
          tool_result_meta: disabled ? [{ id, call_ended: 'target_unavailable' }] : !allowed && mode !== 'dontAsk'
            ? [{ id, non_execution_kind: 'permission-rule', permission_decision: { decision: 'reject', source: 'config', reason_type: 'asyncAgent' } }] : [] });
      };
      tool('r', 'Read', {file_path: 'base.txt'}, () => assert.equal(readFileSync('base.txt', 'utf8'), 'readable'));
      tool('w', 'Write', {file_path: tag + '-write.txt', content: 'written'}, () => writeFileSync(tag + '-write.txt', 'written'));
      tool('b', 'Bash', {command: 'node writes ' + tag + '-node.txt'}, () => {
        const child = spawnSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', tag + '-node.txt']);
        assert.equal(child.status, 0);
      });
      emit({ type: 'result', subtype: 'success', is_error: false, result: '처리했습니다', permission_denials });
    }
  `);
  if (process.platform === 'win32') writeFileSync(join(bin, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`);
  else {
    const quote = (p: string): string => `'${p.replaceAll("'", "'\\''")}'`;
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, { mode: 0o700 });
  }
}

test('Claude task start/send: full은 Write와 node를 실행하고, read 및 권한 하향 재개는 둘 다 거부한다', async (t) => {
  const bin = join(home, 'fake bin');
  mkdirSync(bin); fakeClaude(bin);
  const oldPath = process.env.PATH;
  process.env.PATH = [bin, oldPath].filter(Boolean).join(delimiter);
  const store = new Store(':memory:');
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; store.close(); });
  const device = new Device(), devices = new Devices(store, device), engine = new Engine(store, devices);
  const control = new Control({ store, device, devices, engine, link: {} as any }, { urls: () => [], access: async () => ({}), lan: () => ({}), setTailnet: async () => ({}) });
  const workDir = (name: string) => { const dir = join(home, name); mkdirSync(dir); writeFileSync(join(dir, 'base.txt'), 'readable'); return dir; };
  const full = device.addFolder({ path: workDir('full-project'), name: 'full', access: 'full' });
  const read = device.addFolder({ path: workDir('read-project'), name: 'read', access: 'read' });
  const restricted = device.addFolder({ path: workDir('work-project'), name: 'work' });
  const { id: project } = control.createProject({ name: '격리 시험', backend: 'claude', archived: true,
    folders: [full, read, restricted].map(f => ({ device_id: device.id, folder_id: f.id, label: f.name })) });
  const run = async (cmd: string, args: object) => await control.run(cmd, { ...args, wait: true, timeout: 10 }) as any;
  const start = (folder: string, instructions = '확인') => run('task start', { project, folder, instructions });
  const send = (task: number, text = '이어서') => run('task send', { task, text });
  const show = (task: number) => run('task show', { task });
  const status = (r: any, a: Access, mode: string, expected: string, actual = mode) => {
    assert.deepEqual([r.status, r.done, r.ok, r.folderAccess, r.requestedPermissionMode, r.permissionMode], [expected, true, expected === 'done', a, mode, actual], JSON.stringify(r));
  };

  const a = await start('full'), aSession = store.task(a.id)!.native_id;
  status(a, 'full', 'bypassPermissions', 'done');
  assert.deepEqual(a.claudeLaunch, { executable: join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude'),
    launcher: process.platform === 'win32' ? 'cmd' : 'direct', launchCwd: full.path, cliVersion: '2.1.358', cliCwd: full.path });
  const a2 = await send(a.id);
  assert.equal(store.task(a.id)!.native_id, aSession);
  status(a2, 'full', 'bypassPermissions', 'done');
  for (const phase of ['new', 'resume']) {
    assert.equal(readFileSync(join(full.path, `${phase}-write.txt`), 'utf8'), 'written');
    assert.equal(readFileSync(join(full.path, `${phase}-node.txt`), 'utf8'), 'ran');
  }

  const b = await start('read'), bSession = store.task(b.id)!.native_id;
  status(b, 'read', 'dontAsk', 'blocked');
  status(await send(b.id), 'read', 'dontAsk', 'blocked');
  assert.equal(store.task(b.id)!.native_id, bSession);
  assert.deepEqual((await show(b.id)).permissionDenials, ['Write', 'Bash']);
  for (const phase of ['new', 'resume']) for (const kind of ['write', 'node']) assert.ok(!existsSync(join(read.path, `${phase}-${kind}.txt`)));

  device.updateFolder({ id: full.id, access: 'read' });
  status(await run('message send', { to: `task ${a.id}`, text: '권한 하향 후 재개' }), 'read', 'dontAsk', 'blocked');
  assert.equal(store.task(a.id)!.native_id, aSession);
  status(await send(a.id, 'LOST_SESSION'), 'read', 'dontAsk', 'blocked');
  assert.notEqual(store.task(a.id)!.native_id, aSession, '끊긴 세션을 새로 열 때도 read 적용');

  const c = await start('work');
  status(c, 'work', 'auto', 'blocked');
  assert.deepEqual(c.permissionDenials, ['Bash']);
  assert.match(c.error, /권한 거부/);
  assert.equal(readFileSync(join(restricted.path, 'new-write.txt'), 'utf8'), 'written');
  assert.ok(!existsSync(join(restricted.path, 'new-node.txt')));
  assert.equal(store.one<{ status: string }>('SELECT status FROM runs WHERE task_id=?', c.id)?.status, 'failed');
  mkdirSync(join(restricted.path, '.claude'));
  writeFileSync(join(restricted.path, '.claude/settings.json'), JSON.stringify({ permissions: { allow: ['Bash(node writes new-node.txt)'] } }));
  writeFileSync(join(restricted.path, '.claude/settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(node writes resume-node.txt)'] } }));
  const allowed = await start('work');
  status(allowed, 'work', 'auto', 'done');
  status(await send(allowed.id), 'work', 'auto', 'done');
  for (const phase of ['new', 'resume']) assert.equal(readFileSync(join(restricted.path, `${phase}-node.txt`), 'utf8'), 'ran');

  device.updateFolder({ id: full.id, access: 'full' });
  const d = await start('full', 'POLICY_DOWNGRADE');
  status(d, 'full', 'bypassPermissions', 'blocked', 'manual');
  const details = ['Write', 'Bash'].map(tool => ({ tool, category: 'permission-rule', source: 'config', reason: 'asyncAgent' }));
  assert.deepEqual(d.permissionDenialDetails, details);
  const e = await start('full', 'POLICY_DENIAL');
  const e2 = await send(e.id, 'POLICY_DENIAL');
  for (const r of [e, e2]) {
    status(r, 'full', 'bypassPermissions', 'blocked');
    assert.deepEqual(r.permissionDenials, ['Write', 'Bash']);
    assert.deepEqual(r.permissionDenialDetails, details);
  }
  const disabled = await start('full', 'POLICY_DISABLED');
  status(disabled, 'full', 'bypassPermissions', 'blocked');
  assert.deepEqual(disabled.permissionDenialDetails, [{ tool: 'Bash', category: 'tool_disabled' }]);
});

test('기기의 미확인 access: 요청은 거절하고 저장된 미확인 값은 read로만 해석한다', () => {
  const dir = join(home, 'unknown-project');
  mkdirSync(dir);
  const file = join(home, 'device.json');
  writeFileSync(file, JSON.stringify({ id: 'dev_test', folders: [{ id: 'f', name: 'legacy', path: realpathSync(dir), access: 'unknown' }] }));
  const device = new Device();
  assert.equal(device.info().folders[0].access, 'read');
  assert.throws(() => device.updateFolder({ id: 'f', access: 'unknown' as Access }), /read, work, full/);
  assert.throws(() => device.addFolder({ path: dir, access: ['full'] as unknown as Access }), /read, work, full/);
  assert.equal(device.info().folders[0].access, 'read');
});
