import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv, kill, launch, which } from '../cli/process.ts';
import { HttpError, log } from '../util.ts';

const RATE = 16_000, HEADER = 44;
export const MAX_SECONDS = 120;
export const MAX_WAV = HEADER + MAX_SECONDS * RATE * 2;
const PREFIX = 'aoz-dictation-';
/** 설치를 확인한 결과를 다시 쓰는 시간. 안 될 때는 고친 뒤 곧 알아보도록 짧게 둔다. */
const FRESH_OK = 10 * 60_000, FRESH_BAD = 20_000;

export interface DictationOptions { find?: (name: string) => string | null; model?: string; temp?: string; timeout?: number; probeTimeout?: number }
export interface DictationView { available: boolean; reason: string }

/** 브라우저가 만드는 44바이트 헤더의 WAV만 받는다. 다른 조각이 낀 파일은 ffmpeg에 넘기지 않는다. */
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

/** 이 컴퓨터의 openai-whisper로 한국어를 받아쓴다. 음성과 글은 변환하는 동안의 임시 폴더에만 있고 로그에도 남기지 않는다. */
export class Dictation {
  private find: (name: string) => string | null;
  private model: string;
  private temp: string;
  private timeout: number;
  private probeTimeout: number;
  private busy = false;
  private closed = false;
  private children = new Set<ChildProcess>();
  private dirs = new Set<string>();
  private probe: { key: string; until: number; ok: Promise<boolean> } | null = null;

  constructor(o: DictationOptions = {}) {
    this.find = o.find ?? which;
    // 이름이 아니라 파일 경로로 넘기므로 whisper가 모델을 내려받지 않는다.
    this.model = o.model ?? join(homedir(), '.cache', 'whisper', 'small.pt');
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
      const { whisper, reason } = await this.ready();
      if (reason) throw new HttpError(503, reason);
      if (this.closed || signal?.aborted) throw new HttpError(503, '음성 변환을 멈췄습니다');
      this.sweep();
      dir = mkdtempSync(join(this.temp, `${PREFIX}${process.pid}-`)); // 만든 사용자만 열 수 있는 폴더다
      this.dirs.add(dir);
      const audio = join(dir, 'audio.wav');
      await writeFile(audio, wav, { flag: 'wx', mode: 0o600 });
      const end = await this.run(whisper!, [audio, '--model', this.model, '--language', 'ko', '--task', 'transcribe', '--fp16', 'False',
        '--condition_on_previous_text', 'False', '--verbose', 'False', '--output_format', 'txt', '--output_dir', dir], this.timeout, dir, signal);
      if (end === 'stopped') throw new HttpError(503, '음성 변환을 멈췄습니다');
      if (end === 'timeout') throw new HttpError(504, '음성 변환이 너무 오래 걸려 멈췄습니다. 더 짧게 나누어 말해 보세요');
      // whisper는 변환하지 못해도 0으로 끝날 수 있다. 그때는 결과 파일이 없다.
      const text = end === 0 ? await readFile(join(dir, 'audio.txt'), 'utf8').catch(() => null) : null;
      if (text === null) {
        this.probe = null;
        log('음성 변환 실패: whisper 종료', end);
        throw new HttpError(502, '음성을 글로 바꾸지 못했습니다. 허브의 openai-whisper 설치를 확인하세요');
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

  private async ready(): Promise<{ whisper: string | null; reason: string }> {
    const whisper = this.find('whisper'), ffmpeg = this.find('ffmpeg'), lacks: string[] = [];
    if (!whisper) lacks.push('openai-whisper를 설치하세요(macOS는 brew install openai-whisper, 다른 OS는 pipx install openai-whisper).');
    if (!ffmpeg) lacks.push('ffmpeg를 설치하세요(macOS는 brew install ffmpeg).');
    if (!this.hasModel()) lacks.push('Whisper 다국어 small 모델이 없습니다. 터미널에서 whisper --model small --language ko <음성 파일>을 한 번 실행하면 받습니다. 영어 전용 small.en은 쓸 수 없습니다.');
    if (lacks.length) return { whisper, reason: `허브 컴퓨터에 받아쓰기 준비가 필요합니다. ${lacks.join(' ')}` };
    // 파일이 있어도 라이브러리가 어긋나 실행되지 않을 수 있다.
    return { whisper, reason: await this.works(whisper!, ffmpeg!) ? '' : '허브 컴퓨터에서 openai-whisper나 ffmpeg가 실행되지 않습니다. 터미널에서 whisper --help와 ffmpeg -version을 확인하고 다시 설치하세요.' };
  }
  private hasModel(): boolean { try { const s = statSync(this.model); return s.isFile() && s.size > 0; } catch { return false; } }

  private works(whisper: string, ffmpeg: string): Promise<boolean> {
    const key = `${whisper}\n${ffmpeg}`;
    if (this.probe?.key === key && this.probe.until > Date.now()) return this.probe.ok;
    const run = (file: string, args: string[]): Promise<boolean> => this.run(file, args, this.probeTimeout, this.temp).then((end) => end === 0, () => false);
    const probe = { key, until: Infinity, ok: Promise.all([run(whisper, ['--help']), run(ffmpeg, ['-version'])]).then((r) => r.every(Boolean)) };
    void probe.ok.then((ok) => { probe.until = Date.now() + (ok ? FRESH_OK : FRESH_BAD); });
    this.probe = probe;
    return probe.ok;
  }

  /** 끝날 때까지 기다린다. 출력에는 음성의 내용이 섞일 수 있어 읽지 않고 버린다. */
  private run(file: string, args: string[], timeout: number, cwd: string, signal?: AbortSignal): Promise<number | null | 'timeout' | 'stopped'> {
    return new Promise((resolve, reject) => {
      if (this.closed || signal?.aborted) return resolve('stopped');
      const child = launch(file, args, cwd, childEnv());
      let why: 'timeout' | 'stopped' | null = null;
      const halt = (w: 'timeout' | 'stopped'): void => { why ??= w; kill(child, true); }, stop = (): void => halt('stopped');
      const timer = setTimeout(() => halt('timeout'), timeout);
      const settle = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', stop); this.children.delete(child); };
      this.children.add(child);
      signal?.addEventListener('abort', stop, { once: true });
      child.once('error', (e) => { settle(); reject(e); });
      child.once('exit', (code) => { settle(); child.stdout!.destroy(); child.stderr!.destroy(); resolve(why ?? (this.closed ? 'stopped' : code)); });
      child.stdout!.resume(); child.stderr!.resume();
      child.stdin!.on('error', () => {});
      child.stdin!.end();
    });
  }

  private drop(dir: string): void {
    this.dirs.delete(dir);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { log('음성 변환의 임시 폴더를 지우지 못했습니다'); }
  }
  /** 강제로 꺼진 데몬이 남긴 임시 폴더를 지운다. 살아 있는 다른 데몬의 것은 두고 본다. */
  private sweep(): void {
    let names: string[];
    try { names = readdirSync(this.temp); } catch { return; }
    for (const name of names) {
      const pid = Number(new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1]);
      if (!pid || alive(pid)) continue;
      try { rmSync(join(this.temp, name), { recursive: true, force: true }); } catch { /* 다른 사용자의 것 */ }
    }
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
