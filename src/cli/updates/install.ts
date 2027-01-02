import { posix, win32 } from 'node:path';
import type { CliId } from '../types.ts';
import type { RunOptions, System } from './system.ts';

export const COMMAND: Record<CliId, string> = { claude: 'claude', codex: 'codex', pi: 'pi', agy: 'agy' };
const PACKAGE: Partial<Record<CliId, string>> = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', pi: '@earendil-works/pi-coding-agent' };
/** 제조사가 안내하는 cask만. 이름이 설치 채널을 정한다. */
const CASKS: Record<CliId, string[]> = { claude: ['claude-code', 'claude-code@latest'], codex: ['codex'], pi: [], agy: ['antigravity-cli'] };
const BREW = ['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew'];
const WINGET: Partial<Record<CliId, string>> = { claude: 'winget upgrade Anthropic.ClaudeCode', agy: 'winget upgrade Google.AntigravityCLI' };
const AGY_RELEASES = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const LOOKUP = 25_000, INSTALL = 10 * 60_000;
const ADMIN = '설치 폴더를 이 사용자가 바꿀 수 없습니다. 관리자 권한이 필요할 수 있으니 직접 업데이트하세요';
const UNSURE = '설치한 방법을 확인하지 못했습니다. 설치한 방법으로 직접 업데이트하세요';

export interface Command { file: string; args: string[]; opts: RunOptions }
/** 찾은 설치 하나. manual이 있으면 여기서 업데이트하지 않는다. */
export interface Install {
  file: string;
  /** 설치 방식. 채널이나 패키지가 여럿이면 `방식:채널`이라, 조회한 뒤 바뀌었는지도 이것으로 안다. */
  method: string;
  manual?: string;
  latest?: () => Promise<unknown>;
  /** version은 검증한 안정판 버전이다. */
  update?: (version: string) => Command;
  /** CLI 자신의 update 명령을 쓴다. 이 명령이 없는 옛 버전은 update를 질문으로 받아 모델을 부를 수 있어 먼저 확인한다. */
  self?: true;
}

export async function findInstall(cli: CliId, sys: System): Promise<Install | null> {
  const P = sys.platform === 'win32' ? win32 : posix, file = sys.which(COMMAND[cli]);
  if (!file) return null;
  const real = sys.real(file);
  if (!real) return { file, method: 'unknown', manual: UNSURE };
  const blocked = cli === 'claude' ? await claudeSettings(sys) : undefined;
  const found = homebrew(cli, real, file, sys) ?? await npm(cli, real, file, sys, blocked?.channel) ?? official(cli, real, file, sys, blocked?.channel);
  if (found) {
    // Homebrew의 채널은 cask가 정하므로 Claude의 채널 설정과 상관이 없다.
    const stop = blocked?.disabled ?? (found.method.startsWith('homebrew') ? undefined : blocked?.unsure);
    return stop ? { ...found, manual: stop } : found;
  }
  if (sys.platform === 'win32' && /\\Microsoft\\WinGet\\/i.test(`${file}\n${real}`))
    return { file, method: 'winget', manual: `WinGet으로 설치했습니다. 터미널에서 ${WINGET[cli] ?? 'winget upgrade'} 명령으로 업데이트하세요` };
  if (sys.platform === 'linux' && P.dirname(real) === '/usr/bin')
    return { file, method: 'system', manual: '운영체제의 패키지 관리자로 설치했습니다. 관리자 권한으로 직접 업데이트하세요' };
  return { file, method: 'unknown', manual: UNSURE };
}

const inside = (sys: System, path: string, dir: string): boolean => {
  const windows = sys.platform === 'win32', fold = (s: string): string => (windows ? s.toLowerCase() : s);
  return fold(path).startsWith(fold(dir) + (windows ? '\\' : '/'));
};
const same = (sys: System, a: string | null, b: string | null): boolean => !!a && !!b && (sys.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
/** Windows는 쓰기 권한을 미리 알 수 없어 사용자 폴더 안만 내 것으로 본다. */
const mine = (sys: System, ...paths: string[]): boolean => paths.every((p) => sys.owned(p) && (sys.platform !== 'win32' || inside(sys, sys.real(p) ?? p, sys.real(sys.home) ?? sys.home)));
const json = (text: string | null): any => { try { return JSON.parse(text ?? ''); } catch { return undefined; } };

// ── Homebrew

function homebrew(cli: CliId, real: string, file: string, sys: System): Install | null {
  if (sys.platform === 'win32') return null;
  const prefix = BREW.find((p) => inside(sys, real, `${p}/Caskroom`) || inside(sys, real, `${p}/Cellar`));
  if (!prefix) return null;
  const [room, name] = real.slice(prefix.length + 1).split('/');
  // Pi는 제조사가 안내하지 않는 formula이고, 함께 쓰는 Node.js까지 바꿀 수 있다.
  if (room === 'Cellar') return { file, method: 'homebrew', manual: `Homebrew formula로 설치했습니다. 터미널에서 brew upgrade ${/^[\w@.+-]+$/.test(name) ? name : ''} 명령으로 업데이트하세요` };
  const method = `homebrew:${name}`;
  if (!CASKS[cli].includes(name)) return { file, method: 'homebrew', manual: UNSURE };
  const latest = async (): Promise<unknown> => {
    const info = json(await sys.get(`https://formulae.brew.sh/api/cask/${name}.json`));
    return info?.token === name && typeof info.version === 'string' ? info.version.split(',')[0] : undefined;
  };
  const cask = `${prefix}/Caskroom/${name}`, brew = `${prefix}/bin/brew`;
  let manual: string | undefined;
  if (json(sys.text(`${cask}/.metadata/INSTALL_RECEIPT.json`))?.source?.tap !== 'homebrew/cask' || !sys.exists(brew)) manual = UNSURE;
  else if (sys.exists(`${prefix}/var/homebrew/pinned_casks/${name}`)) manual = 'Homebrew에서 이 버전으로 고정해 두었습니다. 고정을 풀고 직접 업데이트하세요';
  else if (!mine(sys, cask, `${prefix}/Caskroom`, `${prefix}/bin`)) manual = ADMIN;
  return {
    file, method, latest, manual,
    // Homebrew는 하루에 한 번만 목록을 새로 받으므로, 방금 나온 버전도 알도록 먼저 받게 한다.
    update: () => ({ file: brew, args: ['upgrade', '--cask', name], opts: { timeout: INSTALL, env: { HOMEBREW_AUTO_UPDATE_SECS: '1', HOMEBREW_NO_ASK: '1', HOMEBREW_NO_ENV_HINTS: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1' } } }),
  };
}

// ── npm

async function npm(cli: CliId, real: string, file: string, sys: System, channel = 'latest'): Promise<Install | null> {
  const pkg = PACKAGE[cli], windows = sys.platform === 'win32', P = windows ? win32 : posix;
  if (!pkg) return null;
  let root: string, bin: string, beside: string;
  if (windows) {
    bin = P.dirname(file); root = P.join(bin, 'node_modules'); beside = P.join(bin, 'npm.cmd');
    if (P.basename(file).toLowerCase() !== `${COMMAND[cli]}.cmd` || !sys.text(file)?.toLowerCase().includes(`\\node_modules\\${pkg.replace('/', '\\')}\\`.toLowerCase())) return null;
  } else {
    const at = real.indexOf(`/lib/node_modules/${pkg}/`);
    if (at < 0) return null;
    const prefix = real.slice(0, at);
    bin = `${prefix}/bin`; root = `${prefix}/lib/node_modules`; beside = `${bin}/npm`;
  }
  const dir = P.join(root, ...pkg.split('/')), method = `npm:${channel}`;
  if (json(sys.text(P.join(dir, 'package.json')))?.name !== pkg) return { file, method, manual: UNSURE };
  // 다른 Node.js의 npm은 다른 폴더에 설치한다. 이 설치를 관리하는 npm만 쓴다.
  let tool: string | undefined;
  for (const candidate of new Set([sys.exists(beside) ? beside : null, sys.which('npm')])) {
    if (!candidate) continue;
    const said = await sys.run(candidate, ['root', '-g'], { timeout: LOOKUP, path: P.dirname(candidate) }).catch(() => null);
    if (said?.code === 0 && same(sys, sys.real(said.out.trim()), sys.real(root))) { tool = candidate; break; }
  }
  if (!tool) return { file, method, manual: 'npm으로 설치했지만 이 설치를 관리하는 npm을 찾지 못했습니다. 설치할 때 쓴 npm으로 직접 업데이트하세요' };
  const run = (args: string[], timeout: number): Command => ({ file: tool, args, opts: { timeout, path: P.dirname(tool) } });
  const ask = async (args: string[]): Promise<string> => {
    const { opts } = run(args, LOOKUP), r = await sys.run(tool, args, opts);
    if (r.code !== 0) throw new Error('npm 조회 실패');
    return r.out.trim();
  };
  let manual = mine(sys, dir, P.dirname(dir), bin) ? undefined : ADMIN;
  // Claude Code는 설치 스크립트가 실행 파일을 놓는다. npm이 이를 막아 둔 기기에서 업데이트하면 실행할 수 없게 된다.
  if (cli === 'claude' && !manual) {
    const runs = await Promise.all([ask(['--version']), ask(['config', 'get', 'ignore-scripts']), ask(['config', 'get', 'allow-scripts'])])
      .then(([version, ignored, allowed]) => ignored !== 'true' && (Number(version.split('.')[0]) < 12 || allowed.split(/[\s,]+/).includes(pkg)), () => false);
    if (!runs) manual = 'npm이 Claude Code의 설치 스크립트를 실행하지 않는 설정입니다. 공식 문서의 npm 12 안내에 따라 직접 업데이트하세요';
  }
  const flags = { claude: ['--include=optional'], codex: ['--include=optional'], pi: ['--ignore-scripts'], agy: [] }[cli];
  return {
    file, method, manual,
    latest: async () => json(await ask(['view', pkg, 'dist-tags', '--json', '--fetch-retries=0', '--fetch-timeout=10000']))?.[channel],
    update: (version) => run(['install', '-g', ...flags, '--engine-strict', '--no-audit', '--no-fund', `${pkg}@${version}`], INSTALL),
  };
}

// ── 제조사의 설치 프로그램

function official(cli: CliId, real: string, file: string, sys: System, channel = 'latest'): Install | null {
  const windows = sys.platform === 'win32', P = windows ? win32 : posix, home = sys.home, local = sys.env.LOCALAPPDATA || P.join(home, 'AppData', 'Local');
  const exe = (...path: string[]): string => P.join(...path) + (windows ? '.exe' : '');
  const under = (dir: string): boolean => inside(sys, real, sys.real(dir) ?? dir);
  const self = (args = ['update']) => (): Command => ({ file, args, opts: { timeout: INSTALL } });
  const writable = (...paths: string[]): string | undefined => (mine(sys, ...paths) ? undefined : ADMIN);

  if (cli === 'claude') {
    if (!same(sys, file, exe(home, '.local', 'bin', 'claude'))) return null;
    const versions = P.join(home, '.local', 'share', 'claude', 'versions');
    if (!windows && !under(versions)) return null;
    return {
      file, method: `native:${channel}`, self: true, update: self(),
      manual: writable(P.dirname(file), ...(windows ? [file] : [versions])),
      latest: async () => (await sys.get(`https://downloads.claude.ai/claude-code-releases/${channel}`)).trim(),
    };
  }

  if (cli === 'codex') {
    const codexHome = sys.env.CODEX_HOME || P.join(home, '.codex'), standalone = P.join(codexHome, 'packages', 'standalone');
    if (!under(P.join(standalone, 'releases'))) return null;
    const bin = sys.env.CODEX_INSTALL_DIR || (windows ? P.join(local, 'Programs', 'OpenAI', 'Codex', 'bin') : P.join(home, '.local', 'bin'));
    // codex update는 백그라운드 서버까지 바꾸고 다시 켜, 하던 일이 끊길 수 있다.
    const server = ['daemon.pid', 'app-server.pid'].some((f) => sys.exists(P.join(codexHome, 'app-server-daemon', f)));
    return {
      file, method: 'native', self: true, update: self(),
      manual: !same(sys, P.dirname(file), bin) ? UNSURE : server ? 'Codex의 백그라운드 서버가 함께 바뀌어 하던 일이 끊길 수 있습니다. 일을 마친 뒤 터미널에서 codex update 명령으로 업데이트하세요' : writable(standalone, bin),
      latest: async () => { const tag = json(await sys.get('https://releases.openai.com/codex/channels/latest'))?.tag_name; return typeof tag === 'string' ? tag.replace(/^rust-v/, '') : undefined; },
    };
  }

  if (cli === 'pi') {
    const agent = P.dirname(P.dirname(real)), root = P.join(agent, 'install'), marker = json(sys.text(P.join(root, 'managed-install.json')));
    if (P.basename(P.dirname(real)).toLowerCase() !== 'bin' || marker?.kind !== 'pi-managed-install') return null;
    const settings = P.join(agent, 'settings.json'), set = json(sys.text(settings));
    const entry = String(marker.entrypoint?.path ?? '');
    let manual = marker.schemaVersion === 1 && marker.layout === 'releases-v1' && (windows || !/^(?:[A-Za-z]:\\|\\\\)/.test(entry)) ? writable(root, P.join(root, 'releases')) : UNSURE;
    if (sys.env.PI_SELF_UPDATE_COMMAND || set?.selfUpdateCommand?.length || (sys.exists(settings) && !set)) manual = 'Pi에 따로 정한 업데이트 명령이 있거나 설정을 읽지 못했습니다. 터미널에서 pi update 명령으로 업데이트하세요';
    return {
      file, method: 'native', self: true, manual, update: self(['update', '--self', '--no-approve']),
      latest: async () => { const r = json(await sys.get('https://pi.dev/api/latest-version')); return r?.packageName === PACKAGE.pi ? r.version : undefined; },
    };
  }

  const bin = windows ? P.join(local, 'agy', 'bin') : P.join(home, '.local', 'bin');
  // 공식 설치는 그 자리에 파일 하나를 둔다. 링크면 다른 방법으로 설치한 것이다.
  if (!same(sys, file, exe(bin, 'agy')) || !same(sys, real, P.join(sys.real(bin) ?? bin, P.basename(file)))) return null;
  const os = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[sys.platform as string], arch = { x64: 'amd64', arm64: 'arm64' }[sys.arch];
  if (!os || !arch) return null;
  return {
    file, method: 'native', self: true, update: self(),
    manual: sys.env.AGY_CLI_DISABLE_AUTO_UPDATE ? '이 기기는 Antigravity의 업데이트를 막아 두었습니다. 설치한 방법으로 직접 업데이트하세요' : writable(bin, file),
    latest: async () => json(await sys.get(`${AGY_RELEASES}/${os}_${arch}.json`))?.version,
  };
}

// ── Claude Code의 업데이트 설정

const POLICY = '조직이 관리하는 Claude Code 설정이 있습니다. 정해진 채널에 따라 낮은 버전으로 바뀔 수 있으니 관리자에게 확인하고 직접 업데이트하세요';
const POLICY_UNSURE = '조직의 Claude Code 정책을 확인하지 못했습니다. 낮은 버전으로 바뀔 수 있으니 정책을 확인하고 직접 업데이트하세요';

/** Windows 레지스트리의 Claude Code 정책. 값은 풀이하지 않고, 키가 없다는 것을 확인했을 때만 안전하다고 본다. */
async function registryPolicy(sys: System, reg: string): Promise<string | undefined> {
  const keys = async (key: string): Promise<string[] | null> => {
    const r = await sys.run(reg, ['query', key], { timeout: 10_000 }).catch(() => null);
    return r?.code === 0 ? r.out.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l.startsWith('hkey_')) : null;
  };
  let unsure = false;
  for (const hive of ['HKEY_LOCAL_MACHINE', 'HKEY_CURRENT_USER']) {
    const software = `${hive}\\SOFTWARE`, policies = `${software}\\Policies`, list = await keys(policies);
    if (list?.includes(`${policies}\\ClaudeCode`.toLowerCase())) return POLICY;
    if (list) continue;
    // reg는 없는 키와 읽지 못한 키를 같은 코드로 알린다. 위 키의 목록에 없어야 없는 것이다.
    const parent = await keys(software);
    if (!parent?.length || parent.includes(policies.toLowerCase())) unsure = true;
  }
  return unsure ? POLICY_UNSURE : undefined;
}

/** disabled: 모든 업데이트를 막은 설정. unsure: 조직의 설정이나 모르는 채널이라 어느 버전을 받을지 알 수 없다. */
async function claudeSettings(sys: System): Promise<{ channel: string; disabled?: string; unsure?: string }> {
  const windows = sys.platform === 'win32', P = windows ? win32 : posix, dir = sys.env.CLAUDE_CONFIG_DIR || P.join(sys.home, '.claude');
  const off = (v: unknown): boolean => !!v && !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());
  const system = windows ? 'C:\\Program Files\\ClaudeCode' : sys.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
  const policies = [...(windows ? [system] : []), P.join(system, 'managed-settings.json'), P.join(system, 'managed-settings.d'), P.join(dir, 'remote-settings.json'),
    ...(sys.platform === 'darwin' ? ['', `${P.basename(sys.home)}/`].map((user) => `/Library/Managed Preferences/${user}com.anthropic.claudecode.plist`) : [])];
  const channels = new Set<string>();
  let channel = 'latest', disabled = off(sys.env.DISABLE_UPDATES), unsure = policies.some((p) => sys.exists(p)) ? POLICY : undefined;
  if (windows) unsure ??= await registryPolicy(sys, `${sys.env.SystemRoot || 'C:\\Windows'}\\System32\\reg.exe`);
  // WSL의 Claude Code는 Windows의 정책을 물려받을 수 있다(wslInheritsWindowsSettings).
  else if (sys.platform === 'linux' && /microsoft/i.test(sys.text('/proc/sys/kernel/osrelease') ?? ''))
    unsure ??= sys.exists('/mnt/c/Program Files/ClaudeCode') ? POLICY : await registryPolicy(sys, '/mnt/c/Windows/System32/reg.exe');
  // 명령은 홈에서 실행하므로 설정 폴더를 옮겼어도 홈의 것이 프로젝트 설정으로 읽힌다.
  for (const file of new Set([P.join(sys.home, '.claude'), dir].flatMap((d) => [P.join(d, 'settings.json'), P.join(d, 'settings.local.json')]))) {
    if (!sys.exists(file)) continue;
    const set = json(sys.text(file));
    if (!set || typeof set !== 'object') { unsure ??= 'Claude Code의 설정을 읽지 못했습니다. 터미널에서 claude update 명령으로 업데이트하세요'; continue; }
    disabled ||= off(set.env?.DISABLE_UPDATES);
    if (set.autoUpdatesChannel !== undefined) { channel = String(set.autoUpdatesChannel); channels.add(channel); }
  }
  if (channels.size > 1) unsure ??= 'Claude Code의 설정마다 업데이트 채널이 다릅니다. 낮은 버전으로 바뀔 수 있으니 채널을 확인하고 직접 업데이트하세요';
  if (channel !== 'latest' && channel !== 'stable') { channel = 'latest'; unsure ??= 'Claude Code의 업데이트 채널을 알 수 없습니다. 터미널에서 claude update 명령으로 업데이트하세요'; }
  return { channel, unsure, disabled: disabled ? '이 기기는 Claude Code의 업데이트를 막아 두었습니다' : undefined };
}
