import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { searchPath, which } from '../cli/process.ts';
import { enrollProblem, LINUX, managerEnv, managerProblem, UNIT } from '../update/systemd.ts';
import { dataDir, log, writeAtomic } from '../util.ts';

export const NAME = 'Agent Office Zeta';
const LABEL = 'dev.bugcaptor.agent-office-zeta';
const run = (file: string, args: string[], quiet = false): void => { execFileSync(file, args, { stdio: quiet ? 'ignore' : 'inherit', env: managerEnv() }); };
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Homebrew의 실제 경로에는 버전이 들어 있어 업그레이드하면 사라진다. 같은 파일을 가리키는 PATH의 이름을 쓴다. */
function nodePath(): string {
  const found = which('node');
  try { if (found && realpathSync(found) === realpathSync(process.execPath)) return found; } catch { /* 실제 경로를 쓴다 */ }
  return process.execPath;
}

const keeper = (home = dataDir()): string => join(home, 'keeper');
/** Windows 시작프로그램은 죽은 프로그램을 다시 켜지 않으므로 데몬을 자식으로 두고 지킨다. keeper 파일이 바뀌거나 없어지면 그만둔다. */
export async function keep(entry: string, port: number, onceRoot?: string): Promise<void> {
  const home = onceRoot ?? dataDir(), args = onceRoot ? ['update', 'once-serve', onceRoot] : ['serve', '--port', String(port)];
  // 새 데몬의 건강 확인이 기다리는 시간보다 짧아야 한다.
  const longest = onceRoot ? 8 : 60;
  const me = `${process.pid} ${Date.now()}`, mine = (): boolean => { try { return readFileSync(keeper(home), 'utf8') === me; } catch { return false; } };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(keeper(home), me);
  for (let wait = 2; ;) {
    const started = Date.now();
    const why = await new Promise<unknown>((done) => {
      spawn(nodePath(), [entry, ...args], { cwd: onceRoot, stdio: 'inherit', windowsHide: true }).on('error', done).on('exit', (code, signal) => done(signal ?? code));
    });
    if (!mine()) return;
    // 켜자마자 죽기를 되풀이하면 간격을 늘린다. 업데이트하려고 스스로 끝난 데몬은 바로 다시 켠다.
    wait = onceRoot && why === 0 ? 1 : Date.now() - started > 60_000 ? 2 : Math.min(wait * 2, longest);
    log(`데몬이 꺼져 ${wait}초 뒤에 다시 켭니다 (${why})`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    if (!mine()) return;
  }
}

export interface Service {
  file: string; text: string; launcher?: { file: string; text: string };
  /** 로그를 어디서 보는지 */
  logs: string;
  /** 지금 켠다. */
  start(): void;
  /** 서비스 관리자가 데몬을 다시 켜지 않게 한다. 등록은 남아 다음 로그인 때는 켜진다. */
  stop(): void;
  /** 등록 파일 말고도 서비스 관리자가 기억하는 것을 지운다. */
  forget?(): void;
  /** 이 컴퓨터에서 서비스를 등록할 수 없으면 그 이유 */
  unusable?(): string | null;
  /** 이 프로세스가 이 서비스로 켜져 있어 시작 명령을 바꿔도 되면 null, 아니면 그 이유 */
  blocked(): string | null;
}

/** 로그인할 때 켜지는 사용자 서비스. 관리자 권한을 쓰지 않는다.
 * onceRoot를 주면 그 경로에 등록한 실행본을 켠다. 복원할 때 데이터 폴더를 통째로 바꾸므로 열어 두는 파일은 onceRoot에 둔다. */
export function service(entry: string, port: number, plat: string = process.platform, onceRoot?: string): Service {
  const command = [nodePath(), entry, ...(onceRoot ? ['update', 'once-serve', onceRoot] : ['serve', '--port', String(port)])];
  const home = onceRoot ?? dataDir(), logFile = join(home, 'daemon.log');
  if (plat === 'darwin') {
    const file = join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`), domain = `gui/${process.getuid?.() ?? 501}`;
    // 로그인 항목은 첫 인자의 파일 이름으로 보인다. node를 바로 부르면 "node"로 나와 무엇인지 알 수 없다.
    const launcher = { file: join(home, NAME), text: `#!/bin/sh\nexec '${command[0].replace(/'/g, `'\\''`)}' "$@"\n` };
    return {
      file, launcher, logs: `${logFile}를 확인하세요.`,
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
      start() { try { run('launchctl', ['bootout', domain, file], true); } catch { /* 떠 있지 않았다 */ }
        // 앞선 데몬이 끝나는 중이면 bootstrap이 거절된다.
        for (let n = 0; ; n++) {
          try { run('launchctl', ['bootstrap', domain, file], n < 20); return; }
          catch (e) { if (n >= 20) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); }
        }
      },
      stop() { try { run('launchctl', ['bootout', domain, file], true); } catch { /* 떠 있지 않았다 */ } },
      blocked() {
        const job = existsSync(file) ? spawnSync('launchctl', ['print', `${domain}/${LABEL}`], { encoding: 'utf8', timeout: 5000 }).stdout ?? '' : '';
        return Number(/^\s*pid = (\d+)$/m.exec(job)?.[1]) === process.pid ? null : '로그인할 때 켜지는 서비스로 실행한 데몬에서만 등록할 수 있습니다. aoz install로 등록한 뒤 다시 여세요.';
      },
    };
  }
  if (plat === 'win32') {
    const q = (s: string): string => `""${s}""`;
    // 로그인 때 창 없이 켠다. 작업 스케줄러와 달리 관리자 권한이 필요 없다.
    const file = join(process.env.APPDATA ?? join(homedir(), 'AppData/Roaming'), 'Microsoft/Windows/Start Menu/Programs/Startup/agent-office-zeta.vbs');
    return {
      file, logs: `${logFile}를 확인하세요.`,
      text: `Set sh = CreateObject("WScript.Shell")\r\nsh.Environment("Process")("AOZ_HOME") = "${dataDir()}"\r\nsh.Run "cmd /c ""${[...command, '--keep'].map(q).join(' ')} >> ${q(logFile)} 2>&1""", 0, False\r\n`,
      start() { run('wscript.exe', [file]); },
      // 지키는 쪽만 그만두게 한다. 데몬은 main.ts가 끈다.
      stop() { rmSync(keeper(home), { force: true }); },
      blocked() {
        let kept = false;
        try { kept = existsSync(file) && Number(readFileSync(keeper(home), 'utf8').split(' ')[0]) === process.ppid; } catch { /* 지키는 쪽이 없다 */ }
        return kept ? null : '로그인할 때 켜지는 서비스로 실행한 데몬에서만 등록할 수 있습니다. aoz install로 등록한 뒤 다시 여세요.';
      },
    };
  }
  const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd/user/agent-office-zeta.service');
  const q = (s: string): string => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
  // 등록한 데몬은 업데이트할 때 스스로 끝나고, systemd가 새 커밋을 켠다. 몇 번 이어 꺼져도 포기하지 않아야 이전 커밋으로 돌아온다.
  return {
    file, logs: 'journalctl --user -u agent-office-zeta 로 로그를 확인하세요.',
    text: `[Unit]
Description=Agent Office Zeta
After=network-online.target
${onceRoot ? 'StartLimitIntervalSec=0\n' : ''}
[Service]
ExecStart=${command.map((c, n) => (n ? q(c).replaceAll('$', '$$$$') : q(c))).join(' ')}
Environment=${q(`PATH=${searchPath()}`)}
Environment=${q(`AOZ_HOME=${dataDir()}`)}
Restart=${onceRoot ? 'always' : 'on-failure'}
RestartSec=3
${onceRoot ? 'TimeoutStopSec=20\n' : ''}
[Install]
WantedBy=default.target
`,
    start() {
      run('systemctl', ['--user', 'daemon-reload']);
      try { run('systemctl', ['--user', 'reset-failed', UNIT], true); } catch { /* 실패한 적이 없다 */ }
      run('systemctl', ['--user', '--quiet', 'enable', UNIT]);
      run('systemctl', ['--user', 'restart', UNIT]);
    },
    // 등록하는 도중에 컴퓨터가 꺼져도 다음에 켜져 되돌릴 수 있게 disable은 하지 않는다.
    stop() { try { run('systemctl', ['--user', 'stop', UNIT], true); } catch { /* 떠 있지 않았다 */ } },
    forget() {
      try { run('systemctl', ['--user', 'disable', UNIT], true); } catch { /* 등록하지 않았다 */ }
      rmSync(file, { force: true });
      try { run('systemctl', ['--user', 'daemon-reload'], true); } catch { /* 사용자 관리자가 없다 */ }
    },
    unusable: managerProblem,
    blocked: () => enrollProblem(file),
  };
}

export function install(s: Service): void {
  mkdirSync(dirname(s.file), { recursive: true });
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  // 쓰다가 꺼지면 다음에 켤 방법이 없다.
  if (LINUX) writeAtomic(s.file, s.text);
  else writeFileSync(s.file, process.platform === 'win32' ? Buffer.from('\ufeff' + s.text, 'utf16le') : s.text);
  if (s.launcher) { writeFileSync(s.launcher.file, s.launcher.text); chmodSync(s.launcher.file, 0o755); }
  s.start();
}
export function uninstall(s: Service): boolean {
  const had = existsSync(s.file);
  s.stop();
  s.forget?.();
  rmSync(s.file, { force: true });
  if (s.launcher) rmSync(s.launcher.file, { force: true });
  return had;
}
