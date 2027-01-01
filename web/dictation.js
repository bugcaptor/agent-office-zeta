// 브라우저에 든 음성 인식으로 한국어를 받아쓴다. 기기 안에서 처리할 때만 쓰고 소리를 저장하거나 밖으로 보내지 않는다.
// 기기 안에서 못 하면 쓸 수 없다고 알리고 원격 인식으로 바꾸지 않는다. 음성 모델은 사용자가 설치를 눌렀을 때만 설치한다.
// 화면을 모르는 모듈이다. 탭 숨김과 화면 전환에서 멈추는 일, 글을 넣는 일은 부르는 쪽이 한다.

const STOP_WAIT = 5000; // 멈추라고 한 뒤 브라우저가 마지막 결과와 종료를 알릴 때까지 기다리는 시간
const CHECK_WAIT = 5000; // 한국어 모델이 있는지 브라우저가 답할 때까지 기다리는 시간
const KOREAN = { langs: ['ko-KR'], processLocally: true };
const SILENT = '들린 말이 없습니다. 마이크가 켜져 있는지 확인하고 다시 시도하세요.';
const UNCLEAR = '말을 알아듣지 못했습니다. 마이크 가까이에서 다시 말해 보세요.';
const PENDING = '마지막 말을 확정하지 못하고 음성 인식이 끝났습니다. 입력된 내용을 확인하세요.';
const NOT_STARTED = '음성 인식을 시작하지 못했습니다. 잠시 뒤 다시 시도하거나 글로 입력하세요.';
const DENIED = '마이크를 쓸 수 없게 막혀 있습니다. 주소창 옆의 사이트 설정과 운영체제 설정에서 마이크를 허용한 뒤 다시 시도하거나 글로 입력하세요.';
// 이 방식만의 사정이다. 다른 받아쓰기 방식은 이 모듈이 알지 못하므로 된다거나 안 된다고 하지 않는다.
const OTHER = '다른 받아쓰기 방식을 쓸 수 있으면 그것을 고르거나 글로 입력하세요.';
const NO_LOCAL = '이 브라우저는 기기 안에서만 처리하는 음성 인식을 지원하지 않습니다. 음성을 외부로 보내지 않도록 이 방식만 막았습니다. ' + OTHER;
const NO_KOREAN = '이 브라우저는 기기 안에서 한국어를 받아쓰지 못합니다. ' + OTHER;
const INSTALLABLE = '기기 안에서 받아쓰려면 한국어 음성 모델을 설치해야 합니다. 다운로드가 필요할 수 있습니다.';
const NO_INSTALL = '기기 안에서 받아쓸 한국어 음성 모델이 없고, 이 브라우저는 모델 설치를 지원하지 않습니다. ' + OTHER;
const DOWNLOADING = '한국어 음성 모델을 내려받는 중입니다. 끝나면 받아쓸 수 있습니다.';
const INSTALL_FAILED = '한국어 음성 모델을 설치하지 못했습니다. 인터넷 연결과 저장 공간을 확인하고 다시 설치하세요.';
const INSTALL_DENIED = '브라우저가 한국어 음성 모델 설치를 허용하지 않았습니다. 설치 단추를 다시 누르고 브라우저가 물으면 허용하세요.';
const NOT_READY = '설치를 마쳤지만 한국어 음성 모델을 아직 쓸 수 없습니다. 잠시 뒤 다시 설치하세요.';
const UNKNOWN = '기기 안에서 한국어를 받아쓸 수 있는지 확인하지 못했습니다. 잠시 뒤 다시 시도하세요. ' + OTHER;
const ERRORS = {
  'not-allowed': DENIED,
  'service-not-allowed': '기기 안에서 한국어를 받아쓸 수 없어 시작하지 않았습니다. 한국어 음성 모델이 준비되지 않았거나 브라우저가 음성 인식을 막고 있습니다. ' + OTHER,
  'audio-capture': '마이크를 찾지 못했거나 소리를 받지 못했습니다. 마이크 연결과 다른 앱의 사용 여부를 확인하세요.',
  network: '브라우저가 네트워크 오류를 알려 음성 인식을 끝냈습니다. 음성을 외부 서비스로 대신 보내지 않습니다. 다시 시도하거나 글로 입력하세요.',
  'language-not-supported': NO_KOREAN,
  'no-speech': SILENT,
  aborted: '음성 인식이 중단되었습니다. 다른 탭이나 앱이 마이크를 쓰는지 확인하고 다시 시도하세요.',
};

/**
 * 표준대로 만든 processLocally는 원형의 접근자다. 모르는 브라우저에서도 인식기에 같은 이름의 값을 붙일 수는 있지만
 * 음성은 그대로 밖으로 나가므로, 값을 써 보는 것으로 판단하지 않는다.
 */
function local(Recognition) {
  if (typeof Recognition !== 'function' || typeof Recognition.available !== 'function') return false;
  for (let o = Recognition.prototype; o; o = Object.getPrototypeOf(o)) {
    const found = Object.getOwnPropertyDescriptor(o, 'processLocally');
    if (found) return !!(found.get && found.set);
  }
  return false;
}
const recognizer = () => [globalThis.SpeechRecognition, globalThis.webkitSpeechRecognition].find(local);
function forceLocal(engine) {
  try {
    engine.processLocally = true;
    return engine.processLocally === true && !Object.hasOwn(engine, 'processLocally');
  } catch { return false; }
}
const attempt = (fn) => { try { fn(); } catch { /* 이미 끝난 인식기다 */ } };

/** 기기 안에서 처리하는 기능이 있으면 빈 문자열, 아니면 이유와 대안. 한국어 모델이 있는지는 browserDictationStatus가 확인한다. */
export function dictationIssue() {
  if (!globalThis.isSecureContext) return '암호화하지 않은 http 주소에서는 브라우저가 마이크를 허용하지 않습니다. https 주소로 열거나, 데몬이 있는 컴퓨터에서 localhost 주소로 여세요. 또는 글로 입력하세요.';
  if (!recognizer()) return NO_LOCAL;
  return '';
}

const state = (issue, more) => ({ issue, canInstall: false, downloading: false, ...more });

/** 한국어 모델의 상태를 묻기만 한다. 설치하거나 마이크를 열지 않는다. */
export async function browserDictationStatus() {
  const issue = dictationIssue();
  if (issue) return state(issue);
  const Recognition = recognizer();
  let timer, answer;
  try {
    answer = await Promise.race([Recognition.available({ ...KOREAN }), new Promise((ok) => { timer = setTimeout(ok, CHECK_WAIT); })]);
  } catch { /* 답을 모르는 것과 같다 */ } finally { clearTimeout(timer); }
  if (answer === 'available') return state('');
  if (answer === 'unavailable') return state(NO_KOREAN);
  if (answer === 'downloading') return state(DOWNLOADING, { downloading: true });
  // 이미 설치된 모델도 이 주소에서 install을 부르기 전에는 downloadable로 나온다.
  if (answer === 'downloadable') return typeof Recognition.install === 'function' ? state(INSTALLABLE, { canInstall: true }) : state(NO_INSTALL);
  return state(UNKNOWN);
}
export const browserDictationIssue = async () => (await browserDictationStatus()).issue;

/**
 * 사용자가 설치를 누른 그 자리에서 바로 부른다. 브라우저는 누른 직후에만 내려받기를 허용하므로 install 앞에서 기다리지 않는다.
 * 끝나면 상태를 다시 묻는다. 받아쓰기를 시작하지는 않는다.
 */
export async function installBrowserDictation() {
  const Recognition = dictationIssue() ? null : recognizer();
  if (typeof Recognition?.install !== 'function') return browserDictationStatus();
  let failure = '';
  try { if (await Recognition.install({ ...KOREAN }) !== true) failure = INSTALL_FAILED; }
  catch (err) { failure = err?.name === 'NotAllowedError' ? INSTALL_DENIED : INSTALL_FAILED; }
  const now = await browserDictationStatus();
  // 설치 결과보다 지금 상태가 정확하다. 한국어를 지원하지 않으면 다시 눌러도 소용없다.
  if (!now.issue || now.downloading || now.issue === NO_KOREAN) return now;
  return state(failure || (now.canInstall ? NOT_READY : now.issue), { canInstall: true });
}

/**
 * 결과 목록에는 세션의 모든 결과가 들어 있다. 같은 결과가 다시 오거나 고쳐져도 겹치지 않도록 매번 처음부터 읽는다.
 * single은 한 마디만 듣는 방식이다. Android는 이때도 앞말을 포함한 결과를 새 항목으로 쌓을 때가 있어 긴 쪽만 남긴다.
 */
function read(results, single) {
  let final = '', interim = '';
  for (const result of Array.from(results)) {
    const text = result[0]?.transcript ?? '', words = text.trim();
    if (!result.isFinal) interim += text; // 임시 결과는 낱말 중간에서 나뉠 수 있어 그대로 잇는다.
    else if (single && words.startsWith(final)) final = words;
    else if (words) final = final ? `${final} ${words}` : words;
  }
  interim = interim.trim();
  if (single && interim.startsWith(final)) interim = interim.slice(final.length).trim();
  return [final, interim];
}

let current = null; // 마이크는 하나이므로 한 번에 한 세션만 연다.

/** 사용자가 누른 그 자리에서 바로 부른다. 기다렸다가 부르면 브라우저가 마이크를 막을 수 있다. */
export function startDictation({ onStart, onText, onEnd }) {
  const session = {};
  let engine, timer, started = false, stopping = false, ended = false, unclear = false, final = '', interim = '';

  /** 먼저 모두 정리한다. 그래야 늦은 이벤트가 들어오지 않고 onEnd 안에서 새로 시작할 수 있다. */
  function close() {
    ended = true;
    clearTimeout(timer);
    if (engine) engine.onstart = engine.onresult = engine.onnomatch = engine.onerror = engine.onend = null;
    if (current === session) current = null;
  }
  function finish(message, kill) {
    if (ended) return;
    close();
    if (kill && engine) attempt(() => engine.abort());
    onEnd(message);
  }
  // 부른 쪽이 반환값을 받기 전에 onEnd가 불리지 않게 한 박자 늦춘다.
  const fail = (message) => queueMicrotask(() => finish(message, true));
  const handle = {
    stop() {
      if (ended || stopping) return;
      stopping = true;
      if (!engine) return; // 시작하지 못한 세션이다. 실패 안내가 곧 간다.
      timer = setTimeout(() => finish(interim ? PENDING : '', true), STOP_WAIT);
      attempt(() => engine.stop());
    },
    abort() {
      if (ended) return;
      close();
      if (engine) attempt(() => engine.abort());
    },
  };

  const issue = current ? '이미 다른 받아쓰기가 진행 중입니다. 먼저 끝낸 뒤 다시 시작하세요.' : dictationIssue();
  if (issue) { fail(issue); return handle; }
  current = session;

  const begin = () => {
    if (started || ended) return;
    started = true;
    // 권한을 묻는 사이에 멈췄다면 듣는 중으로 알리지 않는다. 시작 전의 stop을 무시하는 브라우저에는 다시 알린다.
    if (stopping) attempt(() => engine.stop()); else onStart();
  };
  try {
    const Recognition = recognizer();
    engine = new Recognition();
    engine.lang = 'ko-KR';
    engine.interimResults = true;
    // Android Chrome은 이어 듣기에서 앞말을 되풀이해 쌓는다. 한 마디를 듣고 끝낸다.
    engine.continuous = !/Android/i.test(globalThis.navigator?.userAgent ?? '');
    engine.onstart = begin;
    engine.onresult = (e) => {
      begin();
      if (ended) return; // onStart 안에서 취소할 수 있다.
      [final, interim] = read(e.results, !engine.continuous);
      onText(final, interim);
    };
    engine.onnomatch = () => { unclear = true; };
    engine.onerror = ({ error }) => {
      // 말한 뒤의 침묵과 멈추는 중의 중단은 실패가 아니다.
      const quiet = (error === 'no-speech' && (stopping || final)) || (error === 'aborted' && stopping);
      if (quiet) finish(interim ? PENDING : '', true);
      else finish(error === 'no-speech' && unclear ? UNCLEAR : Object.hasOwn(ERRORS, error) ? ERRORS[error] : `${NOT_STARTED} (${error})`, true);
    };
    engine.onend = () => finish(interim ? PENDING : final ? '' : unclear ? UNCLEAR : stopping ? '' : started ? SILENT : NOT_STARTED);
    // 켜지지 않은 채 시작하면 브라우저가 음성을 외부 서비스로 보낼 수 있다. 시작 직전에 확인한다.
    if (!forceLocal(engine)) { fail(NO_LOCAL); return handle; }
    engine.start();
  } catch (err) {
    fail(err?.name === 'NotAllowedError' ? DENIED : NOT_STARTED);
  }
  return handle;
}
