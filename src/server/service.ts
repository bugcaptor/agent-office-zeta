import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { searchPath, which } from '../cli/process.ts';
import { dataDir, log } from '../util.ts';

export const NAME = 'Agent Office Zeta';
const LABEL = 'dev.bugcaptor.agent-office-zeta';
const run = (file: string, args: string[], quiet = false): void => { execFileSync(file, args, { stdio: quiet ? 'ignore' : 'inherit' }); };
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Homebrew의 실제 경로에는 버전이 들어 있어 업그레이드하면 사라진다. 같은 파일을 가리키는 PATH의 이름을 쓴다. */
function nodePath(): string {
  const found = which('node');
  try { if (found && realpathSync(found) === realpathSync(process.execPath)) return found; } catch { /* 실제 경로를 쓴다 */ }
  return process.execPath;
}

const keeper = (): string => join(dataDir(), 'keeper');
/** Windows 시작프로그램은 죽은 프로그램을 다시 켜지 않으므로 데몬을 자식으로 두고 지킨다. keeper 파일이 바뀌거나 없어지면 그만둔다. */
export async function keep(entry: string, port: number): Promise<void> {
  const me = `${process.pid} ${Date.now()}`, mine = (): boolean => { try { return readFileSync(keeper(), 'utf8') === me; } catch { return false; } };
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(keeper(), me);
  for (let wait = 2; ;) {
    const started = Date.now();
    const why = await new Promise<unknown>((done) => {
      spawn(nodePath(), [entry, 'serve', '--port', String(port)], { stdio: 'inherit', windowsHide: true }).on('error', done).on('exit', (code, signal) => done(signal ?? code));
    });
    if (!mine()) return;
    // 켜자마자 죽기를 되풀이하면 간격을 늘린다.
    wait = Date.now() - started > 60_000 ? 2 : Math.min(wait * 2, 60);
    log(`데몬이 꺼져 ${wait}초 뒤에 다시 켭니다 (${why})`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    if (!mine()) return;
  }
}

interface Service { file: string; text: string; launcher?: { file: string; text: string }; start(): void; stop(): void }

/** 로그인할 때 켜지는 사용자 서비스. 관리자 권한을 쓰지 않는다. */
export function service(entry: string, port: number, plat: string = process.platform): Service {
  const command = [nodePath(), entry, 'serve', '--port', String(port)];
  const logFile = join(dataDir(), 'daemon.log');
  if (plat === 'darwin') {
    const file = join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`), domain = `gui/${process.getuid?.() ?? 501}`;
    // 로그인 항목은 첫 인자의 파일 이름으로 보인다. node를 바로 부르면 "node"로 나와 무엇인지 알 수 없다.
    const launcher = { file: join(dataDir(), NAME), text: `#!/bin/sh\nexec '${command[0].replace(/'/g, `'\\''`)}' "$@"\n` };
    return {
      file, launcher,
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${[launcher.file, ...command.slice(1)].map((c) => `<string>${xml(c)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(searchPath())}</string><key>AOZ_HOME</key><string>${xml(dataDir())}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict></plist>
`,
      start() { try { run('launchctl', ['bootout', domain, file], true); } catch { /* 떠 있지 않았다 */ } run('launchctl', ['bootstrap', domain, file]); },
      stop() { try { run('launchctl', ['bootout', domain, file], true); } catch { /* 떠 있지 않았다 */ } },
    };
  }
  if (plat === 'win32') {
    const q = (s: string): string => `""${s}""`;
    // 로그인 때 창 없이 켠다. 작업 스케줄러와 달리 관리자 권한이 필요 없다.
    const file = join(process.env.APPDATA ?? join(homedir(), 'AppData/Roaming'), 'Microsoft/Windows/Start Menu/Programs/Startup/agent-office-zeta.vbs');
    return {
      file,
      text: `Set sh = CreateObject("WScript.Shell")\r\nsh.Environment("Process")("AOZ_HOME") = "${dataDir()}"\r\nsh.Run "cmd /c ""${[...command, '--keep'].map(q).join(' ')} >> ${q(logFile)} 2>&1""", 0, False\r\n`,
      start() { run('wscript.exe', [file]); },
      // 지키는 쪽만 그만두게 한다. 데몬은 main.ts가 끈다.
      stop() { rmSync(keeper(), { force: true }); },
    };
  }
  const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd/user/agent-office-zeta.service');
  const q = (s: string): string => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
  return {
    file,
    text: `[Unit]
Description=Agent Office Zeta
After=network-online.target

[Service]
ExecStart=${command.map(q).join(' ')}
Environment=${q(`PATH=${searchPath()}`)}
Environment=${q(`AOZ_HOME=${dataDir()}`)}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`,
    start() { run('systemctl', ['--user', 'daemon-reload']); run('systemctl', ['--user', 'enable', 'agent-office-zeta']); run('systemctl', ['--user', 'restart', 'agent-office-zeta']); },
    stop() { try { run('systemctl', ['--user', 'disable', '--now', 'agent-office-zeta'], true); } catch { /* 떠 있지 않았다 */ } },
  };
}

export function install(s: Service): void {
  mkdirSync(dirname(s.file), { recursive: true });
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  writeFileSync(s.file, process.platform === 'win32' ? Buffer.from('\ufeff' + s.text, 'utf16le') : s.text);
  if (s.launcher) { writeFileSync(s.launcher.file, s.launcher.text); chmodSync(s.launcher.file, 0o755); }
  s.start();
}
export function uninstall(s: Service): boolean {
  const had = existsSync(s.file);
  s.stop();
  rmSync(s.file, { force: true });
  if (s.launcher) rmSync(s.launcher.file, { force: true });
  return had;
}
