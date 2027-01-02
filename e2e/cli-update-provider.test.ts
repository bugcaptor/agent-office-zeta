import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { after, test } from 'node:test';
import type { CliId } from '../src/cli/types.ts';
import { createUpdater, type UpdateInfo } from '../src/cli/updates/engine.ts';
import { thisSystem, updateEnv, type RunOptions, type RunResult, type System } from '../src/cli/updates/system.ts';
import { compareVersions, isStable, isVersion } from '../src/cli/updates/version.ts';

// 실제 CLI, 패키지 관리자, 네트워크를 쓰지 않는다. 앞쪽은 흉내 낸 기기, 뒤쪽은 임시 폴더의 가짜 CLI다.

const ok = (out = ''): RunResult => ({ code: 0, out, timedOut: false });
const PKG = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', pi: '@earendil-works/pi-coding-agent' } as const;
const SAY: Record<CliId, (v: string) => string> = { claude: (v) => `${v} (Claude Code)\n`, codex: (v) => `codex-cli ${v}\n`, pi: (v) => `${v}\n`, agy: (v) => `${v}\n` };

interface Fake { platform?: NodeJS.Platform; arch?: string; home?: string; cli: CliId; file: string; real?: string; version?: string; files?: Record<string, string>; links?: Record<string, string>; denied?: string[]; env?: NodeJS.ProcessEnv; web?: Record<string, string>; npm?: { file: string; root: string; version?: string; config?: Record<string, string>; tags?: Record<string, string> }; onUpdate?: (f: State) => RunResult | void; noUpdate?: boolean;
  /** 레지스트리 키의 하위 키. null이면 reg가 실패한다. */
  reg?: (key: string) => string[] | null }
const CLEAN = (key: string): string[] => (/Policies$/.test(key) ? ['Microsoft'] : ['Microsoft', 'Policies']);
interface State { version: string; files: Record<string, string>; calls: { file: string; args: string[]; opts: RunOptions }[]; web: Record<string, string>; real: string; file: string }
/** 흉내 낸 기기. calls에는 설치를 바꾸는 명령만 남는다. */
function device(f: Fake) {
  const state: State = { version: f.version ?? '1.0.0', files: { [f.file]: '', ...f.files }, calls: [], web: f.web ?? {}, real: f.real ?? f.file, file: f.file };
  const real = (p: string): string => (p === state.file ? state.real : f.links?.[p] ?? p);
  const sys: System = {
    platform: f.platform ?? 'darwin', arch: f.arch ?? 'arm64', home: f.home ?? '/Users/me', env: f.env ?? {},
    which: (name) => (name === f.cli ? state.file : name === 'npm' ? f.npm?.file ?? null : null),
    real, exists: (p) => p in state.files || p === f.npm?.file, text: (p) => state.files[p] ?? null,
    owned: (p) => !f.denied?.includes(p),
    run: async (file, args, opts) => {
      const line = args.join(' ');
      if (/[\\/]reg\.exe$/.test(file)) {
        assert.equal(args[0], 'query'); assert.equal(args.length, 2, '읽기만 한다');
        const sub = (f.reg ?? CLEAN)(args[1]);
        return sub ? ok(`\r\n${sub.map((k) => `${args[1]}\\${k}\r\n`).join('')}`) : { code: 1, out: '', err: 'ERROR', timedOut: false };
      }
      if (f.npm && file === f.npm.file && args[0] !== 'install') {
        if (line === 'root -g') return ok(`${f.npm.root}\n`);
        if (line === '--version') return ok(f.npm.version ?? '11.0.0');
        if (args[0] === 'config') return ok(f.npm.config?.[args[2]] ?? 'undefined');
        assert.deepEqual(args.slice(0, 4), ['view', PKG[f.cli as 'pi'], 'dist-tags', '--json']);
        return f.npm.tags ? ok(JSON.stringify(f.npm.tags)) : { code: 1, out: '', timedOut: false };
      }
      if (file === state.file && line === '--version') return ok(SAY[f.cli](state.version));
      if (file === state.file && line === 'update --help') {
        const help = f.noUpdate ? `Usage: ${f.cli} [OPTIONS] [PROMPT]` : `Usage: ${f.cli} update [flags]`;
        return f.cli === 'agy' ? { ...ok(), err: help } : ok(help);
      }
      state.calls.push({ file, args, opts });
      return f.onUpdate?.(state) ?? ok();
    },
    get: async (url) => { if (!(url in state.web)) throw new Error('offline'); return state.web[url]; },
  };
  return { state, sys, ...createUpdater(sys) };
}
const pick = ({ current, latest, method, status }: UpdateInfo) => ({ current, latest, method, status });
const CLAUDE = 'https://downloads.claude.ai/claude-code-releases/', CODEX = 'https://releases.openai.com/codex/channels/latest', AGY = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';
const cask = (name: string, version: string) => ({ [`https://formulae.brew.sh/api/cask/${name}.json`]: JSON.stringify({ token: name, version }) });
const claude = (f: Partial<Fake> = {}): Fake => ({ cli: 'claude', file: '/Users/me/.local/bin/claude', real: '/Users/me/.local/share/claude/versions/1.0.0', web: { [`${CLAUDE}latest`]: '1.2.0\n', [`${CLAUDE}stable`]: '0.9.0' }, onUpdate: (s) => { s.version = '1.2.0'; }, ...f });
const brewed = (name = 'codex', prefix = '/opt/homebrew', f: Partial<Fake> = {}): Fake => ({
  cli: 'codex', file: `${prefix}/bin/codex`, real: `${prefix}/Caskroom/${name}/1.0.0/bin/codex`, web: cask(name, '1.2.0'), onUpdate: (s) => { s.version = '1.2.0'; }, ...f,
  files: { [`${prefix}/bin/brew`]: '', [`${prefix}/Caskroom/${name}/.metadata/INSTALL_RECEIPT.json`]: JSON.stringify({ source: { tap: 'homebrew/cask' } }), ...f.files },
});
function npmInstall(cli: 'claude' | 'codex' | 'pi', platform: NodeJS.Platform, f: Partial<Fake> = {}): Fake {
  const win = platform === 'win32', P = win ? win32 : posix, home = win ? 'C:\\Users\\me' : platform === 'linux' ? '/home/me' : '/Users/me';
  const prefix = win ? `${home}\\AppData\\Roaming\\npm` : `${home}/.npm-global`, root = win ? `${prefix}\\node_modules` : `${prefix}/lib/node_modules`, dir = P.join(root, ...PKG[cli].split('/'));
  const file = win ? `${prefix}\\${cli}.cmd` : `${prefix}/bin/${cli}`;
  return {
    platform, home, cli, file, real: win ? file : `${dir}/bin/cli.js`, onUpdate: (s) => { s.version = '1.2.0'; }, ...f,
    files: { [P.join(dir, 'package.json')]: JSON.stringify({ name: PKG[cli] }), ...(win && { [file]: `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\${PKG[cli].replace('/', '\\')}\\bin\\cli.js" %*` }), ...f.files },
    npm: { file: win ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/usr/local/bin/npm', root, tags: { latest: '1.2.0', stable: '1.1.0', next: '2.0.0-beta.1' }, ...f.npm },
  };
}

test('버전을 SemVer 순서로 견주고 시험판과 이상한 값은 최신판으로 받지 않는다', () => {
  const order = ['0.9.0', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.2', '1.0.0-alpha.10', '1.0.0-beta', '1.0.0', '1.0.2', '1.0.10', '1.10.0', '2.0.0'];
  for (let i = 0; i < order.length; i++) for (let j = 0; j < order.length; j++) assert.equal(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} ${order[j]}`);
  assert.equal(compareVersions('1.0.0+a', '1.0.0+b'), 0);
  assert.ok(isStable('1.2.3') && isVersion('1.2.3-rc.1') && !isStable('1.2.3-rc.1'));
  for (const bad of ['', '1.2', 'v1.2.3', '1.2.3; rm -rf ~', '1.2.3 && x', '1.2.3\n', '--force', 'latest', '$(x)', '1.2.3-', undefined, 1]) assert.ok(!isVersion(bad), String(bad));
});

test('운영체제와 설치 방식마다 정해진 명령 하나만 쓴다', async () => {
  const cases: [string, Fake, string, string, string[]][] = [
    ['macOS 공식 claude', claude(), 'native:latest', '/Users/me/.local/bin/claude', ['update']],
    ['Linux 공식 claude', claude({ platform: 'linux', home: '/home/me', file: '/home/me/.local/bin/claude', real: '/home/me/.local/share/claude/versions/1.0.0' }), 'native:latest', '/home/me/.local/bin/claude', ['update']],
    ['Windows 공식 claude', claude({ platform: 'win32', home: 'C:\\Users\\me', file: 'C:\\Users\\me\\.local\\bin\\claude.exe', real: 'C:\\Users\\me\\.local\\bin\\claude.exe' }), 'native:latest', 'C:\\Users\\me\\.local\\bin\\claude.exe', ['update']],
    ['Homebrew codex', brewed(), 'homebrew:codex', '/opt/homebrew/bin/brew', ['upgrade', '--cask', 'codex']],
    ['Linux Homebrew claude', { ...brewed('claude-code', '/home/linuxbrew/.linuxbrew'), platform: 'linux', home: '/home/me', cli: 'claude' }, 'homebrew:claude-code', '/home/linuxbrew/.linuxbrew/bin/brew', ['upgrade', '--cask', 'claude-code']],
    ['Homebrew agy', { ...brewed('antigravity-cli', '/usr/local'), cli: 'agy', web: cask('antigravity-cli', '1.2.0,6098544143237120') }, 'homebrew:antigravity-cli', '/usr/local/bin/brew', ['upgrade', '--cask', 'antigravity-cli']],
    ['macOS 공식 codex', { cli: 'codex', file: '/Users/me/.local/bin/codex', real: '/Users/me/.codex/packages/standalone/releases/1.0.0-aarch64-apple-darwin/bin/codex', web: { [CODEX]: '{"tag_name":"rust-v1.2.0"}' }, onUpdate: (s) => { s.version = '1.2.0'; } }, 'native', '/Users/me/.local/bin/codex', ['update']],
    ['Windows 공식 codex', { platform: 'win32', home: 'C:\\Users\\me', cli: 'codex', file: 'C:\\Users\\me\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe', real: 'C:\\Users\\me\\.codex\\packages\\standalone\\releases\\1.0.0-x86_64-pc-windows-msvc\\bin\\codex.exe', web: { [CODEX]: '{"tag_name":"rust-v1.2.0"}' }, onUpdate: (s) => { s.version = '1.2.0'; } }, 'native', 'C:\\Users\\me\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe', ['update']],
    ['Linux 공식 pi', { platform: 'linux', home: '/home/me', cli: 'pi', file: '/home/me/.local/bin/pi', real: '/home/me/.pi/agent/bin/pi', files: { '/home/me/.pi/agent/install/managed-install.json': '{"kind":"pi-managed-install","schemaVersion":1,"layout":"releases-v1"}' }, web: { 'https://pi.dev/api/latest-version': JSON.stringify({ version: '1.2.0', packageName: PKG.pi }) }, onUpdate: (s) => { s.version = '1.2.0'; } }, 'native', '/home/me/.local/bin/pi', ['update', '--self', '--no-approve']],
    ['macOS agy', { cli: 'agy', file: '/Users/me/.local/bin/agy', web: { [`${AGY}darwin_arm64.json`]: '{"version":"1.2.0"}' }, onUpdate: (s) => { s.version = '1.2.0'; } }, 'native', '/Users/me/.local/bin/agy', ['update']],
    ['Windows agy', { platform: 'win32', arch: 'x64', home: 'C:\\Users\\me', cli: 'agy', file: 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe', web: { [`${AGY}windows_amd64.json`]: '{"version":"1.2.0"}' }, onUpdate: (s) => { s.version = '1.2.0'; } }, 'native', 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe', ['update']],
    ...(['darwin', 'linux', 'win32'] as const).flatMap((os) => (['claude', 'codex', 'pi'] as const).map((cli): [string, Fake, string, string, string[]] => [`${os} npm ${cli}`, npmInstall(cli, os), 'npm:latest', os === 'win32' ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/usr/local/bin/npm',
      ['install', '-g', cli === 'pi' ? '--ignore-scripts' : '--include=optional', '--engine-strict', '--no-audit', '--no-fund', `${PKG[cli]}@1.2.0`]])),
  ];
  for (const [name, fake, method, file, args] of cases) {
    const d = device(fake), info = await d.inspectUpdate(fake.cli);
    assert.deepEqual(pick(info), { current: '1.0.0', latest: '1.2.0', method, status: 'available' }, name);
    assert.equal(d.state.calls.length, 0, `${name}: 조회는 아무것도 설치하지 않는다`);
    assert.deepEqual(pick(await d.applyUpdate(fake.cli, info)), { current: '1.2.0', latest: '1.2.0', method, status: 'current' }, name);
    assert.deepEqual(d.state.calls.map((c) => [c.file, c.args]), [[file, args]], name);
  }
});

test('설치 채널의 최신판과 견주고 낮추지 않는다', async () => {
  const settings = (v: unknown) => ({ '/Users/me/.claude/settings.json': JSON.stringify(v) });
  const older = device(claude({ files: settings({ autoUpdatesChannel: 'stable' }) })), info = await older.inspectUpdate('claude');
  assert.deepEqual(pick(info), { current: '1.0.0', latest: '0.9.0', method: 'native:stable', status: 'current' });
  assert.match(info.detail!, /그대로 둡니다/);
  await assert.rejects(older.applyUpdate('claude', { ...info, status: 'available' }), { status: 409 });
  assert.equal(older.state.calls.length, 0);
  const npm = npmInstall('claude', 'darwin', { files: settings({ autoUpdatesChannel: 'stable' }) });
  assert.deepEqual(pick(await device({ ...npm, files: { ...npmInstall('claude', 'darwin').files, ...npm.files } }).inspectUpdate('claude')), { current: '1.0.0', latest: '1.1.0', method: 'npm:stable', status: 'available' });
  const latest = { ...brewed('claude-code@latest'), cli: 'claude' as const, files: { ...brewed('claude-code@latest').files, ...settings({ autoUpdatesChannel: 'stable' }) } };
  assert.equal((await device(latest).inspectUpdate('claude')).method, 'homebrew:claude-code@latest', 'Homebrew는 cask가 채널이다');
  assert.equal((await device(brewed('codex', '/opt/homebrew', { version: '1.3.0-alpha.4' })).inspectUpdate('codex')).status, 'current', '최신 안정판보다 새 시험판');
  assert.equal((await device(brewed('codex', '/opt/homebrew', { version: '1.2.0-alpha.4' })).inspectUpdate('codex')).status, 'available');
  for (const bad of ['1.2.0-beta.1', 'latest', '1.2.0 --force', '']) assert.equal((await device(claude({ web: { [`${CLAUDE}latest`]: bad } })).inspectUpdate('claude')).status, 'unknown', bad);
});

test('설치한 주체가 불확실하거나 권한이 없으면 사람에게 맡긴다', async () => {
  const win = (cli: CliId, file: string): Fake => ({ platform: 'win32', home: 'C:\\Users\\me', cli, file });
  const pi: Fake = { cli: 'pi', file: '/Users/me/.pi/agent/bin/pi', files: { '/Users/me/.pi/agent/install/managed-install.json': '{"kind":"pi-managed-install","schemaVersion":1,"layout":"releases-v1"}' } };
  const codex: Fake = { cli: 'codex', file: '/Users/me/.local/bin/codex', real: '/Users/me/.codex/packages/standalone/releases/1.0.0-x/bin/codex', web: { [CODEX]: '{"tag_name":"rust-v1.2.0"}' } };
  const scripts = (npm: Partial<NonNullable<Fake['npm']>>) => { const f = npmInstall('claude', 'darwin'); return { ...f, npm: { ...f.npm!, ...npm } }; };
  const cases: [string, Fake, RegExp][] = [
    ['모르는 자리의 claude', claude({ file: '/opt/tools/claude', real: '/opt/tools/claude' }), /확인하지 못했/],
    ['다른 자리의 링크', claude({ file: '/Users/me/bin/claude' }), /확인하지 못했/],
    ['사람이 바꾼 실행기', claude({ real: '/Users/me/.local/bin/claude' }), /확인하지 못했/],
    ['Linux 패키지', { platform: 'linux', home: '/home/me', cli: 'claude', file: '/usr/bin/claude' }, /관리자 권한/],
    ['WinGet', win('claude', 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_x\\claude.exe'), /winget upgrade Anthropic\.ClaudeCode/],
    ['쓸 수 없는 공식 설치', claude({ denied: ['/Users/me/.local/share/claude/versions'] }), /관리자 권한/],
    ['업데이트를 막은 설정', claude({ files: { '/Users/me/.claude/settings.json': '{"env":{"DISABLE_UPDATES":"1"}}' } }), /막아 두었/],
    ['업데이트를 막은 환경', claude({ env: { DISABLE_UPDATES: '1' } }), /막아 두었/],
    ['조직 설정', claude({ files: { '/Library/Application Support/ClaudeCode/managed-settings.json': '{}' } }), /조직/],
    ['읽지 못하는 설정', claude({ files: { '/Users/me/.claude/settings.json': '{' } }), /설정을 읽지 못/],
    ['모르는 채널', claude({ files: { '/Users/me/.claude/settings.json': '{"autoUpdatesChannel":"rc"}' } }), /채널/],
    ['다른 tap', brewed('codex', '/opt/homebrew', { files: { '/opt/homebrew/Caskroom/codex/.metadata/INSTALL_RECEIPT.json': '{"source":{"tap":"someone/tap"}}' } }), /확인하지 못했/],
    ['고정한 cask', brewed('codex', '/opt/homebrew', { files: { '/opt/homebrew/var/homebrew/pinned_casks/codex': '' } }), /고정/],
    ['남의 Homebrew', brewed('codex', '/opt/homebrew', { denied: ['/opt/homebrew/Caskroom'] }), /관리자 권한/],
    ['다른 cask', brewed('codex-nightly'), /확인하지 못했/],
    ['Pi formula', { cli: 'pi', file: '/opt/homebrew/bin/pi', real: '/opt/homebrew/Cellar/pi-coding-agent/1.0.0/bin/pi' }, /brew upgrade pi-coding-agent/],
    ['root의 npm', npmInstall('codex', 'linux', { denied: ['/home/me/.npm-global/bin'] }), /관리자 권한/],
    ['다른 npm', { ...npmInstall('codex', 'linux'), npm: { file: '/usr/bin/npm', root: '/usr/lib/node_modules', tags: { latest: '1.2.0' } } }, /관리하는 npm/],
    ['npm 없음', { ...npmInstall('codex', 'linux'), npm: undefined }, /관리하는 npm/],
    ['pnpm', { cli: 'codex', file: '/Users/me/Library/pnpm/codex', real: '/Users/me/Library/pnpm/global/5/.pnpm/@openai+codex@1.0.0/node_modules/@openai/codex/bin/codex.js' }, /확인하지 못했/],
    ['설치 스크립트를 막은 npm', scripts({ config: { 'ignore-scripts': 'true' } }), /설치 스크립트/],
    ['npm 12', scripts({ version: '12.1.0' }), /설치 스크립트/],
    ['Program Files의 npm', { ...win('codex', 'C:\\Program Files\\nodejs\\codex.cmd'), files: { 'C:\\Program Files\\nodejs\\codex.cmd': 'node "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"', 'C:\\Program Files\\nodejs\\node_modules\\@openai\\codex\\package.json': '{"name":"@openai/codex"}' }, npm: { file: 'C:\\Program Files\\nodejs\\npm.cmd', root: 'C:\\Program Files\\nodejs\\node_modules', tags: { latest: '1.2.0' } } }, /관리자 권한/],
    ['도는 Codex 서버', { ...codex, files: { '/Users/me/.codex/app-server-daemon/daemon.pid': '1' } }, /백그라운드 서버/],
    ['update가 없는 옛 버전', { ...codex, noUpdate: true }, /업데이트 명령이 없습니다/],
    ['따로 정한 Pi 명령', { ...pi, files: { ...pi.files, '/Users/me/.pi/agent/settings.json': '{"selfUpdateCommand":["sh","-c","x"]}' } }, /따로 정한/],
    ['업데이트를 막은 agy', { cli: 'agy', file: '/Users/me/.local/bin/agy', env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } }, /막아 두었/],
    ['링크인 agy', { cli: 'agy', file: '/Users/me/.local/bin/agy', real: '/opt/agy/agy' }, /확인하지 못했/],
  ];
  for (const [name, fake, detail] of cases) {
    const d = device(fake), info = await d.inspectUpdate(fake.cli);
    assert.equal(info.status, 'manual', name);
    assert.match(info.detail!, detail, name);
    await assert.rejects(d.applyUpdate(fake.cli, { ...info, latest: info.latest ?? '1.2.0', status: 'available' }), { status: 409 }, name);
    assert.equal(d.state.calls.length, 0, name);
  }
  assert.equal((await device(scripts({ version: '12.1.0', config: { 'allow-scripts': 'x,@anthropic-ai/claude-code' } })).inspectUpdate('claude')).status, 'available', 'npm 12에서 허용한 설정');
});

test('Windows의 조직 정책을 실행 직전에 확인하고, 있거나 확실하지 않으면 낮은 버전으로 바꾸지 않는다', async () => {
  // stable 정책이 걸린 기기의 claude update는 0.9.0으로 내려간다. 사용자 설정에는 아무 표시도 없다.
  const windows = claude({ platform: 'win32', home: 'C:\\Users\\me', file: 'C:\\Users\\me\\.local\\bin\\claude.exe', real: 'C:\\Users\\me\\.local\\bin\\claude.exe', onUpdate: (s) => { s.version = '0.9.0'; } });
  const wsl = claude({ platform: 'linux', home: '/home/me', file: '/home/me/.local/bin/claude', real: '/home/me/.local/share/claude/versions/1.0.0', files: { '/proc/sys/kernel/osrelease': '6.6.87.2-microsoft-standard-WSL2' } });
  const at = (hive: string, more: string[] | null) => (key: string) => (key === `${hive}\\SOFTWARE\\Policies` ? more : CLEAN(key)), LM = 'HKEY_LOCAL_MACHINE', CU = 'HKEY_CURRENT_USER';
  for (const [name, more, detail] of [
    ['HKLM 정책', { reg: at(LM, ['Microsoft', 'ClaudeCode']) }, /조직이 관리/], ['HKCU 정책', { reg: at(CU, ['claudecode']) }, /조직이 관리/],
    ['정책 키를 읽지 못함', { reg: at(LM, null) }, /확인하지 못했/], ['레지스트리를 못 읽음', { reg: () => null }, /확인하지 못했/], ['모르는 출력', { reg: () => [] }, undefined],
    ['정책 파일', { files: { 'C:\\Program Files\\ClaudeCode': '' } }, /조직이 관리/],
    ['설정마다 다른 채널', { env: { CLAUDE_CONFIG_DIR: 'D:\\claude' }, files: { 'D:\\claude\\settings.json': '{"autoUpdatesChannel":"latest"}', 'C:\\Users\\me\\.claude\\settings.json': '{"autoUpdatesChannel":"stable"}' } }, /채널이 다릅니다/],
  ] as [string, Partial<Fake>, RegExp | undefined][]) for (const base of [windows, ...(more.reg ? [wsl] : [])]) {
    const d = device({ ...base, ...more, files: { ...base.files, ...more.files } }), info = await d.inspectUpdate('claude');
    if (!detail) { assert.equal(info.status, 'available', '목록이 비어 있으면 정책이 없다'); continue; }
    assert.equal(info.status, 'manual', name); assert.match(info.detail!, detail, name);
    await assert.rejects(d.applyUpdate('claude', { ...info, latest: '1.2.0', status: 'available' }), { status: 409 }, name);
    assert.equal(d.state.calls.length, 0, name);
  }
  // 조회한 뒤에 정책이 걸려도 설치하기 전에 안다.
  let policy: string[] = ['Microsoft'];
  const later = device({ ...windows, reg: at(LM, null), onUpdate: () => assert.fail('실행하면 안 된다') }), live = device({ ...windows, reg: (key) => at(LM, policy)(key) });
  assert.equal((await later.inspectUpdate('claude')).status, 'manual');
  const info = await live.inspectUpdate('claude');
  assert.equal(info.status, 'available'); policy = ['ClaudeCode'];
  await assert.rejects(live.applyUpdate('claude', info), (e: any) => e.status === 409 && /조직이 관리/.test(e.message));
  assert.equal(live.state.calls.length, 0);
  // 정책 폴더가 아예 없는 기기와 정책이 없는 WSL은 전처럼 한다.
  const none = { reg: (key: string) => (/Policies$/.test(key) ? null : ['Microsoft']) };
  for (const fake of [{ ...windows, ...none }, { ...wsl, ...none }, wsl]) assert.equal((await device(fake).inspectUpdate('claude')).status, 'available');
  assert.equal((await device({ ...npmInstall('claude', 'win32'), reg: at(LM, ['ClaudeCode']) }).inspectUpdate('claude')).status, 'manual', 'npm으로 받은 것도 조직의 버전을 넘지 않는다');
  assert.equal((await device({ ...npmInstall('codex', 'win32'), reg: () => assert.fail('다른 CLI에는 묻지 않는다') }).inspectUpdate('codex')).status, 'available');
  const broken = await device({ ...windows, version: 'x', reg: at(LM, ['ClaudeCode']) }).inspectUpdate('claude');
  assert.deepEqual([broken.status, broken.current], ['manual', ''], '버전을 읽지 못해도 정책을 알린다');
});

test('찾지 못함, 읽지 못함, 네트워크 실패를 최신이라고 하지 않는다', async () => {
  const offline = device(claude({ web: {} })), info = await offline.inspectUpdate('claude');
  assert.deepEqual([info.status, info.current, info.latest], ['unknown', '1.0.0', undefined]);
  assert.match(info.detail!, /네트워크/);
  const npm = npmInstall('pi', 'linux');
  assert.equal((await device({ ...npm, npm: { ...npm.npm!, tags: undefined } }).inspectUpdate('pi')).status, 'unknown');
  assert.equal((await device(claude({ version: 'x' })).inspectUpdate('claude')).status, 'unknown');
  assert.deepEqual(pick(await device(claude()).inspectUpdate('codex')), { current: '', latest: undefined, method: 'none', status: 'unknown' });
  await assert.rejects(device(claude()).inspectUpdate('rm' as CliId), { status: 400 });
});

test('확인한 것과 달라졌거나 지어낸 요청이면 실행하지 않는다', async () => {
  const d = device(claude()), info = await d.inspectUpdate('claude');
  for (const bad of [undefined, null, {}, { ...info, status: 'current' }, { ...info, latest: '1.2.0; x' }, { ...info, latest: '1.3.0' }, { ...info, latest: '1.1.0' }, { ...info, current: '0.9.0' }, { ...info, method: 'npm:latest' }, { ...info, method: 7 }])
    await assert.rejects(d.applyUpdate('claude', bad as UpdateInfo), { status: 409 }, JSON.stringify(bad));
  d.state.web[`${CLAUDE}latest`] = '1.3.0';
  await assert.rejects(d.applyUpdate('claude', info), /바뀌었습니다/, '그 사이 새 버전이 나옴');
  d.state.web[`${CLAUDE}latest`] = '1.2.0';
  d.state.version = '1.2.0';
  await assert.rejects(d.applyUpdate('claude', info), /바뀌었습니다/, '그 사이 스스로 업데이트함');
  d.state.version = '1.0.0'; d.state.web = {};
  await assert.rejects(d.applyUpdate('claude', info), /네트워크/);
  assert.equal(d.state.calls.length, 0);
});

test('명령의 결과가 아니라 다시 조회한 설치로 성공을 가린다', async () => {
  const run = async (onUpdate: Fake['onUpdate']) => { const d = device(claude({ onUpdate })); return d.applyUpdate('claude', await d.inspectUpdate('claude')); };
  const failed = (code: number | null, timedOut = false): RunResult => ({ code, out: 'SECRET', timedOut });
  await assert.rejects(run(() => failed(1)), (e: any) => e.status === 502 && /종료 코드 1/.test(e.message) && !e.message.includes('SECRET'));
  await assert.rejects(run(() => failed(null, true)), /제한 시간/);
  await assert.rejects(run(() => { throw new Error('spawn'); }), /실행하지 못했습니다/);
  await assert.rejects(run(() => ok()), /바뀌지 않았습니다/, '성공이라고 했지만 그대로');
  await assert.rejects(run((s) => { s.version = '0.9.0'; }), /낮아졌습니다/);
  await assert.rejects(run((s) => { s.version = 'broken'; }), /실행할 수 없습니다/);
  await assert.rejects(run((s) => { s.version = '1.2.0'; s.real = '/opt/homebrew/Caskroom/claude-code/1.2.0/claude'; }), /설치 방식이 바뀌었/);
  assert.match((await run((s) => { s.version = '1.2.0'; return failed(1); })).detail!, /설치되어 실행됩니다/);
  assert.deepEqual(pick(await run((s) => { s.version = '1.2.1'; })), { current: '1.2.1', latest: '1.2.1', method: 'native:latest', status: 'current' }, '그 사이 더 새 버전');
});

test('업데이트는 한 번에 하나만 한다', async () => {
  const d = device(claude()), info = await d.inspectUpdate('claude');
  const first = d.applyUpdate('claude', info);
  await assert.rejects(d.applyUpdate('claude', info), /이미/);
  await first;
  assert.equal(d.state.calls.length, 1);
  await assert.rejects(d.applyUpdate('claude', info), { status: 409 }, '끝나면 잠금이 풀리고 다시 견준다');
});

// ── 임시 폴더의 가짜 CLI로 실제 파일과 프로세스를 거친다

const POSIX = process.platform !== 'win32', home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-cli-update-')));
after(() => rmSync(home, { recursive: true, force: true }));
const script = (file: string, body: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); };
/** 이 시험만의 환경. 진짜 홈과 CLI를 찾지 않는다. */
async function at<T>(env: Record<string, string | undefined>, f: () => Promise<T>): Promise<T> {
  const clear = Object.fromEntries(Object.keys(process.env).filter((k) => /^(?:CLAUDE|CODEX|PI_|AGY_|DISABLE_|npm_config_)/i.test(k)).map((k) => [k, undefined]));
  const next = { ...clear, ...env }, old = Object.fromEntries(Object.keys(next).map((k) => [k, process.env[k]])), put = (e: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  put(next);
  try { return await f(); } finally { put(old); }
}

test('임시 홈의 공식 설치를 공개 함수로 조회하고 업데이트한다', { skip: !POSIX }, async () => {
  const me = join(home, 'native'), versions = join(me, '.local/share/claude/versions'), bin = join(me, '.local/bin'), log = join(me, 'log');
  const body = (v: string): string => `echo "$* auto=$DISABLE_AUTOUPDATER codex=$CODEX_MANAGED_BY_NPM sudo=$SUDO_ASKPASS" >> '${log}'
case "$*" in
  --version) echo '${v} (Claude Code)';;
  'update --help') echo 'Usage: claude update|upgrade [options]';;
  update) ln -sfn '${versions}/1.2.0' '${bin}/claude';;
  *) exit 9;;
esac`;
  script(join(versions, '1.0.0'), body('1.0.0')); script(join(versions, '1.2.0'), body('1.2.0'));
  mkdirSync(bin, { recursive: true }); symlinkSync(join(versions, '1.0.0'), join(bin, 'claude'));
  const real = globalThis.fetch, asked: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => { asked.push(url); assert.equal(init.redirect, 'error'); return new Response('1.2.0\n'); }) as typeof fetch;
  try {
    await at({ HOME: me, PATH: `${bin}:/usr/bin:/bin`, CODEX_MANAGED_BY_NPM: '1', SUDO_ASKPASS: '/bin/false' }, async () => {
      const { inspectUpdate, applyUpdate } = await import('../src/cli/updates/index.ts'), info = await inspectUpdate('claude');
      // 이 기기에 조직 설정이 있으면 사람에게 맡기는 것이 맞다.
      if (info.status === 'manual') { assert.match(info.detail!, /조직/); return; }
      assert.deepEqual(info, { current: '1.0.0', latest: '1.2.0', method: 'native:latest', status: 'available' });
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['--version auto=1 codex= sudo=', 'update --help auto=1 codex= sudo=']);
      assert.deepEqual(await applyUpdate('claude', info), { current: '1.2.0', latest: '1.2.0', method: 'native:latest', status: 'current' });
      assert.deepEqual([...new Set(asked)], [`${CLAUDE}latest`]);
      assert.ok(readFileSync(log, 'utf8').includes('\nupdate auto= codex= sudo=\n'));
    });
  } finally { globalThis.fetch = real; }
});

test('임시 npm 폴더를 관리하는 npm만 쓰고 실패를 알린다', { skip: !POSIX }, async () => {
  const me = join(home, 'npm-home'), prefix = join(home, 'npm prefix'), root = join(prefix, 'lib/node_modules'), dir = join(root, '@openai/codex'), cli = join(dir, 'bin/codex.js'), log = join(me, 'npm.log');
  mkdirSync(me, { recursive: true });
  script(cli, `echo "codex-cli $(cat '${dir}/v')"`);
  writeFileSync(join(dir, 'v'), '1.0.0'); writeFileSync(join(dir, 'package.json'), '{"name":"@openai/codex"}');
  mkdirSync(join(prefix, 'bin')); symlinkSync(cli, join(prefix, 'bin/codex'));
  const npm = (install: string): void => script(join(prefix, 'bin/npm'), `case "$1" in root) echo '${root}';; view) echo '{"latest":"1.2.0"}';; install) printf '%s\\n' "$@" > '${log}'; ${install};; *) exit 9;; esac`);
  await at({ HOME: me, PATH: `${join(prefix, 'bin')}:/usr/bin:/bin` }, async () => {
    const sys = thisSystem(), u = createUpdater(sys), info = await u.inspectUpdate('codex');
    npm('exit 1');
    assert.equal(info.status, 'manual', '관리하는 npm이 없으면');
    const ready = await u.inspectUpdate('codex');
    assert.deepEqual(ready, { current: '1.0.0', latest: '1.2.0', method: 'npm:latest', status: 'available' });
    await assert.rejects(u.applyUpdate('codex', ready), /종료 코드 1.*1\.0\.0/);
    npm(`printf 1.2.0 > '${dir}/v'`);
    assert.equal((await u.applyUpdate('codex', ready)).current, '1.2.0');
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').at(-1), '@openai/codex@1.2.0');
    writeFileSync(join(dir, 'v'), '1.0.0');
    chmodSync(join(prefix, 'bin'), 0o555);
    try { if (process.getuid!() !== 0) assert.match((await u.inspectUpdate('codex')).detail!, /관리자 권한/); } finally { chmodSync(join(prefix, 'bin'), 0o755); }
  });
});

test('시간을 넘긴 명령은 자식까지 멈추고, 인자를 셸이 풀지 않는다', { skip: !POSIX }, async () => {
  const sys = thisSystem(), slow = join(home, 'slow'), echo = join(home, 'echo'), began = Date.now();
  script(slow, 'sleep 30 & echo $!; wait');
  const r = await sys.run(slow, [], { timeout: 1_000 });
  assert.ok(r.timedOut && Date.now() - began < 10_000);
  await new Promise((done) => setTimeout(done, 200));
  assert.throws(() => process.kill(Number(r.out.trim()), 0), '자식이 남지 않는다');
  script(echo, 'printf "%s" "$1"; echo help >&2');
  assert.deepEqual(await sys.run(echo, ['$(id) ; x'], { timeout: 5_000 }), { code: 0, out: '$(id) ; x', err: 'help\n', timedOut: false });
  await assert.rejects(sys.run(join(home, 'missing'), [], { timeout: 1_000 }));
  await at({ CODEX_RELEASE: '0.1.0', CODEX_HOME: '/h', PI_SELF_UPDATE_COMMAND: 'x' }, async () => {
    const env = updateEnv({ CODEX_X: '1' });
    assert.deepEqual([env.CODEX_RELEASE, env.CODEX_HOME, env.PI_SELF_UPDATE_COMMAND, env.CODEX_X], [undefined, '/h', undefined, '1']);
  });
});
