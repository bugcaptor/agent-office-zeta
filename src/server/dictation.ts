import type { ChildProcess } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { childEnv, kill, launch, which } from '../cli/process.ts';
import { HttpError, id, log } from '../util.ts';

const RATE = 16_000, HEADER = 44;
export const MAX_SECONDS = 120;
export const MAX_WAV = HEADER + MAX_SECONDS * RATE * 2;
const PREFIX = 'aoz-dictation-', FOLDER = /^aoz-dictation-(\d+)-[A-Za-z0-9]{6}$/;
/** 이 기능이 만든 임시 폴더라는 표식. 안에 폴더 이름을 적는다. */
const MARK = '.aoz-dictation';
/** 임시 폴더에 생기는 파일의 전부 */
const AUDIO = 'audio.wav', TEXT = 'audio.txt', OURS = new Set([MARK, AUDIO, TEXT]);
/** 설치를 확인한 결과를 다시 쓰는 시간. 안 될 때는 고친 뒤 곧 알아보도록 짧게 둔다. */
const FRESH_OK = 10 * 60_000, FRESH_BAD = 20_000;

export interface DictationOptions {
  find?: (name: string) => string | null;
  /** whisper.cpp가 읽는 모델의 후보. 앞의 것을 먼저 쓴다. */
  shared?: string[];
  /** openai-whisper가 읽는 모델 */
  model?: string;
  temp?: string; timeout?: number; probeTimeout?: number;
  /** 데몬이 강제로 죽었을 때 다음 데몬이 찾아 멈추도록 적어 둔다. */
  track?: (child: ChildProcess, runId: string, before: number) => void;
}
/** 변환 방법 하나. checks: 모델을 읽지 않고 실행되는지만 보는 명령 */
interface Engine { name: string; file: string; args: (audio: string, out: string, seconds: number) => string[]; checks: [string, string[]][] }
export interface DictationView { available: boolean; reason: string }

/** 같은 컴퓨터의 다른 Zeta 앱이 받아 둔 large-v3 모델. 읽기만 하고, 그 앱의 폴더에 쓰거나 모델을 내려받지 않는다. */
export function sharedModels(home = homedir(), platform: string = process.platform): string[] {
  return platform !== 'darwin' ? [] : ['note-zeta', 'diary-zeta'].map((app) => join(home, 'Library', 'Application Support', `dev.bugcaptor.${app}`, 'models', 'ggml-large-v3.bin'));
}

/** 브라우저가 만드는 44바이트 헤더의 WAV만 받는다. 다른 조각이 낀 파일은 CLI에 넘기지 않는다. */
export function checkWav(b: Buffer): void {
  const at = (s: string, i: number): boolean => b.toString('latin1', i, i + s.length) === s;
  if (b.length < HEADER || !at('RIFF', 0) || !at('WAVE', 8) || !at('fmt ', 12) || b.readUInt32LE(16) !== 16 || !at('data', 36)
    || b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== RATE || b.readUInt32LE(28) !== RATE * 2
    || b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16) throw new HttpError(415, '16kHz 모노 16비트 PCM WAV만 변환할 수 있습니다');
  const size = b.length - HEADER;
  if (b.readUInt32LE(4) !== b.length - 8 || b.readUInt32LE(40) !== size || size % 2) throw new HttpError(400, '음성 파일의 길이가 헤더와 맞지 않습니다');
  if (!size) throw new HttpError(400, '녹음된 소리가 없습니다');
  if (b.length > MAX_WAV) throw new HttpError(413, `음성은 한 번에 ${MAX_SECONDS}초까지 변환할 수 있습니다`);
}

async function readWav(req: IncomingMessage): Promise<Buffer> {
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, '크기를 확인할 수 없는 음성입니다');
  const parts: Buffer[] = [];
  // 읽지 않고 답하면 연결이 끊겨 브라우저가 이유를 받지 못한다. 조금 넘친 것은 버리면서 읽는다.
  if (size <= MAX_WAV * 4) try { for await (const c of req) if (size <= MAX_WAV) parts.push(c); } catch { throw new HttpError(400, '음성을 받는 중에 연결이 끊겼습니다'); }
  if (size > MAX_WAV) throw new HttpError(413, `음성은 한 번에 ${MAX_SECONDS}초까지 변환할 수 있습니다`);
  if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'audio/wav') throw new HttpError(415, 'audio/wav 형식만 변환할 수 있습니다');
  const wav = Buffer.concat(parts);
  checkWav(wav);
  return wav;
}

/**
 * 이 컴퓨터의 Whisper로 한국어를 받아쓴다. whisper.cpp와 이미 받아 둔 모델이 있으면 그것을, 없으면 openai-whisper를 쓴다.
 * 변환할 때마다 CLI를 따로 띄우고 끝나면 함께 사라지므로, 모델은 변환하는 동안에만 메모리에 있다.
 * 음성과 글은 변환하는 동안의 임시 폴더에만 있고 로그에도 남기지 않는다.
 */
export class Dictation {
  private find: (name: string) => string | null;
  private shared: string[];
  private model: string;
  private track: DictationOptions['track'];
  private temp: string;
  private timeout: number;
  private probeTimeout: number;
  private busy = false;
  private closed = false;
  private children = new Set<ChildProcess>();
  private dirs = new Set<string>();
  private probes = new Map<string, { until: number; ok: Promise<boolean> }>();

  constructor(o: DictationOptions = {}) {
    this.find = o.find ?? which;
    this.shared = o.shared ?? sharedModels();
    // 이름이 아니라 파일 경로로 넘기므로 openai-whisper가 모델을 내려받지 않는다.
    this.model = o.model ?? join(homedir(), '.cache', 'whisper', 'small.pt');
    this.track = o.track;
    this.temp = o.temp ?? tmpdir();
    this.timeout = o.timeout ?? 240_000;
    this.probeTimeout = o.probeTimeout ?? 30_000;
    this.sweep();
  }

  async view(): Promise<DictationView> {
    const reason = (await this.ready()).reason;
    return { available: !reason, reason };
  }

  async receive(req: IncomingMessage): Promise<{ text: string }> {
    const gone = new AbortController(), leave = (): void => gone.abort(), { socket } = req;
    socket.once('close', leave);
    try { return { text: await this.transcribe(await readWav(req), gone.signal) }; } finally { socket.off('close', leave); }
  }

  /** 모델이 메모리와 CPU를 많이 쓰므로 한 번에 하나만 변환한다. */
  async transcribe(wav: Buffer, signal?: AbortSignal): Promise<string> {
    checkWav(wav);
    if (this.busy) throw new HttpError(429, '다른 음성을 변환하고 있습니다. 잠시 뒤에 다시 시도하세요');
    this.busy = true;
    let dir = '';
    try {
      const { engine, reason } = await this.ready();
      if (!engine) throw new HttpError(503, reason);
      if (this.closed || signal?.aborted) throw new HttpError(503, '음성 변환을 멈췄습니다');
      this.sweep();
      dir = mkdtempSync(join(this.temp, `${PREFIX}${process.pid}-`)); // 만든 사용자만 열 수 있는 폴더다
      this.dirs.add(dir);
      mark(dir);
      const audio = join(dir, AUDIO);
      await writeFile(audio, wav, { flag: 'wx', mode: 0o600 });
      const end = await this.run(engine.file, engine.args(audio, dir, (wav.length - HEADER) / (RATE * 2)), this.timeout, dir, signal, true);
      if (end === 'stopped') throw new HttpError(503, '음성 변환을 멈췄습니다');
      if (end === 'timeout') throw new HttpError(504, '음성 변환이 너무 오래 걸려 멈췄습니다. 더 짧게 나누어 말해 보세요');
      // 두 CLI 모두 변환하지 못하고도 0으로 끝날 수 있다. 그때는 결과 파일이 없다.
      const text = end === 0 ? await readFile(join(dir, TEXT), 'utf8').catch(() => null) : null;
      if (text === null) {
        this.probes.clear();
        log(`음성 변환 실패: ${engine.name} 종료`, end);
        throw new HttpError(502, `음성을 글로 바꾸지 못했습니다. 허브의 ${engine.name}와 음성 모델을 확인하세요`);
      }
      return text.normalize('NFC').replace(/\s+/g, ' ').trim();
    } catch (e) {
      if (e instanceof HttpError) throw e;
      log('음성 변환 실패:', (e as NodeJS.ErrnoException)?.code ?? '알 수 없는 오류'); // 오류 글에는 경로가 들어 있다
      throw new HttpError(500, '음성을 변환할 준비를 하지 못했습니다');
    } finally {
      if (dir) this.drop(dir);
      this.busy = false;
    }
  }

  /** 데몬이 곧바로 끝나므로 기다리지 않고 멈추고 지운다. */
  close(): void {
    this.closed = true;
    for (const c of this.children) kill(c, true);
    for (const d of this.dirs) this.drop(d);
  }

  /** 쓸 수 있는 방법을 고른다. 모델은 있는지만 보고 읽지 않는다. */
  private async ready(): Promise<{ engine?: Engine; reason: string }> {
    const cpp = this.find('whisper-cli'), shared = this.shared.find(present), whisper = this.find('whisper'), ffmpeg = this.find('ffmpeg'), small = present(this.model);
    const engines: Engine[] = [];
    if (cpp && shared) engines.push({ name: 'whisper.cpp', file: cpp, checks: [[cpp, ['--help']]],
      // -nt는 30초마다 기계적으로 끊어 경계의 말이 잘린다. 긴 음성은 말이 끝난 곳에서 이어 가게 한다. 글 파일에는 어느 쪽이든 시각이 없다.
      args: (audio, out, seconds) => ['-m', shared, '-l', 'ko', '-f', audio, '-otxt', '-of', join(out, 'audio'), ...(seconds <= 30 ? ['-nt'] : []), '-np'] });
    if (whisper && ffmpeg && small) engines.push({ name: 'openai-whisper', file: whisper, checks: [[whisper, ['--help']], [ffmpeg, ['-version']]],
      args: (audio, out) => [audio, '--model', this.model, '--language', 'ko', '--task', 'transcribe', '--fp16', 'False',
        '--condition_on_previous_text', 'False', '--verbose', 'False', '--output_format', 'txt', '--output_dir', out] });
    // 파일이 있어도 라이브러리가 어긋나 실행되지 않을 수 있다.
    for (const engine of engines) if ((await Promise.all(engine.checks.map(([file, args]) => this.works(file, args)))).every(Boolean)) return { engine, reason: '' };
    if (engines.length) return { reason: `허브 컴퓨터에서 ${engines.map((e) => e.name).join('와 ')}가 실행되지 않습니다. 터미널에서 확인하고(${engines.map((e) => (e.name === 'whisper.cpp' ? 'whisper-cli --help' : 'whisper --help와 ffmpeg -version')).join(', ')}) 다시 설치하세요.` };
    if (shared) return { reason: '허브 컴퓨터에 whisper.cpp를 설치하세요(macOS는 brew install whisper.cpp). 음성 모델은 이미 있는 것을 함께 씁니다.' };
    const lacks: string[] = [];
    if (!whisper) lacks.push('openai-whisper를 설치하세요(macOS는 brew install openai-whisper, 다른 OS는 pipx install openai-whisper).');
    if (!ffmpeg) lacks.push('ffmpeg를 설치하세요(macOS는 brew install ffmpeg).');
    if (!small) lacks.push('Whisper 다국어 small 모델이 없습니다. 터미널에서 whisper --model small --language ko <음성 파일>을 한 번 실행하면 받습니다. 영어 전용 small.en은 쓸 수 없습니다.');
    return { reason: `허브 컴퓨터에 받아쓰기 준비가 필요합니다. ${lacks.join(' ')}${this.shared.length ? ` 또는 Note Zeta나 Diary Zeta에서 large-v3 음성 모델을 받고 ${cpp ? '' : 'whisper.cpp를 설치해 '}함께 쓸 수 있습니다.` : ''}` };
  }

  private works(file: string, args: string[]): Promise<boolean> {
    const known = this.probes.get(file);
    if (known && known.until > Date.now()) return known.ok;
    const probe = { until: Infinity, ok: this.run(file, args, this.probeTimeout, this.temp).then((end) => end === 0, () => false) };
    void probe.ok.then((ok) => { probe.until = Date.now() + (ok ? FRESH_OK : FRESH_BAD); });
    this.probes.set(file, probe);
    return probe.ok;
  }

  /** 끝날 때까지 기다린다. 출력에는 음성의 내용이 섞일 수 있어 읽지 않고 버린다. */
  private run(file: string, args: string[], timeout: number, cwd: string, signal?: AbortSignal, heavy = false): Promise<number | null | 'timeout' | 'stopped'> {
    return new Promise((resolve, reject) => {
      if (this.closed || signal?.aborted) return resolve('stopped');
      const run = id('dictation'), before = Date.now(), child = launch(file, args, cwd, childEnv(heavy ? { AOZ_RUN: run } : {}));
      if (heavy) this.track?.(child, run, before);
      let why: 'timeout' | 'stopped' | null = null;
      const halt = (w: 'timeout' | 'stopped'): void => { why ??= w; kill(child, true); }, stop = (): void => halt('stopped');
      const timer = setTimeout(() => halt('timeout'), timeout);
      const settle = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', stop); this.children.delete(child); };
      this.children.add(child);
      signal?.addEventListener('abort', stop, { once: true });
      child.once('error', (e) => { settle(); reject(e); });
      child.once('exit', (code) => {
        settle();
        // CLI가 먼저 죽고 그것이 띄운 명령만 남을 수 있다.
        if (process.platform !== 'win32') try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* 남은 것이 없다 */ }
        child.stdout!.destroy(); child.stderr!.destroy();
        resolve(why ?? (this.closed ? 'stopped' : code));
      });
      child.stdout!.resume(); child.stderr!.resume();
      child.stdin!.on('error', () => {});
      child.stdin!.end();
    });
  }

  private drop(dir: string): void {
    this.dirs.delete(dir);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { log('음성 변환의 임시 폴더를 지우지 못했습니다'); }
  }
  /** 강제로 꺼진 데몬이 남긴 임시 폴더를 지운다. 살아 있는 데몬의 것과 우리가 만든 것으로 확인되지 않는 것은 그대로 둔다. */
  private sweep(): void {
    let names: string[];
    try { names = readdirSync(this.temp); } catch { return; }
    for (const name of names) {
      const pid = Number(FOLDER.exec(name)?.[1]), dir = join(this.temp, name);
      try { if (pid && !alive(pid) && leftover(dir)) discard(dir); } catch { /* 그사이 사라졌거나 읽을 수 없는 것 */ }
    }
  }
}

const mark = (dir: string): void => writeFileSync(join(dir, MARK), basename(dir), { flag: 'wx', mode: 0o600 });
/** 표식이 있고 우리가 만드는 일반 파일만 든, 내 소유의 진짜 폴더인지 */
function leftover(dir: string): boolean {
  const s = lstatSync(dir);
  if (!s.isDirectory() || (process.getuid && (s.uid !== process.getuid() || (s.mode & 0o777) !== 0o700))) return false;
  const files = readdirSync(dir, { withFileTypes: true });
  return files.every((f) => f.isFile() && OURS.has(f.name)) && files.some((f) => f.name === MARK) && readFileSync(join(dir, MARK), 'utf8') === basename(dir);
}
/** 아는 파일만 하나씩 지운다. 그사이 다른 것이 생겼으면 폴더를 남기고, 다음에 다시 살피도록 표식을 되돌린다. */
function discard(dir: string): void {
  for (const name of [AUDIO, TEXT, MARK]) try { unlinkSync(join(dir, name)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  try { rmdirSync(dir); } catch { mark(dir); }
}
const present = (file: string): boolean => { try { const s = statSync(file); return s.isFile() && s.size > 0; } catch { return false; } };
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
