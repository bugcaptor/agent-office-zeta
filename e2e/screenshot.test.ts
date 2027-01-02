import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { captureScreenshot, MAX_SCREENSHOT, ScreenshotError, windowsScript, type ScreenshotOptions } from '../src/device/screenshot.ts';
import { which } from '../src/cli/process.ts';
import { eventually, root } from './fixture.ts';

// 진짜 화면은 찍지 않는다. OS 도구를 모두 대역으로 바꾸고, Linux에 Xvfb가 있으면 이 시험이 띄운 빈 가상 화면만 찍는다.
const posix = { skip: process.platform === 'win32' && '대역 도구가 셸 스크립트다' };

function png(width: number, height: number, pixel: (i: number) => number = () => 90): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13), rows = Buffer.alloc((width * 3 + 1) * height);
  head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  for (let i = 0; i < rows.length; i++) rows[i] = i % (width * 3 + 1) ? pixel(i) : 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
/** 압축되지 않는 그림 */
let seed = 1;
const noise = (): number => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed & 255; };
const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/** 대역 도구의 폴더. tools에 적은 것만 설치된 기기다. $LOG에 부른 차례와 인자를 남긴다. */
function device(t: TestContext, platform: string, tools: Record<string, string>, env: Record<string, string> = {}, over: Partial<ScreenshotOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'aoz-shot-test-')), bin = join(home, 'bin'), temp = join(home, 'temp'), logFile = join(home, 'log'), image = join(home, 'image.png');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(bin); mkdirSync(temp);
  writeFileSync(image, png(8, 6)); writeFileSync(logFile, '');
  for (const [name, script] of Object.entries(tools)) writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $(printf '%s ' "$@" | tr '\\n' ' ')" >> ${quote(logFile)}\nIMAGE=${quote(image)}\nfor LAST; do :; done\n${script}\n`, { mode: 0o755 });
  const options: Partial<ScreenshotOptions> = {
    platform, temp: () => temp, env: () => ({ PATH: '/usr/bin:/bin:/usr/sbin', HOME: home, ...env }),
    find: (name) => { const file = join(bin, name.split(/[\\/]/).at(-1)!); return existsSync(file) ? file : null; },
    check: 10_000, timeout: 10_000, consent: 10_000, ...over,
  };
  return {
    home, temp, image, options,
    shoot: () => captureScreenshot(options),
    calls: () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean),
    ran: () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')[0]),
    clean: () => assert.deepEqual(readdirSync(temp), [], '임시 파일이 남지 않는다'),
    async fails(code: string, message: RegExp) {
      await assert.rejects(captureScreenshot(options), (e) => {
        assert(e instanceof ScreenshotError, String(e)); assert.equal(e.code, code, e.message); assert.match(e.message, message);
        assert(!e.message.includes(temp), '오류에 임시 경로가 없다');
        return true;
      });
      this.clean();
    },
  };
}
const SHOOT = 'cp "$IMAGE" "$LAST"', say = (word: string): string => `echo AOZ:${word}`;

test('macOS는 권한을 확인한 뒤 주 모니터를 소리 없이 한 번 찍고 임시 파일을 지운다', posix, async (t) => {
  const d = device(t, 'darwin', { osascript: say('ok'), screencapture: SHOOT });
  const shot = await d.shoot();
  assert.deepEqual(shot, { mime: 'image/png', data: readFileSync(d.image).toString('base64') });
  assert.deepEqual(d.ran(), ['osascript', 'screencapture']);
  assert.match(d.calls()[1], /^screencapture -x -m -t png \S+\/screen\.png $/);
  d.clean();
});

test('macOS의 권한 거부·잠금·비대화형 세션에서는 찍지 않고 이유를 알린다', posix, async (t) => {
  for (const [word, code, message] of [['denied', 'permission', /화면 기록 권한.*시스템 설정/], ['locked', 'locked', /잠겨/], ['session', 'session', /SSH/], ['inactive', 'session', /다른 사용자/], ['what', 'failed', /확인하지 못했습니다/]] as const) {
    const d = device(t, 'darwin', { osascript: say(word), screencapture: SHOOT });
    await d.fails(code, message);
    assert.deepEqual(d.ran(), ['osascript'], word);
  }
  await device(t, 'darwin', { osascript: say('ok') }).fails('tool', /도구를 찾지 못했습니다/);
  await device(t, 'darwin', { osascript: say('ok'), screencapture: 'echo "could not create image from display" >&2; exit 1' }).fails('failed', /could not create image/);
});

test('macOS 확인 스크립트가 문법에 맞고, 권한 창을 띄우지 않는 물음에 답한다', { skip: process.platform !== 'darwin' && 'macOS에서만' }, async (t) => {
  // 진짜 osascript로 돌리되 권한을 묻는 창과 세션 조회는 정해 둔 값으로 바꾼다.
  const d = device(t, 'darwin', { osascript: 'printf "%s" "$LAST" > "${IMAGE%/*}/check.js"; echo AOZ:denied' });
  await d.fails('permission', /권한/);
  const script = readFileSync(join(d.home, 'check.js'), 'utf8');
  const ask = (session: string, allowed: boolean): string => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
    script.replace(/^ObjC\.bindFunction.*$/gm, '').replace('$.CGSessionCopyCurrentDictionary()', session).replace('$.CGPreflightScreenCaptureAccess()', String(allowed)).replace('$.CGRequestScreenCaptureAccess()', 'false')], { encoding: 'utf8' }).trim();
  assert.equal(ask('$({})', true), 'AOZ:ok');
  assert.equal(ask('$({})', false), 'AOZ:denied');
  assert.equal(ask('$({ CGSSessionScreenIsLocked: true })', true), 'AOZ:locked');
  assert.equal(ask('$({ kCGSSessionOnConsoleKey: false })', true), 'AOZ:inactive');
  assert.equal(ask('$()', true), 'AOZ:session');
});

test('한도를 넘은 PNG는 다시 찍지 않고 JPEG로 줄이며, 그래도 크면 거절한다', posix, async (t) => {
  const real = process.platform === 'darwin';
  const d = device(t, 'darwin', { osascript: say('ok'), screencapture: SHOOT, ...(real ? { sips: 'exec /usr/bin/sips "$@"' } : { sips: 'printf "\\377\\330\\377\\340small\\377\\331" > "$LAST"' }) }, {}, { max: 200_000 });
  writeFileSync(d.image, png(400, 300, noise));
  assert(readFileSync(d.image).length > 200_000);
  const shot = await d.shoot(), b = Buffer.from(shot.data, 'base64');
  assert.equal(shot.mime, 'image/jpeg');
  assert(b.length <= 200_000 && b[0] === 0xff && b[1] === 0xd8);
  assert.equal(d.ran().filter((n) => n === 'screencapture').length, 1);
  d.clean();
  d.options.max = 10;
  await d.fails('size', /보다 큽니다.*해상도/);
  assert.equal(MAX_SCREENSHOT, 8 * 1024 * 1024);
});

test('0으로 끝난 도구가 남긴 빈 그림·잘린 그림·링크는 돌려주지 않는다', posix, async (t) => {
  for (const [script, message] of [[':', /종료 코드 0/], [': > "$LAST"', /종료 코드 0/], ['head -c 60 "$IMAGE" > "$LAST"', /온전하지/], ['echo hello > "$LAST"', /온전하지/], ['ln -s "$IMAGE" "$LAST"', /종료 코드 0/]] as const) {
    await device(t, 'darwin', { osascript: say('ok'), screencapture: script }).fails('failed', message);
  }
});

test('멈춘 도구는 자식까지 끄고, 그 뒤에 임시 폴더를 지운다', posix, async (t) => {
  const d = device(t, 'darwin', { osascript: say('ok'), screencapture: 'cp "$IMAGE" "$LAST"; sleep 60 & echo $! > "${IMAGE%/*}/pid"; wait' }, {}, { timeout: 1_500 });
  await d.fails('timeout', /너무 오래/);
  const pid = Number(readFileSync(join(d.home, 'pid'), 'utf8'));
  await eventually(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, '손자 프로세스 종료');
});

test('겹친 요청은 한 번만 찍어 나누고, 다음 요청은 새로 찍는다', posix, async (t) => {
  const d = device(t, 'darwin', { osascript: say('ok'), screencapture: `sleep 0.3; ${SHOOT}` });
  const [a, b] = await Promise.all([d.shoot(), d.shoot()]);
  assert.equal(a, b);
  await d.shoot();
  assert.equal(d.ran().filter((n) => n === 'screencapture').length, 2);
});

test('강제로 죽은 데몬이 남긴 폴더만 치우고, 찍는 중에 데몬이 끝나면 스스로 치운다', posix, async (t) => {
  const d = device(t, 'darwin', { osascript: say('ok'), screencapture: SHOOT });
  const dead = spawnSync('true').pid, other = join(d.home, 'other');
  mkdirSync(other); writeFileSync(join(other, 'keep'), '');
  const make = (name: string): string => { mkdirSync(join(d.temp, name)); return name; };
  make(`aoz-screenshot-${dead}-abcdef`);
  const old = make(`aoz-screenshot-${process.pid}-oldold`), before = new Date(Date.now() - 3_600_000);
  utimesSync(join(d.temp, old), before, before);
  const keep = [make(`aoz-screenshot-${process.pid}-recent`), make('aoz-screenshot-mine'), `aoz-screenshot-${dead}-linked`];
  symlinkSync(other, join(d.temp, keep[2]));
  await d.shoot();
  assert.deepEqual(readdirSync(d.temp).sort(), keep.sort());
  assert(existsSync(join(other, 'keep')));

  const q = device(t, 'darwin', { osascript: say('ok'), screencapture: 'cp "$IMAGE" "$LAST"; echo $$ > "${IMAGE%/*}/pid"; exec sleep 60' });
  const code = `import { captureScreenshot } from ${JSON.stringify(join(root, 'src/device/screenshot.ts'))}; import { existsSync } from 'node:fs';
    captureScreenshot({ platform: 'darwin', temp: () => ${JSON.stringify(q.temp)}, find: (n) => ${JSON.stringify(join(q.home, 'bin'))} + '/' + n.split('/').at(-1) }).catch(() => {});
    setInterval(() => { if (existsSync(${JSON.stringify(join(q.home, 'pid'))})) process.exit(0); }, 50);`;
  execFileSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 20_000 });
  q.clean();
  const pid = Number(readFileSync(join(q.home, 'pid'), 'utf8'));
  await eventually(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, '캡처 도구 종료');
});

test('Windows는 기본 PowerShell에 맡기고 그 답을 이유로 바꾼다', posix, async (t) => {
  const ok = device(t, 'win32', { 'powershell.exe': '[ "$TEMP" = "$AOZ_SHOT" ] && cp "$IMAGE" "$AOZ_SHOT/screen.png" && printf "AOZ:ok\\r\\n"' });
  assert.equal((await ok.shoot()).mime, 'image/png');
  ok.clean();
  assert.match(ok.calls()[0], /-NoProfile -NonInteractive -Command/);
  assert.doesNotMatch(ok.calls()[0], /ExecutionPolicy|Bypass|RunAs/i);
  for (const [word, code, message] of [['session', 'session', /서비스, SSH/], ['inactive', 'session', /원격 데스크톱/], ['locked', 'locked', /잠겨/], ['secure', 'locked', /관리자 권한 확인 창/], ['blocked', 'permission', /거부/], ['policy', 'policy', /보안 정책/], ['ok', 'failed', /만들지 못했습니다/]] as const) {
    await device(t, 'win32', { 'powershell.exe': say(word) }).fails(code, message);
  }
  await device(t, 'win32', { 'powershell.exe': 'exit 1' }).fails('failed', /종료 코드 1/);
  await device(t, 'win32', {}).fails('tool', /도구를 찾지/);
});

test('Windows 스크립트가 PowerShell 문법에 맞는다', (t) => {
  const shell = which('powershell') ?? which('pwsh');
  if (!shell) return t.skip('PowerShell이 없다');
  const check = `$e=$null; [void][Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); $e.Count`;
  assert.equal(execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', check], { input: windowsScript(MAX_SCREENSHOT), encoding: 'utf8', timeout: 60_000 }).trim(), '0');
});

const X11 = { DISPLAY: ':0', XDG_CURRENT_DESKTOP: 'XFCE', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/none' };
const WAYLAND = { ...X11, WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'sway' };
/** 포털 대역은 gjs -c의 인자로 스크립트를 받고 AOZ_SHOT에 그림을 둔다. */
const PORTAL = `cp "$IMAGE" "$AOZ_SHOT/screen.png"; ${say('ok')}`;

test('Linux는 X11과 Wayland에 맞는 도구를 데스크톱의 것부터 고른다', posix, async (t) => {
  const all = { 'gnome-screenshot': SHOOT, spectacle: SHOOT, 'xfce4-screenshooter': SHOOT, scrot: SHOOT, maim: SHOOT, import: SHOOT, grim: SHOOT, gjs: PORTAL };
  const pick = async (tools: string[], env: Record<string, string>): Promise<string[]> => {
    const d = device(t, 'linux', Object.fromEntries(tools.map((n) => [n, all[n as keyof typeof all]])), env);
    assert.equal((await d.shoot()).mime, 'image/png');
    d.clean();
    return d.ran();
  };
  const names = Object.keys(all);
  assert.deepEqual(await pick(names, X11), ['gnome-screenshot']);
  for (const name of ['spectacle', 'xfce4-screenshooter', 'scrot', 'maim', 'import', 'gjs']) assert.deepEqual(await pick([name], X11), [name]);
  assert.deepEqual(await pick(names, WAYLAND), ['grim']);
  assert.deepEqual(await pick(names, { ...WAYLAND, XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), ['gjs'], 'GNOME은 공식 포털로만');
  assert.deepEqual(await pick(names, { ...WAYLAND, XDG_CURRENT_DESKTOP: 'KDE' }), ['spectacle']);
});

test('Linux의 도구 부재·거부·연결 실패를 가리고, 거절된 뒤 다른 도구로 찍지 않는다', posix, async (t) => {
  await device(t, 'linux', {}, X11).fails('tool', /X11.*scrot/);
  await device(t, 'linux', { scrot: SHOOT }, WAYLAND).fails('tool', /Wayland.*grim/);
  await device(t, 'linux', { scrot: SHOOT }, {}).fails('session', /그래픽 화면이 없는/);
  await device(t, 'linux', { scrot: SHOOT }, { ...X11, DISPLAY: 'localhost:10.0' }).fails('session', /그래픽 화면이 없는/);
  const denied = device(t, 'linux', { gjs: say('denied'), 'gnome-screenshot': SHOOT, grim: SHOOT }, { ...WAYLAND, XDG_CURRENT_DESKTOP: 'GNOME' });
  await denied.fails('permission', /허락하지 않았습니다/);
  assert.deepEqual(denied.ran(), ['gjs']);
  await device(t, 'linux', { gjs: 'echo "no such interface" >&2; echo AOZ:absent' }, { ...WAYLAND, XDG_CURRENT_DESKTOP: 'GNOME' }).fails('tool', /xdg-desktop-portal.*no such interface/);
  const x = device(t, 'linux', { scrot: 'echo "No protocol specified" >&2; exit 2', maim: SHOOT }, X11);
  await x.fails('permission', /접근을 거부/);
  assert.deepEqual(x.ran(), ['scrot']);
  await device(t, 'linux', { scrot: `echo "giblib error: Can't open X display. It *is* running, yeah?" >&2; exit 2` }, X11).fails('session', /연결하지 못했습니다/);
  const old = device(t, 'linux', { grim: `echo "compositor doesn't support the screen capture protocol" >&2; exit 1`, gjs: PORTAL }, WAYLAND);
  assert.equal((await old.shoot()).mime, 'image/png');
  assert.deepEqual(old.ran(), ['grim', 'gjs'], '지원하지 않는 컴포지터는 포털에 묻는다');
});

test('Linux 사용자 서비스는 데스크톱이 systemd에 등록한 화면을 쓰고, 잠긴 세션은 찍지 않는다', posix, async (t) => {
  const login = (session: string): string => `case "$*" in *show-user*) echo Display=c2;; *) printf '${session}';; esac`;
  const systemctl = `printf 'DISPLAY=:1\\nWAYLAND_DISPLAY=wayland-1\\nXDG_CURRENT_DESKTOP=sway\\nEVIL=1\\n'`;
  const grim = '[ "$WAYLAND_DISPLAY$DISPLAY$EVIL" = wayland-1:1 ] && cp "$IMAGE" "$LAST"';
  const d = device(t, 'linux', { systemctl, loginctl: login('Type=wayland\\nActive=yes\\nLockedHint=no\\n'), grim }, { DISPLAY: 'localhost:10.0', XAUTHORITY: '/remote' });
  assert.equal((await d.shoot()).mime, 'image/png');
  assert.deepEqual(d.ran(), ['systemctl', 'loginctl', 'loginctl', 'grim']);
  for (const [state, code, message] of [['Type=x11\\nActive=yes\\nLockedHint=yes\\n', 'locked', /잠겨/], ['Type=x11\\nActive=no\\nLockedHint=no\\n', 'session', /다른 사용자/]] as const) {
    const l = device(t, 'linux', { systemctl, loginctl: login(state), grim, scrot: SHOOT }, X11);
    await l.fails(code, message);
    assert(!l.ran().includes('scrot'));
  }
});

test('Linux에서 큰 그림은 설치된 변환 도구로 줄이고, 없으면 무엇을 설치할지 알린다', posix, async (t) => {
  const small = 'printf "\\377\\330\\377\\340small\\377\\331" > "$LAST"';
  const d = device(t, 'linux', { scrot: SHOOT, magick: 'exit 1', ffmpeg: small }, X11, { max: 1_000 });
  writeFileSync(d.image, png(40, 30, noise));
  assert.equal((await d.shoot()).mime, 'image/jpeg');
  assert.deepEqual(d.ran(), ['scrot', 'magick', 'ffmpeg']);
  d.clean();
  const none = device(t, 'linux', { scrot: SHOOT }, X11, { max: 100 });
  writeFileSync(none.image, png(40, 30, noise));
  await none.fails('size', /ImageMagick이나 ffmpeg/);
});

test('지원하지 않는 운영체제는 바로 알린다', async () => {
  await assert.rejects(captureScreenshot({ platform: 'aix' }), (e) => e instanceof ScreenshotError && e.code === 'unsupported');
});

test('Xvfb의 빈 가상 화면을 진짜 X11 도구로 찍는다', { skip: process.platform !== 'linux' && 'Linux에서만' }, async (t) => {
  const xvfb = which('Xvfb'), tool = ['scrot', 'maim', 'import'].map((n) => which(n)).find(Boolean);
  if (!xvfb || !tool) return t.skip('Xvfb와 X11 캡처 도구가 없다');
  const d = device(t, 'linux', {});
  const server = spawn(xvfb, ['-displayfd', '3', '-screen', '0', '320x200x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
  t.after(() => { server.kill(); });
  let display = '';
  (server.stdio[3] as NodeJS.ReadableStream).on('data', (b) => { display += b; });
  await eventually(() => /^\d+\n/.test(display), 'Xvfb 시작');
  const shot = await captureScreenshot({ ...d.options, env: () => ({ ...process.env, ...X11, DISPLAY: `:${display.trim()}`, XAUTHORITY: '' }), find: (name) => (basename(tool) === name ? tool : null) });
  const b = Buffer.from(shot.data, 'base64');
  assert.deepEqual([shot.mime, b.readUInt32BE(16), b.readUInt32BE(20)], ['image/png', 320, 200]);
  d.clean();
});
