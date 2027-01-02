import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { which } from '../cli/process.ts';

/** Linux의 로그인 서비스. systemd는 서비스를 멈출 때 그 cgroup의 프로세스를 모두 끝낸다. 떨어진 자식도 마찬가지이므로,
 * 데몬을 멈추고 바꾸는 프로세스는 사용자 관리자가 만든 별도 scope에서 돌린다. 관리자 권한은 쓰지 않는다. */
export const UNIT = 'agent-office-zeta.service';
export const LINUX = process.platform === 'linux';

/** su나 cron처럼 로그인 환경이 아닌 곳에서도 이 계정의 사용자 관리자를 찾게 한다. */
export function managerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = `/run/user/${process.getuid?.()}`;
  return !LINUX || env.XDG_RUNTIME_DIR || !existsSync(dir) ? env : { ...env, XDG_RUNTIME_DIR: dir };
}
interface Ran { ok: boolean; missing: boolean; out: string; why: string }
function ask(file: string, args: string[]): Ran {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: 10_000, env: { ...managerEnv(), LC_ALL: 'C' } });
  return { ok: r.status === 0, missing: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT', out: r.stdout ?? '', why: (r.stderr?.trim().split('\n').at(-1) || r.error?.message || `종료 코드 ${r.status}`).slice(0, 200) };
}

/** 이 프로세스가 속한 서비스의 cgroup. 사용자 관리자 자체(user@….service)나 로그인 세션, scope는 데몬을 멈춰도 남으므로 null */
export function serviceCgroup(text?: string): string | null {
  if (text === undefined) { if (!LINUX) return null; try { text = readFileSync('/proc/self/cgroup', 'utf8'); } catch { return null; } }
  // cgroup v1에서는 name=systemd 계층이, v2에서는 0번 계층이 systemd의 단위를 나타낸다.
  const path = /^\d+:name=systemd:(.*)$/m.exec(text)?.[1] ?? /^0::(.*)$/m.exec(text)?.[1] ?? '';
  const at = /^(.*\/([^/]+\.service))(?:\/.*)?$/.exec(path);
  return at && !/^user@\d+\.service$/.test(at[2]) ? at[1] : null;
}

/** 버전마다 아는 옵션이 다르고, 모르는 옵션이 있으면 systemd-run은 아무것도 실행하지 않는다.
 * 254부터는 명령의 $를 바꿔 넣을 수 있어 끈다. 그전의 scope는 바꾸지 않는다.
 * 로그아웃할 때 백업에서 되돌리는 중일 수 있으므로 끝낼 시간을 준다. */
export const scopeArgs = (version: number, unit: string): string[] => ['--user', '--scope', '--quiet', ...(version >= 236 ? ['--collect'] : []), ...(version >= 254 ? ['--expand-environment=no'] : []),
  '--property=TimeoutStopSec=60', `--unit=${unit}`];
const scope = (kind: string): string[] => scopeArgs(Number(/^systemd (\d+)/.exec(ask('systemd-run', ['--version']).out)?.[1] ?? 0), `agent-office-zeta-${kind}-${randomBytes(8).toString('hex')}`);
/** 데몬이 꺼져도 남을 프로세스의 명령. scope에서는 systemd-run이 같은 프로세스로 명령을 이어 실행하므로 pid와 IPC가 그대로다. */
export const apart = (file: string, args: string[]): [file: string, args: string[]] =>
  (serviceCgroup() ? ['systemd-run', [...scope('update'), '--description=Agent Office Zeta update', '--', file, ...args]] : [file, args]);

/** 사용자 관리자를 쓸 수 없으면 그 까닭 */
export function managerProblem(): string | null {
  const r = ask('systemctl', ['--user', 'show', '--property=Version']);
  if (r.ok) return null;
  if (r.missing) return '이 Linux에는 systemd가 없습니다. 로그인할 때 켜기와 데몬 업데이트는 systemd의 사용자 서비스가 필요합니다. aoz serve로 켜고, 업데이트는 받은 폴더에서 git pull로 하세요.';
  return `이 계정의 systemd 사용자 관리자에 연결하지 못했습니다 (${r.why}). su나 sudo가 아니라 이 계정으로 직접 로그인한 터미널(SSH 포함)에서 실행하세요. WSL은 /etc/wsl.conf의 [boot]에 systemd=true가 필요하고, systemd 없이 도는 컨테이너에서는 aoz serve만 쓸 수 있습니다.`;
}
function scopeProblem(): string | null {
  const r = ask('systemd-run', [...scope('check'), '--', 'cat', '/proc/self/cgroup']);
  if (r.ok && !serviceCgroup(r.out)) return null;
  return `데몬과 따로 도는 업데이트 프로세스를 만들 수 없습니다 (systemd-run --user --scope: ${r.ok ? '서비스의 cgroup을 벗어나지 못함' : r.missing ? '명령이 없음' : r.why}). 이 계정의 사용자 버스가 켜져 있어야 합니다.`;
}
function show(unit: string): Record<string, string> | null {
  const r = ask('systemctl', ['--user', 'show', unit, '--property=MainPID,Restart,DropInPaths,ActiveState']);
  return r.ok ? Object.fromEntries(r.out.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) : null;
}

/** 이 프로세스가 `file`에 등록한 서비스로 켜져 있어 기준 저장소를 등록할 수 있으면 null, 아니면 그 까닭 */
export function enrollProblem(file: string): string | null {
  const why = managerProblem();
  if (why) return why;
  const unit = show(UNIT);
  if (Number(unit?.MainPID) !== process.pid || !existsSync(file)) return '로그인할 때 켜지는 서비스(systemd --user)로 실행한 데몬에서만 등록할 수 있습니다. 시스템 서비스나 터미널로 켰다면 끄고 aoz install로 등록한 뒤 다시 여세요.';
  const s = lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) return `서비스 파일이 이 계정의 일반 파일이 아니어서 바꾸지 않습니다: ${file}`;
  for (const extra of unit!.DropInPaths?.split(' ').filter(Boolean) ?? []) {
    let text = '';
    try { text = readFileSync(extra, 'utf8'); } catch { /* 볼 수 없으면 아래에서 거부한다 */ text = 'Type='; }
    if (/^\s*(?:ExecStart|Restart|Type)\s*=/m.test(text)) return `서비스의 시작 방식을 바꾼 추가 설정이 있어 등록할 수 없습니다. ExecStart, Restart, Type 줄을 지운 뒤 다시 켜세요: ${extra}`;
  }
  if (!npmScript() && !which('npm')) return 'npm을 찾지 못해 업데이트를 준비할 수 없습니다. Node.js와 함께 npm을 설치하고, npm이 되는 터미널에서 aoz install을 다시 실행하세요.';
  return scopeProblem();
}
/** 업데이트는 데몬이 스스로 끝난 뒤 서비스 관리자가 새 커밋을 켜 주어야 이어진다. */
export function updateProblem(): string | null {
  const group = serviceCgroup();
  if (!group) return null;
  const name = basename(group), unit = show(name);
  if (Number(unit?.MainPID) === process.pid && unit!.Restart !== 'always')
    return `systemd가 정상 종료한 데몬을 다시 켜지 않는 설정입니다 (${name}, Restart=${unit!.Restart}). 이 컴퓨터에서 aoz update once-install <등록 경로>로 서비스를 다시 등록하세요.`;
  return scopeProblem();
}

/** 그 데몬을 켠 사용자 서비스의 이름. 사용자 관리자의 서비스가 아니면 null */
export function unitOf(pid: number): string | null {
  if (!LINUX) return null;
  try { const group = serviceCgroup(readFileSync(`/proc/${pid}/cgroup`, 'utf8')); return group?.includes('/user@') ? basename(group) : null; } catch { return null; }
}
/** 켜지지 않는 커밋이 재시작 한도를 채우면 systemd는 되돌린 커밋도 켜지 않는다. 포기한 서비스만 다시 켠다.
 * 사람이 멈춘 서비스는 failed가 아니라 inactive이므로 건드리지 않는다. */
export function revive(unit: string): boolean {
  if (show(unit)?.ActiveState !== 'failed') return false;
  ask('systemctl', ['--user', 'reset-failed', unit]);
  return ask('systemctl', ['--user', '--no-block', 'start', unit]).ok;
}

/** 지금 도는 Node.js에 딸린 npm. mise, asdf 같은 도구의 npm은 사용자의 설정을 읽는 대리 명령이라, 설정을 가린 업데이트에서는 돌지 않는다. */
export function npmScript(): string | null {
  const file = join(dirname(dirname(process.execPath)), 'lib/node_modules/npm/bin/npm-cli.js');
  return LINUX && existsSync(file) ? file : null;
}

/** 여러 배포판은 사용자마다 따로 둔 그룹에 쓰기를 열어 둔다(umask 002). 다른 계정이 들어올 수 없는 폴더 안에서는
 * 뜻이 없는 권한이므로, 백업이 거부하지 않게 닫는다. 링크와 남의 파일은 그대로 두어 백업의 검사가 거부하게 한다. */
export function closeWrites(path: string): void {
  if (!LINUX) return;
  const s = lstatSync(path);
  if (s.uid !== process.getuid?.() || !(s.isDirectory() || (s.isFile() && s.nlink === 1))) return;
  if (s.mode & 0o022) chmodSync(path, s.mode & 0o7755);
  if (s.isDirectory()) for (const name of readdirSync(path)) closeWrites(join(path, name));
}
export function closeData(data: string): void {
  if (LINUX && !(lstatSync(data).mode & 0o077)) closeWrites(data);
}
/** 로그아웃하면 사용자 관리자가 서비스를 모두 끈다. */
export const lingers = (): boolean => existsSync(join('/var/lib/systemd/linger', userInfo().username));
