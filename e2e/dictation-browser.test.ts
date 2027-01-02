import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture, project } from './fixture.ts';

/**
 * 실제 Chrome과 데몬으로 받아쓰기 화면을 처음부터 끝까지 지나간다. 마이크는 만들어 낸 소리, 브라우저의 음성 인식과 허브의 Whisper CLI는 대역이다.
 * 녹음, WAV 변환, 전송, 데몬의 검사와 CLI 실행, 입력창과 전송 버튼은 진짜다. 마이크를 열거나 음성을 밖으로 보내지 않는다.
 */
const SPOKEN = '허브가 받아쓴 글';
const KOREAN = { langs: ['ko-KR'], processLocally: true };

/** openai-whisper와 ffmpeg의 대역. mode가 hang이면 release 파일이 생길 때까지 끝나지 않는다. */
const CLI = `
const fs = require('node:fs'), path = require('node:path'), home = HOME, args = process.argv.slice(2);
if (args[0] === '-version' || args[0] === '--help') process.exit(0);
const mode = fs.readFileSync(path.join(home, 'mode'), 'utf8'), wav = fs.readFileSync(args[0]);
let loudest = 0;
for (let i = 44; i + 1 < wav.length; i += 2) loudest = Math.max(loudest, Math.abs(wav.readInt16LE(i)));
fs.appendFileSync(path.join(home, 'calls'), JSON.stringify({ pid: process.pid, rate: wav.readUInt32LE(24), seconds: (wav.length - 44) / 32000, loudest }) + '\\n');
if (mode === 'fail') process.exit(3);
const finish = () => { fs.writeFileSync(path.join(args[args.indexOf('--output_dir') + 1], 'audio.txt'), '${SPOKEN}\\n'); process.exit(0); };
if (mode === 'hang') setInterval(() => { if (fs.existsSync(path.join(home, 'release'))) finish(); }, 20); else finish();
`;

/** 화면의 코드보다 먼저 넣는 대역. 진짜 마이크와 음성 인식에는 닿을 수 없다. */
const FAKE = `
  window.net = []; window.mic = { asked: 0, error: '', tracks: [] };
  const send = window.fetch;
  window.fetch = (url, init) => { net.push((init?.method ?? 'GET') + ' ' + new URL(url, location.href).href); return send.call(window, url, init); };
  navigator.mediaDevices.getUserMedia = async () => {
    mic.asked++;
    if (mic.error) throw new DOMException('', mic.error);
    const audio = new AudioContext(), tone = audio.createOscillator(), out = audio.createMediaStreamDestination();
    tone.connect(out); tone.start(); await audio.resume();
    mic.tracks.push(...out.stream.getTracks());
    return out.stream;
  };
  window.sr = { status: 'available', asked: [], installs: [], made: [], remote: 0 };
  class Remote { start() { sr.remote++; } stop() {} abort() {} }
  class Engine {
    #local = false; stops = 0; aborts = 0;
    get processLocally() { return this.#local; }
    set processLocally(on) { this.#local = on; }
    static async available(options) { sr.asked.push(options); return sr.status; }
    static install(options) { sr.installs.push({ options, active: navigator.userActivation.isActive }); return new Promise((ok, no) => { sr.installed = ok; sr.refused = no; }); }
    start() { if (!this.#local) sr.remote++; sr.made.push(this); }
    stop() { this.stops++; }
    abort() { this.aborts++; }
  }
  window.SpeechRecognition = localStorage['test.unsupported'] ? undefined : Engine;
  window.webkitSpeechRecognition = Remote;
  // 실제 이벤트처럼 세션의 결과 목록 전체를 준다. 정리한 뒤에도 브라우저가 들고 있던 처리기를 부르는 경우까지 본다.
  const results = (list) => Object.assign({ length: list.length }, list.map(([transcript, isFinal = false]) => ({ 0: { transcript }, length: 1, isFinal })));
  window.hear = (...list) => sr.made.at(-1).onresult({ resultIndex: 0, results: results(list) });
  window.keep = () => { const { onresult, onend } = sr.made.at(-1); window.late = (...list) => { onresult({ resultIndex: 0, results: results(list) }); onend(); }; };
  window.hide = (on) => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => on }); document.dispatchEvent(new Event('visibilitychange')); };
`;

const CHAT = '.composer', TASK = '.panel form[data-row=reply]';
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

async function stage(t: TestContext, run: (s: Scene) => Promise<void>) {
  const f = fixture(t), script = join(f.home, 'fake-whisper.cjs'), model = join(f.home, '.cache', 'whisper', 'small.pt'), repo = join(f.home, 'repo');
  writeFileSync(script, CLI.replace('HOME', JSON.stringify(f.home)));
  for (const name of ['whisper-cli', 'whisper', 'ffmpeg']) f.shim(name, script);
  mkdirSync(join(model, '..'), { recursive: true }); mkdirSync(repo);
  writeFileSync(model, 'model');
  const mode = (m: string) => { rmSync(join(f.home, 'release'), { force: true }); writeFileSync(join(f.home, 'mode'), m); };
  mode('ok');
  const hub = await f.daemon('hub'), { devices } = await hub.api('GET', '/state');
  await hub.api('POST', '/setup', { done: true });
  const { id: pid } = await project(hub, devices[0].id, repo, '받아쓰기'), { id: other } = await hub.api('POST', '/projects', { name: '다른 프로젝트', backend: 'claude', folders: [] });
  await browser(f.home, hub.origin, async (b) => {
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE });
    const visit = async (path: string, at: string) => { await b.open(path); await b.wait(`document.readyState === 'complete' && location.pathname === ${JSON.stringify(path)} && !!${el(`${at} .dictation-mic`)}`, path); };
    /** 사람처럼 마우스로 누른다. 가려졌거나 화면 밖이면 눌리지 않고, 브라우저가 사용자의 동작으로 안다. */
    const press = async (selector: string, label?: string) => {
      const at = await eventually(() => b.js<{ x: number; y: number } | null>(`(() => {
        const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => !e.disabled && ${label === undefined ? 'true' : `e.textContent.trim() === ${JSON.stringify(label)}`});
        if (!e) return null;
        e.scrollIntoView({ block: 'nearest' });
        const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
        return e.contains(document.elementFromPoint(x, y)) ? { x, y } : null; })()`), `누를 수 있는 ${label ?? selector}`);
      for (const type of ['mousePressed', 'mouseReleased']) await b.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
    };
    const posts = (what: string) => b.js<number>(`net.filter((x) => x.startsWith('POST ') && x.endsWith(${JSON.stringify(what)})).length`);
    await run({ b, hub, pid, other, model, mode, visit, press, posts,
      release: () => writeFileSync(join(f.home, 'release'), ''),
      calls: () => existsSync(join(f.home, 'calls')) ? readFileSync(join(f.home, 'calls'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [],
      left: () => readdirSync(f.home).filter((n) => n.startsWith('aoz-dictation-')),
      value: (at) => b.js(`${el(`${at} textarea`)}.value`),
      draft: async (at, text, from, to = from) => { await b.fill(`${at} textarea`, text); await b.js(`${el(`${at} textarea`)}.setSelectionRange(${from}, ${to})`); },
      choose: async (at, label) => { await press(`${at} .dictation-mic`); await press(`${at} .dictation-ways button`, label); },
      status: (at, text) => b.text(`${at} .dictation`, text),
      closed: (at) => b.wait(`!${el(`${at} .dictation`)}`, '받아쓰기 상자가 닫힘'),
      said: async () => (await hub.api('GET', `/projects/${pid}/messages`)).filter((m: { role: string }) => m.role === 'user').map((m: { body: string }) => m.body),
    });
    // 어떤 경우에도 기기 밖에서 처리하는 인식은 시작하지 않고, 요청은 이 데몬으로만 간다.
    assert.equal(await b.js('sr.remote'), 0);
    assert.deepEqual(await b.js(`net.filter((x) => !x.split(' ')[1].startsWith(location.origin + '/'))`), []);
  });
}
interface Scene {
  b: Browser; hub: Awaited<ReturnType<ReturnType<typeof fixture>['daemon']>>; pid: string; other: string; model: string;
  mode: (m: string) => void; release: () => void; calls: () => { pid: number; rate: number; seconds: number; loudest: number }[]; left: () => string[];
  visit: (path: string, at: string) => Promise<void>; press: (selector: string, label?: string) => Promise<void>; posts: (what: string) => Promise<number>;
  value: (at: string) => Promise<string>; draft: (at: string, text: string, from: number, to?: number) => Promise<void>;
  choose: (at: string, label: string) => Promise<void>; status: (at: string, text: string) => Promise<void>; closed: (at: string) => Promise<void>; said: () => Promise<string[]>;
}
const LISTEN = '듣기 시작', RECORD = '녹음 시작';
const timeout = 120_000;

test('기기 내 인식: 대화 초안의 커서에 확정된 글만 한 번 넣고, 보내기는 사람이 누를 때만 한다', { timeout }, (t) => stage(t, async ({ b, pid, visit, press, choose, status, closed, value, draft, posts, said }) => {
  await visit(`/p/${pid}`, CHAT);
  await draft(CHAT, '앞글 뒷글', 2);

  // 처음 누르면 방식과 처리하는 곳을 알려 줄 뿐 아무것도 시작하지 않는다.
  await press(`${CHAT} .dictation-mic`);
  await status(CHAT, '마치면 이 Office 허브로 음성을 보내 변환합니다. 그 전에는 보내지 않습니다.');
  await status(CHAT, '브라우저가 이 기기 안에서만 음성을 처리합니다.');
  assert.deepEqual(await b.js('[sr.asked, sr.made.length, sr.installs.length, mic.asked]'), [[KOREAN], 0, 0, 0]);
  await press(`${CHAT} .dictation-mic`); await closed(CHAT);

  await choose(CHAT, LISTEN);
  await status(CHAT, '마이크를 준비하는 중');
  assert.deepEqual(await b.js('(({ lang, processLocally, interimResults }) => [lang, processLocally, interimResults])(sr.made[0])'), ['ko-KR', true, true]);
  await b.js('sr.made[0].onstart()');
  await status(CHAT, '듣는 중');
  const heard = `${el(`${CHAT} .dictation-text`)}.textContent`;
  await b.js(`hear(['안녕'])`); await b.wait(`${heard} === '안녕'`, '임시 글');
  await b.js(`hear(['안녕하세요', true], ['오늘'])`); await b.js(`hear(['안녕하세요', true], ['오늘은'])`);
  await b.wait(`${heard} === '안녕하세요 오늘은'`, '고쳐진 글이 겹치지 않음');
  assert.equal(await value(CHAT), '앞글 뒷글', '듣는 동안 초안을 건드리지 않는다');
  assert.equal(await b.js(`${el(`${CHAT} [aria-label="보내기"]`)}.disabled`), true);

  // 듣는 동안에도 고칠 수 있고 Enter로 보내지지 않는다. 넣는 자리는 마칠 때의 커서다.
  await draft(CHAT, '고친 앞글 뒷글', 5);
  await b.js(`${el(`${CHAT} textarea`)}.focus()`);
  for (const type of ['keyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await press(`${CHAT} .dictation button`, '마치기');
  await status(CHAT, '마무리하는 중');
  assert.equal(await b.js('sr.made[0].stops'), 1);
  await b.js(`hear(['안녕하세요', true], ['오늘은 맑습니다', true]); keep(); sr.made[0].onend()`);
  await closed(CHAT);
  assert.equal(await value(CHAT), '고친 앞글 안녕하세요 오늘은 맑습니다 뒷글');
  await b.js(`late(['늦은 글', true])`);
  assert.equal(await value(CHAT), '고친 앞글 안녕하세요 오늘은 맑습니다 뒷글', '끝난 뒤의 결과는 버린다');
  assert.equal(await b.js(`localStorage.getItem('draft:${pid}')`), await value(CHAT), '초안으로 저장된다');
  assert.equal(await posts('/messages'), 0); assert.deepEqual(await said(), []);

  await draft(CHAT, `${await value(CHAT)} 직접 고침`, 0);
  await press(`${CHAT} [aria-label="보내기"]`);
  await b.wait(`${el(`${CHAT} textarea`)}.value === ''`, '보낸 뒤 비움');
  assert.deepEqual(await said(), ['고친 앞글 안녕하세요 오늘은 맑습니다 뒷글 직접 고침']);
  assert.equal(await posts('/messages'), 1);
  assert.deepEqual([await b.js('mic.asked'), await posts('/dictation')], [0, 0], '허브로는 음성을 보내지 않는다');
}));

test('기기 내 인식: 취소, 거부, 오류, 화면 이동에서 초안을 지키고 허브로 바꾸지 않는다', { timeout }, (t) => stage(t, async ({ b, pid, other, visit, press, choose, status, closed, value, draft, posts }) => {
  await visit(`/p/${pid}`, CHAT);
  await draft(CHAT, '쓰던 글', 4);
  const listen = async () => { await choose(CHAT, LISTEN); await status(CHAT, '마이크를 준비하는 중'); };

  await listen();
  await b.js(`sr.made.at(-1).onstart(); hear(['버릴 말', true]); keep()`);
  await press(`${CHAT} .dictation button`, '취소'); await closed(CHAT);
  await b.js(`late(['늦은 글', true])`);
  assert.deepEqual([await value(CHAT), await b.js('sr.made.at(-1).aborts')], ['쓰던 글', 1]);

  for (const [error, text] of [['not-allowed', '마이크를 쓸 수 없게 막혀 있습니다'], ['network', '음성을 외부 서비스로 대신 보내지 않습니다'], ['language-not-supported', '다른 받아쓰기 방식을 쓸 수 있으면']]) {
    await listen();
    await b.js(`sr.made.at(-1).onerror({ error: '${error}' })`);
    await status(CHAT, text!);
    assert.equal(await b.js(`${el(`${CHAT} .dictation [role=alert]`)} !== null`), true);
    assert.equal(await value(CHAT), '쓰던 글');
    await press(`${CHAT} .dictation button`, '닫기'); await closed(CHAT);
  }
  // 끝까지 확정되지 않은 말은 넣지 않고 보여 준다.
  await listen();
  await b.js(`sr.made.at(-1).onstart(); hear(['확정', true], ['미확정']); sr.made.at(-1).onerror({ error: 'audio-capture' })`);
  await status(CHAT, '확정되지 않은 말: 미확정');
  assert.equal(await value(CHAT), '쓰던 글 확정');

  // 탭을 숨기면 마이크를 놓고, 그때까지 확정된 글만 남긴다.
  await press(`${CHAT} .dictation button`, '닫기'); await listen();
  await b.js(`sr.made.at(-1).onstart(); hear(['숨김', true]); hide(true); hide(false)`);
  await status(CHAT, '화면을 벗어나 받아쓰기를 멈췄습니다');
  assert.deepEqual([await value(CHAT), await b.js('sr.made.at(-1).aborts')], ['쓰던 글 확정 숨김', 1]);

  // 다른 프로젝트로 옮긴 뒤의 결과는 어느 초안에도 섞이지 않는다.
  await press(`${CHAT} .dictation button`, '닫기'); await listen();
  await b.js(`sr.made.at(-1).onstart(); hear(['아직'] ); keep()`);
  await press(`a[href="/p/${other}"]`);
  await b.wait(`location.pathname === '/p/${other}' && ${el(`${CHAT} textarea`)}?.value === ''`, '다른 프로젝트');
  await b.js(`late(['늦은 글', true])`);
  assert.deepEqual([await value(CHAT), await b.js('sr.made.at(-1).aborts')], ['', 1]);
  assert.equal(await b.js(`localStorage.getItem('draft:${pid}')`), '쓰던 글 확정 숨김');
  assert.deepEqual([await b.js('mic.asked'), await posts('/dictation'), await posts('/messages')], [0, 0, 0]);
}));

test('한국어 모델은 누를 때만 설치하고, 두 방식은 서로의 지원과 오류에 영향을 주지 않는다', { timeout }, (t) => stage(t, async ({ b, pid, model, mode, visit, press, choose, status, closed, value, posts }) => {
  await visit(`/p/${pid}`, CHAT);
  const ways = async () => b.js<string[]>(`[...document.querySelectorAll('${CHAT} .dictation-ways button')].map((e) => e.textContent.trim())`);
  const open = async (text: string) => { await press(`${CHAT} .dictation-mic`); await status(CHAT, text); await status(CHAT, '마치면 이 Office 허브로'); };
  const shut = async () => { await press(`${CHAT} .dictation button`, '닫기'); await closed(CHAT); };

  await b.js(`sr.status = 'downloadable'`);
  await open('한국어 음성 모델을 설치해야 합니다');
  assert.deepEqual(await ways(), [RECORD, '한국어 모델 설치']);
  await shut(); await open('한국어 음성 모델을 설치해야 합니다');
  assert.equal(await b.js('sr.installs.length'), 0, '상자를 여는 것만으로 설치하지 않는다');
  // 거부하면 안내하고 다시 누를 수 있다.
  await press(`${CHAT} .dictation-ways button`, '한국어 모델 설치');
  await status(CHAT, '한국어 모델을 설치하는 중입니다');
  assert.deepEqual(await ways(), [RECORD], '설치하는 동안에도 허브는 고를 수 있다');
  await b.js(`sr.refused(new DOMException('', 'NotAllowedError'))`);
  await status(CHAT, '설치를 허용하지 않았습니다');
  // 상자를 닫았다 열어도 설치는 한 번이고, 끝나도 듣기를 시작하지 않는다.
  await press(`${CHAT} .dictation-ways button`, '한국어 모델 설치');
  await status(CHAT, '한국어 모델을 설치하는 중입니다');
  await shut(); await open('한국어 모델을 설치하는 중입니다');
  await b.js(`sr.status = 'available'; sr.installed(true)`);
  await status(CHAT, '브라우저가 이 기기 안에서만 음성을 처리합니다');
  assert.deepEqual(await ways(), [RECORD, LISTEN]);
  assert.deepEqual(await b.js('sr.installs'), Array(2).fill({ options: KOREAN, active: true }), '누른 그 자리에서 기기 내 한국어만 요청한다');
  assert.deepEqual(await b.js('[sr.made.length, mic.asked]'), [0, 0]);
  await shut();

  await b.js(`sr.status = 'downloading'`);
  await open('내려받는 중입니다');
  assert.deepEqual(await ways(), [RECORD, '다시 확인']);
  await b.js(`sr.status = 'unavailable'`);
  await press(`${CHAT} .dictation-ways button`, '다시 확인');
  await status(CHAT, '기기 안에서 한국어를 받아쓰지 못합니다. 다른 받아쓰기 방식을 쓸 수 있으면');
  assert.deepEqual(await ways(), [RECORD], '기기 내 인식만 막힌다');
  await shut();

  // 외부로 보내는 인식만 있는 브라우저. 허브는 그대로 쓸 수 있다.
  await b.js(`localStorage['test.unsupported'] = '1'`);
  await visit(`/p/${pid}`, CHAT);
  await open('음성을 외부로 보내지 않도록 이 방식만 막았습니다');
  assert.deepEqual(await ways(), [RECORD]);
  await press(`${CHAT} .dictation-ways button`, RECORD); await status(CHAT, '녹음 중');
  await b.wait(`${el(`${CHAT} .dictation-time`)}?.textContent.startsWith('0:01')`, '1초 녹음');
  await press(`${CHAT} .dictation button`, '마치기'); await closed(CHAT);
  assert.equal(await value(CHAT), SPOKEN);

  // 허브가 실패하거나 준비되지 않아도 기기 내 인식을 저절로 시작하지 않고, 고르면 쓸 수 있다.
  await b.js(`delete localStorage['test.unsupported']`);
  await visit(`/p/${pid}`, CHAT);
  await b.fill(`${CHAT} textarea`, '');
  await b.js(`mic.error = 'NotAllowedError'`);
  await choose(CHAT, RECORD); await status(CHAT, '마이크를 쓸 수 없게 막혀 있습니다'); await shut();
  await b.js(`mic.error = ''`); mode('fail');
  await choose(CHAT, RECORD); await status(CHAT, '녹음 중');
  await b.wait(`${el(`${CHAT} .dictation-time`)}?.textContent.startsWith('0:01')`, '1초 녹음');
  await press(`${CHAT} .dictation button`, '마치기');
  await status(CHAT, '음성을 글로 바꾸지 못했습니다'); await shut();
  rmSync(model);
  await press(`${CHAT} .dictation-mic`);
  await status(CHAT, '허브 컴퓨터에 받아쓰기 준비가 필요합니다'); await status(CHAT, '이 기기 안에서만');
  assert.deepEqual(await ways(), [LISTEN]);
  assert.equal(await b.js('sr.made.length'), 0);
  await press(`${CHAT} .dictation-ways button`, LISTEN);
  await b.js(`sr.made[0].onstart(); hear(['기기에서', true]); sr.made[0].onend()`);
  await closed(CHAT);
  assert.deepEqual([await value(CHAT), await posts('/messages')], ['기기에서', 0]);
}));

test('허브 방식: 마친 녹음만 한 번 보내 원래 초안에 넣고, 변환 중에는 탭을 숨겨도 이어 간다', { timeout }, (t) => stage(t, async ({ b, pid, other, mode, release, calls, left, visit, press, choose, status, closed, value, draft, posts, said }) => {
  await visit(`/p/${pid}`, CHAT);
  await draft(CHAT, '앞글 골라 둔 글', 3, 9);
  const freed = `mic.tracks.length > 0 && mic.tracks.every((x) => x.readyState === 'ended')`;
  const record = async () => {
    await choose(CHAT, RECORD); await status(CHAT, '녹음 중');
    await b.wait(`/^0:0[1-9]/.test(${el(`${CHAT} .dictation-time`)}?.textContent)`, '1초 녹음');
  };
  const convert = async () => { const n = calls().length; await record(); await press(`${CHAT} .dictation button`, '마치기'); await status(CHAT, '허브에서 변환하는 중'); return (await eventually(() => calls()[n], '변환 시작')).pid; };

  mode('hang');
  await record();
  assert.deepEqual([await posts('/dictation'), calls().length], [0, 0], '녹음하는 동안에는 보내지 않는다');
  // 빠르게 두 번 눌러도 한 번만 보낸다.
  await b.js(`(() => { const e = [...document.querySelectorAll('${CHAT} .dictation button')].find((e) => e.textContent.trim() === '마치기'); e.click(); e.click(); ${el(`${CHAT} .dictation-mic`)}.click(); })()`);
  await status(CHAT, '허브에서 변환하는 중'); await status(CHAT, '다른 탭을 봐도 이어지지만');
  await eventually(() => calls().length, '변환 시작');
  assert.equal(await b.js(freed), true, '변환하는 동안 마이크를 쓰지 않는다');
  assert.equal(await b.js(`${el(`${CHAT} [aria-label="보내기"]`)}.disabled`), true);
  await b.js('hide(true)');
  await status(CHAT, '허브에서 변환하는 중');
  release();
  await closed(CHAT); await b.js('hide(false)');
  assert.equal(await value(CHAT), `앞글 골라 둔 글 ${SPOKEN}`, '숨긴 동안 끝난 글도 원래 초안에 들어간다');
  assert.deepEqual([await posts('/dictation'), calls().length], [1, 1]);
  const { rate, seconds, loudest } = calls()[0]!;
  assert.equal(rate, 16000); assert.ok(seconds > 0.8 && seconds < 20, `${seconds}초`); assert.ok(loudest > 1000, '만들어 낸 소리가 들어 있다');

  // 준비와 녹음 중에 숨기면 버린다.
  await record();
  await b.js('hide(true); hide(false)');
  await status(CHAT, '녹음을 버렸습니다. 허브로 보내지 않았습니다'); assert.equal(await b.js(freed), true);
  await press(`${CHAT} .dictation button`, '닫기');
  await b.js(`window.ask = navigator.mediaDevices.getUserMedia; navigator.mediaDevices.getUserMedia = async () => { await new Promise((ok) => { window.allow = ok; }); return ask(); }`);
  await choose(CHAT, RECORD); await status(CHAT, '마이크를 준비하는 중');
  await b.js('hide(true); hide(false); allow(); navigator.mediaDevices.getUserMedia = ask; true');
  await status(CHAT, '녹음을 버렸습니다');
  await b.wait(`mic.tracks.length === 3 && ${freed}`, '늦게 허용한 마이크도 놓음');
  assert.equal(await posts('/dictation'), 1);
  await press(`${CHAT} .dictation button`, '닫기');

  // 변환 중의 취소, 화면 이동, 페이지를 떠나는 일은 허브의 CLI까지 멈춘다.
  mode('hang');
  const before = await value(CHAT);
  const ended = async (cli: number, label: string) => { await eventually(() => gone(cli) && !left().length, label); };
  let cli = await convert();
  await press(`${CHAT} .dictation button`, '취소'); await closed(CHAT); await ended(cli, '취소한 변환의 정리');
  cli = await convert();
  await b.js('hide(true)');
  await b.js(`dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); hide(false)`);
  await status(CHAT, '허브의 변환을 취소했습니다'); await ended(cli, '숨긴 채 떠난 변환의 정리');
  await press(`${CHAT} .dictation button`, '닫기');
  cli = await convert();
  await press(`a[href="/p/${other}"]`);
  await b.wait(`location.pathname === '/p/${other}' && !!${el(`${CHAT} textarea`)}`, '다른 프로젝트');
  await ended(cli, '화면을 옮긴 변환의 정리');
  assert.deepEqual([await value(CHAT), await b.js(`localStorage.getItem('draft:${pid}')`)], ['', before]);
  await visit(`/p/${pid}`, CHAT);
  cli = await convert();
  await b.open(`/p/${other}`);
  await ended(cli, '페이지를 떠난 변환의 정리');
  await visit(`/p/${pid}`, CHAT);
  assert.equal(await value(CHAT), before);

  // 모두 취소한 뒤에도 다시 쓸 수 있고, 어느 것도 저절로 전송되지 않는다.
  mode('ok');
  await record(); await press(`${CHAT} .dictation-mic`); await closed(CHAT);
  assert.equal(await value(CHAT), `${before} ${SPOKEN}`);
  assert.deepEqual(await said(), []);
  assert.deepEqual(left(), []); assert.ok(calls().every((c) => gone(c.pid)), 'CLI가 남지 않는다');
}));

test('작업의 후속 지시에도 두 방식으로 넣고 지시하기를 눌러야 보낸다', { timeout }, (t) => stage(t, async ({ b, hub, pid, mode, calls, left, visit, press, choose, status, closed, value, draft, posts }) => {
  const { id } = await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title: '끝난 작업', instructions: 'Fixture job: first' });
  await eventually(async () => (await hub.api('GET', `/tasks/${id}`)).task.status === 'done', '작업 완료');
  await visit(`/p/${pid}/tasks/${id}`, TASK);
  await draft(TASK, 'Fixture job: second\n', 20);

  await choose(TASK, LISTEN);
  assert.equal(await b.js(`!!${el(`${CHAT} .dictation`)}`), false, '대화 입력창에는 나오지 않는다');
  // 마이크는 하나다. 다른 입력창에서 시작하면 먼저 것을 지킨다.
  await b.wait('!!sr.made[0]', '인식 시작');
  await b.js('sr.made[0].onstart()');
  await choose(CHAT, RECORD); await status(CHAT, '이미 다른 받아쓰기가 진행 중입니다'); await press(`${CHAT} .dictation button`, '닫기');
  await b.js(`hear(['기기로 지시', true])`);
  assert.equal(await b.js(`${el(`${TASK} button.primary[title]`)}.disabled`), true);
  await press(`${TASK} .dictation button`, '마치기'); await b.js('sr.made[0].onend()'); await closed(TASK);
  assert.equal(await value(TASK), 'Fixture job: second\n기기로 지시');

  const record = async () => { await choose(TASK, RECORD); await status(TASK, '녹음 중'); await b.wait(`/^0:0[1-9]/.test(${el(`${TASK} .dictation-time`)}?.textContent)`, '1초 녹음'); await press(`${TASK} .dictation button`, '마치기'); };
  await record(); await closed(TASK);
  assert.equal(await value(TASK), `Fixture job: second\n기기로 지시 ${SPOKEN}`);
  assert.deepEqual([await value(CHAT), await posts('/send')], ['', 0]);

  // 변환 중에 입력창이 사라지면 취소하고, 다른 입력창에 넣지 않는다.
  mode('hang');
  await record(); await status(TASK, '허브에서 변환하는 중');
  const cli = (await eventually(() => calls()[1], '변환 시작')).pid;
  await press('.panel .backlink');
  await b.wait(`!${el(TASK)}`, '작업 목록'); await eventually(() => gone(cli) && !left().length, '사라진 입력창의 변환 정리');
  assert.equal(await value(CHAT), '');

  await visit(`/p/${pid}/tasks/${id}`, TASK);
  await b.js('sr.made.length = 0');
  await draft(TASK, 'Fixture job: second\n', 20);
  await choose(TASK, LISTEN); await b.wait('!!sr.made[0]', '인식 시작'); await b.js(`sr.made[0].onstart(); hear(['보낼 지시', true]); sr.made[0].onend()`); await closed(TASK);
  await press(`${TASK} button.primary`, '이어서 지시');
  await b.wait(`${el(`${TASK} textarea`)}.value === ''`, '보낸 뒤 비움');
  assert.equal(await posts('/send'), 1);
  await b.text('.panel .log', '보낼 지시');
}));

test('좁은 휴대전화 화면에서도 받아쓰기 상자와 기존 버튼이 넘치지 않는다', { timeout }, (t) => stage(t, async ({ b, pid, visit, press, status, closed, value, draft, said }) => {
  for (const [width, height] of [[360, 640], [320, 568]] as const) {
    await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
    await visit(`/p/${pid}`, CHAT);
    const fits = async (label: string) => assert.deepEqual(await b.js(`[...document.querySelectorAll('${CHAT} button, ${CHAT} textarea')].filter((e) => {
      const r = e.getBoundingClientRect(); return !e.hidden && r.width > 0 && (r.left < 0 || r.right > innerWidth + .5 || r.bottom > innerHeight + .5 && !e.closest('.dictation.choose')); }).map((e) => e.ariaLabel || e.textContent).concat(document.documentElement.scrollWidth > innerWidth ? ['가로 넘침'] : [])`), [], `${width}px ${label}`);
    await draft(CHAT, '좁은 화면', 5); await fits('처음');
    await press(`${CHAT} .dictation-mic`); await status(CHAT, '마치면 이 Office 허브로'); await status(CHAT, '이 기기 안에서만'); await fits('방식 고르기');
    await press(`${CHAT} .dictation-ways button`, LISTEN);
    await b.js(`sr.made.at(-1).onstart(); hear(['${'길게 이어지는 말 '.repeat(40)}', true], ['임시'])`); await status(CHAT, '임시'); await fits('듣는 중');
    await press(`${CHAT} .dictation button`, '취소'); await closed(CHAT);
    await press(`${CHAT} .dictation-mic`); await press(`${CHAT} .dictation-ways button`, RECORD); await status(CHAT, '녹음 중'); await fits('녹음 중');
    await press(`${CHAT} .dictation button`, '취소'); await closed(CHAT);
    // 기존 버튼: 파일 고르기를 열고, 쓴 글을 보낸다.
    await b.js(`window.picked = 0; ${el(`${CHAT} input[type=file]`)}.click = () => { picked++; }`);
    await press(`${CHAT} [aria-label="미디어 보내기"]`); assert.equal(await b.js('picked'), 1);
    await press(`${CHAT} [aria-label="보내기"]`); await b.wait(`${el(`${CHAT} textarea`)}.value === ''`, '보낸 뒤 비움');
    assert.equal(await value(CHAT), '');
  }
  assert.deepEqual(await said(), ['좁은 화면', '좁은 화면']);
}));
