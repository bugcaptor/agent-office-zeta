import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkWav, Dictation, MAX_WAV, sharedModels, type DictationOptions } from '../src/server/dictation.ts';
import { HttpError } from '../src/util.ts';
import { eventually, fixture, type Daemon } from './fixture.ts';

const windows = process.platform === 'win32';
const SPOKEN = '비밀스러운 받아쓰기 문장';

/** whisper-cli, whisper, ffmpeg의 대역. mode 파일로 행동을 정하고 받은 인수를 calls에 남긴다. */
const FAKE = `
const fs = require('node:fs'), path = require('node:path'), home = HOME, args = process.argv.slice(2), cpp = path.basename(__filename) === 'fake-whisper-cli.cjs';
const mode = fs.readFileSync(path.join(home, 'mode'), 'utf8');
if (args[0] === '-version') process.exit(0);
if (args[0] === '--help') { fs.appendFileSync(path.join(home, 'probes'), 'x'); process.exit(mode === 'broken' || (cpp && mode === 'cpp-broken') ? 1 : 0); }
const input = cpp ? args[args.indexOf('-f') + 1] : args[0], out = cpp ? path.dirname(args[args.indexOf('-of') + 1]) : args[args.indexOf('--output_dir') + 1], audio = fs.readFileSync(input);
// CLI가 띄운 명령. CLI가 끝나도 스스로 끝나지 않는다.
const helper = ['hang', 'helper'].includes(mode) ? require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid : null;
fs.appendFileSync(path.join(home, 'calls'), JSON.stringify({ cpp, helper, args, out, pid: process.pid, cwd: process.cwd(), bytes: audio.length, dirMode: fs.statSync(out).mode & 0o777, fileMode: fs.statSync(input).mode & 0o777 }) + '\\n');
console.log(${JSON.stringify(SPOKEN)}); console.error(${JSON.stringify(SPOKEN)}, input);
if (mode === 'fail') process.exit(3);
if (mode === 'skip') process.exit(0);
const finish = () => { fs.writeFileSync(path.join(out, 'audio.txt'), ' ${SPOKEN}\\n 둘째 줄 \\n'); process.exit(0); };
if (mode === 'hang') setInterval(() => { if (fs.existsSync(path.join(home, 'release'))) finish(); }, 20);
else finish();
`;

function wav(samples = 1600, edit?: (b: Buffer) => void): Buffer {
  const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24); b.writeUInt32LE(32_000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples * 2, 40);
  edit?.(b);
  return b;
}

function stage(t: TestContext) {
  const f = fixture(t), script = join(f.home, 'fake-whisper.cjs'), cli = join(f.home, 'fake-whisper-cli.cjs'), model = join(f.home, '.cache', 'whisper', 'small.pt');
  for (const file of [script, cli]) writeFileSync(file, FAKE.replace('HOME', JSON.stringify(f.home)));
  f.shim('whisper-cli', cli); f.shim('whisper', script); f.shim('ffmpeg', script);
  mkdirSync(join(model, '..'), { recursive: true });
  const mode = (m: string) => writeFileSync(join(f.home, 'mode'), m), install = () => writeFileSync(model, 'model');
  const lines = (name: string) => (existsSync(join(f.home, name)) ? readFileSync(join(f.home, name), 'utf8') : '');
  mode('ok');
  return { ...f, model, mode, install,
    calls: () => lines('calls').split('\n').filter(Boolean).map((l) => JSON.parse(l)), probes: () => lines('probes').length,
    left: () => readdirSync(f.home).filter((n) => n.startsWith('aoz-dictation-')),
    find: (name: string) => join(f.bin, windows ? `${name}.cmd` : name),
    make: (o: DictationOptions = {}) => new Dictation({ find: (name) => join(f.bin, windows ? `${name}.cmd` : name), shared: [], model, temp: f.home, ...o }) };
}
const send = (hub: Daemon, body: Buffer, headers: Record<string, string> = {}) => fetch(`${hub.origin}/api/dictation`, {
  method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'audio/wav', ...headers }, body: new Uint8Array(body), signal: AbortSignal.timeout(10_000) });
const refused = async (res: Response, status: number, what: RegExp) => {
  const body = await res.json() as { error: string };
  assert.equal(res.status, status, body.error);
  assert.match(body.error, what);
  assert.deepEqual(Object.keys(body), ['error']);
};
const status = (code: number) => (e: unknown) => e instanceof HttpError && e.status === code;
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
/** 데몬의 데이터 폴더 어디에도 받아쓴 글이나 음성 파일이 없어야 한다. */
function traceless(dir: string) {
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) {
    assert.doesNotMatch(e.name, /\.wav$|^audio\./);
    assert(!readFileSync(join(e.parentPath, e.name)).includes(SPOKEN), `${e.name}에 받아쓴 글이 남았다`);
  }
}

test('WAV는 정해진 형식과 길이만 받는다', () => {
  checkWav(wav()); checkWav(wav(120 * 16_000));
  const bad: [number, Buffer][] = [
    [415, Buffer.alloc(0)], [415, wav().subarray(0, 43)], [415, Buffer.from('#!/bin/sh\n'.repeat(20))],
    [415, wav(10, (b) => b.writeUInt16LE(3, 20))], [415, wav(10, (b) => b.writeUInt16LE(2, 22))], [415, wav(10, (b) => b.writeUInt32LE(44_100, 24))],
    [415, wav(10, (b) => b.writeUInt32LE(16_000, 28))], [415, wav(10, (b) => b.writeUInt16LE(4, 32))], [415, wav(10, (b) => b.writeUInt16LE(8, 34))],
    [415, wav(10, (b) => b.writeUInt32LE(18, 16))], [415, wav(10, (b) => b.write('LIST', 36))],
    [400, wav(0)], [400, wav(10, (b) => b.writeUInt32LE(0xffffffff, 40))], [400, wav(10, (b) => b.writeUInt32LE(0, 4))], [400, Buffer.concat([wav(), Buffer.from('tail')])],
    [413, wav(120 * 16_000 + 1)],
  ];
  for (const [code, b] of bad) assert.throws(() => checkWav(b), status(code));
});

test('설치되지 않았거나 실행되지 않으면 경로 없이 안내하고 변환하지 않는다', { timeout: 30_000 }, async (t) => {
  const s = stage(t), clean = (reason: string) => { assert(reason); assert.doesNotMatch(reason, /[\\/]|\.cache|small\.pt/); };
  const off = async (d: Dictation, what: RegExp) => {
    const v = await d.view();
    assert.equal(v.available, false); assert.match(v.reason, what); clean(v.reason);
    await assert.rejects(d.transcribe(wav()), (e) => status(503)(e) && (e as Error).message === v.reason);
  };
  // 영어 전용 모델은 다국어 모델을 대신하지 않는다.
  writeFileSync(join(s.model, '..', 'small.en.pt'), 'model');
  await off(s.make(), /다국어 small 모델이 없습니다/);
  s.install();
  await off(s.make({ find: () => null }), /openai-whisper를 설치.*ffmpeg를 설치/);
  await off(s.make({ find: (n) => (n === 'ffmpeg' ? null : s.find(n)) }), /준비가 필요합니다\. ffmpeg를 설치/);
  assert.equal(s.probes(), 0);
  s.mode('broken');
  await off(s.make(), /실행되지 않습니다/);
  assert.equal(s.probes(), 1, '확인한 결과를 잠시 다시 쓴다');
  s.mode('ok');
  const d = s.make();
  assert.deepEqual(await Promise.all([d.view(), d.view()]), [{ available: true, reason: '' }, { available: true, reason: '' }]);
  assert.equal(s.probes(), 2);
  assert.deepEqual(s.calls(), []); assert.deepEqual(s.left(), []);
});

test('시간 초과, 끊김, 종료에서 CLI를 멈추고 임시 파일을 지운다', { timeout: 40_000, skip: windows && 'POSIX 프로세스 그룹으로 확인한다' }, async (t) => {
  const s = stage(t); s.install(); s.mode('hang');
  const last = (n: number) => eventually(() => s.calls()[n - 1], `${n}번째 실행`);
  await assert.rejects(s.make({ timeout: 1_500 }).transcribe(wav()), status(504));
  const clear = (n: number) => eventually(() => { const c = s.calls()[n - 1]; return gone(c.pid) && gone(c.helper); }, `${n}번째 CLI와 그것이 띄운 명령의 종료`, 2_000);
  await last(1); await clear(1); assert.deepEqual(s.left(), []);

  const d = s.make(), stop = new AbortController(), cut = assert.rejects(d.transcribe(wav(), stop.signal), status(503));
  await last(2); stop.abort(); await cut;
  await clear(2); assert.deepEqual(s.left(), []);

  const shut = assert.rejects(d.transcribe(wav()), status(503));
  await last(3); assert.equal(s.left().length, 1);
  d.close(); assert.deepEqual(s.left(), [], '닫자마자 지운다');
  await shut; await clear(3); assert.deepEqual(s.left(), []);

  // CLI가 제대로 끝나도 띄워 둔 명령은 함께 거둔다.
  s.mode('helper');
  assert.match(await s.make().transcribe(wav()), /둘째 줄/); await clear(4);
});

test('죽은 데몬이 만든 것으로 확인된 임시 폴더만 지운다', { timeout: 20_000 }, async (t) => {
  const s = stage(t), dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert(gone(dead));
  const name = (tail: string, pid = dead) => `aoz-dictation-${pid}-${tail}`, at = (n: string) => join(s.home, n);
  const folder = (n: string, files: Record<string, string> = {}, mark: string | null = n) => {
    mkdirSync(at(n), { mode: 0o700 });
    for (const [file, body] of Object.entries({ ...files, ...(mark === null ? {} : { '.aoz-dictation': mark }) })) writeFileSync(join(at(n), file), body);
    return n;
  };
  const wave = { 'audio.wav': 'x' }, ours = [folder(name('aaaaa1'), { ...wave, 'audio.txt': SPOKEN }), folder(name('aaaaa2'))];
  const kept = [
    folder(name('bbbbb1', process.pid), wave), // 살아 있는 데몬
    folder(name('bbbbb2'), wave, null), folder(name('bbbbb3'), wave, name('aaaaa1')), folder(name('bbbbb4'), {}, null), // 표식이 없거나 남의 것
    folder(name('old'), wave), folder(name('bbbbb5-backup'), wave), folder(`my-${name('bbbbb6')}`, wave), // 이름의 일부만 같다
    folder(name('bbbbb7'), { ...wave, 'notes.md': '내 글' }),
  ];
  const nested = folder(name('bbbbb8'), wave), file = name('bbbbb9');
  mkdirSync(join(at(nested), 'audio.txt')); writeFileSync(join(at(nested), 'audio.txt', 'deep'), 'x'); writeFileSync(at(file), '파일');
  kept.push(nested, file);
  if (!windows) {
    const loose = folder(name('ccccc1'), wave), inner = folder(name('ccccc2')), target = folder('elsewhere', wave, name('ccccc3'));
    chmodSync(at(loose), 0o755); symlinkSync(join(at(target), 'audio.wav'), join(at(inner), 'audio.wav')); symlinkSync(at(target), at(name('ccccc3')));
    kept.push(loose, inner, target, name('ccccc3'));
  }
  const look = () => kept.map((n) => [n, statSync(at(n)).isDirectory() ? readdirSync(at(n), { recursive: true }).sort() : readFileSync(at(n), 'utf8')]), before = look();
  s.make();
  for (const n of ours) assert(!existsSync(at(n)), `${n}을 지우지 않았다`);
  assert.deepEqual(look(), before);
  // 변환하기 직전에도 같은 기준으로 살핀다.
  s.install(); folder(ours[0], wave);
  await s.make().transcribe(wav());
  assert(!existsSync(at(ours[0]))); assert.deepEqual(look(), before);
});

test('whisper.cpp와 이미 받아 둔 모델을 먼저 쓰고, 쓸 수 없을 때만 openai-whisper를 쓴다', { timeout: 40_000 }, async (t) => {
  assert.deepEqual(sharedModels('/h', 'linux'), []); assert.deepEqual(sharedModels('/h', 'win32'), []);
  assert.deepEqual(sharedModels('/h', 'darwin'), ['note', 'diary'].map((app) => join('/h', 'Library', 'Application Support', `dev.bugcaptor.${app}-zeta`, 'models', 'ggml-large-v3.bin')));

  const s = stage(t), dir = join(s.home, 'other app'), shared = ['first.bin', 'second.bin'].map((n) => join(dir, n)), [first, second] = shared;
  mkdirSync(dir);
  const last = () => s.calls().at(-1), said = `${SPOKEN} 둘째 줄`, without = (...names: string[]) => s.make({ shared, find: (n) => (names.includes(n) ? null : s.find(n)) });
  // 모델이 하나도 없으면 양쪽을 안내한다.
  const none = await s.make({ shared }).view();
  assert.equal(none.available, false); assert.match(none.reason, /small 모델이 없습니다.*large-v3/); assert.doesNotMatch(none.reason, /[\\/]|\.bin/);

  writeFileSync(first, ''); writeFileSync(second, 'ggml'); // 빈 파일은 모델이 아니다
  const d = without('whisper', 'ffmpeg');
  assert.deepEqual(await d.view(), { available: true, reason: '' });
  assert.deepEqual(s.calls(), [], '확인할 때는 변환도 모델 읽기도 하지 않는다');
  assert.equal(await d.transcribe(wav(30 * 16_000)), said);
  const head = (model: string) => ['-m', model, '-l', 'ko', '-f', join(last().out, 'audio.wav'), '-otxt', '-of', join(last().out, 'audio')];
  assert.deepEqual(last().args, [...head(second), '-nt', '-np']);
  writeFileSync(first, 'ggml');
  assert.equal(await d.transcribe(wav(30 * 16_000 + 1)), said);
  assert.deepEqual(last().args, [...head(first), '-np'], '30초가 넘으면 -nt를 뺀다');

  const lacking = without('whisper-cli');
  const v = await lacking.view();
  assert.equal(v.available, false); assert.match(v.reason, /whisper\.cpp를 설치/); assert.doesNotMatch(v.reason, /[\\/]|\.bin/);
  s.mode('cpp-broken');
  assert.match((await s.make({ shared }).view()).reason, /whisper\.cpp가 실행되지 않습니다.*whisper-cli --help/);
  s.install();
  assert.equal(await lacking.transcribe(wav()), said); assert.equal(last().cpp, false);
  assert.equal(await s.make({ shared }).transcribe(wav()), said); assert.equal(last().cpp, false);
  s.mode('ok');
  assert.equal(await s.make({ shared }).transcribe(wav()), said); assert.equal(last().cpp, true);
  for (const m of ['fail', 'skip']) { s.mode(m); await assert.rejects(s.make({ shared }).transcribe(wav()), (e) => status(502)(e) && /whisper\.cpp/.test((e as Error).message)); }

  // 남의 모델 폴더는 그대로 둔다.
  assert.deepEqual(readdirSync(dir).sort(), ['first.bin', 'second.bin']);
  for (const file of shared) assert.equal(readFileSync(file, 'utf8'), 'ggml');
  assert.deepEqual(s.left(), []);
});

test('데몬은 다른 앱의 모델을 찾아 쓰고, 강제로 꺼져도 다음 데몬이 CLI를 거둔다', { timeout: 60_000, skip: process.platform !== 'darwin' && 'Zeta 앱의 모델 폴더는 macOS에만 있다' }, async (t) => {
  const s = stage(t), [note, diary] = sharedModels(s.home), hub = await s.daemon('hub');
  for (const file of [diary, note]) {
    mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, 'ggml');
    assert.deepEqual(await hub.api('GET', '/dictation'), { available: true, reason: '' });
    const res = await send(hub, wav());
    assert.equal(res.status, 200); assert.deepEqual(await res.json(), { text: `${SPOKEN} 둘째 줄` });
    assert.equal(s.calls().at(-1).args[1], file);
  }
  const children = () => readdirSync(join(hub.data, 'children')).filter((n) => n.startsWith('dictation'));
  assert.deepEqual(children(), []);

  s.mode('hang');
  const cut = send(hub, wav()).catch(() => null);
  const { pid, helper } = await eventually(() => s.calls()[2], '강제로 끌 때의 변환');
  await eventually(() => children().length === 1, '실행 기록');
  await hub.signal('SIGKILL'); await cut;
  assert(!gone(pid)); assert.equal(s.left().length, 1);
  await hub.start();
  await eventually(() => gone(pid) && gone(helper), '남은 CLI의 종료');
  assert.deepEqual(s.left(), []); await eventually(() => !children().length, '실행 기록의 정리');
  await hub.stop();
  traceless(hub.data);
  for (const file of [note, diary]) { assert.deepEqual(readdirSync(join(file, '..')), ['ggml-large-v3.bin']); assert.equal(readFileSync(file, 'utf8'), 'ggml'); }
});

test('데몬은 한국어로 고정해 변환하고 음성과 글을 남기지 않는다', { timeout: 60_000 }, async (t) => {
  const s = stage(t), hub = await s.daemon('hub');
  const before = await hub.api('GET', '/dictation');
  assert.equal(before.available, false); assert.match(before.reason, /다국어 small 모델/);
  await refused(await send(hub, wav()), 503, /다국어 small 모델/);
  s.install();
  assert.deepEqual(await hub.api('GET', '/dictation'), { available: true, reason: '' });

  const ok = await send(hub, wav(120 * 16_000), { 'content-type': 'Audio/WAV; codecs=1' });
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ok.json(), { text: `${SPOKEN} 둘째 줄` });
  const [call] = s.calls();
  assert.equal(call.bytes, MAX_WAV);
  assert.deepEqual(call.args, [join(call.out, 'audio.wav'), '--model', s.model, '--language', 'ko', '--task', 'transcribe', '--fp16', 'False',
    '--condition_on_previous_text', 'False', '--verbose', 'False', '--output_format', 'txt', '--output_dir', call.out]);
  assert.equal(call.cwd, call.out);
  if (!windows) { assert.equal(call.dirMode, 0o700); assert.equal(call.fileMode, 0o600); }
  assert(!existsSync(call.out));

  // 막힌 요청은 CLI까지 가지 않는다.
  await refused(await send(hub, wav(), { 'x-aoz': '0' }), 403, /x-aoz/);
  await refused(await send(hub, wav(), { origin: 'https://example.invalid' }), 403, /다른 사이트/);
  await refused(await send(hub, wav(), { 'content-type': 'audio/webm' }), 415, /audio\/wav/);
  await refused(await send(hub, Buffer.from('RIFF0000WAVE')), 415, /PCM WAV/);
  await refused(await send(hub, Buffer.alloc(0)), 400, /크기를 확인/);
  await refused(await send(hub, wav(0)), 400, /소리가 없습니다/);
  await refused(await send(hub, wav(130 * 16_000)), 413, /120초/);
  const chunked = await new Promise<number>((done, no) => {
    const r = httpRequest(`${hub.origin}/api/dictation`, { method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'audio/wav', 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); done(res.statusCode!); });
    r.on('error', no); r.end(wav());
  });
  assert.equal(chunked, 400);
  assert.equal(s.calls().length, 1);

  // 실패한 까닭에 CLI의 출력을 옮기지 않는다. whisper는 변환하지 못하고도 0으로 끝날 수 있다.
  for (const m of ['fail', 'skip']) {
    s.mode(m);
    const res = await send(hub, wav()), text = await res.text();
    assert.equal(res.status, 502, text); assert(!text.includes(SPOKEN)); assert(!text.includes(s.home));
  }
  assert.deepEqual(s.left(), []);

  // 한 번에 하나만 변환하고, 끝나면 다시 받는다.
  s.mode('hang');
  const first = send(hub, wav());
  await eventually(() => s.calls().length === 4, '먼저 온 변환');
  await refused(await send(hub, wav()), 429, /잠시 뒤/);
  writeFileSync(join(s.home, 'release'), '');
  assert.equal((await first).status, 200);
  rmSync(join(s.home, 'release'));
  assert.equal(s.calls().length, 4); assert.deepEqual(s.left(), []);

  // 화면을 닫으면 멈추고 자리를 비운다.
  const leave = new AbortController(), left = fetch(`${hub.origin}/api/dictation`, { method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'audio/wav' }, body: new Uint8Array(wav()), signal: leave.signal }).catch(() => null);
  await eventually(() => s.calls().length === 5, '끊을 변환');
  leave.abort(); await left;
  await eventually(() => !s.left().length, '끊긴 변환의 정리');
  if (!windows) await eventually(() => gone(s.calls()[4].pid), '끊긴 CLI의 종료');

  // 변환 중에 데몬을 꺼도 남기지 않는다.
  const last = send(hub, wav()).catch(() => null);
  await eventually(() => s.calls().length === 6, '종료할 때의 변환');
  await hub.stop(); await last;
  if (!windows) { await eventually(() => gone(s.calls()[5].pid), '종료한 데몬의 CLI'); assert.deepEqual(s.left(), []); }
  traceless(hub.data);
  assert.equal(statSync(s.model).size, 5);
});
