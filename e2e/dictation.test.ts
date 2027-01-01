import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { browserDictationIssue, dictationIssue, startDictation, type Dictation } from '../web/dictation.js';

// 브라우저의 인식기를 대역으로 바꾼다. 마이크를 열거나 소리를 보내지 않는다.
type Words = [text: string, final?: boolean];
class Recognizer {
  static made: Recognizer[] = [];
  static failure: Error | null = null;
  static asked: unknown[] = [];
  static installs = 0;
  static answer: () => unknown = () => 'available';
  static available(options: unknown): unknown { Recognizer.asked.push(options); return Recognizer.answer(); }
  static install() { Recognizer.installs++; return Promise.resolve(true); }
  #local = false;
  get processLocally() { return this.#local; }
  set processLocally(on: boolean) { this.#local = on; this.calls.push(`local ${on}`); }
  lang = ''; continuous = false; interimResults = false;
  calls: string[] = [];
  onstart: (() => void) | null = null;
  onresult: ((e: object) => void) | null = null;
  onnomatch: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() { Recognizer.made.push(this); }
  start() { assert.equal(this.processLocally, true, '기기 안 처리를 켜지 않고 시작하면 안 된다'); this.calls.push('start'); if (Recognizer.failure) throw Recognizer.failure; }
  stop() { this.calls.push('stop'); }
  abort() { this.calls.push('abort'); }
  /** 실제 이벤트처럼 세션의 결과 목록 전체를 준다. 목록은 배열이 아니다. */
  hear(...list: Words[]) {
    const results = Object.assign({ length: list.length }, list.map(([transcript, isFinal = false]) => ({ 0: { transcript, confidence: 0 }, length: 1, isFinal })));
    this.onresult?.({ resultIndex: 0, results });
  }
  /** 정리한 뒤에도 브라우저가 들고 있던 처리기를 부르는 경우까지 본다. */
  handlers() { const { onstart, onresult, onnomatch, onerror, onend } = this; return { onstart, onresult, onnomatch, onerror, onend }; }
}

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0.0.0 Safari/537.36', ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) Chrome/143.0.0.0 Mobile Safari/537.36';
const settle = () => new Promise<void>((ok) => setImmediate(ok));

function browser(t: TestContext, over: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = { isSecureContext: true, SpeechRecognition: Recognizer, webkitSpeechRecognition: undefined, navigator: { userAgent: CHROME }, ...over };
  const before = Object.keys(values).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(values)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  Recognizer.made = []; Recognizer.failure = null; Recognizer.asked = []; Recognizer.installs = 0; Recognizer.answer = () => 'available';
  const open: Dictation[] = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    for (const d of open) d.abort();
    for (const [k, d] of before) if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
  });
  return (on: { start?: () => void; text?: () => void; end?: () => void } = {}) => {
    const log: unknown[][] = [], count = Recognizer.made.length;
    const dictation = startDictation({
      onStart() { log.push(['start']); on.start?.(); },
      onText(...text) { log.push(['text', ...text]); on.text?.(); },
      onEnd(...message) { log.push(['end', ...message]); on.end?.(); },
    });
    open.push(dictation);
    return { dictation, log, engine: Recognizer.made[count]!, ends: () => log.filter(([k]) => k === 'end').map(([, m]) => m as string), last: () => log.at(-1) };
  };
}

test('쓸 수 없는 환경에서는 한국어 이유와 대안을 주고 시작해도 던지지 않는다', async (t) => {
  const start = browser(t);
  assert.equal(dictationIssue(), '');
  Object.assign(globalThis, { SpeechRecognition: undefined, webkitSpeechRecognition: Recognizer });
  assert.equal(dictationIssue(), '', '접두사가 붙은 이름도 쓴다');
  start().dictation.abort();
  assert.equal(Recognizer.made.length, 1);

  for (const [change, reason] of [[{ webkitSpeechRecognition: undefined }, /지원하지 않습니다/], [{ isSecureContext: false }, /https/]] as const) {
    Object.assign(globalThis, change);
    assert.match(dictationIssue(), reason);
    assert.match(dictationIssue(), /키보드의 받아쓰기/);
    const s = start();
    assert.deepEqual(s.log, [], '반환값을 받기 전에는 부르지 않는다');
    s.dictation.stop();
    await settle();
    assert.deepEqual(s.log, [['end', dictationIssue()]]);
  }
  assert.equal(Recognizer.made.length, 1, '쓸 수 없으면 인식기를 만들지 않는다');
});

test('누른 자리에서 한국어 이어 듣기를 시작하고 확정과 임시 글을 겹치지 않게 전한다', (t) => {
  const s = browser(t)(), { engine } = s;
  assert.deepEqual(engine.calls, ['local true', 'start'], '클릭 처리 안에서 동기로 시작한다');
  assert.deepEqual([engine.lang, engine.continuous, engine.interimResults], ['ko-KR', true, true]);
  assert.deepEqual(s.log, []);
  engine.onstart!(); engine.onstart!();
  assert.deepEqual(s.log, [['start']]);

  const heard = (...list: Words[]) => { engine.hear(...list); return s.last()!.slice(1); };
  assert.deepEqual(heard(['안녕하'], ['세요']), ['', '안녕하세요']);
  assert.deepEqual(heard(['안녕하세요', true]), ['안녕하세요', '']);
  assert.deepEqual(heard(['안녕하세요', true]), ['안녕하세요', ''], '같은 결과가 다시 와도 쌓지 않는다');
  assert.deepEqual(heard(['안녕하세요', true], [' 작업을'], [' 시작']), ['안녕하세요', '작업을 시작']);
  assert.deepEqual(heard(['안녕하세요', true], [' 작업을 시작해', true]), ['안녕하세요 작업을 시작해', '']);
  assert.deepEqual(heard(['안녕하세요', true], [' 작업을 시작해', true], ['작업을 시작해', true], [' ', true]), ['안녕하세요 작업을 시작해 작업을 시작해', ''], '실제로 되풀이한 말은 지킨다');
  engine.onnomatch!(); engine.onend!();
  assert.deepEqual(s.ends(), ['']);
  assert.deepEqual(engine.calls, ['local true', 'start'], '끝나도 다시 시작하지 않는다');
});

test('Android에서는 한 마디만 듣고 앞말을 되풀이한 결과를 겹쳐 쌓지 않는다', (t) => {
  const s = browser(t, { navigator: { userAgent: ANDROID } })(), { engine } = s;
  assert.equal(engine.continuous, false);
  engine.hear(['오늘', true]);
  engine.hear(['오늘', true], ['오늘 할 일']);
  engine.hear(['오늘', true], ['오늘 할 일', true], ['오늘 할 일', true]);
  engine.onend!();
  assert.deepEqual(s.log, [['start'], ['text', '오늘', ''], ['text', '오늘', '할 일'], ['text', '오늘 할 일', ''], ['end', '']], '시작 이벤트가 빠져도 onStart가 먼저다');
});

test('멈추면 마지막 결과를 받은 뒤 한 번만 끝내고 늦은 이벤트는 버린다', (t) => {
  const s = browser(t)(), { engine } = s;
  engine.onstart!();
  engine.hear(['마지막']);
  const late = engine.handlers();
  s.dictation.stop(); s.dictation.stop();
  assert.deepEqual(engine.calls, ['local true', 'start', 'stop']);
  assert.deepEqual(s.ends(), []);
  engine.hear(['마지막 말', true]);
  engine.onend!();
  assert.deepEqual(s.log.slice(-2), [['text', '마지막 말', ''], ['end', '']]);

  const count = s.log.length;
  late.onresult!({ results: [] }); late.onend!(); late.onerror!({ error: 'network' });
  engine.hear(['늦은 말', true]);
  s.dictation.stop(); s.dictation.abort();
  t.mock.timers.tick(60_000);
  assert.equal(s.log.length, count);
  assert.deepEqual(engine.calls, ['local true', 'start', 'stop']);
});

test('브라우저가 종료를 알리지 않아도 정해진 시간 뒤 끝내고 마이크를 놓는다', (t) => {
  const start = browser(t);
  for (const [words, message] of [[['끝난 말', true], /^$/], [['덜 끝난 말'], /확정하지 못하고/]] as [Words, RegExp][]) {
    const s = start();
    s.engine.onstart!();
    s.engine.hear(words);
    s.dictation.stop();
    t.mock.timers.tick(4999);
    assert.deepEqual(s.ends(), []);
    t.mock.timers.tick(1);
    assert.equal(s.ends().length, 1);
    assert.match(s.ends()[0]!, message);
    assert.deepEqual(s.engine.calls, ['local true', 'start', 'stop', 'abort']);
  }
});

test('권한을 묻는 사이 멈추면 듣는 중으로 알리지 않는다', (t) => {
  const s = browser(t)();
  s.dictation.stop();
  s.engine.onstart!();
  assert.deepEqual(s.engine.calls, ['local true', 'start', 'stop', 'stop']);
  s.engine.onend!();
  assert.deepEqual(s.log, [['end', '']]);
});

test('취소하면 콜백 없이 마이크를 놓고 바로 새로 시작할 수 있다', async (t) => {
  const start = browser(t);
  for (const stopFirst of [false, true]) {
    const s = start();
    s.engine.onstart!();
    const late = s.engine.handlers();
    if (stopFirst) s.dictation.stop();
    s.dictation.abort(); s.dictation.abort();
    assert.equal(s.engine.calls.filter((c) => c === 'abort').length, 1);
    late.onstart!(); late.onresult!({ results: [] }); late.onerror!({ error: 'aborted' }); late.onend!();
    s.engine.hear(['늦은 말', true]);
    t.mock.timers.tick(60_000);
    assert.deepEqual(s.log, [['start']]);
  }
  const inside: { dictation?: Dictation } = {}, s = start({ start: () => inside.dictation!.abort() });
  inside.dictation = s.dictation;
  s.engine.hear(['첫 말']);
  assert.deepEqual(s.log, [['start']], 'onStart 안에서 취소해도 뒤따르는 글을 전하지 않는다');

  Object.assign(globalThis, { isSecureContext: false });
  const blocked = start();
  blocked.dictation.abort();
  await settle();
  assert.deepEqual(blocked.log, [], '시작하지 못한 세션도 취소하면 조용하다');
});

test('진행 중에 또 시작하면 새 요청만 실패하고 앞 세션은 이어진다', async (t) => {
  const start = browser(t), first = start();
  first.engine.onstart!();
  const second = start();
  second.dictation.stop();
  await settle();
  second.dictation.abort();
  assert.equal(second.log.length, 1);
  assert.match(second.ends()[0]!, /이미 다른 받아쓰기/);
  assert.equal(Recognizer.made.length, 1);
  assert.deepEqual(first.engine.calls, ['local true', 'start']);

  first.engine.hear(['계속', true]);
  let next: ReturnType<typeof start> | undefined;
  first.dictation.stop();
  first.engine.onend!();
  assert.deepEqual(first.ends(), ['']);
  const third = start({ end: () => { next = start(); } });
  third.engine.onerror!({ error: 'network' });
  await settle();
  assert.deepEqual(next!.log, [], 'onEnd 안에서 새로 시작할 수 있다');
  assert.deepEqual(next!.engine.calls, ['local true', 'start']);
});

test('인식 오류를 한국어로 한 번만 알리고 마이크를 놓는다', (t) => {
  const start = browser(t);
  const cases: [string, RegExp][] = [
    ['not-allowed', /마이크를 허용/], ['service-not-allowed', /기기 안에서 한국어를 받아쓸 수 없어/], ['audio-capture', /마이크를 찾지 못했거나/], ['network', /외부 서비스로 대신 보내지 않습니다/],
    ['language-not-supported', /한국어를 받아쓰지 못합니다/], ['no-speech', /들린 말이 없습니다/], ['aborted', /중단되었습니다/], ['constructor', /시작하지 못했습니다.*\(constructor\)/],
  ];
  for (const [error, message] of cases) {
    const s = start(), late = s.engine.handlers();
    s.engine.onerror!({ error });
    late.onstart!(); late.onresult!({ results: [] }); late.onerror!({ error: 'aborted' }); late.onend!();
    assert.equal(s.log.length, 1, error);
    assert.match(s.ends()[0]!, message);
    assert.deepEqual(s.engine.calls, ['local true', 'start', 'abort'], '알린 뒤 다시 시작하지 않는다');
  }
});

test('침묵과 중단은 말한 내용과 멈춤 여부에 따라 정상과 실패를 가른다', (t) => {
  const start = browser(t);
  const end = (act: (s: ReturnType<typeof start>) => void) => { const s = start(); act(s); assert.equal(s.ends().length, 1); return s.ends()[0]!; };
  assert.equal(end((s) => { s.engine.hear(['말', true]); s.engine.onerror!({ error: 'no-speech' }); }), '', '말한 뒤의 침묵');
  for (const error of ['no-speech', 'aborted']) assert.equal(end((s) => { s.engine.onstart!(); s.dictation.stop(); s.engine.onerror!({ error }); }), '', `멈추는 중의 ${error}`);
  assert.match(end((s) => { s.engine.hear(['말', true]); s.dictation.stop(); s.engine.onerror!({ error: 'network' }); }), /네트워크 오류/, '멈추는 중이라도 연결 실패는 알린다');
  assert.match(end((s) => { s.engine.onstart!(); s.engine.onnomatch!(); s.engine.onend!(); }), /알아듣지 못했습니다/);
  assert.match(end((s) => { s.engine.onstart!(); s.engine.onnomatch!(); s.engine.onerror!({ error: 'no-speech' }); }), /알아듣지 못했습니다/);
  assert.match(end((s) => { s.engine.onstart!(); s.engine.onend!(); }), /들린 말이 없습니다/);
  assert.match(end((s) => s.engine.onend!()), /시작하지 못했습니다/);
  assert.match(end((s) => { s.engine.hear(['확정 못 한 말']); s.engine.onend!(); }), /확정하지 못하고/);
});

test('시작이 예외로 실패해도 안내로 바꾸고 다음 시도를 막지 않는다', async (t) => {
  const start = browser(t);
  for (const [name, message] of [['NotAllowedError', /마이크를 허용/], ['InvalidStateError', /시작하지 못했습니다/]] as const) {
    Recognizer.failure = Object.assign(new Error('실패'), { name });
    const s = start();
    assert.deepEqual(s.log, []);
    await settle();
    assert.equal(s.log.length, 1);
    assert.match(s.ends()[0]!, message);
  }
  Object.assign(globalThis, { SpeechRecognition: class extends Recognizer { constructor() { super(); throw new Error('만들 수 없음'); } } });
  const broken = start();
  await settle();
  assert.match(broken.ends()[0]!, /시작하지 못했습니다/);
  Recognizer.failure = null;
  Object.assign(globalThis, { SpeechRecognition: Recognizer });
  assert.deepEqual(start().engine.calls, ['local true', 'start']);
});

test('기기 안 처리를 실제로 지원하지 않는 인식기로는 시작하지 않는다', async (t) => {
  const start = browser(t);
  let started = 0;
  class Remote { start() { started++; } stop() {} abort() {} static available() { return Promise.resolve('available'); } }
  const proto = (d: PropertyDescriptor) => { class R extends Remote {} Object.defineProperty(R.prototype, 'processLocally', { configurable: true, ...d }); return R; };
  class Field extends Remote { processLocally = false; }
  class Shadow extends Remote { get processLocally() { return true; } set processLocally(_: boolean) {} constructor() { super(); Object.defineProperty(this, 'processLocally', { value: false, writable: true }); } }
  class Silent extends Recognizer { static override available: any = undefined; }
  const missing = { '속성 없음': Remote, '인스턴스에만 있는 값': Field, '원형의 단순한 값': proto({ value: false, writable: true }), '읽기 전용': proto({ get: () => true }), 'available 없음': Silent };
  const refused = {
    '쓰기를 무시': proto({ get: () => false, set() {} }), '참이 아닌 값': proto({ get: () => 'true', set() {} }), '쓰기 예외': proto({ get: () => true, set() { throw new TypeError('거부'); } }),
    '읽기 예외': proto({ get() { throw new TypeError('거부'); }, set() {} }), '가린 속성': Shadow,
  };
  for (const [kinds, detected] of [[missing, false], [refused, true]] as const) {
    for (const [name, SpeechRecognition] of Object.entries(kinds)) {
      Object.assign(globalThis, { SpeechRecognition });
      if (detected) assert.equal(dictationIssue(), '', name);
      else {
        assert.match(dictationIssue(), /기기 안에서만 처리하는 음성 인식을 지원하지 않습니다/, name);
        assert.equal(await browserDictationIssue(), dictationIssue(), name);
      }
      const s = start();
      await settle();
      assert.equal(s.log.length, 1, name);
      assert.match(s.ends()[0]!, /기기 안에서만 처리하는 음성 인식을 지원하지 않습니다.*키보드의 받아쓰기/, name);
    }
  }
  assert.equal(started, 0);
  assert.deepEqual(Recognizer.made, []);

  Object.assign(globalThis, { SpeechRecognition: Remote, webkitSpeechRecognition: Recognizer });
  assert.equal(await browserDictationIssue(), '', '기기 안 처리를 지원하는 쪽을 고른다');
  assert.deepEqual(start().engine.calls, ['local true', 'start']);
  assert.equal(started, 0);
});

test('한국어 모델이 기기에 준비되었을 때만 쓸 수 있다고 답하고 설치하지 않는다', async (t) => {
  browser(t);
  const reject = () => Promise.reject(Object.assign(new Error('거부'), { name: 'InvalidStateError' })), broken = () => { throw new Error('실패'); };
  const cases: [string, () => unknown, RegExp][] = [
    ['available', () => Promise.resolve('available'), /^$/], ['unavailable', () => Promise.resolve('unavailable'), /기기 안에서 한국어를 받아쓰지 못합니다/],
    ['downloadable', () => Promise.resolve('downloadable'), /한국어 음성 모델이 이 브라우저에 없습니다/], ['downloading', () => Promise.resolve('downloading'), /한국어 음성 모델이 이 브라우저에 없습니다/],
    ['모르는 답', () => Promise.resolve('constructor'), /확인하지 못했습니다/], ['참', () => Promise.resolve(true), /확인하지 못했습니다/], ['빈 답', () => undefined, /확인하지 못했습니다/],
    ['거부', reject, /확인하지 못했습니다/], ['예외', broken, /확인하지 못했습니다/],
  ];
  for (const [name, answer, message] of cases) {
    Recognizer.answer = answer;
    const issue = await browserDictationIssue();
    assert.match(issue, message, name);
    if (issue) assert.match(issue, /키보드의 받아쓰기/, name);
  }
  assert.deepEqual(Recognizer.asked, cases.map(() => ({ langs: ['ko-KR'], processLocally: true })));

  Recognizer.answer = () => new Promise(() => {});
  const waiting = browserDictationIssue();
  t.mock.timers.tick(5000);
  assert.match(await waiting, /확인하지 못했습니다/, '답이 없어도 기다리기만 하지 않는다');

  Object.assign(globalThis, { isSecureContext: false });
  const asked = Recognizer.asked.length;
  assert.equal(await browserDictationIssue(), dictationIssue());
  assert.equal(Recognizer.asked.length, asked);
  assert.equal(Recognizer.installs, 0);
  assert.deepEqual(Recognizer.made, [], '확인만으로 인식기를 만들거나 마이크를 열지 않는다');
});
