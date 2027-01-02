import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, beforeEach, test, type TestContext } from 'node:test';
import type { CliId, RunEvent } from '../src/cli/types.ts';
import type { CliUpdater, HealthHost, VersionInfo } from '../src/device/health.ts';
import { eventually, fixture, pretend } from './fixture.ts';

// 실제 CLI와 설치 프로그램은 부르지 않는다. 데이터, 홈, 실행 파일이 모두 이 임시 폴더에 있다.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-cli-update-'))), bin = join(home, 'bin'), gate = join(home, 'gate'), posix = process.platform !== 'win32';
mkdirSync(bin);
Object.assign(process.env, { AOZ_HOME: join(home, 'data'), HOME: home, USERPROFILE: home, PATH: [bin, '/usr/bin', '/bin'].join(delimiter) });
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
beforeEach(() => { for (const x of ['data', 'gate', 'started', 'updated']) rmSync(join(home, x), { recursive: true, force: true }); });
const script = (file: string, body: string) => writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
// 흔한 설치 위치도 찾으므로 진짜 CLI를 모두 가린다.
if (posix) for (const name of ['claude', 'codex', 'pi', 'agy']) script(join(bin, name), 'exit 1');

const { HealthMonitor, publicHealth, unwell } = await import('../src/device/health.ts');
const { Device } = await import('../src/device/device.ts'), { HttpError } = await import('../src/util.ts');
type Look = NonNullable<ConstructorParameters<typeof HealthMonitor>[1]>;
const HOUR = 3_600_000, MIN = 60_000;
const has = (status: VersionInfo['status'], current: string, latest?: string): VersionInfo => ({ current, method: 'npm', status, ...(latest && { latest }) });
const turn = () => new Promise((ok) => setImmediate(ok));
function latch(): { done: Promise<void>; open: () => void } { let open!: () => void; const done = new Promise<void>((ok) => { open = ok; }); return { done, open }; }

/** 설치된 버전과 최신 버전을 기억하는 대역. apply는 hold를 풀 때까지 끝나지 않는다. */
function setup(installed: Partial<Record<CliId, [string, string]>> = { codex: ['1.0.0', '1.1.0'] }) {
  const s = {
    now: Date.now(), installed, using: new Set<CliId>(), inspected: 0, applied: [] as CliId[], expected: [] as VersionInfo[], looked: 0, most: 0,
    hold: undefined as Promise<void> | undefined, finding: {} as Awaited<ReturnType<Look>>, offline: false, install: (cli: CliId) => { s.installed[cli]![0] = s.installed[cli]![1]; },
  };
  const info = (cli: CliId) => { const [current, latest] = s.installed[cli]!; return has(current === latest ? 'current' : 'available', current, latest); };
  let running = 0;
  const updater: CliUpdater = {
    inspect: async (cli) => { s.inspected++; if (s.offline) throw new Error('getaddrinfo ENOTFOUND'); return info(cli); },
    apply: async (cli, expected) => {
      s.applied.push(cli); s.expected.push(expected); s.most = Math.max(s.most, ++running);
      try { await s.hold; s.install(cli); return info(cli); } finally { running--; }
    },
  };
  const host: HealthHost = { detect: async () => {}, using: (cli) => s.using.has(cli), version: (cli) => s.installed[cli]?.[0], changed: () => {} };
  const look: Look = async (cli) => { s.looked++; return s.installed[cli] ? s.finding : null; };
  const create = () => new HealthMonitor(host, look, () => s.now, updater);
  return Object.assign(s, { create, m: create() });
}
const idle = (m: InstanceType<typeof HealthMonitor>) => eventually(() => !m.view().updating && !m.view().busy, '업데이트와 점검 끝');

test('최신 버전은 24시간마다 조회하고, 사람이 누르면 바로 보며, 문제로 자주 점검해도 조회는 늘지 않는다', async () => {
  const s = setup(), { m } = s;
  const tick = async () => { const before = s.inspected; m.tick(); await idle(m); return s.inspected - before; };
  assert.equal(m.view().autoInstall, false);
  await m.check(false);
  assert.deepEqual(m.view().clis.codex!.versionInfo, has('available', '1.0.0', '1.1.0'));
  assert.equal(m.view().clis.codex!.pending, false);
  assert.equal(s.inspected, 1);
  await m.check(false); assert.equal(s.inspected, 1, '때가 되지 않았다');
  await m.check(); assert.equal(s.inspected, 2, '수동 확인');
  s.now += 23 * HOUR; assert.equal(await tick(), 0);
  s.now += HOUR; assert.equal(await tick(), 1);
  s.finding = { problem: '로그인되어 있지 않습니다', blocked: true };
  await m.check();
  const looked = s.looked;
  s.now += 31 * MIN; assert.equal(await tick(), 0);
  assert.ok(s.looked > looked, '로그인은 다시 본다');
  m.set({ on: false }); s.now += 100 * HOUR; assert.equal(await tick(), 0);
  assert.deepEqual(s.applied, [], '허락하지 않으면 설치하지 않는다');
  assert.equal(s.create().view().clis.codex!.versionInfo!.latest, '1.1.0', '다시 켜도 남는다');
});

test('조회에 실패하면 모르는 것으로 두고 작업을 막지 않는다', async () => {
  const s = setup(), { m } = s;
  s.offline = true;
  await m.check();
  const c = m.view().clis.codex!;
  assert.deepEqual([c.versionInfo!.status, c.versionInfo!.current, c.problem, c.blocked], ['unknown', '1.0.0', undefined, undefined]);
  assert.ok(!JSON.stringify(c).includes('ENOTFOUND'));
  assert.equal(unwell({ health: publicHealth(m.view()) }, 'codex'), undefined);
  await assert.rejects(m.update('codex'), /직접 업데이트/);
  s.offline = false; await m.check();
  s.offline = true; await m.update('codex');
  assert.match(m.view().clis.codex!.updateError!, /최신 버전을 확인하지 못해/);
  assert.deepEqual(s.applied, []);
});

test('업데이트는 겹치지 않고, 하는 동안 그 CLI만 새 일을 막으며, 끝나면 버전과 실행을 다시 본다', async () => {
  const s = setup({ codex: ['1.0.0', '1.1.0'], pi: ['1.0.0', '2.0.0'] }), { m } = s, hold = latch();
  await m.check();
  s.hold = hold.done;
  const job = m.update('codex');
  await eventually(() => s.applied.length, '설치 시작');
  assert.deepEqual(s.expected[0], has('available', '1.0.0', '1.1.0'));
  await assert.rejects(m.update('codex'), (e: any) => e.status === 409 && /이미/.test(e.message));
  assert.throws(() => m.cancel('codex'), /취소할 수 없습니다/);
  await m.update('pi'); // 다른 CLI는 차례를 기다린다
  assert.deepEqual([m.view().updating, m.view().clis.pi!.pending, m.active], ['codex', true, 'codex']);
  const device = { health: publicHealth(m.view()) };
  assert.match(unwell(device, 'codex')!, /업데이트하는 중/);
  assert.equal(unwell(device, 'pi'), undefined);
  assert.match(unwell({ health: publicHealth({ ...m.view(), on: false }) }, 'codex')!, /업데이트하는 중/, '정기 점검을 꺼도 막는다');
  let passed = false; const waiting = m.settled('codex').then(() => { passed = true; }), stop = new AbortController(), stopped = m.settled('codex', stop.signal);
  stop.abort(); await stopped; await m.settled('pi');
  assert.equal(passed, false);
  const checking = m.check(); await turn();
  hold.open(); await job; await waiting; await checking; await eventually(() => s.applied.length === 2, '다음 차례'); await idle(m);
  assert.deepEqual([s.applied, s.most], [['codex', 'pi'], 1]);
  assert.deepEqual([m.view().clis.codex!.versionInfo, m.view().clis.pi!.versionInfo], [has('current', '1.1.0', '1.1.0'), has('current', '2.0.0', '2.0.0')]);
  assert.ok(!m.view().clis.codex!.updateError && !m.view().clis.pi!.pending);
});

test('쓰는 중이면 예약했다가 끝난 뒤 하고, 취소할 수 있으며, 데몬을 다시 켜도 예약이 남는다', async () => {
  const s = setup(), { m } = s;
  await m.check();
  s.using.add('codex');
  await m.update('codex'); await m.update('codex');
  assert.equal(m.view().clis.codex!.pending, true);
  assert.equal(unwell({ health: publicHealth(m.view()) }, 'codex'), undefined, '예약만으로는 막지 않는다');
  m.freed(); m.tick(); assert.deepEqual(s.applied, []);
  assert.equal(m.cancel('codex').clis.codex!.pending, false);
  m.cancel('codex');
  s.using.clear(); m.tick(); await idle(m); assert.deepEqual(s.applied, []);
  s.using.add('codex'); await m.update('codex');
  const again = s.create();
  assert.equal(again.view().clis.codex!.pending, true);
  s.using.clear();
  m.stop(); m.freed(); assert.equal(m.view().updating, undefined, '꺼지는 중에는 시작하지 않는다');
  again.freed(); assert.equal(again.view().updating, 'codex'); await idle(again);
  assert.deepEqual(s.applied, ['codex']);
});

test('실패, 그대로인 버전, 실행할 수 없는 새 버전을 업데이트 오류로 보이고, 고치면 지운다', async () => {
  const s = setup(), { m } = s, error = () => m.view().clis.codex!.updateError;
  await m.check();
  // 우리가 쓴 까닭은 계정과 경로를 빼고 보이고, 그 밖의 오류는 CLI의 말이 섞일 수 있어 종류만 보인다.
  s.install = () => { throw new HttpError(502, `EACCES ${home}/lib C:\\Users\\Gildong\\x /home/gildong/y https://me:secret@registry.test/x gildong@corp.test\n둘째 줄`); };
  await m.update('codex');
  assert.match(error()!, /^업데이트하지 못했습니다: EACCES ~\/lib/);
  for (const x of [home, 'secret', '둘째 줄', /gildong/i]) assert.ok(typeof x === 'string' ? !error()!.includes(x) : !x.test(error()!), String(x));
  for (const [e, say] of [[new Error('npm error Logged in as gildong@corp.test token=secret'), /^업데이트하지 못했습니다: 알 수 없는 오류$/], [Object.assign(new Error('spawn /secret/codex EACCES'), { code: 'EACCES' }), /시스템 오류\(EACCES\)$/], ['secret', /알 수 없는 오류$/]] as const) {
    s.install = () => { throw e; };
    await m.update('codex'); assert.match(error()!, say);
  }
  assert.ok(!readFileSync(join(home, 'data/health.json'), 'utf8').includes('secret'));
  for (const x of [home, 'secret']) assert.ok(!error()!.includes(x), x);
  s.install = () => {};
  await m.update('codex'); assert.match(error()!, /1\.0\.0 그대로/);
  s.install = () => { s.installed.codex![0] = '1.0.5'; };
  await m.update('codex'); assert.match(error()!, /1\.0\.5.*예상한 1\.1\.0/);
  s.install = () => { s.installed.codex![0] = '1.1.0'; s.finding = { problem: '버전 확인에 실패했습니다. 설치 상태를 확인하세요' }; };
  await m.update('codex'); assert.match(error()!, /실행을 확인하지 못했습니다/);
  assert.equal(s.create().view().clis.codex!.updateError, error());
  s.finding = {}; await m.check();
  assert.equal(error(), undefined);
  s.installed.codex = ['1.1.0', '1.2.0']; await m.check();
  s.install = () => { s.installed.codex![0] = '1.2.0'; s.finding = { problem: '로그인되어 있지 않습니다', blocked: true }; };
  await m.update('codex'); assert.equal(error(), undefined, '로그인은 업데이트의 실패가 아니다');
  assert.equal(m.view().clis.codex!.blocked, true);
});

test('최신판 자동 설치는 따로 허락해야 하고, 실패하거나 취소한 버전을 되풀이하지 않는다', async () => {
  const s = setup(), { m } = s;
  m.set({ autoUpdate: true }); await m.check(); await idle(m);
  assert.deepEqual([m.view().autoUpdate, m.view().autoInstall, s.applied], [true, false, []], 'Claude 강제 업데이트 동의와 다르다');
  assert.throws(() => m.set({ autoInstall: 'yes' }), /true나 false/);
  s.using.add('codex');
  m.set({ autoInstall: true }); assert.equal(m.view().clis.codex!.pending, true);
  m.set({ autoInstall: false }); assert.equal(m.view().clis.codex!.pending, false, '허락을 거두면 그 예약도 거둔다');
  await m.update('codex'); m.set({ autoInstall: true }); m.set({ autoInstall: false });
  assert.equal(m.view().clis.codex!.pending, true, '사람이 한 예약은 남는다');
  m.cancel('codex');
  m.set({ autoInstall: true }); m.cancel('codex'); await m.check();
  assert.equal(m.view().clis.codex!.pending, false, '취소한 버전');
  s.using.clear(); s.installed.codex![1] = '1.2.0'; s.install = () => { throw new HttpError(502, '실패'); };
  await m.check(); await idle(m); await m.check(); await idle(m);
  assert.deepEqual(s.applied, ['codex']);
  assert.match(m.view().clis.codex!.updateError!, /실패/);
  assert.equal(s.create().view().autoInstall, true);
});

test('기다리던 Claude 필수 업데이트는 그사이 고쳐졌으면 거두고, 새 버전의 설치로 넓히지 않는다', async () => {
  const s = setup({ claude: ['1.0.0', '1.1.0'] });
  s.m.set({ autoUpdate: true });
  const file = join(home, 'data/health.json'); writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pending: [['claude', 'retired']] }));
  const later = s.create();
  await later.check(); await idle(later);
  assert.deepEqual([later.view().clis.claude!.pending, later.view().clis.claude!.versionInfo!.status, s.applied], [false, 'available', []]);
});

test('터미널에서 바꾼 버전은 다음 조회 때가 아니어도 점검하면 보인다', async () => {
  const s = setup(), { m } = s;
  await m.check(); s.installed.codex![0] = '1.1.0';
  await m.check(false);
  assert.deepEqual([m.view().clis.codex!.versionInfo!.status, s.inspected], ['current', 2]);
  await m.check(false); assert.equal(s.inspected, 2);
});

test('기기가 보낸 버전 정보는 아는 것만 남기고, 예전 기기의 값에는 더하지 않는다', () => {
  const at = Date.now(), old = { on: true, hours: 24, autoUpdate: false, at, next: at, busy: false, clis: { claude: { at } } };
  assert.deepEqual(publicHealth(old), old);
  const sent = (more: object) => publicHealth({ ...old, autoInstall: true, clis: { claude: { at, ...more } } })!.clis.claude;
  assert.deepEqual(sent({ versionInfo: { ...has('available', '1', '2'), token: 's' }, pending: true, updateError: 'x'.repeat(999) }), { at, versionInfo: has('available', '1', '2'), pending: true, updateError: `${'x'.repeat(300)}…` });
  for (const versionInfo of ['x', {}, { ...has('current', '1'), status: 'odd' }, { ...has('current', '1'), current: 1 }]) assert.deepEqual(sent({ versionInfo, pending: 'yes', updateError: {} }), { at });
});

const ENDED = (events: RunEvent[]) => events.find((e) => e.t === 'end') as Extract<RunEvent, { t: 'end' }> | undefined;
const RUN = `[ "$1" = auth ] && { echo '{"loggedIn":true}'; exit 0; }
cat > /dev/null; touch ${home}/started
while [ -n "$AOZ_RUN" ] && [ ! -f ${gate} ]; do sleep 0.02; done
echo '{"type":"result","subtype":"success","session_id":"s","result":"done"}'`;
function local(t: TestContext, updater?: CliUpdater) {
  const device = new Device(updater), events = new Map<string, RunEvent[]>();
  device.onEvent = (id, _, e) => { events.set(id, [...(events.get(id) ?? []), e]); };
  t.after(() => device.stopAll());
  return { device, view: () => device.info().health!, run: (runId: string) => { events.set(runId, []); void device.call('run.start', { runId, backend: 'claude', mode: 'chat', projectId: 'p', prompt: 'x' }); return () => ENDED(events.get(runId)!); } };
}

test('기기 명령: 도는 실행이 끝나면 예약을 시작하고, 새 실행은 업데이트가 끝난 뒤의 CLI로 돈다', { skip: !posix, timeout: 30_000 }, async (t) => {
  const version = (v: string) => script(join(bin, 'claude'), `[ "$1" = --version ] && { echo ${v}; exit 0; }\n${RUN}`), hold = latch();
  let at = '1.0.0', applying = false; version(at);
  const inspect = async (cli: CliId): Promise<VersionInfo> => cli === 'claude' ? has(at === '2.0.0' ? 'current' : 'available', at, '2.0.0') : has('manual', '');
  const { device, view, run } = local(t, { inspect, apply: async (cli) => { applying = true; await hold.done; version(at = '2.0.0'); return inspect(cli); } });
  await device.call('health.check', {});
  await eventually(() => view().clis.claude?.versionInfo && !view().busy, '점검');
  for (const method of ['health.update', 'health.cancel']) await assert.rejects(device.call(method, { backend: 'openrouter' }), (e: any) => e.status === 400);
  await assert.rejects(device.call('health.update', { backend: 'codex' }), (e: any) => e.status === 409);
  const first = run('first');
  await eventually(() => existsSync(join(home, 'started')), '실행 시작');
  assert.equal((await device.call('health.update', { backend: 'claude' }) as any).clis.claude.pending, true);
  assert.equal((await device.call('health.cancel', { backend: 'claude' }) as any).clis.claude.pending, false);
  await device.call('health.update', { backend: 'claude' });
  let atEnd: string | undefined; const on = device.onEvent;
  device.onEvent = (id, n, e) => { if (e.t === 'end' && id === 'first') atEnd = view().updating; on(id, n, e); };
  writeFileSync(gate, '');
  assert.equal((await eventually(first, '첫 실행 끝')).ok, true);
  assert.equal(atEnd, 'claude', '끝난 것을 알릴 때는 이미 새 일을 막는다');
  await eventually(() => applying, '설치 시작');
  assert.equal(device.busy(), true);
  rmSync(join(home, 'started'));
  const second = run('second'), third = run('third');
  await device.call('run.stop', { runId: 'third' });
  assert.equal((await eventually(third, '멈춘 실행')).error, '중단됨');
  assert.deepEqual([second(), existsSync(join(home, 'started'))], [undefined, false], '업데이트를 기다린다');
  hold.open();
  assert.equal((await eventually(second, '둘째 실행 끝')).ok, true);
  assert.deepEqual([view().updating, view().clis.claude!.versionInfo!.current, device.info().backends[0].detail, view().clis.claude!.updateError], [undefined, '2.0.0', '2.0.0', undefined]);
  assert.equal((await device.call('health.set', { autoInstall: true }) as any).autoInstall, true);
});

test('버전 조회가 없어도 더 쓸 수 없는 Claude의 업데이트는 전처럼 된다', { skip: !posix, timeout: 30_000 }, async (t) => {
  const dir = join(home, '.local/share/claude/versions'), file = join(dir, 'x');
  mkdirSync(dir, { recursive: true }); rmSync(join(bin, 'claude')); symlinkSync(file, join(bin, 'claude'));
  script(file, `[ "$1" = update ] && { touch ${home}/updated; exit 0; }\n[ -f ${home}/updated ] || { echo 'This version of Claude Code is no longer supported.'; exit 1; }\n[ "$1" = --version ] && { echo 3.0.0; exit 0; }\n${RUN}`);
  const { device, view } = local(t);
  await device.health.check();
  assert.deepEqual([view().clis.claude!.update, view().clis.claude!.versionInfo], ['available-here', undefined]);
  await device.health.update('claude');
  assert.ok(existsSync(join(home, 'updated')));
  assert.deepEqual([view().clis.claude!.problem, view().clis.claude!.updateError, view().updating], [undefined, undefined, undefined]);
});

test('더 쓸 수 없는 Claude도 낮은 버전으로 바뀔 수 있으면 자동으로도 눌러도 하지 않고 사람에게 맡긴다', { skip: !posix, timeout: 30_000 }, async (t) => {
  const dir = join(home, '.local/share/claude/versions'), file = join(dir, 'x');
  mkdirSync(dir, { recursive: true }); rmSync(join(bin, 'claude'), { force: true }); symlinkSync(file, join(bin, 'claude'));
  script(file, `[ "$1" = update ] && { touch ${home}/updated; exit 0; }\necho 'This version of Claude Code is no longer supported.'; exit 1`);
  const unread = { current: '', method: 'native:latest', status: 'unknown' } as VersionInfo;
  for (const info of [{ ...unread, status: 'manual', detail: '조직 정책' }, { ...unread, method: 'native:stable' }, { ...unread, current: '1.0.0' }, { ...unread, current: '1.0.0', latest: '0.9.0', method: 'native:stable', status: 'current' }] as VersionInfo[]) {
    rmSync(join(home, 'data'), { recursive: true, force: true });
    const { device, view } = local(t, { inspect: async () => info, apply: () => assert.fail('설치하면 안 된다') });
    await device.call('health.set', { autoUpdate: true }); await device.health.check(); await eventually(() => !view().updating && !view().busy, '점검');
    assert.deepEqual([view().clis.claude!.update, view().clis.claude!.pending], ['required', false], JSON.stringify(info));
    await assert.rejects(device.call('health.update', { backend: 'claude' }), (e: any) => e.status === 409);
    assert.equal(existsSync(join(home, 'updated')), false, JSON.stringify(info));
  }
  rmSync(join(home, 'data'), { recursive: true, force: true });
  const { device } = local(t, { inspect: async () => unread, apply: () => assert.fail('견줄 수 없다') });
  await device.health.check(); await device.health.update('claude');
  assert.ok(existsSync(join(home, 'updated')), '최신 채널이면 전처럼 살린다');
});

test('HTTP: 인증과 연결을 지키고, 예전 기기에는 모르는 명령을 보내지 않으며, 업데이트하는 기기의 작업은 기다린다', { timeout: 55_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), sent: string[] = [], at = Date.now();
  await hub.api('POST', '/setup', { done: true });
  const health = (more: object = {}) => ({ on: true, hours: 24, autoUpdate: false, at, next: at + HOUR, busy: false, clis: { claude: { at, pending: false, versionInfo: has('available', '1', '2') } }, ...more });
  const claude = { id: 'claude', label: 'Claude Code', kind: 'cli', ready: true, detail: '1' }, info = { backends: [claude], folders: [{ id: 'dir', name: 'x', path: '/x', access: 'work' }] };
  const answer = (id: string) => (m: any) => { sent.push(`${id} ${m.method}`); return m.method === 'run.start' ? { value: null } : { value: { echo: m.params } }; };
  await pretend(t, hub, 'dev_old', { ...info, health: health() }, answer('old'));
  const ws = await pretend(t, hub, 'dev_new', { ...info, health: health({ autoInstall: false, updating: 'claude' }) }, answer('new'));
  const call = (id: string, method: string, params: object, status = 200) => hub.api('POST', `/devices/${id}/call`, { method, params }, status);
  const shown = await eventually(async () => { const d = (await hub.api('GET', '/state')).devices; return d.filter((x: any) => x.online).length === 3 && d; }, '기기 연결');
  assert.deepEqual(shown.find((d: any) => d.id === 'dev_new').health.clis.claude, health().clis.claude);
  assert.deepEqual(await call('dev_new', 'health.cancel', { backend: 'claude' }), { echo: { backend: 'claude' } });
  await call('dev_new', 'health.set', { autoInstall: true });
  await call('dev_old', 'health.update', { backend: 'claude' }); await call('dev_old', 'health.set', { autoUpdate: true });
  for (const [method, params] of [['health.cancel', { backend: 'claude' }], ['health.set', { autoInstall: true }]] as const) assert.match((await call('dev_old', method, params, 409)).error, /AOZ를 업데이트/);
  assert.deepEqual(sent.filter((x) => x.includes('health')), ['new health.cancel', 'new health.set', 'old health.update', 'old health.set']);
  assert.equal((await hub.request('POST', '/devices/dev_new/call', { method: 'health.cancel', params: { backend: 'claude' } }, { origin: 'http://evil.test' })).status, 403);
  await call('dev_none', 'health.cancel', { backend: 'claude' }, 503);
  // 이 컴퓨터의 데몬도 같은 명령을 받는다.
  const self = shown.find((d: any) => d.self).id;
  assert.equal((await call(self, 'health.set', { autoInstall: true })).autoInstall, true);
  assert.equal(JSON.parse(readFileSync(join(hub.data, 'health.json'), 'utf8')).autoInstall, true);

  const { id } = await hub.api('POST', '/projects', { name: '업데이트 대기', backend: 'claude', device_id: self, folders: [{ device_id: 'dev_new', folder_id: 'dir', label: 'far' }] });
  const { id: task } = await hub.api('POST', `/projects/${id}/tasks`, { title: '대기', instructions: 'Fixture job: x', folder: 'far' });
  await new Promise((ok) => setTimeout(ok, 500));
  assert.equal((await hub.api('GET', `/tasks/${task}`)).task.status, 'queued');
  assert.ok(!sent.includes('new run.start'));
  assert.ok(!JSON.stringify(await hub.api('GET', `/projects/${id}/messages`)).includes('cannot run'), '곧 풀릴 대기로 총괄을 부르지 않는다');
  ws.send(JSON.stringify({ t: 'info', info: { id: 'dev_new', name: 'dev_new', platform: 'linux', version: '0', workspaceLeases: 1, ...info, health: health({ autoInstall: false }) } }));
  await eventually(() => sent.includes('new run.start'), '업데이트가 끝나면 시작');
});
