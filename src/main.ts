import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { reap } from './cli/orphans.ts';
import { Device } from './device/device.ts';
import { HubLink } from './device/link.ts';
import { flag, guide, opHelp, OPS } from './hub/control.ts';
import { Devices } from './hub/devices.ts';
import { Engine } from './hub/engine.ts';
import { Store } from './hub/store.ts';
import { HttpHub } from './server/http.ts';
import { install, keep, NAME, service, uninstall } from './server/service.ts';
import { DaemonUpdates, gitInterval, gitMode, gitSha, MANAGED_MARKER, supervised, type UpdateView } from './update/daemon.ts';
import { gitDaemonHandoff } from './update/git-runtime.ts';
import { DATA_EPOCH } from './update/release.ts';
import { markOnceDrained, ONCE_MARKER, onceBoot } from './update/once.ts';
import { OnceDaemon } from './update/once-daemon.ts';
import { settleEnroll, UpdateSource } from './update/enroll.ts';
import { dataDir, DEFAULT_PORT, errorText, log, VERSION, writeAtomic } from './util.ts';

const HELP = `Agent Office Zeta ${VERSION}

  aoz install             로그인할 때 켜지게 등록하고, 켜서 설정 화면을 연다
  aoz uninstall           등록을 풀고 끈다 (데이터는 남긴다)
  aoz serve               이 터미널에서 켠다
  aoz status              상태와 주소
  aoz update --help       Git/서명 업데이트 및 관리형 설치 도움말
  aoz pair                이 컴퓨터를 허브로 쓸 때 다른 기기에 넣을 코드
  aoz tailnet on|off      tailnet의 내 기기에서도 접속하게 열거나 닫는다
  aoz lan on|off          Tailscale이 없는 LAN에서 HTTPS로 접속하게 열거나 닫는다
  aoz lan code            LAN의 브라우저를 등록할 코드
  aoz link <주소> <코드>   이 컴퓨터를 다른 허브에 연결한다
  aoz unlink              허브 연결을 끊는다

  --port <n>              기본 ${DEFAULT_PORT}
  --hub <주소> --code <코드>  설치하면서 허브에 연결한다 (install)
  --no-open               브라우저를 열지 않는다 (install)

관리 명령 (JSON으로 답한다. 하나씩은 --help)
${[...new Set(Object.keys(OPS).map((n) => n.split(' ')[0]))].filter((n) => n !== 'status').map((g) => `  aoz ${g} ${g === 'limits' ? '[' : ''}${Object.keys(OPS).filter((n) => n.startsWith(`${g} `)).map((n) => n.split(' ')[1]).join('|')}${g === 'limits' ? ']' : ''}`.trimEnd()).join('\n')}
  aoz guide               다른 AI 에이전트에게 읽힐 사용 안내

데이터: ${dataDir()} (AOZ_HOME으로 바꾼다)`;

const argv = process.argv.slice(2);
/** 관리 명령이면 이름과 나머지 인자. `status`는 --json일 때만 여기로 온다. */
const op = ((): { name: string; args: string[] } | null => {
  if (argv[0] === 'status' && !argv.includes('--json')) return null;
  const two = argv.slice(0, 2).join(' ');
  if (Object.hasOwn(OPS, two)) return { name: two, args: argv.slice(2) };
  if (Object.hasOwn(OPS, argv[0] ?? '')) return { name: argv[0], args: argv.slice(1).filter((a) => a !== '--json') };
  return null;
})();
const { values, positionals } = parseArgs({ args: op ? [] : argv, allowPositionals: true, options: { port: { type: 'string' }, hub: { type: 'string' }, code: { type: 'string' }, 'no-open': { type: 'boolean' }, keep: { type: 'boolean' }, bootstrap: { type: 'boolean' }, commit: { type: 'string' }, branch: { type: 'string' }, 'from-home': { type: 'string' }, 'service-file': { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
const lock = join(dataDir(), 'daemon.json');
const running = (): { pid: number; port: number } | null => {
  try { const d = JSON.parse(readFileSync(lock, 'utf8')); process.kill(d.pid, 0); return d; } catch { return null; }
};
const port = Number(values.port ?? process.env.AOZ_PORT ?? running()?.port ?? DEFAULT_PORT);
const entry = fileURLToPath(new URL('../bin/aoz.mjs', import.meta.url));

/** 잠금 파일의 데몬이 정말 살아 있는지. 재부팅 뒤에는 같은 pid를 다른 프로그램이 쓸 수 있다. */
async function alive(): Promise<number | null> {
  const d = running();
  if (!d) return null;
  const base = `http://127.0.0.1:${d.port}/api`;
  const s: any = await fetch(`${base}/state`, { signal: AbortSignal.timeout(3000) }).then((r) =>
    r.status === 503 ? fetch(`${base}/update/health`, { signal: AbortSignal.timeout(1000) }).then((x) => x.json()) : r.json()).catch(() => null);
  return s?.pid === d.pid ? d.pid : null;
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** 같은 데이터 폴더로 켜 둔 데몬을 끄고 끝날 때까지 기다린다. */
async function stopDaemon(): Promise<void> {
  const pid = await alive();
  if (!pid) return;
  try { process.kill(pid); } catch { return; }
  for (let i = 0; i < 20 && (await alive()); i++) await sleep(250);
}

/** 화면이 있는 컴퓨터에서 직접 실행했을 때만 연다. */
function openBrowser(url: string): boolean {
  if (values['no-open'] || process.env.SSH_CONNECTION) return false;
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  const [file, ...args] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd.exe', '/c', 'start', '', url] : ['xdg-open', url];
  spawn(file, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
  return true;
}

async function api(method: string, path: string, body?: unknown, base = `http://127.0.0.1:${port}`): Promise<any> {
  let r: Response;
  try { r = await fetch(`${base}/api${path}`, { method, headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); }
  catch { if (!base.includes('127.0.0.1')) throw new Error(`허브에 연결하지 못했습니다: ${base}`); throw new Error('데몬이 켜져 있지 않습니다. aoz install 또는 aoz serve로 켜세요.'); }
  const v: any = await r.json();
  if (!r.ok) throw new Error(v.error);
  return v;
}

async function runOp(name: string, args: string[]): Promise<void> {
  const spec = OPS[name].args ?? {}, keys = Object.keys(spec);
  if (args.includes('--help') || args.includes('-h')) { console.log(opHelp(name)); return; }
  const options = Object.fromEntries([...keys.map((k) => [flag(k).slice(2), { type: spec[k].type === 'boolean' ? 'boolean' : 'string' }]), ['confirmed', { type: 'boolean' }], ['hub', { type: 'boolean' }]]);
  let given: { values: any; positionals: string[] };
  try { given = parseArgs({ args, allowPositionals: true, options: options as any }) as any; } catch (e) { throw new Error(`${errorText(e)}\n\n${opHelp(name)}`); }
  const link = given.values.hub ? (await api('GET', '/state')).link : null, hub = link?.url;
  if (link?.lan) throw new Error('LAN으로 연결한 허브에는 --hub를 쓸 수 없습니다. 허브 컴퓨터에서 실행하세요.');
  delete given.values.hub;
  if (hub === null) throw new Error('이 컴퓨터는 다른 허브에 연결되어 있지 않습니다. --hub 없이 실행하세요.');
  const p: any = Object.fromEntries(Object.entries(given.values).map(([k, v]) => [k.replace(/-/g, '_'), v]));
  // 이름 없이 준 값은 아직 비어 있는 필수 인자부터 차례로 채운다.
  const open = [...keys.filter((k) => spec[k].required), ...keys.filter((k) => !spec[k].required && spec[k].type !== 'boolean')].filter((k) => p[k] === undefined);
  if (given.positionals.length > open.length) throw new Error(`인자가 너무 많습니다. 띄어쓰기가 든 값은 따옴표로 묶으세요.\n\n${opHelp(name)}`);
  given.positionals.forEach((v, i) => { p[open[i]] = v; });
  for (const k of keys) {
    if (p[k] === '-') p[k] = readFileSync(0, 'utf8');
    else if (p[k] !== undefined && spec[k].type === 'number') { p[k] = Number(p[k]); if (!Number.isFinite(p[k])) throw new Error(`${flag(k)}은(는) 숫자입니다`); }
    // 다른 기기의 경로는 여기서 풀 수 없다.
    else if (p[k] !== undefined && spec[k].type === 'path' && !p.device && !p[k].startsWith('~')) p[k] = resolve(p[k]);
  }
  console.log(JSON.stringify(await api('POST', '/control', { op: name, params: p, run: process.env.AOZ_RUN }, hub), null, 2));
}

const managedHome = (): boolean => existsSync(join(dataDir(), MANAGED_MARKER));
async function serve(): Promise<void> {
  const managed = supervised();
  if (managed && !process.connected) throw new Error('업데이트 관리 프로그램과의 연결이 끊겼습니다');
  if (managedHome() !== managed) throw new Error('관리형 데이터는 등록된 업데이트 관리 프로그램으로만 열 수 있습니다');
  const once = onceBoot();
  if (!once && !managed) await settleEnroll();
  if (!once && existsSync(join(dataDir(), ONCE_MARKER))) throw new Error('이 데이터는 등록된 일회성 업데이트 시작 명령(once-serve)으로 여세요');
  if (once && (managed || once.config.data !== dataDir() || once.config.port !== port || once.release.tip.version !== VERSION)) throw new Error('일회성 데몬 시작 설정이 맞지 않습니다');
  const git = managed && gitSha(process.env.AOZ_UPDATE_GIT_SHA);
  const detachEarlyGuard = git ? gitDaemonHandoff() : undefined;
  if (process.platform === 'darwin') process.title = NAME; // 활성 상태 보기에 "node"로 나오지 않게 한다
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  // 서비스를 다시 켤 때는 앞선 데몬이 끝나는 중일 수 있다.
  for (let i = 0; i < 10 && (await alive()); i++) await sleep(500);
  const other = await alive();
  if (other) throw new Error(`같은 데이터 폴더를 쓰는 데몬이 이미 켜져 있습니다 (pid ${other})`);
  if (managed && !process.connected) throw new Error('업데이트 관리 프로그램과의 연결이 끊겼습니다');
  const dbFile = join(dataDir(), 'aoz.db');
  // Signed format 1 is still read-only until activation and never migrates. A Git
  // trial may migrate only while admission is held and the supervisor owns a verified backup.
  const store = managed && !git ? (existsSync(dbFile) ? new Store(dbFile, { readOnly: true, epoch: DATA_EPOCH }) : new Store(':memory:')) : new Store();
  if (managed) store.one('SELECT 1 FROM runs LIMIT 1');
  if ((git || once) && store.one<{ user_version: number }>('PRAGMA user_version')?.user_version !== DATA_EPOCH) throw new Error('Git 데몬과 DB 스키마가 맞지 않습니다');
  const device = new Device(managed), link = new HubLink(device);
  const devices = new Devices(store, device), engine = new Engine(store, devices);
  // 이 기기가 다른 허브에도 붙어 있으면 그 허브가 시킨 실행의 이벤트는 그쪽으로 보낸다.
  const local = device.onEvent, changed = device.onChange;
  device.onEvent = (runId, seq, event) => { if (store.runRow(runId)) local(runId, seq, event); else link.event(runId, seq, event); };
  device.onChange = () => { changed(); link.info(); };
  let closing = false, ownsLock = false;
  const blocker = (withQueue: boolean): string | null => closing ? '데몬이 종료 중입니다.' : withQueue && link.status().url ? '다른 허브에 연결된 기기는 원격 작업을 보호하기 위해 업데이트 적용을 보류합니다.' :
    device.busy() || store.one("SELECT 1 FROM runs WHERE status='running' LIMIT 1") || store.one("SELECT 1 FROM tasks WHERE status='running' LIMIT 1") ? '진행 중인 대화 또는 작업이 끝나기를 기다립니다.' :
      withQueue && (store.one("SELECT 1 FROM tasks WHERE status='queued' LIMIT 1") || store.one('SELECT 1 FROM messages WHERE state=0 LIMIT 1')) ? '대기열의 작업이나 대화가 처리되기를 기다립니다.' :
        engine.updateInFlight() || devices.inFlight() || http.inFlight() ? '처리 중인 요청이 끝나기를 기다립니다.' : withQueue ? null : link.blocker();
  const updates = device.updates = new DaemonUpdates({
    blocker: () => blocker(true),
    pause: () => engine.pause(), close: () => close(),
    activate: async () => {
      if (closing) return;
      if (!git) {
        store.openManaged(dbFile, DATA_EPOCH);
        device.ensureIdentity();
        await http.openNetwork();
      }
      await reap().catch((e) => { if (!git) throw e; log('이전 실행 정리를 마치지 못했습니다:', errorText(e)); });
      if (!closing) start();
    },
  });
  detachEarlyGuard?.();
  const http = new HttpHub({ store, device, devices, engine, link }, port);
  devices.onChange = link.onChange = () => { http.broadcast({ type: 'devices' }); engine.retryIll(); };
  updates.onChange = () => device.onChange();
  // 앞선 데몬이 남긴 실행을 멈춘 뒤에 새 일을 시작한다. 시험 중에는 기존 실행도 건드리지 않는다.
  const prepare = (): Promise<unknown> => Promise.all([device.detect(), reap()]);
  const start = (): void => {
    if (git || once) { engine.admitUpdate(); link.connect(); }
    else { link.connect(); engine.start(); }
    device.health.start();
    log(`Agent Office Zeta ${VERSION} 준비됨`);
  };
  const close = (drained?: string): void => {
    if (closing) return;
    closing = true;
    updates.once?.stop();
    device.stopAll();
    engine.stop();
    // CLI가 멈추고 끝 이벤트가 기록될 시간을 준다.
    setTimeout(() => {
      http.close(); store.close();
      if (ownsLock) rmSync(lock, { force: true });
      if (once && drained) markOnceDrained(once, drained);
      process.exit(0);
    }, device.busy() ? 1500 : 0);
  };
  updates.source = new UpdateSource({ entry, port, boot: once, managed }, { blocker: () => blocker(false),
    suspend: () => engine.suspendAssignments(), resume: () => engine.resumeAssignments(), hold: (on) => { updates.held = on; }, close, changed: () => device.onChange() });
  const stop = (): void => close();
  process.on('SIGINT', stop); process.on('SIGTERM', stop); process.on('SIGHUP', stop);
  if (once) updates.once = new OnceDaemon(once, { blocker: () => blocker(false), suspend: () => engine.suspendAssignments(),
    resume: () => engine.resumeAssignments(), close, activate: start, changed: () => device.onChange() });
  if (managed || once?.trial) await device.detect(); else await prepare();
  if (closing) return;
  await http.listen(managed || !!once);
  if (closing) return;
  writeAtomic(lock, JSON.stringify({ pid: process.pid, port }));
  ownsLock = true;
  if ((git || once) && !closing) {
    device.ensureIdentity();
    engine.start(true);
    link.checkUpdateStartup();
    devices.list();
    if (store.one<{ quick_check: string }>('PRAGMA quick_check(1)')?.quick_check !== 'ok') throw new Error('새 데몬의 SQLite 무결성을 확인하지 못했습니다');
    await http.openNetwork(); // external listeners still refuse requests until durable activation
  }
  if (managed && !closing) updates.ready(); else if (once && !closing) updates.once!.startupReady(); else if (!managed && !closing) start();
}

const UPDATE_HELP = `AOZ 관리형 업데이트 (docs/UPDATE.md, docs/GIT-UPDATE.md)
  aoz update status [기기 ID]      기기별 현재/최신 버전과 진행 상태
  aoz update check [기기 ID]       설치하지 않고 확인 (Git은 기기의 localhost에서만)
  aoz update git-init <새 경로> <URL 또는 절대 경로> [--branch <이름>] [--from-home <기존 데이터> [--service-file <등록 파일>]]
  aoz update git-preview <경로>    시작 전 신뢰한 원격의 브랜치/커밋 확인
  aoz update git-info <경로>       감독 프로그램이 꺼져 있어도 저장된 Git 상태 표시
  aoz update supervise <경로> [--port <n>] [--service-file <Git 관리형 서비스 정의>] [--bootstrap --commit <Git 전체 SHA>]
  aoz update code <경로> git-config <공급원> <브랜치 또는 -> <manual|notify|idle> <분>
  aoz update code <경로> git-apply <전체 SHA> | git-cancel
  aoz update git-config <공급원> <브랜치 또는 -> <manual|notify|idle> <분>
  aoz update git-apply <전체 SHA> | git-cancel

비관리형 일회성 (docs/ONCE-UPDATE.md):
  aoz update once-init <새 경로> <공급원> --from-home <기존 데이터> --port <n> --branch <이름> --commit <전체 SHA> [--service-file <기존 등록 파일>]
  aoz update once-serve <경로>    기존 서비스 관리자에서 실행할 고정 시작 명령
  aoz update once-install <경로> | once-uninstall <경로>    로그인할 때 once-serve를 켜고 지키게 등록하거나 푼다 (macOS, Windows)
  aoz update once-info <경로> | once-recover <경로>
  aoz daemon update [--device <연결된 기기>] [--sha <전체 SHA>]    일회성 업데이트 예약
  aoz daemon update-status [--device <연결된 기기>]    현재 SHA와 실행 결과

관리형 Git 설정·예약·취소 코드는 해당 기기의 로컬 터미널에서 만들고, localhost 화면 또는 CLI 표준 입력에 넣습니다.

서명된 보관함 전용:
  aoz update init <새 경로> <공개키 PEM>  (첫 supervise에는 --bootstrap만 지정)
  aoz update apply | cancel | policy manual|idle
  관리 프로그램의 로컬 터미널에 update-code apply|cancel|policy를 입력해 승인을 받습니다.`;

async function updateCode(): Promise<string> {
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stderr }) : null;
  try { return (rl ? await rl.question('일회용 승인 코드: ') : readFileSync(0, 'utf8')).trim(); }
  finally { rl?.close(); }
}
function gitBinding(action: string, rest: string[]) {
  if (action === 'git-config' && rest.length === 4) {
    const [source, branch, mode, minutes] = rest, intervalMinutes = Number(minutes);
    if (gitMode(mode) && gitInterval(intervalMinutes)) return { action, source, branch: branch === '-' ? '' : branch, mode, intervalMinutes } as const;
  }
  if (action === 'git-apply' && rest.length === 1 && gitSha(rest[0])) return { action, sha: rest[0] } as const;
  if (action === 'git-cancel' && !rest.length) return { action } as const;
  throw new Error(UPDATE_HELP);
}

async function runUpdate(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (values.help || !action) { console.log(UPDATE_HELP); return; }
  if (process.env.AOZ_RUN && !['status', 'check'].includes(action)) throw new Error('작업 세션에서 업데이트 변경 명령을 실행할 수 없습니다');
  const print = (v: unknown): void => console.log(JSON.stringify(v, null, 2));
  if (action === 'once-init' && rest.length === 2 && values['from-home'] && values.branch && gitSha(values.commit) && values.port) {
    const { initOnce } = await import('./update/once.ts');
    return print(await initOnce(rest[0], rest[1], values.branch, values.commit, values['from-home'], port, entry, values['service-file']));
  }
  if (action === 'once-serve' && rest.length === 1) {
    // First deployment trial. A signal to oneself on Windows ends the process without running its handlers.
    if (process.connected) process.once('disconnect', () => { if (process.platform !== 'win32') process.kill(process.pid, 'SIGTERM'); else if (!process.emit('SIGTERM')) process.exit(1); });
    if (values.keep) { const { root, config } = (await import('./update/once.ts')).installation(rest[0]); return keep(entry, config.port, root); }
    return (await import('./update/once.ts')).onceServe(rest[0]);
  }
  if ((action === 'once-install' || action === 'once-uninstall') && rest.length === 1) {
    const { installation, stopOnce } = await import('./update/once.ts'), { root, config } = installation(rest[0]);
    if (process.platform === 'linux') throw new Error('Linux에서는 서비스를 직접 등록하세요 (docs/ONCE-UPDATE.md)');
    process.env.AOZ_HOME = config.data; // the service definition records it
    const s = service(config.entry, config.port, process.platform, root);
    if (action === 'once-install') install(s); else await stopOnce(root, config, () => uninstall(s));
    console.log(`${action === 'once-install' ? '등록하고 켰습니다' : '등록을 풀고 껐습니다'}: ${s.file}`);
    return;
  }
  if (action === 'once-info' && rest.length === 1) return print((await import('./update/once.ts')).onceInfo(rest[0]));
  if (action === 'once-recover' && rest.length === 1) return print(await (await import('./update/once.ts')).recoverOnce(rest[0]));
  if (action === 'once-enroll' && rest.length === 1) return (await import('./update/enroll.ts')).enrollWorker(rest[0]);
  if (action === 'once-worker' && rest.length >= 1 && rest.length <= 2) return (await import('./update/once.ts')).onceWorker(rest[0], rest[1]);
  if (action === 'git-init' && rest.length === 2) {
    const { provisionGit } = await import('./update/git-supervisor.ts');
    const root = await provisionGit(rest[0], rest[1], values.branch ?? null, values['from-home'], values['service-file']);
    console.log(`Git 관리형 설치를 준비했습니다: ${root}\ngit-preview로 원격과 전체 SHA를 확인한 뒤 supervise에 --bootstrap --commit <SHA>를 지정하세요.`);
    return;
  }
  if ((action === 'git-preview' || action === 'git-info') && rest.length === 1) {
    const { previewGit, gitInfo } = await import('./update/git-supervisor.ts');
    return print(action === 'git-preview' ? await previewGit(rest[0]) : gitInfo(rest[0]));
  }
  if (action === 'code' && rest.length >= 2) {
    const { issueGitCode } = await import('./update/git-supervisor.ts');
    const approval = await issueGitCode(rest[0], gitBinding(rest[1], rest.slice(2)));
    if (approval.remote) console.error(`이 코드가 승인하는 원격: ${approval.remote}${approval.branch ? ` (${approval.branch})` : ' (브랜치 자동 감지)'}`);
    console.log(approval.code);
    return;
  }
  if (['git-config', 'git-apply', 'git-cancel'].includes(action)) {
    const request = gitBinding(action, rest);
    return print(await api('POST', '/update', { ...request, code: await updateCode() }));
  }
  if (action === 'init' && rest.length === 2) {
    const { provision } = await import('./update/supervisor.ts');
    console.log(`초기화했습니다: ${await provision(rest[0], rest[1])}\n서명된 릴리스 3개 파일을 inbox에 넣고 update supervise … --bootstrap으로 시작하세요.`);
    return;
  }
  if (action === 'supervise' && rest.length === 1) {
    const { gitInstall, superviseGit } = await import('./update/git-supervisor.ts');
    if (gitInstall(rest[0])) {
      if ((values.bootstrap !== true && values.commit !== undefined) || (values.bootstrap && !gitSha(values.commit))) throw new Error('Git 초기 기동에는 --bootstrap --commit <전체 SHA>를 함께 지정하세요');
      return superviseGit(rest[0], Number(values.port ?? DEFAULT_PORT), values.commit, values['service-file']);
    }
    if (values.commit !== undefined || values['service-file'] !== undefined) throw new Error('supervise의 --commit/--service-file은 Git 관리형 설치 전용입니다');
    const { supervise } = await import('./update/supervisor.ts');
    return supervise(rest[0], Number(values.port ?? DEFAULT_PORT), values.bootstrap === true, process.stdin.isTTY ? process.stdin : undefined);
  }
  if ((action === 'status' || action === 'check') && rest.length <= 1) {
    if (!rest[0]) {
      const view: UpdateView | null = await api('GET', '/update');
      if (action === 'status') return print(view);
      if (view?.git && process.env.AOZ_RUN) throw new Error('작업 세션에서 Git 원격 확인을 시작할 수 없습니다');
      return print(await api('POST', '/update', { action: view?.git ? 'git-check' : action }));
    }
    const d = (await api('GET', '/state')).devices.find((x: any) => x.id === rest[0]);
    if (!d) throw new Error('없는 기기입니다');
    return print(action === 'status' ? d.update ?? { current: d.version, managed: false } : await api('POST', `/devices/${encodeURIComponent(d.id)}/update-check`, {}));
  }
  if (((action === 'apply' || action === 'cancel') && !rest.length) || (action === 'policy' && rest.length === 1 && ['manual', 'idle'].includes(rest[0]))) {
    const u: UpdateView = await api('GET', '/update');
    if (!u?.managed) throw new Error(u?.detail ?? '관리형 설치에서만 사용할 수 있습니다');
    if (action === 'apply' && (!u.latest || u.latest.version === u.current)) throw new Error('aoz update check로 새 안정 릴리스를 먼저 확인하세요');
    if (u.git) throw new Error('Git 관리형 설치에서는 git-apply, git-cancel, git-config를 사용하세요');
    return print(await api('POST', '/update', { action, code: await updateCode(), ...(action === 'apply' ? u.latest : action === 'policy' ? { policy: rest[0] } : {}) }));
  }
  throw new Error(UPDATE_HELP);
}

async function main(): Promise<void> {
  if (op) return runOp(op.name, op.args);
  const [command, ...args] = positionals;
  if (command === 'update') return runUpdate(args);
  if (values.help || !command) { console.log(HELP); return; }
  if (command === 'serve' && values.keep && !managedHome()) await settleEnroll();
  if ((managedHome() || existsSync(join(dataDir(), ONCE_MARKER))) && (command === 'install' || command === 'uninstall' || values.keep))
    throw new Error('업데이트용으로 등록된 설치는 기존 로그인 서비스를 등록하거나 해제하지 않습니다');
  switch (command) {
    case 'serve': return values.keep ? keep(entry, port) : serve();
    case 'guide': console.log(guide(`node ${/[^\w/.\\:-]/.test(entry) ? JSON.stringify(entry) : entry}`)); return;
    case 'install': {
      if (!!values.hub !== !!values.code) throw new Error('--hub와 --code는 함께 써야 합니다');
      const s = service(entry, port);
      s.stop();
      await stopDaemon();
      install(s);
      console.log(`등록했습니다: ${s.file}`);
      for (let i = 0; i < 40; i++) {
        const st = await api('GET', '/state').catch(() => null);
        if (!st) { await sleep(500); continue; }
        if (values.hub) { await api('POST', '/link', { url: values.hub, code: values.code }); console.log('허브에 연결했습니다. 이제 허브 화면에서 이 컴퓨터를 쓸 수 있습니다.'); return; }
        console.log(openBrowser(st.urls[0]) ? `브라우저에서 이어서 설정하세요: ${st.urls[0]}` : `이 컴퓨터의 브라우저에서 여세요: ${st.urls[0]}\n브라우저가 없으면 aoz tailnet on 으로 열고 다른 기기에서 접속하세요.`);
        return;
      }
      throw new Error(`아직 응답이 없습니다. ${join(dataDir(), 'daemon.log')}를 확인하세요.`);
    }
    case 'uninstall': {
      const had = uninstall(service(entry, port));
      await stopDaemon();
      console.log(had ? '등록을 풀었습니다.' : '등록되어 있지 않습니다.', `데이터는 ${dataDir()}에 남아 있습니다.`);
      return;
    }
    case 'status': {
      const s = await api('GET', '/state');
      console.log(`Agent Office Zeta ${s.version}\n${s.urls.join('\n')}\n`);
      for (const d of s.devices) console.log(`${d.online ? '●' : '○'} ${d.name}${d.self ? ' (이 컴퓨터)' : ''}  ${d.version}${d.update?.latest ? ` / 안정 ${d.update.latest.version}` : ''}  ${d.backends.filter((b: any) => b.ready).map((b: any) => b.id).join(', ')}`);
      if (s.link.url) console.log(`\n허브 ${s.link.url}: ${s.link.state}${s.link.error ? ` (${s.link.error})` : ''}`);
      return;
    }
    case 'pair': {
      const c = await api('POST', '/pair-code');
      if (!c.hubs.length) throw new Error('다른 기기가 접속할 수 있게 먼저 aoz tailnet on 이나 aoz lan on 을 실행하세요.');
      console.log(`다른 기기에서 10분 안에 실행하세요${c.hubs.length > 1 ? ' (하나만)' : ''}:\n\n${c.hubs.map((h: any) => `  node bin/aoz.mjs link ${h.url} ${c.code}${c.hubs.length > 1 ? `   # ${h.kind}` : ''}`).join('\n')}`);
      return;
    }
    case 'tailnet': {
      if (!['on', 'off'].includes(args[0])) throw new Error('aoz tailnet on|off');
      const a = await api('PUT', '/access', { open: args[0] === 'on' });
      if (!a.open) console.log('tailnet에서 닫았습니다. localhost에서만 열립니다.');
      else if (a.url && !a.error) console.log(`tailnet에 열었습니다: ${a.url}${a.https === 'pending' ? '\nHTTPS 인증서를 받는 중입니다. 받으면 https 주소로 바뀝니다.' : a.httpsError ? `\n${a.httpsError}` : ''}`);
      else throw new Error(a.error ?? { missing: 'Tailscale이 설치되어 있지 않습니다.', stopped: 'Tailscale이 꺼져 있습니다. 켜면 자동으로 열립니다.', login: 'Tailscale에 로그인하면 자동으로 열립니다.' }[a.state as string]);
      return;
    }
    case 'lan': {
      if (args[0] === 'code') {
        const c = await api('POST', '/lan/code');
        console.log(`같은 LAN의 브라우저에서 여세요: ${c.urls.join(' 또는 ')}\n등록 코드: ${c.code} (10분, 한 번)\n\n처음에는 인증서 경고가 나옵니다. 브라우저가 보여 주는 SHA-256 지문이 아래와 같을 때만 계속하세요.\n${c.fingerprint}`);
        return;
      }
      if (!['on', 'off'].includes(args[0])) throw new Error('aoz lan on|off|code');
      const v = await api('PUT', '/lan', { open: args[0] === 'on', net: args[1] }), open = v.networks.filter((n: any) => n.url);
      if (v.error) throw new Error(v.error);
      console.log(open.length ? `LAN에 열려 있습니다:\n${open.map((n: any) => `  ${n.url}  (${n.net})`).join('\n')}\n브라우저를 등록하려면 aoz lan code` : 'LAN에서 닫혀 있습니다.');
      return;
    }
    case 'link': { if (args.length < 2) throw new Error('aoz link <주소> <코드>'); await api('POST', '/link', { url: args[0], code: args[1] }); console.log('연결했습니다.'); return; }
    case 'unlink': await api('DELETE', '/link'); console.log('연결을 끊었습니다.'); return;
    default: console.log(HELP); process.exitCode = 1;
  }
}

main().catch((e) => { console.error(errorText(e)); process.exit(1); });
