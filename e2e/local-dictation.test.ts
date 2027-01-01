import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { localDictationIssue, startLocalDictation, type LocalDictation } from '../web/local-dictation.js';
import { browserExecutable } from './browser.ts';
import { eventually, fixture, stopProcess } from './fixture.ts';

// 진짜 마이크는 열지 않는다. 앞쪽은 브라우저 API를 모두 대역으로 바꾸고, 뒤쪽은 브라우저에 든 가짜 마이크를 쓴다.

const RATE = 16000;
/** 표준 44바이트 머리말을 확인하고 표본을 돌려준다. */
function samples(wav: Buffer): Int16Array {
  const word = (at: number) => wav.toString('latin1', at, at + 4), size = wav.length - 44;
  assert.deepEqual([word(0), wav.readUInt32LE(4), word(8), word(12), wav.readUInt32LE(16)], ['RIFF', size + 36, 'WAVE', 'fmt ', 16]);
  assert.deepEqual([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt32LE(28), wav.readUInt16LE(32), wav.readUInt16LE(34)], [1, 1, RATE, RATE * 2, 2, 16], 'PCM, 모노, 16kHz, 16비트');
  assert.deepEqual([word(36), wav.readUInt32LE(40)], ['data', size]);
  return Int16Array.from({ length: size / 2 }, (_, i) => wav.readInt16LE(44 + i * 2));
}
/** 한 주파수의 진폭. 1이 최대 크기다. */
function level(pcm: Int16Array, hz: number): number {
  let re = 0, im = 0;
  pcm.forEach((v, i) => { const a = 2 * Math.PI * hz * i / RATE; re += v * Math.cos(a); im += v * Math.sin(a); });
  return 2 * Math.hypot(re, im) / pcm.length / 32767;
}

// ── 대역
const settle = () => new Promise<void>((ok) => setImmediate(ok));
class Track { stops = 0; onended: (() => void) | null = null; stop() { this.stops++; } }
class Port {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  sent: unknown[] = []; answer = true;
  /** 마치라는 말에 남은 소리와 끝 표시로 답한다. */
  rest: Float32Array | null = null;
  postMessage(m: unknown) { this.sent.push(m); if (this.answer) queueMicrotask(() => { if (this.rest) this.onmessage?.({ data: this.rest }); this.onmessage?.({ data: null }); }); }
}
type Answer = { status?: number; body?: unknown } | Error;

function fake(t: TestContext, over: { rate?: number; globals?: Record<string, unknown>; module?: () => Promise<void> } = {}) {
  const rate = over.rate ?? 48000, tracks: Track[] = [], contexts: { closed: number }[] = [], nodes: { port: Port; cut: number }[] = [], asks: { ok: () => void; no: (name: string) => void; constraints: any }[] = [];
  const calls: { path: string; init: RequestInit; reply: (a: Answer) => void }[] = [], modules: string[] = [];
  const values: Record<string, unknown> = {
    isSecureContext: true,
    navigator: { mediaDevices: { getUserMedia: (constraints: unknown) => new Promise((ok, no) => asks.push({ constraints,
      ok: () => { const track = new Track(); tracks.push(track); ok({ getTracks: () => [track] }); },
      no: (name) => no(new DOMException('', name)) })) } },
    AudioContext: class {
      sampleRate = rate; closed = 0; destination = {};
      audioWorklet = { addModule: async (url: string) => { modules.push(url); await over.module?.(); } };
      constructor() { contexts.push(this); }
      async resume() {}
      async close() { this.closed++; }
      createMediaStreamSource() { return { connect: (node: unknown) => node }; }
    },
    AudioWorkletNode: class { port = new Port(); cut = 0; constructor() { nodes.push(this); } connect(to: unknown) { return to; } disconnect() { this.cut++; } },
    fetch: (path: string, init: RequestInit) => new Promise((ok, no) => {
      init.signal?.addEventListener('abort', () => no(init.signal!.reason));
      calls.push({ path, init, reply: (a) => a instanceof Error ? no(a) : ok(new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? null), { status: a.status ?? 200 })) });
    }),
    ...over.globals,
  };
  const before = Object.keys(values).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const), open: LocalDictation[] = [];
  for (const [k, value] of Object.entries(values)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    for (const d of open) d.abort();
    for (const [k, d] of before) if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
  });
  const start = (on: { start?: () => void; processing?: () => void; text?: () => void; end?: () => void } = {}) => {
    const log: string[][] = [];
    const dictation = startLocalDictation({
      onStart() { log.push(['start']); on.start?.(); }, onProcessing() { log.push(['processing']); on.processing?.(); },
      onText(...text) { log.push(['text', ...text]); on.text?.(); }, onEnd(message) { log.push(['end', message]); on.end?.(); },
    });
    open.push(dictation);
    return { dictation, log };
  };
  const tone = (seconds: number, hz = 440, size = 0.5) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => size * Math.sin(2 * Math.PI * hz * i / rate));
  const hear = (data: Float32Array) => nodes.at(-1)!.port.onmessage?.({ data });
  /** 권한을 받고 첫 소리까지 들어온 세션 */
  const recording = async (on?: Parameters<typeof start>[0], data = tone(1)) => { const s = start(on); asks.at(-1)!.ok(); await settle(); hear(data); return s; };
  const clean = () => {
    assert.ok(tracks.every((x) => x.stops > 0 && !x.onended), '마이크를 놓는다');
    assert.ok(contexts.every((x) => x.closed === 1), '오디오를 닫는다');
    assert.ok(nodes.every((x) => x.cut === 1 && !x.port.onmessage), '노드를 끊는다');
  };
  return { start, recording, hear, tone, clean, tracks, contexts, nodes, asks, calls, modules, rate };
}
const wavOf = (init: RequestInit) => samples(Buffer.from(init.body as ArrayBuffer));

test('허브와 브라우저가 모두 준비되었을 때만 쓸 수 있다고 한다', async (t) => {
  const f = fake(t), ask = async (a: Answer) => { const issue = localDictationIssue(); await settle(); f.calls.at(-1)!.reply(a); return issue; };
  assert.equal(await ask({ body: { available: true, reason: '' } }), '');
  const { path, init } = f.calls[0]!;
  assert.deepEqual([path, init.method ?? 'GET', init.redirect], ['/api/dictation', 'GET', 'error']);
  assert.equal(await ask({ body: { available: false, reason: '모델을 받는 중입니다' } }), '모델을 받는 중입니다');
  assert.match(await ask({ body: { available: false, reason: '' } }), /사용할 수 없습니다/);
  assert.match(await ask({ body: { available: 'yes' } }), /사용할 수 없습니다/);
  assert.match(await ask({ body: '<html>' }), /사용할 수 없습니다/);
  assert.match(await ask({ status: 404, body: { error: '없는 주소입니다' } }), /업데이트/);
  assert.equal(await ask({ status: 401, body: { error: '등록하지 않은 브라우저입니다' } }), '등록하지 않은 브라우저입니다');
  assert.match(await ask(new TypeError('Failed to fetch')), /허브에 연결하지 못했습니다/);
  const count = f.calls.length;
  for (const [key, value, expected] of [['isSecureContext', false, /https/], ['navigator', {}, /지원하지 않습니다/], ['AudioWorkletNode', undefined, /지원하지 않습니다/]] as const) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key)!;
    Object.defineProperty(globalThis, key, { value, configurable: true });
    assert.match(await localDictationIssue(), expected);
    assert.match(await localDictationIssue(), /직접 글로 입력하세요/); assert.doesNotMatch(await localDictationIssue(), /키보드/, '음성을 밖으로 보낼 수 있는 받아쓰기를 권하지 않는다');
    const s = f.start();
    assert.deepEqual(s.log, [], '반환하기 전에는 부르지 않는다');
    await settle();
    assert.equal(s.log.length, 1); assert.match(s.log[0]![1]!, expected);
    Object.defineProperty(globalThis, key, before);
  }
  assert.equal(f.calls.length, count, '쓸 수 없는 브라우저에서는 허브에 묻지 않는다');
  assert.equal(f.asks.length, 0, '확인만으로 마이크를 열지 않는다');
});

test('누른 자리에서 마이크를 열고 첫 소리부터 녹음해 WAV로 보낸 뒤 글을 한 번 준다', async (t) => {
  const f = fake(t), s = f.start();
  assert.equal(f.asks.length, 1, '누른 자리에서 바로 묻는다');
  assert.equal(f.asks[0]!.constraints.video, undefined);
  assert.match(f.modules[0]!, /local-dictation\.js$/, 'CSP가 허용하는 같은 파일을 쓴다');
  f.asks[0]!.ok(); await settle();
  assert.deepEqual(s.log, [], '소리가 들어오기 전에는 시작이 아니다');
  const all = f.tone(1.5);
  for (let i = 0; i + 2048 < all.length; i += 2048) f.hear(all.subarray(i, i + 2048));
  f.nodes[0]!.port.rest = all.subarray(Math.floor((all.length - 1) / 2048) * 2048);
  assert.deepEqual(s.log, [['start']]);
  s.dictation.stop();
  assert.equal(f.tracks[0]!.stops, 1, '멈추면 바로 마이크를 놓는다');
  assert.deepEqual(s.log, [['start'], ['processing']]);
  s.dictation.stop(); await settle();
  assert.equal(f.calls.length, 1);
  const { path, init, reply } = f.calls[0]!;
  assert.deepEqual([path, init.method, init.headers, init.credentials, init.redirect], ['/api/dictation', 'POST', { 'content-type': 'audio/wav', 'x-aoz': '1' }, 'same-origin', 'error']);
  const pcm = wavOf(init);
  assert.equal(pcm.length, 1.5 * RATE, '마지막 조각까지 보낸다');
  assert.ok(Math.abs(level(pcm, 440) - 0.5) < 0.01);
  reply({ body: { text: ' 안녕하세요. 반갑습니다.\n' } }); await settle();
  assert.deepEqual(s.log, [['start'], ['processing'], ['text', '안녕하세요. 반갑습니다.', ''], ['end', '']]);
  f.clean();
  s.dictation.stop(); s.dictation.abort(); t.mock.timers.tick(600_000); await settle();
  assert.equal(s.log.length, 4);
});

test('표본율이 달라도 길이와 높이를 지키고 말소리 대역 밖의 소리는 섞지 않는다', async (t) => {
  for (const rate of [16000, 22050, 44100, 48000, 96000]) await t.test(`${rate}Hz`, async (t) => {
    const f = fake(t, { rate }), high = f.tone(1, 9500, 0.4), mix = f.tone(1, 1000, 0.4).map((v, i) => v + (rate > 20000 ? high[i]! : 0));
    const s = await f.recording({}, mix);
    s.dictation.stop(); await settle();
    const pcm = wavOf(f.calls[0]!.init);
    assert.equal(pcm.length, RATE);
    assert.ok(Math.abs(level(pcm, 1000) - 0.4) < 0.01);
    assert.ok(level(pcm, RATE - 9500) < 0.002, '9.5kHz가 6.5kHz로 접히지 않는다');
  });
  await t.test('너무 큰 소리는 넘치지 않고 잘린다', async (t) => {
    const f = fake(t), s = await f.recording({}, new Float32Array(48000).fill(3));
    s.dictation.stop(); await settle();
    assert.equal(wavOf(f.calls[0]!.init)[8000], 32767);
  });
});

test('120초가 되면 스스로 마치고 그 길이까지만 보낸다', async (t) => {
  await t.test('들어온 소리로 잰다', async (t) => {
    const f = fake(t, { rate: 16000 }), s = await f.recording();
    for (let i = 0; i < 118; i++) f.hear(f.tone(1));
    assert.deepEqual(s.log, [['start']]);
    f.hear(f.tone(1.5)); await settle();
    assert.deepEqual(s.log, [['start'], ['processing']]);
    assert.equal(wavOf(f.calls[0]!.init).length, 120 * RATE);
  });
  await t.test('소리가 끊겨도 시계로 마친다', async (t) => {
    const f = fake(t), s = await f.recording();
    t.mock.timers.tick(119_999); assert.equal(s.log.length, 1);
    t.mock.timers.tick(1); assert.deepEqual(s.log.at(-1), ['processing']);
  });
});

test('마이크를 열지 못하면 이유를 한 번만 알린다', async (t) => {
  for (const [name, expected] of [['NotAllowedError', /막혀 있습니다/], ['NotFoundError', /찾지 못했습니다/], ['NotReadableError', /다른 앱/], ['UnknownError', /시작하지 못했습니다/]] as const) await t.test(name, async (t) => {
    const f = fake(t), s = f.start();
    f.asks[0]!.no(name); await settle();
    assert.equal(s.log.length, 1); assert.match(s.log[0]![1]!, expected);
    f.clean();
  });
  await t.test('소리 처리 모듈 실패', async (t) => {
    const f = fake(t, { module: async () => { throw new DOMException('', 'AbortError'); } }), s = f.start();
    await settle(); f.asks[0]!.ok(); await settle();
    assert.equal(s.log.length, 1); assert.match(s.log[0]![1]!, /녹음을 시작하지 못했습니다/);
    f.clean();
  });
  await t.test('허용했지만 소리가 오지 않음', async (t) => {
    const f = fake(t), s = f.start();
    t.mock.timers.tick(60_000); assert.deepEqual(s.log, [], '권한을 묻는 동안은 기다린다');
    f.asks[0]!.ok(); await settle(); t.mock.timers.tick(10_000);
    assert.equal(s.log.length, 1); assert.match(s.log[0]![1]!, /소리를 받지 못했습니다/);
    f.clean();
  });
});

test('소리가 없거나 너무 짧으면 보내지 않고, 녹음 중 마이크가 빠지면 그때까지를 받아쓴다', async (t) => {
  for (const [name, make, expected] of [['무음', (f: ReturnType<typeof fake>) => new Float32Array(f.rate), /들린 소리가 없습니다/], ['짧음', (f: ReturnType<typeof fake>) => f.tone(0.1), /너무 짧습니다/]] as const) await t.test(name, async (t) => {
    const f = fake(t), s = await f.recording({}, make(f));
    s.dictation.stop(); await settle();
    assert.equal(f.calls.length, 0);
    assert.deepEqual(s.log.map(([k]) => k), ['start', 'processing', 'end']); assert.match(s.log[2]![1]!, expected);
    f.clean();
  });
  await t.test('마이크 빠짐', async (t) => {
    const f = fake(t), s = await f.recording();
    f.tracks[0]!.onended!(); await settle();
    f.calls[0]!.reply({ body: { text: '여기까지' } }); await settle();
    assert.deepEqual(s.log.slice(1), [['processing'], ['text', '여기까지', ''], ['end', '']]);
  });
  await t.test('오디오 스레드가 답하지 않음', async (t) => {
    const f = fake(t), s = await f.recording();
    f.nodes[0]!.port.answer = false; s.dictation.stop(); await settle();
    assert.equal(f.calls.length, 0);
    t.mock.timers.tick(500); await settle();
    assert.equal(f.calls.length, 1);
  });
});

test('허브가 받아쓰지 못하면 글 없이 이유를 한 번만 알린다', async (t) => {
  for (const [name, answer, expected] of [
    ['연결 끊김', new TypeError('Failed to fetch'), /허브에 연결하지 못했습니다/], ['허브의 안내', { status: 503, body: { error: '모델이 없습니다' } }, /^모델이 없습니다$/],
    ['안내 없는 실패', { status: 500, body: '<html>' }, /받아쓰지 못했습니다.*\(500\)/], ['옛 허브', { status: 404, body: {} }, /업데이트/],
    ['빈 글', { body: { text: ' \n' } }, /알아듣지 못했습니다/], ['엉뚱한 답', { body: { text: 3 } }, /받아쓰지 못했습니다/], ['깨진 답', { body: '{' }, /받아쓰지 못했습니다/],
  ] as const) await t.test(name, async (t) => {
    const f = fake(t), s = await f.recording();
    s.dictation.stop(); await settle(); f.calls[0]!.reply(answer); await settle();
    assert.deepEqual(s.log.map(([k]) => k), ['start', 'processing', 'end']); assert.match(s.log[2]![1]!, expected);
    f.clean();
  });
  await t.test('답이 오지 않음', async (t) => {
    const f = fake(t), s = await f.recording();
    s.dictation.stop(); await settle(); t.mock.timers.tick(269_999); assert.equal(s.log.length, 2); t.mock.timers.tick(1); await settle();
    assert.equal(f.calls[0]!.init.signal!.aborted, true);
    assert.equal(s.log.length, 3); assert.match(s.log[2]![1]!, /오래 걸려/);
  });
});

test('취소하면 어느 때든 모두 놓고 더는 부르지 않는다', async (t) => {
  await t.test('권한을 묻는 중', async (t) => {
    const f = fake(t), s = f.start();
    s.dictation.abort(); f.asks[0]!.ok(); await settle(); t.mock.timers.tick(600_000); await settle();
    assert.deepEqual(s.log, []); assert.equal(f.nodes.length, 0); f.clean();
  });
  await t.test('권한 거부가 늦게 옴', async (t) => {
    const f = fake(t), s = f.start();
    s.dictation.abort(); f.asks[0]!.no('NotAllowedError'); await settle();
    assert.deepEqual(s.log, []); f.clean();
  });
  await t.test('녹음 중', async (t) => {
    const f = fake(t), s = await f.recording(), late = f.nodes[0]!.port.onmessage!;
    s.dictation.abort(); late({ data: f.tone(1) }); s.dictation.stop(); await settle(); t.mock.timers.tick(600_000); await settle();
    assert.deepEqual(s.log, [['start']]); assert.equal(f.calls.length, 0); f.clean();
  });
  await t.test('남은 소리를 기다리는 중', async (t) => {
    const f = fake(t), s = await f.recording();
    f.nodes[0]!.port.answer = false; s.dictation.stop(); s.dictation.abort(); t.mock.timers.tick(600_000); await settle();
    assert.deepEqual(s.log, [['start'], ['processing']]); assert.equal(f.calls.length, 0); f.clean();
  });
  await t.test('받아쓰는 중', async (t) => {
    const f = fake(t), s = await f.recording();
    s.dictation.stop(); await settle(); s.dictation.abort(); await settle();
    assert.equal(f.calls[0]!.init.signal!.aborted, true);
    assert.deepEqual(s.log, [['start'], ['processing']]); f.clean();
  });
  for (const at of ['start', 'processing', 'text'] as const) await t.test(`${at} 콜백 안`, async (t) => {
    const f = fake(t), s = await f.recording({ start: () => { if (at === 'start') setImmediate(() => s.dictation.abort()); }, [at === 'start' ? 'end' : at]: () => s.dictation.abort() });
    await settle(); s.dictation.stop(); await settle(); f.calls[0]?.reply({ body: { text: '글' } }); await settle();
    assert.equal(s.log.at(-1)![0], at); f.clean();
  });
  await t.test('시작하지 못한 세션', async (t) => {
    const f = fake(t), first = f.start(), second = f.start();
    second.dictation.abort(); await settle();
    assert.deepEqual(second.log, []); first.dictation.abort();
  });
});

test('한 번에 한 세션만 열고, 끝나면 그 자리에서 다시 시작할 수 있다', async (t) => {
  const f = fake(t), first = await f.recording({ end: () => { again = f.start(); } });
  let again: ReturnType<typeof f.start> | undefined;
  const second = f.start();
  second.dictation.stop(); await settle();
  assert.equal(second.log.length, 1); assert.match(second.log[0]![1]!, /이미 다른 받아쓰기/);
  assert.equal(f.asks.length, 1); assert.equal(f.tracks[0]!.stops, 0, '먼저 연 세션은 그대로다');
  first.dictation.stop();
  const third = f.start(); await settle();
  assert.match(third.log[0]![1]!, /이미/, '받아쓰는 동안에도 겹치지 않는다');
  f.calls[0]!.reply({ body: { text: '글' } }); await settle();
  assert.equal(f.asks.length, 2); assert.deepEqual(again!.log, []);
  again!.dictation.stop();
  assert.deepEqual(again!.log, [['end', '']], '녹음하기 전에 그만두면 오류가 아니다');
  f.asks[1]!.ok(); await settle(); f.clean();
});

test('콜백이 던져도 마이크를 놓고 끝을 알린다', async (t) => {
  const error = t.mock.method(console, 'error', () => {}), boom = () => { throw new Error('화면 오류'); };
  const f = fake(t), s = await f.recording({ start: boom, processing: boom, text: boom, end: boom });
  s.dictation.stop(); await settle(); f.calls[0]!.reply({ body: { text: '글' } }); await settle();
  assert.deepEqual(s.log, [['start'], ['processing'], ['text', '글', ''], ['end', '']]);
  assert.equal(error.mock.callCount(), 4); f.clean();
});

// ── 실제 브라우저
/** 0.3초 울리고 0.2초 쉬는 소리. 쉬지 않으면 브라우저의 잡음 제거가 지운다. */
function beeps(hz: number): Buffer {
  const rate = 44100, count = rate * 5, b = Buffer.alloc(44 + count * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + count * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) b.writeInt16LE(i % (rate / 2) < rate * 0.3 ? Math.round(12000 * Math.sin(2 * Math.PI * hz * i / rate)) : 0, 44 + i * 2);
  return b;
}

/** CDP와 WebDriver BiDi는 주고받는 모양이 같다. */
async function connect(url: string) {
  const ws = new WebSocket(url);
  await eventually(() => ws.readyState === WebSocket.OPEN, '브라우저 연결');
  let serial = 0;
  const waiting = new Map<number, (m: any) => void>();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); });
  const send = (method: string, params: object = {}): Promise<any> => new Promise((ok, no) => {
    const id = ++serial, timer = setTimeout(() => { waiting.delete(id); no(new Error(`시간 초과: ${method}`)); }, 15_000);
    waiting.set(id, (m) => { clearTimeout(timer); waiting.delete(id); if (m.error) no(new Error(`${method}: ${JSON.stringify(m.error)} ${m.message ?? ''}`)); else ok(m.result); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { send, close: () => ws.close() };
}

/** 임시 프로필로 화면 없이 띄운다. 사용자가 켜 둔 브라우저와 섞이지 않고, 가짜 마이크만 쓰며, 루프백 밖으로 나가지 못한다. */
async function launch(home: string, path: string, gecko: boolean, task: (js: (code: string) => Promise<any>, open: (url: string) => Promise<void>) => Promise<void>) {
  const profile = join(home, 'profile');
  mkdirSync(profile, { recursive: true });
  // 없으면 Firefox가 만들면서 지우지 못하게 잠가 임시 폴더를 치울 수 없다.
  mkdirSync(join(home, 'Downloads'));
  if (gecko) writeFileSync(join(profile, 'user.js'), Object.entries({
    'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'remote.active-protocols': 1, 'app.update.disabledForTesting': true,
    'network.proxy.type': 1, 'network.proxy.http': '127.0.0.1', 'network.proxy.http_port': 1, 'network.proxy.ssl': '127.0.0.1', 'network.proxy.ssl_port': 1,
    'network.proxy.no_proxies_on': '127.0.0.1, localhost', 'datareporting.policy.dataSubmissionEnabled': false, 'toolkit.telemetry.enabled': false,
    'browser.shell.checkDefaultBrowser': false, 'browser.aboutwelcome.enabled': false, 'datareporting.healthreport.uploadEnabled': false, 'app.normandy.enabled': false,
  }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(''));
  else writeFileSync(join(home, 'mic.wav'), beeps(700));
  const args = gecko ? ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank'] : [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--disable-breakpad', '--disable-crash-reporter', '--use-mock-keychain', '--password-store=basic', '--disable-features=AudioServiceSandbox', '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${join(home, 'mic.wav')}`,
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'];
  const proc = spawn(path, args, { env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let log = '', link: Awaited<ReturnType<typeof connect>> | undefined;
  proc.stderr!.on('data', (chunk) => { log = (log + chunk).slice(-3000); });
  const exited = new Promise<void>((ok) => { proc.once('close', () => ok()); proc.once('error', (e) => { log += String(e); ok(); }); });
  try {
    if (gecko) {
      const { ws_port: port } = await eventually(() => JSON.parse(readFileSync(join(profile, 'WebDriverBiDiServer.json'), 'utf8')), 'Firefox 디버그 포트', 30_000);
      const { send } = link = await connect(`ws://127.0.0.1:${port}/session`);
      await send('session.new', { capabilities: {} });
      const context = (await send('browsingContext.getTree')).contexts[0].context;
      await task(async (code) => {
        const r = await send('script.evaluate', { expression: `(async () => JSON.stringify(await (${code})))()`, target: { context }, awaitPromise: true, userActivation: true });
        if (r.type !== 'success') throw new Error(r.exceptionDetails.text);
        return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
      }, async (url) => { await send('browsingContext.navigate', { context, url, wait: 'complete' }); });
    } else {
      const port = await eventually(() => readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], '디버그 포트', 30_000);
      const page = await eventually(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]).find((p) => p.type === 'page'), '탭');
      const { send } = link = await connect(page.webSocketDebuggerUrl);
      const js = async (code: string) => {
        const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true, userGesture: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      };
      await task(js, async (url) => { await send('Page.navigate', { url }); await eventually(() => js(`location.href.startsWith(${JSON.stringify(url)}) && document.readyState === 'complete'`), '화면'); });
    }
  } catch (error) { throw new Error(`${error}${log ? `\n브라우저:\n${log}` : ''}`, { cause: error }); }
  finally { link?.close(); await stopProcess(proc, exited); }
}

/** 데몬 앞에서 받아쓰기 요청만 대신 답한다. 파일과 CSP는 실제 데몬이 준 그대로다. */
async function front(t: TestContext, origin: string) {
  const to = new URL(origin), posts: { headers: Record<string, unknown>; body: Buffer }[] = [], state = { hold: false, dropped: 0 };
  const server = createServer(async (req, res) => {
    if (req.url === '/api/dictation') {
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c);
      if (req.method === 'POST') posts.push({ headers: req.headers, body: Buffer.concat(parts) });
      if (state.hold) { res.on('close', () => { state.dropped++; }); return; }
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify(req.method === 'POST' ? { text: '실제 브라우저에서 녹음했습니다.' } : { available: true, reason: '' }));
    }
    req.pipe(request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers: { ...req.headers, host: to.host } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }).on('error', () => res.destroy()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, posts, state };
}

/** 진짜 getUserMedia와 AudioContext를 지나가게 두고 무엇을 열었는지만 적는다. */
const WATCH = `(() => {
  window.opened = []; window.audio = []; window.blocked = []; window.log = [];
  document.addEventListener('securitypolicyviolation', (e) => blocked.push(e.blockedURI + ' ' + e.violatedDirective));
  const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices), Real = AudioContext;
  navigator.mediaDevices.getUserMedia = async (c) => { const s = await ask(c); opened.push(...s.getTracks()); return s; };
  window.AudioContext = class extends Real { constructor(...a) { super(...a); audio.push(this); } };
  return import('/local-dictation.js').then((m) => { window.dictation = m; window.begin = () => { log = []; window.session = m.startLocalDictation({
    onStart: () => log.push(['start']), onProcessing: () => log.push(['processing', opened.at(-1).readyState]), onText: (...a) => log.push(['text', ...a]), onEnd: (e) => log.push(['end', e]) }); return true; }; return true; });
})()`;

const mac = (name: string, file = name) => [`/Applications/${name}.app/Contents/MacOS/${file}`];
const win = (...at: string[]) => [process.env.PROGRAMFILES, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).map((dir) => join(dir!, ...at));
const bins = (...names: string[]) => names.flatMap((n) => [`/usr/bin/${n}`, `/snap/bin/${n}`]);
const pick = (name: string, paths: string[]) => ({ name, path: paths.find((p) => existsSync(p)) });
const BROWSERS = [
  { name: 'Chrome', path: browserExecutable },
  pick('Brave', { darwin: mac('Brave Browser'), win32: win('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') }[process.platform as string] ?? bins('brave-browser', 'brave')),
  pick('Edge', { darwin: mac('Microsoft Edge'), win32: win('Microsoft', 'Edge', 'Application', 'msedge.exe') }[process.platform as string] ?? bins('microsoft-edge')),
  pick('Firefox', { darwin: mac('Firefox', 'firefox'), win32: win('Mozilla Firefox', 'firefox.exe') }[process.platform as string] ?? bins('firefox')),
];

test('설치된 브라우저에서 가짜 마이크를 데몬의 CSP 아래 녹음해 보내고 모두 놓는다', { timeout: 180_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), { origin, posts, state } = await front(t, hub.origin);
  for (const { name, path } of BROWSERS) await t.test(name, { skip: !path && '설치되지 않음' }, async (t) => {
    await launch(join(f.home, name), path!, name === 'Firefox', async (js, open) => {
      const until = (code: string, label: string) => eventually(() => js(code), label);
      await open(origin);
      await js(WATCH);
      assert.equal(await js('isSecureContext && dictation.localDictationIssue()'), '');

      await js('begin()');
      await until('log.length > 0', '녹음 시작');
      assert.deepEqual(await js('log'), [['start']]);
      if (name !== 'Firefox') assert.match(await js('opened[0].label'), /fake/i, '가짜 마이크다');
      // 부하가 높으면 가상 마이크의 오디오 시계가 실제 시간보다 느리다. 2초분을 처리한 뒤 WAV 길이를 검사한다.
      const start = await js('audio[0].currentTime');
      await until(`audio[0].currentTime >= ${start + 2}`, '오디오 2초 처리');
      const before = posts.length;
      await js('(session.stop(), true)');
      await until("log.some(([k]) => k === 'end')", '받아쓰기 끝');
      assert.deepEqual(await js('log'), [['start'], ['processing', 'ended'], ['text', '실제 브라우저에서 녹음했습니다.', ''], ['end', '']]);
      assert.equal(posts.length, before + 1);
      const { headers, body } = posts.at(-1)!, pcm = samples(body);
      assert.deepEqual([headers['content-type'], headers['x-aoz'], headers.origin], ['audio/wav', '1', origin], '데몬이 확인하는 Origin까지 맞다');
      assert.ok(pcm.length > 1.8 * RATE && pcm.length < 6 * RATE, `${pcm.length / RATE}초`);
      const levels = Array.from({ length: 78 }, (_, i) => ({ hz: 100 + i * 100, level: Math.max(...[-20, -10, 0, 10, 20, 40, -40].map((d) => level(pcm, 100 + i * 100 + d))) })).sort((a, b) => b.level - a.level);
      const rate = await js('audio[0].sampleRate');
      t.diagnostic(`${name}: ${rate}Hz → ${(pcm.length / RATE).toFixed(2)}초, 가장 큰 소리 ${levels[0]!.hz}Hz ${levels[0]!.level.toFixed(3)}`);
      assert.ok(levels[0]!.level > 0.01, '신호가 들어 있다');
      if (name !== 'Firefox') assert.equal(levels[0]!.hz, 700, '높이가 그대로다');

      // 녹음 중 취소와 받아쓰는 중 취소
      await js('begin()'); await until('log.length > 0', '다시 시작'); await js('(session.abort(), true)');
      assert.equal(await js('opened[1].readyState'), 'ended');
      state.hold = true; const held = posts.length, dropped = state.dropped;
      await js('begin()'); await until('log.length > 0', '세 번째 시작');
      await new Promise((ok) => setTimeout(ok, 600));
      await js('(session.stop(), true)'); await eventually(() => posts.length > held, '요청 도착'); await js('(session.abort(), true)');
      await eventually(() => state.dropped > dropped, '요청 취소'); state.hold = false;
      assert.deepEqual(await js('log.map(([k]) => k)'), ['start', 'processing']);
      // 권한을 묻는 중 취소
      await js('(begin(), session.abort(), true)');
      await until("opened.length === 4 && opened.every((x) => x.readyState === 'ended') && audio.every((x) => x.state === 'closed')", '모두 놓음');
      assert.deepEqual(await js('log'), []);
      assert.deepEqual(await js("blocked.filter((x) => /local-dictation|blob|worker|worklet/.test(x))"), []);
      assert.equal(posts.length, held + 1);
    });
  });
});
