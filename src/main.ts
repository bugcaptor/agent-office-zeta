import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { reap } from './cli/orphans.ts';
import { applyUpdate, inspectUpdate } from './cli/updates/index.ts';
import { Device } from './device/device.ts';
import { HubLink } from './device/link.ts';
import { flag, guide, opHelp, OPS } from './hub/control.ts';
import { Devices } from './hub/devices.ts';
import { Engine } from './hub/engine.ts';
import { Store } from './hub/store.ts';
import { HttpHub } from './server/http.ts';
import { install, keep, NAME, service, uninstall } from './server/service.ts';
import { DaemonUpdates, gitSha } from './update/daemon.ts';
import { DATA_EPOCH } from './update/release.ts';
import { markOnceDrained, ONCE_MARKER, onceBoot } from './update/once.ts';
import { OnceDaemon } from './update/once-daemon.ts';
import { settleEnroll, UpdateSource } from './update/enroll.ts';
import { LINUX, lingers } from './update/systemd.ts';
import { dataDir, DEFAULT_PORT, errorText, log, VERSION, writeAtomic } from './util.ts';

const HELP = `Agent Office Zeta ${VERSION}

  aoz install             로그인할 때 켜지게 등록하고, 켜서 설정 화면을 연다
  aoz uninstall           등록을 풀고 끈다 (데이터는 남긴다)
  aoz serve               이 터미널에서 켠다
  aoz status              상태와 주소
  aoz update --help       데몬 업데이트의 등록과 복구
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
const { values, positionals } = parseArgs({ args: op ? [] : argv, allowPositionals: true, options: { port: { type: 'string' }, hub: { type: 'string' }, code: { type: 'string' }, 'no-open': { type: 'boolean' }, keep: { type: 'boolean' }, commit: { type: 'string' }, branch: { type: 'string' }, 'from-home': { type: 'string' }, 'service-file': { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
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
  const unset = keys.filter((k) => p[k] === undefined && (spec[k].required || spec[k].type !== 'boolean'));
  const required = unset.filter((k) => spec[k].required);
  // 폴더까지 위치 인자로 주면 기존 'task start 프로젝트 폴더 지시' 순서를 지킨다.
  const open = name === 'task start' && given.positionals.length > required.length
    ? unset : [...required, ...unset.filter((k) => !spec[k].required)];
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

async function serve(): Promise<void> {
  const once = onceBoot();
  if (!once) await settleEnroll();
  if (!once && existsSync(join(dataDir(), ONCE_MARKER))) throw new Error('이 데이터는 등록된 일회성 업데이트 시작 명령(once-serve)으로 여세요');
  if (once && (once.config.data !== dataDir() || once.config.port !== port || once.release.tip.version !== VERSION)) throw new Error('일회성 데몬 시작 설정이 맞지 않습니다');
  if (process.platform === 'darwin') process.title = NAME; // 활성 상태 보기에 "node"로 나오지 않게 한다
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  // 서비스를 다시 켤 때는 앞선 데몬이 끝나는 중일 수 있다.
  for (let i = 0; i < 10 && (await alive()); i++) await sleep(500);
  const other = await alive();
  if (other) throw new Error(`같은 데이터 폴더를 쓰는 데몬이 이미 켜져 있습니다 (pid ${other})`);
  const store = new Store();
  if (once && store.one<{ user_version: number }>('PRAGMA user_version')?.user_version !== DATA_EPOCH) throw new Error('데몬과 DB 스키마가 맞지 않습니다');
  const device = new Device({ inspect: inspectUpdate, apply: applyUpdate }), link = new HubLink(device);
  const devices = new Devices(store, device), engine = new Engine(store, devices);
  // 이 기기가 다른 허브에도 붙어 있으면 그 허브가 시킨 실행의 이벤트는 그쪽으로 보낸다.
  const local = device.onEvent, changed = device.onChange;
  device.onEvent = (runId, seq, event) => { if (store.runRow(runId)) local(runId, seq, event); else link.event(runId, seq, event); };
  device.onChange = () => { changed(); link.info(); };
  let closing = false, ownsLock = false;
  const blocker = (): string | null => closing ? '데몬이 종료 중입니다.' :
    device.busy() || store.one("SELECT 1 FROM runs WHERE status='running' LIMIT 1") || store.one("SELECT 1 FROM tasks WHERE status='running' LIMIT 1") ? '진행 중인 대화 또는 작업이 끝나기를 기다립니다.' :
      engine.updateInFlight() || devices.inFlight() || http.inFlight() ? '처리 중인 요청이 끝나기를 기다립니다.' : link.blocker();
  const updates = device.updates = new DaemonUpdates();
  const http = new HttpHub({ store, device, devices, engine, link }, port);
  devices.onChange = link.onChange = () => { engine.folders.sync(); http.broadcast({ type: 'devices' }); engine.retryIll(); };
  // 앞선 데몬이 남긴 실행을 멈춘 뒤에 새 일을 시작한다. 시험 중에는 기존 실행도 건드리지 않는다.
  const prepare = (): Promise<unknown> => Promise.all([device.detect(), reap()]);
  const start = (): void => {
    if (once) { engine.admitUpdate(); link.connect(); }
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
  updates.source = new UpdateSource({ entry, port, boot: once }, { blocker,
    suspend: () => engine.suspendAssignments(), resume: () => engine.resumeAssignments(), hold: (on) => { updates.held = on; }, close, changed: () => device.onChange() });
  const stop = (): void => close();
  process.on('SIGINT', stop); process.on('SIGTERM', stop); process.on('SIGHUP', stop);
  if (once) updates.once = new OnceDaemon(once, { blocker, suspend: () => engine.suspendAssignments(),
    resume: () => engine.resumeAssignments(), close, activate: start, changed: () => device.onChange() });
  if (once?.trial) await device.detect(); else await prepare();
  if (closing) return;
  await http.listen(!!once);
  if (closing) return;
  writeAtomic(lock, JSON.stringify({ pid: process.pid, port }));
  ownsLock = true;
  if (once && !closing) {
    engine.start(true);
    link.checkUpdateStartup();
    devices.list();
    if (store.one<{ quick_check: string }>('PRAGMA quick_check(1)')?.quick_check !== 'ok') throw new Error('새 데몬의 SQLite 무결성을 확인하지 못했습니다');
    await http.openNetwork(); // external listeners still refuse requests until durable activation
  }
  if (closing) return;
  if (once) updates.once!.startupReady(); else start();
}

const UPDATE_HELP = `데몬 업데이트 (docs/UPDATE.md)
보통은 웹의 설정 > 데몬 업데이트나 아래 register로 기준 저장소를 등록하고, 프로젝트 대화나 아래 명령으로 요청합니다.
  aoz update register [저장소] [--branch <이름>] [--commit <전체 SHA>]    켜져 있는 이 컴퓨터의 데몬에 기준을 등록하거나 바꾼다. --commit 없이는 확인만 한다
  aoz daemon update [--device <연결된 기기>] [--sha <전체 SHA>]    한 번 업데이트하도록 예약
  aoz daemon update-status [--device <연결된 기기>]    현재 SHA와 실행 결과

직접 등록하고 복구하기:
  aoz update once-init <새 경로> <공급원> --from-home <기존 데이터> --port <n> --branch <이름> --commit <전체 SHA> [--service-file <기존 등록 파일>]
  aoz update once-serve <경로>    기존 서비스 관리자에서 실행할 고정 시작 명령
  aoz update once-install <경로> | once-uninstall <경로>    로그인할 때 once-serve를 켜고 지키게 등록하거나 푼다
  aoz update once-info <경로> | once-recover <경로>`;

/** 웹 설정의 등록과 같은 일을 터미널에서 한다. 화면이 없는 서버에서는 localhost 화면을 열기 어렵다. */
async function register(given?: string): Promise<void> {
  const view = await api('GET', '/daemon-update');
  if (view.state === 'unsupported') throw new Error(view.reason);
  if (view.job?.running) throw new Error('이미 등록이나 업데이트를 하는 중입니다');
  const source = given === undefined ? view.source : existsSync(given) ? resolve(given) : given, branch = values.branch ?? view.branch;
  const tip = await api('POST', '/daemon-update/check', { source, branch });
  console.log(`저장소   ${tip.remote}\n브랜치   ${tip.branch}\n커밋     ${tip.sha} (${tip.version})`);
  if (tip.status === 'blocked') throw new Error(tip.detail);
  if (values.commit === undefined) {
    const again = ['aoz update register', ...(given === undefined ? [] : [`'${source.replaceAll("'", "'\\''")}'`]), ...(values.branch ? ['--branch', values.branch] : []), '--commit', tip.sha, ...(values.port ? ['--port', values.port] : [])].join(' ');
    const hub = view.state === 'ready' && (await api('GET', '/state')).link.url;
    console.log(`\n이 저장소의 코드가 이 컴퓨터에서 내 권한으로 실행됩니다.${hub ? ` 등록하면 연결된 허브(${hub})의 대화에서도 이 컴퓨터의 업데이트를 요청할 수 있습니다.` : ''} 맞으면 아래 명령으로 등록하세요.\n  ${again}`);
    return;
  }
  if (values.commit !== tip.sha) throw new Error('적은 커밋이 지금 브랜치의 최신 커밋과 다릅니다. --commit 없이 다시 확인하세요');
  await api('PUT', '/daemon-update', { source, branch, sha: tip.sha });
  if (view.state === 'registered') { console.log('기준을 바꿨습니다.'); return; }
  console.log('등록합니다. 하던 일이 끝나기를 기다린 뒤 1분쯤 끊깁니다. 이 명령을 멈춰도 등록은 계속됩니다.');
  for (let said = '', lost = 0; ; await sleep(500)) {
    const v = await api('GET', '/daemon-update').catch(() => null);
    if (!v) { if (++lost > 600) throw new Error(`데몬이 다시 켜지지 않습니다. ${service(entry, port).logs}`); continue; }
    lost = 0;
    if (v.job?.failed) throw new Error(v.job.detail ?? '등록하지 못했습니다');
    if (v.state === 'registered' && !v.job?.running) { console.log(`등록했습니다. 다음부터는 대화에서 요청하거나 aoz daemon update로 업데이트합니다.${v.job?.detail ? `\n${v.job.detail}` : ''}`); return; }
    if (v.job?.detail && v.job.detail !== said) console.log(said = v.job.detail);
  }
}

async function runUpdate(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (values.help || !action) { console.log(UPDATE_HELP); return; }
  if (process.env.AOZ_RUN) throw new Error('작업 세션에서 업데이트 변경 명령을 실행할 수 없습니다');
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
    process.env.AOZ_HOME = config.data; // the service definition records it
    const s = service(config.entry, config.port, process.platform, root), why = action === 'once-install' && s.unusable?.();
    if (why) throw new Error(why);
    if (action === 'once-install') install(s); else await stopOnce(root, config, () => uninstall(s));
    console.log(`${action === 'once-install' ? '등록하고 켰습니다' : '등록을 풀고 껐습니다'}: ${s.file}`);
    return;
  }
  if (action === 'register' && rest.length <= 1) return register(rest[0]);
  if (action === 'once-info' && rest.length === 1) return print((await import('./update/once.ts')).onceInfo(rest[0]));
  if (action === 'once-recover' && rest.length === 1) return print(await (await import('./update/once.ts')).recoverOnce(rest[0]));
  if (action === 'once-enroll' && rest.length === 1) return (await import('./update/enroll.ts')).enrollWorker(rest[0]);
  if (action === 'once-worker' && rest.length >= 1 && rest.length <= 2) return (await import('./update/once.ts')).onceWorker(rest[0], rest[1]);
  throw new Error(UPDATE_HELP);
}

async function main(): Promise<void> {
  if (op) return runOp(op.name, op.args);
  const [command, ...args] = positionals;
  if (command === 'update') return runUpdate(args);
  if (values.help || !command) { console.log(HELP); return; }
  if (command === 'serve' && values.keep) await settleEnroll();
  if (existsSync(join(dataDir(), ONCE_MARKER)) && (command === 'install' || command === 'uninstall' || values.keep))
    throw new Error('업데이트용으로 등록된 설치는 기존 로그인 서비스를 등록하거나 해제하지 않습니다');
  switch (command) {
    case 'serve': return values.keep ? keep(entry, port) : serve();
    case 'guide': console.log(guide(`node ${/[^\w/.\\:-]/.test(entry) ? JSON.stringify(entry) : entry}`)); return;
    case 'install': {
      if (!!values.hub !== !!values.code) throw new Error('--hub와 --code는 함께 써야 합니다');
      const s = service(entry, port), why = s.unusable?.();
      if (why) throw new Error(why);
      s.stop();
      await stopDaemon();
      install(s);
      console.log(`등록했습니다: ${s.file}`);
      if (LINUX && !lingers()) console.log('로그아웃하면 데몬도 꺼집니다. 계속 켜 두려면 loginctl enable-linger를 실행하세요.');
      for (let i = 0; i < 40; i++) {
        const st = await api('GET', '/state').catch(() => null);
        if (!st) { await sleep(500); continue; }
        if (values.hub) { await api('POST', '/link', { url: values.hub, code: values.code }); console.log('허브에 연결했습니다. 이제 허브 화면에서 이 컴퓨터를 쓸 수 있습니다.'); return; }
        console.log(openBrowser(st.urls[0]) ? `브라우저에서 이어서 설정하세요: ${st.urls[0]}` : `이 컴퓨터의 브라우저에서 여세요: ${st.urls[0]}\n브라우저가 없으면 aoz tailnet on 으로 열고 다른 기기에서 접속하세요.`);
        return;
      }
      throw new Error(`아직 응답이 없습니다. ${s.logs}`);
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
      for (const d of s.devices) console.log(`${d.online ? '●' : '○'} ${d.name}${d.self ? ' (이 컴퓨터)' : ''}  ${d.version}  ${d.backends.filter((b: any) => b.ready).map((b: any) => b.id).join(', ')}`);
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
