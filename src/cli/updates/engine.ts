import { HttpError } from '../../util.ts';
import { CLI_IDS, type CliId } from '../types.ts';
import { COMMAND, findInstall, type Install } from './install.ts';
import type { System } from './system.ts';
import { compareVersions, isStable, isVersion } from './version.ts';

export interface UpdateInfo {
  /** 설치된 버전. 찾거나 읽지 못하면 빈 문자열이다. */
  current: string;
  latest?: string;
  /** native, npm, homebrew, winget, system, unknown, none. 채널이나 패키지가 여럿이면 뒤에 `:이름`이 붙는다. */
  method: string;
  /** current: 최신. available: 여기서 업데이트할 수 있다. manual: 사람이 해야 한다. unknown: 확인하지 못했다. */
  status: 'current' | 'available' | 'manual' | 'unknown';
  detail?: string;
}

const SAYS: Record<CliId, RegExp> = { claude: /^(\S+) \(Claude Code\)\s*$/m, codex: /^codex-cli (\S+)\s*$/m, pi: /^v?(\d\S*)\s*$/m, agy: /^v?(\d\S*)\s*$/m };
/** 조회하는 동안 CLI가 스스로 업데이트하거나 밖에 묻지 않게 한다. */
const QUIET = { DISABLE_AUTOUPDATER: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' };

export function createUpdater(sys: System): { inspectUpdate(cli: CliId): Promise<UpdateInfo>; applyUpdate(cli: CliId, expected: UpdateInfo): Promise<UpdateInfo> } {
  let busy = false;

  async function version(cli: CliId, file: string): Promise<string> {
    const once = () => sys.run(file, ['--version'], { timeout: 10_000, env: QUIET }).catch(() => null);
    const read = (r: Awaited<ReturnType<typeof once>>): string => { const v = r?.code === 0 ? SAYS[cli].exec(r.out)?.[1] : undefined; return isVersion(v) ? v : ''; };
    return read(await once()) || read(await once()); // 한 번의 지연을 실패로 보지 않는다
  }
  async function updates(cli: CliId, file: string): Promise<boolean> {
    const r = await sys.run(file, ['update', '--help'], { timeout: 10_000, env: QUIET }).catch(() => null);
    return r?.code === 0 && new RegExp(`\\b${COMMAND[cli]} update\\b`).test(`${r.out}\n${r.err ?? ''}`); // agy는 도움말을 stderr에 쓴다
  }

  async function look(cli: CliId): Promise<{ info: UpdateInfo; install?: Install }> {
    if (!CLI_IDS.includes(cli)) throw new HttpError(400, '모르는 CLI입니다');
    const install = await findInstall(cli, sys);
    if (!install) return { info: { current: '', method: 'none', status: 'unknown', detail: '설치된 CLI를 찾을 수 없습니다' } };
    const { method, manual } = install, current = await version(cli, install.file);
    if (!current && manual) return { info: { current, method, status: 'manual', detail: `설치된 버전을 읽지 못했습니다. ${manual}` } };
    if (!current) return { info: { current, method, status: 'unknown', detail: '설치된 버전을 읽지 못했습니다. 설치 상태를 확인하세요' } };
    const found = await install.latest?.().catch(() => undefined), latest = isStable(found) ? found : undefined;
    if (!latest) return { info: { current, method, ...(manual ? { status: 'manual', detail: manual } : { status: 'unknown', detail: '최신 버전을 확인하지 못했습니다. 네트워크 연결을 확인하고 다시 시도하세요' }) } };
    const order = compareVersions(current, latest);
    if (order >= 0) return { info: { current, latest, method, status: 'current', ...(order > 0 && { detail: '설치한 버전이 이 채널의 최신 안정판보다 새것이어서 그대로 둡니다' }) } };
    if (manual) return { info: { current, latest, method, status: 'manual', detail: manual } };
    if (install.self && !await updates(cli, install.file)) return { info: { current, latest, method, status: 'manual', detail: '이 버전에는 업데이트 명령이 없습니다. 공식 설치 방법으로 다시 설치하세요' } };
    return { info: { current, latest, method, status: 'available' }, install };
  }

  async function apply(cli: CliId, expected: UpdateInfo): Promise<UpdateInfo> {
    const { info, install } = await look(cli);
    if (info.method !== expected.method || info.current !== expected.current || (info.latest && info.latest !== expected.latest)) throw new HttpError(409, '확인한 뒤에 설치 방식이나 버전이 바뀌었습니다. 다시 확인하세요');
    if (info.status !== 'available' || !install?.update || !info.latest) throw new HttpError(409, info.detail ?? '업데이트할 수 없는 상태입니다');
    const target = info.latest, { file, args, opts } = install.update(target);
    const ran = await sys.run(file, args, opts).catch(() => null);

    // 명령의 말이 아니라 지금 설치된 것으로 판단한다.
    const why = !ran ? '업데이트 명령을 실행하지 못했습니다' : ran.timedOut ? '업데이트가 제한 시간 안에 끝나지 않아 멈췄습니다' : ran.code !== 0 ? `업데이트 명령이 실패했습니다(종료 코드 ${ran.code ?? '없음'})` : undefined;
    const fail = (now: string): never => { throw new HttpError(502, [why, now].filter(Boolean).join('. ')); };
    const after = await findInstall(cli, sys), current = after ? await version(cli, after.file) : '';
    if (!after || !current) return fail('업데이트한 뒤 CLI를 실행할 수 없습니다. 설치 상태를 확인하고 공식 설치 방법으로 다시 설치하세요');
    if (after.method !== info.method) return fail(`업데이트한 뒤 설치 방식이 바뀌었습니다. 설치 상태를 확인하세요(지금 ${current})`);
    if (compareVersions(current, info.current) < 0) return fail(`버전이 ${info.current}에서 ${current}(으)로 낮아졌습니다. 설치 상태를 확인하세요`);
    if (compareVersions(current, target) < 0) return fail(`설치된 버전은 ${current}이고 ${target}(으)로 바뀌지 않았습니다`);
    return { current, latest: compareVersions(current, target) > 0 && isStable(current) ? current : target, method: after.method, status: 'current', ...(why && { detail: `${why}. 새 버전은 설치되어 실행됩니다` }) };
  }

  return {
    inspectUpdate: async (cli) => (await look(cli)).info,
    applyUpdate: async (cli, expected) => {
      if (expected?.status !== 'available' || !isVersion(expected.current) || !isStable(expected.latest) || typeof expected.method !== 'string') throw new HttpError(409, '업데이트할 버전을 먼저 확인하세요');
      if (busy) throw new HttpError(409, '이미 CLI를 업데이트하는 중입니다');
      busy = true;
      try { return await apply(cli, expected); } finally { busy = false; }
    },
  };
}
