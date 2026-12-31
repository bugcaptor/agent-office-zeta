import { home, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WebSocket } from 'ws';
import { useReadOnlyTool } from '../src/api/tools.ts';
import { ADAPTERS } from '../src/cli/adapters.ts';
import type { RunEvent, RunSpec } from '../src/cli/types.ts';
import { Device, type DeviceInfo } from '../src/device/device.ts';
import { Devices } from '../src/hub/devices.ts';
import { Store } from '../src/hub/store.ts';

const spec = (folderId: string): RunSpec => ({ runId: 'reader', mode: 'work', folderId, backend: 'openrouter', model: 'fixture/reader', prompt: 'read live files', readOnly: true });

test('only the explicit read-only RPC runs strict tools, in parallel with a full-access original writer', async (t) => {
  const repo = join(home, 'working'), file = join(repo, 'current.txt');
  mkdirSync(repo);
  writeFileSync(file, 'current version');
  const savedKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'mock-test-key';
  t.after(() => { if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = savedKey; });
  const device = new Device(), folder = device.addFolder({ path: repo, access: 'full' }), args = spec(folder.id);
  const ends = new Map<string, Extract<RunEvent, { t: 'end' }>>();
  let session: string | undefined, originalRunning = false;
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  t.after(() => { release(); device.stopAll(); });
  device.onEvent = (id, _seq, e) => {
    if (id === 'reader' && e.t === 'session') session = e.id;
    if (e.t === 'end') ends.set(id, e);
  };
  const sse = (delta: object, finish_reason = 'stop') => new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n`);
  const calls = [
    ['read_file', { path: 'current.txt' }], ['write_file', { path: 'written.txt', content: 'bad' }],
    ['edit_file', { path: 'current.txt', old_text: 'current', new_text: 'bad' }],
    ['run_command', { command: 'echo bad > current.txt' }], ['bash', { command: 'echo bad > current.txt' }],
    ['mcp__read_and_write', {}], ['skill', { name: 'dangerous' }],
  ] as const;
  let readerRequests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const body = JSON.parse(init?.body as string);
    if (body.messages.at(-1).content === 'writer-gate') {
      assert.ok(body.tools.some((t: any) => t.function.name === 'run_command'));
      originalRunning = true;
      await gate;
      return sse({ content: 'writer released' });
    }
    assert.deepEqual(body.tools.map((t: any) => t.function.name), ['read_file', 'list_dir', 'search']);
    assert.equal(body.provider.allow_fallbacks, false);
    readerRequests++;
    if (readerRequests === 1) return sse({ tool_calls: calls.map(([name, args], index) => ({ index, id: `call-${index}`, function: { name, arguments: JSON.stringify(args) } })) }, 'tool_calls');
    if (readerRequests === 2) {
      const results = body.messages.slice(-calls.length);
      assert.match(results[0].content, /current version/);
      for (const denied of results.slice(1)) assert.match(denied.content, /읽기 전용 실행에서 허용하지 않는 도구/);
    } else {
      assert.equal(body.messages.at(-2).content, 'read safely');
      assert.equal(body.messages.at(-1).content, 'resume in same mode');
    }
    return sse({ content: 'read safely' });
  });
  assert.equal(device.info().readOnlyTasks, 1);
  await assert.rejects(device.call('run.start', args), /run.startReadOnly/);
  await assert.rejects(device.call('run.startReadOnly', { ...args, readOnly: false }), /readOnly:true/);
  await assert.rejects(device.call('run.startReadOnly', { ...args, skill: 'synthetic-skill' }), /스킬/);
  for (const adapter of Object.values(ADAPTERS)) {
    const incompatible = { ...args, backend: adapter.id };
    await assert.rejects(device.call('run.startReadOnly', incompatible), /백엔드/);
    assert.throws(() => adapter.launch(incompatible, { access: 'full', newSession: 'new', systemFile: null }), /백엔드/);
  }
  await device.call('run.start', { ...args, runId: 'writer', prompt: 'writer-gate', readOnly: false });
  await until(() => originalRunning, 'full-access writer has its lease');
  await device.call('run.startReadOnly', args);
  await until(() => ends.has('reader'), 'reader to finish with the writer still running');
  assert.equal(ends.get('reader')?.ok, true, ends.get('reader')?.error);
  assert.equal(ends.has('writer'), false);
  assert.equal(readFileSync(file, 'utf8'), 'current version');
  assert.equal(existsSync(join(repo, 'written.txt')), false);
  assert.ok(session);
  await device.call('run.startReadOnly', { ...args, runId: 'reader-resumed', session, prompt: 'resume in same mode' });
  await until(() => ends.has('reader-resumed'), 'reader resumes with no shell tools');
  assert.equal(ends.get('reader-resumed')?.ok, true, ends.get('reader-resumed')?.error);
  assert.equal(readerRequests, 3);
  assert.equal(device.info().folders.find((f) => f.id === folder.id)?.access, 'full');
  release();
  await until(() => ends.has('writer'), 'writer to finish');
});

test('read-only file tools reject paths outside the folder and redirected directories', () => {
  const folder = join(home, 'tool-root'), external = join(home, 'tool-outside');
  mkdirSync(folder); mkdirSync(external);
  writeFileSync(join(external, 'outside.txt'), 'not part of folder');
  symlinkSync(external, join(folder, 'redirect'), 'junction');
  const tool = (path: string) => useReadOnlyTool('read_file', { path }, folder, new AbortController().signal);
  for (const path of ['../tool-outside/outside.txt', 'redirect/outside.txt', join(external, 'outside.txt'), 'NUL', 'file.txt:other']) assert.throws(() => tool(path), path);
});

test('paired device capability is checked at RPC send time; never retries an old or downgraded daemon with run.start', async (t) => {
  const local = new Device(), store = new Store(':memory:'), devices = new Devices(store, local);
  t.after(() => store.close());
  const sent: any[] = [], ws = Object.assign(new EventEmitter(), { send: (s: string) => sent.push(JSON.parse(s)) });
  const old: DeviceInfo = { ...local.info(), id: 'old', readOnlyTasks: undefined };
  devices.pair(devices.newCode().code, old);
  devices.attach(old.id, ws as unknown as WebSocket);
  const info = (info: DeviceInfo) => ws.emit('message', JSON.stringify({ t: 'info', info }));
  info(old);
  await assert.rejects(devices.call(old.id, 'run.startReadOnly', spec('folder')), /업데이트/);
  assert.equal(sent.length, 0);
  info({ ...old, readOnlyTasks: 1 });
  const pending = devices.call(old.id, 'run.startReadOnly', spec('folder'));
  const [sentRun] = sent;
  assert.equal(sentRun.method, 'run.startReadOnly');
  assert.equal(sentRun.params.readOnly, true);
  ws.emit('message', JSON.stringify({ t: 'result', n: sentRun.n, value: null }));
  await pending;
  info(old);
  await assert.rejects(devices.call(old.id, 'run.startReadOnly', spec('folder')), /업데이트/);
  await assert.rejects(devices.call(old.id, 'run.start', spec('folder')), /업데이트/);
  assert.equal(sent.length, 1);
});
