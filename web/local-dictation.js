// 마이크 소리를 녹음해 같은 주소의 허브에 보내고 받아쓴 글을 돌려받는다. 다른 곳으로 보내거나 저장하지 않는다.
// 화면을 모르는 모듈이다. 탭 숨김과 화면 전환에서 멈추는 일, 글을 넣는 일은 부르는 쪽이 한다.
// CSP가 blob 스크립트를 막으므로 이 파일을 AudioWorklet 모듈로도 쓴다. 그래서 맨 바깥에서 화면 객체를 건드리지 않는다.

const PATH = '/api/dictation';
const WORKLET = 'aoz-dictation';
const RATE = 16000;
const MAX_SECONDS = 120;
const CHUNK = 2048; // 오디오 스레드가 한 번에 넘기는 표본 수. 48kHz에서 약 43ms다.
const START_WAIT = 10_000; // 권한을 받은 뒤 첫 소리가 올 때까지. 블루투스 마이크는 몇 초 걸린다.
const FLUSH_WAIT = 500; // 마친 뒤 오디오 스레드에 남은 소리를 기다리는 시간
const CHECK_WAIT = 30_000; // 허브가 변환 프로그램을 실행해 보고 답한다.
const REPLY_WAIT = 270_000; // 허브가 4분에 스스로 멈추고 이유를 알린다. 그 답을 먼저 받는다.
const MIN_SAMPLES = RATE / 5;
const SILENCE = 0.001; // 약 -60dBFS. 꺼진 마이크만 걸러 내고 작은 목소리는 허브가 판단하게 둔다.

const KEYBOARD = '기기 키보드의 받아쓰기(마이크 단추)를 쓰거나 글로 입력하세요.';
const INSECURE = `암호화하지 않은 http 주소에서는 브라우저가 마이크를 허용하지 않습니다. https 주소로 열거나, 데몬이 있는 컴퓨터에서 localhost 주소로 여세요. 또는 ${KEYBOARD}`;
const UNSUPPORTED = `이 브라우저는 마이크 녹음을 지원하지 않습니다. 최신 Brave, Firefox, Edge로 열거나 ${KEYBOARD}`;
const UNREACHABLE = '허브에 연결하지 못했습니다. 데몬이 켜져 있는지 확인하고 다시 시도하세요.';
const UNAVAILABLE = '허브에서 받아쓰기를 사용할 수 없습니다.';
const OUTDATED = '허브의 데몬이 받아쓰기를 지원하지 않습니다. 데몬을 업데이트하세요.';
const BUSY = '이미 다른 받아쓰기가 진행 중입니다. 먼저 끝낸 뒤 다시 시작하세요.';
const DENIED = '마이크를 쓸 수 없게 막혀 있습니다. 주소창 옆의 사이트 설정과 운영체제 설정에서 이 브라우저의 마이크를 허용한 뒤 다시 시도하세요.';
const MISSING = '마이크를 찾지 못했습니다. 마이크 연결과 운영체제의 마이크 권한을 확인하세요.';
const IN_USE = '마이크를 열지 못했습니다. 다른 앱이 쓰고 있는지 확인하고 다시 시도하세요.';
const NO_INPUT = '마이크에서 소리를 받지 못했습니다. 마이크 연결을 확인하고 다시 시도하세요.';
const NOT_STARTED = '녹음을 시작하지 못했습니다. 잠시 뒤 다시 시도하세요.';
const SHORT = '녹음이 너무 짧습니다. 말을 마친 뒤 멈추세요.';
const SILENT = '들린 소리가 없습니다. 마이크가 켜져 있는지 확인하고 다시 시도하세요.';
const UNCLEAR = '말을 알아듣지 못했습니다. 마이크 가까이에서 다시 말해 보세요.';
const SLOW = '받아쓰기가 너무 오래 걸려 멈췄습니다. 더 짧게 나누어 말해 보세요.';
const FAILED = '허브가 녹음을 받아쓰지 못했습니다. 잠시 뒤 다시 시도하세요.';
const MIC_ERRORS = { NotAllowedError: DENIED, SecurityError: DENIED, NotFoundError: MISSING, OverconstrainedError: MISSING, NotReadableError: IN_USE, AbortError: IN_USE };

// ── 오디오 스레드
if (typeof registerProcessor === 'function') registerProcessor(WORKLET, class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.live = true; this.kept = new Float32Array(CHUNK); this.size = 0;
    // 마치라는 말을 받으면 남은 소리와 끝 표시(null)를 보낸다.
    this.port.onmessage = () => { this.live = false; this.flush(); this.port.postMessage(null); };
  }
  flush() { if (this.size) this.port.postMessage(this.kept.slice(0, this.size)); this.size = 0; }
  process([[samples]]) {
    if (!this.live) return false;
    for (let from = 0; samples && from < samples.length;) {
      const part = samples.subarray(from, from + CHUNK - this.size);
      this.kept.set(part, this.size); this.size += part.length; from += part.length;
      if (this.size === CHUNK) this.flush();
    }
    return true;
  }
});

// ── 변환
const gcd = (a, b) => b ? gcd(b, a % b) : a;

/** 조각을 받는 대로 16kHz 16비트로 바꾼다. 그냥 솎아 내면 8kHz 위의 소리가 말소리 대역에 섞이므로 먼저 걸러 낸다. */
function converter(rate) {
  const unit = gcd(rate, RATE), up = RATE / unit, down = rate / unit, cut = rate > RATE ? RATE / rate * 0.92 : 1, half = Math.ceil(24 / cut), filters = new Map();
  let kept = new Float32Array(half), at = half, phase = 0;
  const filter = () => {
    let f = filters.get(phase);
    if (!f) {
      f = Float64Array.from({ length: 2 * half + 1 }, (_, k) => {
        const t = k - half - phase / up, x = Math.PI * cut * t, w = Math.PI * t / (half + 1);
        return (x ? Math.sin(x) / x : 1) * (0.42 + 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w));
      });
      const sum = f.reduce((a, b) => a + b);
      filters.set(phase, f = f.map((v) => v / sum));
    }
    return f;
  };
  const push = (chunk) => {
    const data = new Float32Array(kept.length + chunk.length), out = [];
    data.set(kept); data.set(chunk, kept.length);
    while (at + half < data.length) {
      const f = filter(), from = at - half;
      let v = 0;
      for (let k = 0; k < f.length; k++) v += data[from + k] * f[k];
      out.push(Math.round(Math.max(-1, Math.min(1, v)) * 32767));
      phase += down; at += Math.floor(phase / up); phase %= up;
    }
    kept = data.slice(at - half); at = half;
    return Int16Array.from(out);
  };
  return { push, end: () => push(new Float32Array(half)) };
}

function wav(parts, count) {
  const view = new DataView(new ArrayBuffer(44 + count * 2));
  const word = (at, text) => { for (let i = 0; i < 4; i++) view.setUint8(at + i, text.charCodeAt(i)); };
  word(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); word(8, 'WAVE');
  word(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  word(36, 'data'); view.setUint32(40, count * 2, true);
  let at = 44;
  for (const part of parts) for (const v of part) { if (at === view.byteLength) return view.buffer; view.setInt16(at, v, true); at += 2; }
  return view.buffer;
}

// ── 허브
/**
 * 소리가 다른 주소로 넘어가지 않도록 옮겨 가라는 응답은 따르지 않는다.
 * mode: 'same-origin'은 쓰지 않는다. 데몬의 no-referrer 정책과 만나면 Firefox가 Origin을 null로 보내 데몬이 거절한다.
 */
const hub = (init) => fetch(PATH, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', ...init });
const problem = (r, v, fallback) => r.status === 404 ? OUTDATED : typeof v?.error === 'string' && v.error ? v.error : `${fallback} (${r.status})`;

function unsupported() {
  if (!globalThis.isSecureContext) return INSECURE;
  return globalThis.navigator?.mediaDevices?.getUserMedia && globalThis.AudioContext && globalThis.AudioWorkletNode ? '' : UNSUPPORTED;
}

/** 받아쓸 수 있으면 빈 문자열, 아니면 한국어 안내. 마이크 권한은 시작해야 알 수 있다. */
export async function localDictationIssue() {
  const issue = unsupported();
  if (issue) return issue;
  try {
    const r = await hub({ signal: AbortSignal.timeout(CHECK_WAIT) }), v = await r.json().catch(() => null);
    if (!r.ok) return problem(r, v, UNAVAILABLE);
    return v?.available === true ? '' : v?.reason || UNAVAILABLE;
  } catch { return UNREACHABLE; }
}

// ── 녹음
let current = null; // 마이크는 하나이므로 한 번에 한 세션만 연다.
const release = (stream) => { for (const track of stream?.getTracks() ?? []) { track.onended = null; track.stop(); } };
/** 부른 쪽의 오류로 마이크 정리나 onEnd가 빠지지 않게 한다. */
const call = (fn, ...args) => { try { fn?.(...args); } catch (e) { console.error(e); } };

/** 사용자가 누른 그 자리에서 바로 부른다. 기다렸다가 부르면 브라우저가 소리 처리를 막을 수 있다. */
export function startLocalDictation({ onStart, onText, onEnd, onProcessing }) {
  const session = {}, cancel = new AbortController(), parts = [];
  // opening → recording → processing → ended. 시작하지 못하면 failing을 거친다.
  let phase = 'opening', stream, context, node, timer, convert, flushed, count = 0, loudest = 0;

  function closeAudio() {
    if (node) { node.port.onmessage = null; node.disconnect(); }
    context?.close().catch(() => {});
    node = context = undefined;
  }
  function close() {
    phase = 'ended';
    clearTimeout(timer);
    release(stream); closeAudio();
    cancel.abort();
    parts.length = 0; flushed = undefined;
    if (current === session) current = null;
  }
  /** 먼저 모두 정리한다. 그래야 onEnd 안에서 새로 시작할 수 있다. */
  function finish(message) {
    if (phase === 'ended') return;
    close();
    call(onEnd, message);
  }
  // 부른 쪽이 반환값을 받기 전에 onEnd가 불리지 않게 한 박자 늦춘다.
  function fail(message) { phase = 'failing'; queueMicrotask(() => finish(message)); }

  function hear(chunk) {
    if (!chunk) return flushed?.();
    if (phase === 'ended') return;
    let power = 0;
    for (const v of chunk) power += v * v;
    loudest = Math.max(loudest, Math.sqrt(power / chunk.length));
    keep(convert.push(chunk));
    if (phase === 'opening') {
      phase = 'recording';
      clearTimeout(timer);
      timer = setTimeout(stop, MAX_SECONDS * 1000);
      call(onStart);
    }
    if (count >= MAX_SECONDS * RATE) stop();
  }
  function keep(part) { parts.push(part); count += part.length; }

  async function open() {
    let asked, ready;
    try {
      context = new AudioContext();
      ready = Promise.all([context.audioWorklet.addModule(import.meta.url), context.resume()]);
      ready.catch(() => {}); // 권한을 기다리는 동안 실패할 수 있다. 아래에서 다시 본다.
      asked = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch { return fail(NOT_STARTED); }
    let got;
    try { got = await asked; } catch (e) { return finish(MIC_ERRORS[e?.name] ?? NOT_STARTED); }
    if (phase !== 'opening') return release(got); // 묻는 사이에 그만두었다.
    stream = got;
    for (const track of stream.getTracks()) track.onended = () => { if (phase === 'opening') finish(NO_INPUT); else stop(); };
    timer = setTimeout(() => finish(NO_INPUT), START_WAIT);
    try {
      await ready;
      if (phase !== 'opening') return;
      convert = converter(Math.round(context.sampleRate));
      node = new AudioWorkletNode(context, WORKLET, { numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = (e) => hear(e.data);
      // 출력까지 이어야 모든 브라우저가 소리를 흘린다. 출력은 채우지 않으므로 아무 소리도 나지 않는다.
      context.createMediaStreamSource(stream).connect(node).connect(context.destination);
    } catch { finish(NOT_STARTED); }
  }

  async function send() {
    await new Promise((ok) => { flushed = ok; timer = setTimeout(ok, FLUSH_WAIT); node.port.postMessage('end'); });
    if (phase === 'ended') return;
    clearTimeout(timer);
    closeAudio();
    keep(convert.end());
    if (count < MIN_SAMPLES) return finish(SHORT);
    if (loudest < SILENCE) return finish(SILENT);
    const body = wav(parts, Math.min(count, MAX_SECONDS * RATE));
    parts.length = 0;
    timer = setTimeout(() => finish(SLOW), REPLY_WAIT);
    let r, v;
    try {
      r = await hub({ method: 'POST', headers: { 'content-type': 'audio/wav', 'x-aoz': '1' }, body, signal: cancel.signal });
      v = await r.json().catch((e) => { if (e instanceof SyntaxError) return null; throw e; });
    } catch { return finish(UNREACHABLE); }
    if (phase === 'ended') return;
    if (!r.ok) return finish(problem(r, v, FAILED));
    if (typeof v?.text !== 'string') return finish(FAILED);
    const text = v.text.trim();
    if (!text) return finish(UNCLEAR);
    call(onText, text, '');
    finish('');
  }

  function stop() {
    if (phase === 'opening') return finish(''); // 아직 녹음한 것이 없다.
    if (phase !== 'recording') return;
    phase = 'processing';
    clearTimeout(timer);
    release(stream);
    call(onProcessing);
    if (phase === 'processing') send();
  }

  const issue = current ? BUSY : unsupported();
  if (issue) fail(issue);
  else { current = session; open(); }
  return { stop, abort() { if (phase !== 'ended') close(); } };
}
