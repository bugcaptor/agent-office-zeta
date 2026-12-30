import './helpers.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { listImageModels, runImageApi } from '../src/api/openrouter.ts';
import type { RunEvent } from '../src/cli/types.ts';
import { Device } from '../src/device/device.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { composePortraitPrompt } from '../web/prompt.js';
import { FakeDevice, home, until } from './helpers.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/AV0AAAAASUVORK5CYII=';
const PNG2 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('사진 시안 API는 명시적으로 고른 기기만 실행하고 새 캐릭터는 선택해 저장할 때 생성한다', async (t) => {
  const store = new Store(':memory:'), dev = new FakeDevice();
  dev.info = () => ({ id: dev.id, name: 'Mock device', backends: [{ id: 'codex', ready: true, image: true }, { id: 'agy', ready: true }], folders: [] });
  const devices = new Devices(store, dev as any), engine = new Engine(store, devices);
  const hub = new HttpHub({ store, devices, engine, device: dev as any, link: { status: () => ({ state: 'off' }) } as any }, 0);
  t.after(() => hub.close()); await hub.listen(true);
  const origin = `http://127.0.0.1:${(hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port}`;
  const req = (method: string, path: string, body?: object, headers?: Record<string, string>) => fetch(`${origin}/api${path}`, { method, headers: { 'x-aoz': '1', ...headers }, body: body && JSON.stringify(body) });
  const ok = async (r: Promise<Response>) => { const got = await r; assert.equal(got.ok, true, `${got.status} ${got.url}`); return got.json() as Promise<any>; };
  const photo = async (p: string) => Buffer.from(await (await req('GET', p)).arrayBuffer()).toString('base64');
  const scope = randomUUID(), other = randomUUID(), previews = `/character-previews/${scope}/drafts`;
  const form = { name: '초안', role: '테스터', look: '모자', portrait_extra: '  정확히 이 내용\n' };
  const prompt = composePortraitPrompt(form), body = { backend: 'codex', device_id: dev.id, prompt };
  assert.equal((await req('POST', previews, { backend: 'codex', prompt })).status, 400);
  assert.equal((await req('POST', previews, { ...body, backend: 'agy' })).status, 409);
  assert.equal((await req('POST', previews, body, { 'x-aoz-run': 'run_test' })).status, 403);
  assert.equal(dev.specs.length, 0);
  const { id: first } = await ok(req('POST', previews, body));
  assert.equal(dev.last.prompt, prompt);
  assert.equal(dev.last.backend, 'codex');
  assert.equal(dev.last.folderId, undefined);
  assert.equal(store.all('SELECT * FROM characters').length, 0);
  assert.equal((await req('POST', previews, body)).status, 409);
  dev.send(first, { t: 'image', data: PNG });
  assert.equal((await req('GET', `${previews}/${first}`)).status, 404);
  dev.end(first, '');
  assert.equal(await photo(`${previews}/${first}`), PNG);
  assert.equal((await req('GET', `/character-previews/${other}/drafts/${first}`)).status, 404);
  assert.equal((await req('POST', '/characters', { ...form, draft: { scope: other, id: first } })).status, 404);
  assert.equal(store.all('SELECT * FROM characters').length, 0);

  const { id: cid } = await ok(req('POST', '/characters', { ...form, draft: { scope, id: first } }));
  const path = `/characters/${cid}`, avatar = `${path}/avatar`;
  assert.equal(await photo(avatar), PNG);
  assert.equal((await req('GET', `${previews}/${first}`)).status, 404);
  const { id: bad } = await ok(req('POST', `${path}/drafts`, body));
  dev.send(bad, { t: 'image', data: 'invalid' }); dev.end(bad, '');
  assert.match((await ok(req('GET', path))).drafts[0].error, /이미지/);
  assert.equal((await req('POST', `${path}/drafts/${bad}/apply`)).status, 404);
  assert.equal(await photo(avatar), PNG);
  const { id: good } = await ok(req('POST', `${path}/drafts`, body));
  dev.send(good, { t: 'image', data: PNG2 }); dev.end(good, '');
  assert.equal(await photo(avatar), PNG);
  assert.equal((await req('POST', `${path}/drafts/${good}/apply`)).ok, true);
  assert.equal(await photo(avatar), PNG2);
  const { id: drop } = await ok(req('POST', `${path}/drafts`, body));
  assert.equal((await req('DELETE', `${path}/drafts/${drop}`)).ok, true);
  dev.send(drop, { t: 'image', data: PNG }); dev.end(drop, '');
  assert.deepEqual(dev.stopped, [drop]);
  assert.equal((await req('GET', `${path}/drafts/${drop}`)).status, 404);
  assert.equal(await photo(avatar), PNG2);

  assert.equal((await req('POST', '/control', { op: 'character draw', params: { character: cid } })).status, 400);
  assert.equal((await req('POST', '/control', { op: 'character draw', params: { character: cid, backend: 'codex', model: 'not-for-cli' } })).status, 400);
  const { draft: fromCli } = await ok(req('POST', '/control', { op: 'character draw', params: { character: cid, backend: 'codex' } }));
  const detail = await ok(req('GET', path));
  assert.equal(dev.last.prompt, composePortraitPrompt({ ...detail.character, profile: detail.profile, portrait_extra: detail.portrait_extra }));
  dev.end(fromCli, '', 'test failure');
  await ok(req('POST', '/control', { op: 'character draw', params: { character: cid, backend: 'codex', prompt } }));
  assert.equal(dev.last.prompt, prompt);
});

test('installed CLI is not enough: image capability detection and isolated Codex output, without a real CLI call', async (t) => {
  const bin = join(home, 'image-cli'); mkdirSync(bin);
  const script = join(bin, 'mock.cjs');
  writeFileSync(script, `const fs = require('node:fs'); const [cli, ...args] = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9'); process.exit(); }
if (args[0] === 'features') { console.log('image_generation stable true'); process.exit(); }
if (cli !== 'codex' || args.slice(0, 3).join(' ') !== '-a never exec' || !args.includes('workspace-write') || !args.includes('--ephemeral') || args.includes('--ignore-rules')) process.exit(21);
let prompt = ''; process.stdin.setEncoding('utf8').on('data', (s) => prompt += s).on('end', () => {
if (!process.cwd().includes('portrait-') || !prompt.startsWith('<system>\\n') || !prompt.includes('out.png') || prompt.split('</system>\\n\\n').at(-1) !== '그림  ') process.exit(22);
fs.writeFileSync('out.png', Buffer.from('${PNG}', 'base64')); console.log(JSON.stringify({ type: 'turn.completed' })); });`);
  for (const cli of ['codex', 'agy', 'pi', 'claude']) {
    if (process.platform === 'win32') writeFileSync(join(bin, `${cli}.cmd`), `@"${process.execPath}" "${script}" ${cli} %*\r\n`);
    else writeFileSync(join(bin, cli), `#!/bin/sh\nexec "${process.execPath}" "${script}" ${cli} "$@"\n`, { mode: 0o755 });
  }
  const path = process.env.PATH, agy = process.env.AOZ_AGY_IMAGE_GENERATION;
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
  delete process.env.AOZ_AGY_IMAGE_GENERATION;
  t.after(() => {
    if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
    if (agy === undefined) delete process.env.AOZ_AGY_IMAGE_GENERATION; else process.env.AOZ_AGY_IMAGE_GENERATION = agy;
  });
  const device = new Device(true), events: RunEvent[] = [];
  device.onEvent = (_run, _seq, event) => events.push(event);
  await device.detect();
  const agyInfo = () => device.info().backends.find((b) => b.id === 'agy');
  assert.equal(device.info().backends.find((b) => b.id === 'codex')?.image, true);
  assert.equal(agyInfo()?.ready, true);
  assert.equal(agyInfo()?.image, undefined);
  process.env.AOZ_AGY_IMAGE_GENERATION = '1'; await device.detect();
  assert.equal(agyInfo()?.image, true);
  device.start({ runId: 'run_mock', backend: 'codex', mode: 'image', prompt: '그림  ' });
  await until(() => events.some((e) => e.t === 'end'));
  assert.deepEqual(events, [{ t: 'image', data: PNG }, { t: 'end', ok: true, text: '', error: undefined }]);
  assert.ok(!readdirSync(join(home, 'tmp')).some((name) => name.startsWith('portrait-')));
});

test('OpenRouter uses its configured key, catalog image output and one explicit paid call with no fallback', async (t) => {
  const old = { key: process.env.OPENROUTER_API_KEY, base: process.env.OPENROUTER_BASE_URL };
  process.env.OPENROUTER_API_KEY = 'mock-private-key';
  process.env.OPENROUTER_BASE_URL = 'https://image-test.invalid/api/v1';
  t.after(() => { for (const [key, value] of Object.entries({ OPENROUTER_API_KEY: old.key, OPENROUTER_BASE_URL: old.base })) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const events: RunEvent[] = [], calls: { url: string; init?: RequestInit }[] = [];
  let reply: Response;
  const image = (id: string, inputs = ['text']) => ({ id, architecture: { input_modalities: inputs, output_modalities: ['image', 'text'] } });
  const mock = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/models')) return Response.json({ data: [image('vendor/portrait'), image('vendor/not-text', ['image']), image('openrouter/auto'), { id: 'vendor/chat' }] });
    assert.ok(url.endsWith('/chat/completions'), 'must not download returned URLs');
    return reply;
  });
  assert.deepEqual(await listImageModels(), [{ id: 'vendor/portrait', name: 'vendor/portrait' }]);
  assert.equal(calls.length, 1); assert.equal(calls[0].init?.headers, undefined);
  const prompt = '정확한\n 전체 프롬프트  ', signal = new AbortController().signal, emit = (e: RunEvent) => events.push(e);
  await assert.rejects(runImageApi('vendor/portrait', prompt, AbortSignal.abort(), emit), { name: 'AbortError' });
  await assert.rejects(runImageApi('vendor/chat', prompt, signal, emit), /이미지 출력 모델/);
  assert.equal(calls.length, 1);
  reply = Response.json({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${PNG}` } }] } }], usage: { cost: .04 } });
  await runImageApi('vendor/portrait', prompt, signal, emit);
  assert.equal(calls.length, 2);
  assert.equal(new Headers(calls[1].init?.headers).get('authorization'), 'Bearer mock-private-key');
  assert.equal(calls[1].init?.redirect, 'error');
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { model: 'vendor/portrait', messages: [{ role: 'user', content: prompt }], stream: false, modalities: ['image', 'text'], provider: { allow_fallbacks: false } });
  assert.deepEqual(events.map((e) => e.t), ['usage-part', 'image']);
  reply = new Response('upstream echoed mock-private-key', { status: 429 });
  await assert.rejects(runImageApi('vendor/portrait', prompt, signal, emit), { message: 'OpenRouter 429: 요청 한도에 도달했습니다' });
  assert.equal(calls.length, 3);
  reply = Response.json({ choices: [{ message: { images: [{ image_url: { url: 'https://outside.invalid/portrait.png' } }] } }] });
  await assert.rejects(runImageApi('vendor/portrait', prompt, signal, emit), /지원되는 이미지가 없습니다/);
  assert.equal(mock.mock.callCount(), 4);
});
