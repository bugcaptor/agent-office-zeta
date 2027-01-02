import type { ChildProcess } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { childEnv, kill, launch, which } from '../cli/process.ts';
import { clip, HttpError, imageType, log } from '../util.ts';

/** base64로 바꾸기 전의 그림 크기 한도 */
export const MAX_SCREENSHOT = 8 * 1024 * 1024;
export interface Screenshot { mime: 'image/png' | 'image/jpeg'; data: string }
/** permission: 거부됨, locked: 잠김, session: 화면이 없거나 쓸 수 없는 세션, tool: 도구 없음, policy: 보안 정책 */
export type ScreenshotProblem = 'permission' | 'locked' | 'session' | 'tool' | 'policy' | 'timeout' | 'size' | 'failed' | 'unsupported';
const STATUS: Record<ScreenshotProblem, number> = { permission: 403, policy: 403, locked: 423, session: 409, tool: 501, unsupported: 501, timeout: 504, size: 413, failed: 502 };
export class ScreenshotError extends HttpError {
  code: ScreenshotProblem;
  constructor(code: ScreenshotProblem, message: string) { super(STATUS[code], message); this.name = 'ScreenshotError'; this.code = code; }
}

const PREFIX = 'aoz-screenshot-', FOLDER = /^aoz-screenshot-(\d+)-[A-Za-z0-9]{6}$/;
/** 강제로 죽은 데몬이 남긴 임시 폴더로 보는 시간. 캡처 한 번은 이보다 훨씬 짧다. */
const OLD = 10 * 60_000;
const PNG_END = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
/** 한도를 넘은 PNG를 줄이는 차례: JPEG 품질과 긴 변의 한도 */
const SMALLER: [quality: number, side: number][] = [[80, 0], [70, 2560]];

const defaults = {
  platform: process.platform as string, env: childEnv, temp: tmpdir, max: MAX_SCREENSHOT,
  find: (name: string): string | null => (isAbsolute(name) ? name : which(name)),
  check: 10_000, timeout: 20_000,
  /** 기기 앞의 사람이 권한 창에 답할 시간 */
  consent: 60_000,
};
export type ScreenshotOptions = typeof defaults;
interface Job extends ScreenshotOptions { dir: string; vars: NodeJS.ProcessEnv; live: Set<ChildProcess> }
interface End { code: number | null; out: string; err: string }

let running: Promise<Screenshot> | null = null;

/**
 * 이 기기의 지금 화면을 한 번 찍는다. macOS와 Windows는 주 모니터, Linux는 도구가 주는 전체 화면이다.
 * 사람이 요청했을 때만 부른다. 그림은 찍는 동안의 임시 폴더에만 있고 로그에도 남기지 않는다.
 * OS가 막은 화면을 다른 방법으로 찍지 않는다. 겹친 요청은 같은 결과를 받는다. options는 시험에서만 쓴다.
 */
export async function captureScreenshot(options: Partial<ScreenshotOptions> = {}): Promise<Screenshot> {
  return running ??= shoot({ ...defaults, ...options }).finally(() => { running = null; });
}

async function shoot(o: ScreenshotOptions): Promise<Screenshot> {
  const take = { darwin: mac, win32: windows, linux }[o.platform];
  if (!take) throw new ScreenshotError('unsupported', `이 운영체제(${o.platform})에서는 화면을 캡처할 수 없습니다`);
  const live = new Set<ChildProcess>();
  let dir = '';
  const drop = (): void => { if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); };
  // 찍는 중에 데몬이 끝나도 도구와 그림을 남기지 않는다.
  const leave = (): void => { for (const c of live) kill(c, true); try { drop(); } catch { /* 다음 캡처가 치운다 */ } };
  process.once('exit', leave);
  try {
    const temp = o.temp();
    sweep(temp);
    dir = mkdtempSync(join(temp, `${PREFIX}${process.pid}-`)); // 만든 사용자만 열 수 있는 폴더다
    return read(await take({ ...o, dir, vars: o.env(), live }), o.max);
  } catch (e) {
    if (e instanceof ScreenshotError) throw e;
    log('화면 캡처 실패:', (e as NodeJS.ErrnoException)?.code ?? '알 수 없는 오류'); // 오류 글에는 경로가 들어 있다
    throw new ScreenshotError('failed', '화면을 캡처할 준비를 하지 못했습니다. 기기의 임시 폴더와 디스크 여유 공간을 확인하세요');
  } finally {
    process.off('exit', leave);
    try { drop(); } catch (e) { log('화면 캡처의 임시 폴더를 지우지 못했습니다:', dir, (e as NodeJS.ErrnoException)?.code); }
  }
}

/** 강제로 죽은 데몬이 남긴 폴더를 지운다. 이름이 같아도 링크나 다른 사용자의 것은 건드리지 않는다. */
function sweep(temp: string): void {
  for (const name of readdirSync(temp)) {
    const pid = Number(FOLDER.exec(name)?.[1]);
    if (!pid) continue;
    const dir = join(temp, name);
    try {
      const s = lstatSync(dir);
      if (!s.isDirectory() || (process.getuid && s.uid !== process.getuid())) continue;
      if (Date.now() - s.mtimeMs > OLD || !alive(pid)) rmSync(dir, { recursive: true, force: true });
    } catch { /* 다음에 다시 본다 */ }
  }
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

function size(file: string): number {
  try { const s = lstatSync(file); return s.isFile() ? s.size : 0; } catch { return 0; }
}

/** 도구가 0으로 끝나고도 빈 파일이나 쓰다 만 파일을 남길 수 있어 내용을 확인한다. */
function read(file: string, max: number): Screenshot {
  const length = size(file);
  if (!length) throw new ScreenshotError('failed', '캡처 도구가 화면 그림을 만들지 못했습니다. 기기의 화면이 켜져 있는지 확인하고 다시 시도하세요');
  if (length > max) throw tooBig(max);
  const b = readFileSync(file), mime = imageType(b);
  if ((mime !== 'image/png' || !b.subarray(-12).equals(PNG_END)) && (mime !== 'image/jpeg' || b.readUInt16BE(b.length - 2) !== 0xffd9)) {
    throw new ScreenshotError('failed', '캡처 도구가 만든 그림이 온전하지 않습니다. 다시 시도하세요');
  }
  return { mime, data: b.toString('base64') };
}
const tooBig = (max: number, how = ''): ScreenshotError => new ScreenshotError('size', `화면 그림이 한도(${Math.floor(max / 1024 / 1024)}MiB)보다 큽니다${how}`);

/** 도구 하나를 실행한다. 시간 안에 끝나지 않으면 그 도구가 띄운 것까지 멈춘다. */
function run(j: Job, file: string, args: string[], timeout: number, late: string): Promise<End> {
  return new Promise((resolve, reject) => {
    const child = launch(file, args, j.dir, j.vars), end: End = { code: null, out: '', err: '' };
    let slow = false, grace: NodeJS.Timeout | undefined;
    j.live.add(child);
    const finish = (): void => { clearTimeout(timer); clearTimeout(grace); j.live.delete(child); };
    const expire = (): void => { finish(); reject(new ScreenshotError('timeout', late)); };
    // 끝난 것을 보고 답해야 임시 폴더를 지운 뒤에 그림이 다시 생기지 않는다.
    const timer = setTimeout(() => { slow = true; kill(child, true); grace = setTimeout(expire, 3_000); }, timeout);
    child.stdout!.setEncoding('utf8').on('data', (d: string) => { if (end.out.length < 65_536) end.out += d; });
    child.stderr!.setEncoding('utf8').on('data', (d: string) => { if (end.err.length < 65_536) end.err += d; });
    child.on('error', (e: NodeJS.ErrnoException) => { finish(); reject(e.code === 'ENOENT' ? new ScreenshotError('tool', '기기에서 화면 캡처에 쓰는 운영체제 도구를 찾지 못했습니다')
      : e.code === 'EACCES' || e.code === 'EPERM' ? new ScreenshotError('policy', '기기의 보안 정책이 화면 캡처 도구의 실행을 막았습니다') : e); });
    child.on('close', (code) => { if (slow) return expire(); finish(); resolve({ ...end, code }); });
    child.stdin!.on('error', () => {});
    child.stdin!.end();
  });
}
const SLOW = '화면 캡처가 너무 오래 걸려 멈췄습니다. 기기가 잠겼거나 권한을 묻는 창이 떠 있는지 확인하고 다시 시도하세요';

/** 도구가 남긴 말의 앞부분. 임시 경로는 뺀다. */
function said(j: Job, end: End): string {
  const text = end.err.replaceAll(j.dir, '').replace(/\s+/g, ' ').trim();
  return text ? ` (${clip(text, 200)})` : ` (종료 코드 ${end.code})`;
}
/** 확인 스크립트는 번역되지 않는 짧은 낱말로 답한다. */
const word = (end: End): string => /^AOZ:([a-z]+)\s*$/m.exec(end.out)?.[1] ?? '';

// ── macOS

/** 권한이 없으면 screencapture는 실패하지 않고 배경만 찍으므로 먼저 묻는다. 권한 창을 띄우는 것도 macOS의 공식 요청이다. */
const MAC_CHECK = `ObjC.import('Foundation');
ObjC.bindFunction('CGSessionCopyCurrentDictionary', ['id', []]);
ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
ObjC.bindFunction('CGRequestScreenCaptureAccess', ['bool', []]);
const session = $.CGSessionCopyCurrentDictionary(), get = (key) => ObjC.unwrap(session.objectForKey(key));
'AOZ:' + (session.isNil() ? 'session' : get('CGSSessionScreenIsLocked') ? 'locked' : get('kCGSSessionOnConsoleKey') === false ? 'inactive'
  : $.CGPreflightScreenCaptureAccess() || $.CGRequestScreenCaptureAccess() ? 'ok' : 'denied')`;

async function mac(j: Job): Promise<string> {
  const check = await run(j, tool(j, '/usr/bin/osascript'), ['-l', 'JavaScript', '-e', MAC_CHECK], j.check, SLOW);
  switch (word(check)) {
    case 'ok': break;
    case 'session': throw new ScreenshotError('session', '로그인한 화면이 없는 세션(SSH 등)에서는 화면을 캡처할 수 없습니다. 기기에 로그인해 데몬을 켜세요');
    case 'locked': throw LOCKED();
    case 'inactive': throw INACTIVE();
    case 'denied': throw new ScreenshotError('permission', '화면 기록 권한이 없습니다. 기기의 시스템 설정 > 개인정보 보호 및 보안 > 화면 및 시스템 오디오 녹음에서 이 데몬(node, Agent Office Zeta 또는 데몬을 켠 터미널)을 허용한 뒤 다시 시도하세요. 계속 안 되면 데몬을 다시 켜세요');
    default: throw new ScreenshotError('failed', `화면 기록 권한을 확인하지 못했습니다${said(j, check)}`);
  }
  const png = join(j.dir, 'screen.png');
  // -x: 소리 없이, -m: 주 모니터만
  const end = await run(j, tool(j, '/usr/sbin/screencapture'), ['-x', '-m', '-t', 'png', png], j.timeout, SLOW);
  if (end.code !== 0 || !size(png)) throw new ScreenshotError('failed', `macOS가 화면을 캡처하지 못했습니다. 화면이 꺼졌거나 권한이 바뀌었는지 확인하세요${said(j, end)}`);
  return shrink(j, png, (jpg, quality, side) => [[tool(j, '/usr/bin/sips'), ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), ...(side ? ['-Z', String(side)] : []), png, '--out', jpg]]]);
}
const LOCKED = (): ScreenshotError => new ScreenshotError('locked', '기기의 화면이 잠겨 있습니다. 잠금을 풀고 다시 시도하세요');
const INACTIVE = (): ScreenshotError => new ScreenshotError('session', '다른 사용자가 기기의 화면을 쓰고 있습니다. 데몬을 켠 사용자로 바꾼 뒤 다시 시도하세요');

function tool(j: Job, name: string): string {
  const file = j.find(name);
  if (!file) throw new ScreenshotError('tool', '기기에서 화면 캡처에 쓰는 운영체제 도구를 찾지 못했습니다');
  return file;
}

/** 한도를 넘은 PNG만 JPEG로 바꾼다. 다시 찍지 않는다. commands: 쓸 수 있는 변환 명령들. 앞의 것이 안 되면 다음 것을 쓴다. */
async function shrink(j: Job, png: string, commands: (jpg: string, quality: number, side: number) => [string, string[]][]): Promise<string> {
  if (size(png) <= j.max) return png;
  let made = false;
  for (const [n, [quality, side]] of SMALLER.entries()) {
    const jpg = join(j.dir, `screen-${n}.jpg`);
    for (const [file, args] of commands(jpg, quality, side)) {
      const end = await run(j, file, args, j.timeout, '화면 그림을 줄이는 데 너무 오래 걸려 멈췄습니다. 다시 시도하세요');
      if (end.code !== 0 || !size(jpg)) { rmSync(jpg, { force: true }); continue; }
      made = true;
      if (size(jpg) <= j.max) return jpg;
      break;
    }
  }
  throw tooBig(j.max, made ? '. 기기의 해상도를 낮추고 다시 시도하세요' : j.platform === 'linux' ? '. 그림을 줄일 수 있게 기기에 ImageMagick이나 ffmpeg를 설치하세요' : '. 그림을 줄이지도 못했습니다');
}

// ── Windows

/**
 * 관리자 권한과 실행 정책 우회를 쓰지 않는다. 배율이 걸린 화면이 잘리지 않게 실제 픽셀로 재고, 잠금은 세션 정보와 입력 데스크톱으로 가린다.
 * Add-Type이 쓰는 임시 파일도 이번 캡처의 폴더에 생기게 TEMP를 바꿔 부른다.
 */
export const windowsScript = (max: number): string => `$ErrorActionPreference='Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { 'AOZ:policy'; exit }
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or -not [Environment]::UserInteractive) { 'AOZ:session'; exit }
try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -Namespace Aoz -Name Native -MemberDefinition '
[DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
[DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
[DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
[DllImport("wtsapi32.dll", SetLastError=true)] public static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int kind, out IntPtr buffer, out int bytes);
[DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr buffer);'
} catch { 'AOZ:policy'; exit }
$info=[IntPtr]::Zero; $bytes=0
if ([Aoz.Native]::WTSQuerySessionInformationW([IntPtr]::Zero, -1, 25, [ref]$info, [ref]$bytes)) {
  $state=0; $lock=1
  if ($bytes -ge 20 -and [Runtime.InteropServices.Marshal]::ReadInt32($info, 0) -eq 1) {
    $state=[Runtime.InteropServices.Marshal]::ReadInt32($info, 12); $lock=[Runtime.InteropServices.Marshal]::ReadInt32($info, 16)
  }
  [Aoz.Native]::WTSFreeMemory($info)
  if ($state -ne 0) { 'AOZ:inactive'; exit }
  if ($lock -eq 0) { 'AOZ:locked'; exit }
}
$desktop=[Aoz.Native]::OpenInputDesktop(0, $false, 1)
if ($desktop -eq [IntPtr]::Zero) { 'AOZ:secure'; exit }
[void][Aoz.Native]::CloseDesktop($desktop)
try {
  if ([Aoz.Native]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) { [void][Aoz.Native]::SetThreadDpiAwarenessContext([IntPtr](-3)) }
} catch { [void][Aoz.Native]::SetProcessDPIAware() }
$w=[Aoz.Native]::GetSystemMetrics(0); $h=[Aoz.Native]::GetSystemMetrics(1)
if ($w -le 0 -or $h -le 0) { 'AOZ:session'; exit }
$screen=New-Object System.Drawing.Bitmap $w, $h, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
$g=[System.Drawing.Graphics]::FromImage($screen)
try { $g.CopyFromScreen(0, 0, 0, 0, $screen.Size) } catch { 'AOZ:blocked'; exit }
$g.Dispose()
$png=Join-Path $env:AOZ_SHOT 'screen.png'; $jpg=Join-Path $env:AOZ_SHOT 'screen.jpg'
$screen.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
if ((Get-Item -LiteralPath $png).Length -gt ${max}) {
  Remove-Item -LiteralPath $png
  $codec=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  foreach ($step in @(${SMALLER.map((s) => `@(${s.join(',')})`).join(',')})) {
    $image=$screen; $long=[Math]::Max($w, $h)
    if ($step[1] -gt 0 -and $long -gt $step[1]) {
      $image=New-Object System.Drawing.Bitmap $screen, ([Math]::Max(1, [int]($w*$step[1]/$long))), ([Math]::Max(1, [int]($h*$step[1]/$long)))
    }
    $with=New-Object System.Drawing.Imaging.EncoderParameters 1
    $with.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$step[0])
    $image.Save($jpg, $codec, $with)
    if ((Get-Item -LiteralPath $jpg).Length -le ${max}) { break }
  }
}
'AOZ:ok'`;

async function windows(j: Job): Promise<string> {
  const powershell = tool(j, join(j.vars.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'));
  j.vars = { ...j.vars, AOZ_SHOT: j.dir, TEMP: j.dir, TMP: j.dir };
  const end = await run(j, powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsScript(j.max)], j.timeout + j.check, SLOW);
  switch (word(end)) {
    case 'ok': return [join(j.dir, 'screen.png'), join(j.dir, 'screen.jpg')].find(size) ?? join(j.dir, 'screen.png');
    case 'session': throw new ScreenshotError('session', '화면이 없는 세션(서비스, SSH 등)에서는 화면을 캡처할 수 없습니다. 기기에 로그인해 데몬을 켜세요');
    case 'inactive': throw new ScreenshotError('session', '기기의 화면 세션이 끊겨 있거나 다른 사용자가 쓰고 있습니다. 기기나 원격 데스크톱에 다시 연결한 뒤 시도하세요');
    case 'locked': throw LOCKED();
    case 'secure': throw new ScreenshotError('locked', '기기의 화면이 잠겼거나 관리자 권한 확인 창이 떠 있어 캡처할 수 없습니다. 기기에서 풀고 다시 시도하세요');
    case 'blocked': throw new ScreenshotError('permission', 'Windows가 화면 캡처를 거부했습니다. 화면이 켜져 있고 잠기지 않았는지, 보안 프로그램이 막는지 확인하세요');
    case 'policy': throw new ScreenshotError('policy', '기기의 보안 정책이 PowerShell의 화면 캡처 기능을 막았습니다. 기기 관리자에게 확인하세요');
    // PowerShell의 오류 글은 콘솔 코드 페이지라 깨질 수 있어 옮기지 않는다.
    default: throw new ScreenshotError('failed', `Windows에서 화면을 캡처하지 못했습니다 (종료 코드 ${end.code})`);
  }
}

// ── Linux

const KEYS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS'];
/** SSH가 넘긴 DISPLAY(localhost:10)는 이 기기가 아니라 접속한 사람의 화면이다. */
const LOCAL = /^(?:unix)?:\d+(?:\.\d+)?$/;
/** 이름=값 줄들 */
const pairs = (text: string): Record<string, string> => Object.fromEntries(text.split('\n').flatMap((line) => { const m = /^(\w+)=(.*)$/.exec(line.trim()); return m ? [[m[1], m[2]]] : []; }));

/** 없거나 실패하면 빈 글. systemd가 없는 배포판도 있다. */
async function ask(j: Job, name: string, args: string[]): Promise<string> {
  const file = j.find(name);
  if (!file) return '';
  return run(j, file, args, Math.min(j.check, 3_000), SLOW).then((end) => (end.code === 0 ? end.out : ''), () => '');
}

/** 사용자 서비스로 켠 데몬은 데스크톱보다 먼저 떠 화면 변수가 없다. 같은 사용자의 systemd에 데스크톱이 등록한 값을 쓴다. */
async function session(j: Job): Promise<boolean> {
  const vars: NodeJS.ProcessEnv = { ...j.vars, LC_ALL: 'C.UTF-8', AOZ_SHOT: j.dir };
  if (!LOCAL.test(vars.DISPLAY ?? '')) delete vars.DISPLAY;
  const bare = !vars.DISPLAY && !vars.WAYLAND_DISPLAY;
  if (bare) delete vars.XAUTHORITY;
  if (bare || !vars.XDG_CURRENT_DESKTOP || !vars.DBUS_SESSION_BUS_ADDRESS) {
    const known = pairs(await ask(j, 'systemctl', ['--user', 'show-environment']));
    for (const key of KEYS) {
      const value = known[key];
      if (!value || vars[key] || /["'$\\]/.test(value) || (key === 'DISPLAY' && !LOCAL.test(value))) continue;
      if (bare || key === 'XDG_CURRENT_DESKTOP' || key === 'DBUS_SESSION_BUS_ADDRESS') vars[key] = value;
    }
  }
  const id = pairs(await ask(j, 'loginctl', ['show-user', String(process.getuid?.() ?? 0), '-p', 'Display'])).Display ?? '';
  const login = /^\w+$/.test(id) ? pairs(await ask(j, 'loginctl', ['show-session', id, '-p', 'Type', '-p', 'Active', '-p', 'LockedHint'])) : {};
  if (login.LockedHint === 'yes') throw LOCKED();
  if (login.Active === 'no') throw INACTIVE();
  if (!vars.DISPLAY && !vars.WAYLAND_DISPLAY) throw new ScreenshotError('session', '그래픽 화면이 없는 세션입니다. 기기의 데스크톱에 로그인한 뒤 다시 시도하세요. 로그인했다면 데스크톱의 터미널에서 데몬을 다시 켜세요');
  j.vars = vars;
  // Wayland에서도 DISPLAY가 있지만 X11 도구로는 Wayland 창이 찍히지 않는다.
  return Boolean(vars.WAYLAND_DISPLAY) || login.Type === 'wayland';
}

/**
 * xdg-desktop-portal의 공식 화면 캡처. 처음에는 데스크톱이 사람에게 허락을 묻는다.
 * 요청한 연결이 끊기면 포털이 요청을 닫으므로 gdbus 한 줄로는 부를 수 없다. 포털이 사진 폴더에 새로 만든 파일은 옮겨 온다.
 */
const PORTAL = `const { Gio, GLib } = imports.gi;
const began = Math.floor(Date.now() / 1000) - 1, loop = new GLib.MainLoop(null, false), name = 'org.freedesktop.portal.Desktop', root = '/org/freedesktop/portal/desktop';
let answer = 'failed';
try {
  const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null), token = 'aoz' + GLib.random_int();
  const request = root + '/request/' + bus.get_unique_name().slice(1).replace(/\\./g, '_') + '/' + token;
  bus.signal_subscribe(name, 'org.freedesktop.portal.Request', 'Response', request, null, Gio.DBusSignalFlags.NONE, (...got) => {
    try {
      const [code, result] = got[5].recursiveUnpack();
      if (code !== 0) answer = 'denied';
      else {
        const made = Gio.File.new_for_uri(result.uri), fresh = made.query_info('time::modified', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_attribute_uint64('time::modified') >= began;
        made.copy(Gio.File.new_for_path(GLib.getenv('AOZ_SHOT') + '/screen.png'), Gio.FileCopyFlags.OVERWRITE, null, null);
        if (fresh) made.delete(null);
        answer = 'ok';
      }
    } catch (e) { printerr(e.message); }
    loop.quit();
  });
  try {
    bus.call_sync(name, root, 'org.freedesktop.portal.Screenshot', 'Screenshot',
      new GLib.Variant('(sa{sv})', ['', { handle_token: new GLib.Variant('s', token), interactive: new GLib.Variant('b', false) }]), null, Gio.DBusCallFlags.NONE, -1, null);
    loop.run();
  } catch (e) { answer = 'absent'; printerr(e.message); }
} catch (e) { printerr(e.message); }
print('AOZ:' + answer);`;
/** GNOME에 늘 있는 gjs로 그림을 줄인다. */
const PIXBUF = `const { GdkPixbuf } = imports.gi, [from, to, quality, side] = ARGV;
let image = GdkPixbuf.Pixbuf.new_from_file(from);
const w = image.get_width(), h = image.get_height(), by = Math.min(1, (Number(side) || Infinity) / Math.max(w, h));
if (by < 1) image = image.scale_simple(Math.max(1, Math.round(w * by)), Math.max(1, Math.round(h * by)), GdkPixbuf.InterpType.BILINEAR);
image.savev(to, 'jpeg', ['quality'], [quality]);`;

/** 데스크톱에 든 도구를 먼저 쓴다. 모두 묻지 않고 전체 화면을 PNG 파일 하나로 남긴다. */
const SHOTS: Record<string, (png: string) => string[]> = {
  grim: (png) => [png],
  spectacle: (png) => ['-b', '-n', '-f', '-o', png],
  'gnome-screenshot': (png) => ['-f', png],
  'xfce4-screenshooter': (png) => ['-f', '-s', png],
  scrot: (png) => [png],
  maim: (png) => [png],
  import: (png) => ['-silent', '-window', 'root', png],
  gjs: () => ['-c', PORTAL],
};

async function linux(j: Job): Promise<string> {
  const wayland = await session(j), desktop = j.vars.XDG_CURRENT_DESKTOP ?? '', png = join(j.dir, 'screen.png');
  // GNOME의 Wayland에서 gnome-screenshot은 거절되면 X11로 돌아가 빈 화면을 찍으므로 쓰지 않는다.
  const names = !wayland ? ['gnome-screenshot', 'spectacle', 'xfce4-screenshooter', 'scrot', 'maim', 'import', 'gjs']
    : /KDE/i.test(desktop) ? ['spectacle', 'gjs'] : /GNOME|Unity/i.test(desktop) ? ['gjs'] : ['grim', 'gjs'];
  let missing = '';
  for (const name of names) {
    const file = j.find(name);
    if (!file) continue;
    const end = await run(j, file, SHOTS[name](png), name === 'gjs' ? j.consent : j.timeout, SLOW);
    if (name === 'gjs') {
      const answer = word(end);
      if (answer === 'denied') throw new ScreenshotError('permission', '기기의 데스크톱이 화면 캡처를 허락하지 않았습니다. 권한을 묻는 창에서 허용하거나 데스크톱 설정의 앱 권한에서 스크린샷을 허용한 뒤 다시 시도하세요');
      if (answer === 'absent') { missing = said(j, end); continue; }
      if (answer !== 'ok') throw new ScreenshotError('failed', `데스크톱 포털로 화면을 캡처하지 못했습니다${said(j, end)}`);
    } else if (end.code !== 0 || !size(png)) {
      // 이 컴포지터가 grim의 방식을 지원하지 않는 것은 거절이 아니므로 공식 포털에 묻는다.
      if (name === 'grim' && /(?:doesn't|does not|not) support/i.test(end.err)) { missing = said(j, end); continue; }
      if (/authoriz|no protocol specified|permission denied|not authorized|access denied/i.test(end.err)) throw new ScreenshotError('permission', `데스크톱이 화면 접근을 거부했습니다. 데몬을 데스크톱에 로그인한 사용자로 켜세요${said(j, end)}`);
      if (/(?:open|connect to|failed to create).{0,20}display|unable to open x server/i.test(end.err)) throw new ScreenshotError('session', `기기의 그래픽 화면에 연결하지 못했습니다. 데스크톱에 로그인되어 있는지 확인하세요${said(j, end)}`);
      throw new ScreenshotError('failed', `${name}(으)로 화면을 캡처하지 못했습니다${said(j, end)}`);
    }
    return shrink(j, png, (jpg, quality, side) => converters(j, png, jpg, quality, side));
  }
  const need = !wayland ? 'gnome-screenshot, scrot, maim, ImageMagick 중 하나를' : /KDE/i.test(desktop) ? 'spectacle을' : /GNOME|Unity/i.test(desktop) ? 'gjs와 xdg-desktop-portal-gnome을' : 'grim을(sway, Hyprland 등), 또는 gjs와 데스크톱에 맞는 xdg-desktop-portal을';
  throw new ScreenshotError('tool', `기기(${wayland ? 'Wayland' : 'X11'})에 쓸 수 있는 화면 캡처 도구가 없습니다. ${need} 설치하세요${missing}`);
}

function converters(j: Job, png: string, jpg: string, quality: number, side: number): [string, string[]][] {
  const magick = [png, ...(side ? ['-resize', `${side}x${side}>`] : []), '-quality', String(quality), jpg];
  const all: [string, string[]][] = [
    ['magick', magick], ['convert', magick], ['gjs', ['-c', PIXBUF, png, jpg, String(quality), String(side)]],
    ['ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', png, ...(side ? ['-vf', `scale=w=min(iw\\,${side}):h=min(ih\\,${side}):force_original_aspect_ratio=decrease`] : []), '-frames:v', '1', '-q:v', quality >= 80 ? '4' : '6', jpg]],
  ];
  return all.flatMap(([name, args]) => { const file = j.find(name); return file ? [[file, args] as [string, string[]]] : []; });
}
