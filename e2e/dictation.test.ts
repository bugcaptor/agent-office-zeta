import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { browserDictationIssue, browserDictationStatus, dictationIssue, installBrowserDictation, startDictation, type Dictation } from '../web/dictation.js';

// 브라우저의 인식기를 대역으로 바꾼다. 마이크를 열거나 소리를 보내지 않는다.
type Words = [text: string, final?: boolean];
class Recognizer {
  static made: Recognizer[] = [];
  static failure: Error | null = null;
  static asked: unknown[] = [];
  static installs: unknown[] = [];
  static installing: () => unknown = () => Promise.resolve(true);
  static answer: () => unknown = () => 'available';
  static available(options: unknown): unknown { Recognizer.asked.push(options); return Recognizer.answer(); }
  static install(options: unknown): unknown { Recognizer.installs.push(options); return Recognizer.installing(); }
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
  Recognizer.made = []; Recognizer.failure = null; Recognizer.asked = []; Recognizer.installs = []; Recognizer.answer = () => 'available'; Recognizer.installing = () => Promise.resolve(true);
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
    assert.match(dictationIssue(), /글로 입력하세요/);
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
        assert.match(dictationIssue(), /이 방식만 막았습니다.*다른 받아쓰기 방식을 쓸 수 있으면/, '허브까지 막힌 것으로 읽히지 않는다');
        assert.equal(await browserDictationIssue(), dictationIssue(), name);
      }
      const s = start();
      await settle();
      assert.equal(s.log.length, 1, name);
      assert.match(s.ends()[0]!, /기기 안에서만 처리하는 음성 인식을 지원하지 않습니다.*글로 입력하세요/, name);
    }
  }
  assert.equal(started, 0);
  assert.deepEqual(Recognizer.made, []);

  Object.assign(globalThis, { SpeechRecognition: Remote, webkitSpeechRecognition: Recognizer });
  assert.equal(await browserDictationIssue(), '', '기기 안 처리를 지원하는 쪽을 고른다');
  assert.deepEqual(start().engine.calls, ['local true', 'start']);
  assert.equal(started, 0);
});

const no = { canInstall: false, downloading: false }, can = { canInstall: true, downloading: false }, loading = { canInstall: false, downloading: true };
const fails = (name: string) => () => Promise.reject(Object.assign(new Error('거부'), { name })), broken = () => { throw new Error('실패'); };
type Flags = typeof no;

test('한국어 모델의 상태를 묻기만 하고 사용자가 누르기 전에는 설치하지 않는다', async (t) => {
  const start = browser(t);
  const cases: [string, () => unknown, RegExp, Flags][] = [
    ['available', () => Promise.resolve('available'), /^$/, no], ['unavailable', () => Promise.resolve('unavailable'), /기기 안에서 한국어를 받아쓰지 못합니다/, no],
    ['downloadable', () => Promise.resolve('downloadable'), /설치해야 합니다.*다운로드가 필요할 수 있습니다/, can], ['downloading', () => Promise.resolve('downloading'), /내려받는 중입니다/, loading],
    ['모르는 답', () => Promise.resolve('constructor'), /확인하지 못했습니다/, no], ['참', () => Promise.resolve(true), /확인하지 못했습니다/, no], ['빈 답', () => undefined, /확인하지 못했습니다/, no],
    ['거부', fails('InvalidStateError'), /확인하지 못했습니다/, no], ['예외', broken, /확인하지 못했습니다/, no],
  ];
  for (const [name, answer, message, flags] of cases) {
    Recognizer.answer = answer;
    const { issue, ...rest } = await browserDictationStatus();
    assert.match(issue, message, name);
    assert.deepEqual(rest, flags, name);
    assert.equal(await browserDictationIssue(), issue, name);
  }
  assert.deepEqual(Recognizer.asked, cases.flatMap(() => Array(2).fill({ langs: ['ko-KR'], processLocally: true })));

  Recognizer.answer = () => new Promise(() => {});
  const waiting = browserDictationStatus();
  t.mock.timers.tick(5000);
  assert.match((await waiting).issue, /확인하지 못했습니다/, '답이 없어도 기다리기만 하지 않는다');
  assert.deepEqual(Recognizer.made, [], '확인만으로 인식기를 만들거나 마이크를 열지 않는다');

  Recognizer.answer = () => Promise.resolve('downloadable');
  const s = start();
  s.engine.onerror!({ error: 'service-not-allowed' });
  assert.match(s.ends()[0]!, /한국어 음성 모델이 준비되지 않았거나/);
  await settle();
  assert.deepEqual(Recognizer.installs, [], '상태 확인과 받아쓰기는 모델을 설치하지 않는다');
});

test('설치를 누르면 그 자리에서 한 번 설치하고 끝난 뒤 상태를 다시 확인한다', async (t) => {
  browser(t);
  let done = (_: boolean) => {};
  Recognizer.installing = () => new Promise<boolean>((ok) => { done = ok; });
  Recognizer.answer = () => Promise.resolve('downloadable');
  const pending = installBrowserDictation();
  assert.deepEqual(Recognizer.installs, [{ langs: ['ko-KR'], processLocally: true }], '클릭 처리 안에서 동기로 부른다');
  assert.deepEqual(Recognizer.asked, [], '먼저 상태를 묻느라 기다리지 않는다');
  await settle();
  t.mock.timers.tick(600_000);
  await settle();
  assert.deepEqual(Recognizer.asked, [], '내려받기가 길어도 실패로 보지 않는다');
  Recognizer.answer = () => Promise.resolve('available');
  done(true);
  assert.deepEqual(await pending, { issue: '', ...no });
  assert.deepEqual(Recognizer.asked, [{ langs: ['ko-KR'], processLocally: true }]);
  assert.equal(Recognizer.installs.length, 1);
  assert.deepEqual(Recognizer.made, [], '설치한 뒤에도 마이크와 인식을 시작하지 않는다');
});

test('설치하지 못하면 지금 상태에 맞는 안내와 재시도를 준다', async (t) => {
  browser(t);
  const yes = () => Promise.resolve(true), declined = () => Promise.resolve(false), status = (s: string) => () => Promise.resolve(s);
  const cases: [string, () => unknown, () => unknown, RegExp, Flags][] = [
    ['실패', declined, status('downloadable'), /설치하지 못했습니다.*다시 설치하세요/, can], ['참이 아닌 답', () => undefined, status('downloadable'), /설치하지 못했습니다/, can],
    ['권한 거부', fails('NotAllowedError'), status('downloadable'), /허용하지 않았습니다.*다시 누르고/, can], ['다른 거부', fails('InvalidStateError'), status('downloadable'), /설치하지 못했습니다/, can],
    ['동기 예외', broken, status('downloadable'), /설치하지 못했습니다/, can], ['끝났지만 준비되지 않음', yes, status('downloadable'), /아직 쓸 수 없습니다/, can],
    ['실패한 뒤 확인도 실패', declined, broken, /설치하지 못했습니다/, can], ['끝난 뒤 확인 실패', yes, broken, /확인하지 못했습니다/, can],
    ['한국어 미지원', declined, status('unavailable'), /한국어를 받아쓰지 못합니다/, no], ['이미 내려받는 중', declined, status('downloading'), /내려받는 중입니다/, loading],
    ['실패로 답했지만 준비됨', declined, status('available'), /^$/, no],
  ];
  for (const [name, installing, answer, message, flags] of cases) {
    Object.assign(Recognizer, { installing, answer, installs: [] });
    const { issue, ...rest } = await installBrowserDictation();
    assert.match(issue, message, name);
    assert.deepEqual(rest, flags, name);
    assert.equal(Recognizer.installs.length, 1, `${name}: 스스로 다시 설치하지 않는다`);
  }
  Object.assign(Recognizer, { installing: yes, answer: status('available') });
  assert.deepEqual(await installBrowserDictation(), { issue: '', ...no }, '실패한 뒤 다시 누르면 설치할 수 있다');
  assert.deepEqual(Recognizer.made, []);
});

test('설치를 지원하지 않거나 기기 안 처리를 못 하는 브라우저에서는 설치를 부르지 않는다', async (t) => {
  browser(t);
  Recognizer.answer = () => Promise.resolve('downloadable');
  class Fixed extends Recognizer { static override install: any = undefined; }
  Object.assign(globalThis, { SpeechRecognition: Fixed });
  for (const ask of [browserDictationStatus, installBrowserDictation]) {
    const { issue, ...rest } = await ask();
    assert.match(issue, /모델 설치를 지원하지 않습니다/);
    assert.deepEqual(rest, no);
  }
  class Remote { static available() { return Promise.resolve('available'); } static install(o: unknown) { return Recognizer.install(o); } }
  const asked = Recognizer.asked.length;
  for (const change of [{ SpeechRecognition: Remote }, { SpeechRecognition: undefined }, { SpeechRecognition: Recognizer, isSecureContext: false }]) {
    Object.assign(globalThis, change);
    assert.notEqual(dictationIssue(), '');
    for (const ask of [browserDictationStatus, installBrowserDictation]) assert.deepEqual(await ask(), { issue: dictationIssue(), ...no });
  }
  assert.equal(Recognizer.asked.length, asked);
  assert.deepEqual(Recognizer.installs, []);
});
