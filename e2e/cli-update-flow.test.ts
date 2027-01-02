import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { browser, el } from './browser.ts';
import { eventually, fixture, project, type Daemon } from './fixture.ts';

// 진짜 데몬, 공급자, 화면을 잇는다. npm과 CLI는 임시 폴더의 가짜이고, 데몬은 루프백 밖에 연결하지 못한다.
const PKG = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', pi: '@earendil-works/pi-coding-agent' } as const;
type Name = keyof typeof PKG;
const skip = process.platform === 'win32' && '가짜 CLI가 셸 스크립트다', NEWEST = '1.2.0';
const FETCH = `const real = globalThis.fetch; globalThis.fetch = async (url, init) => { const u = new URL(url?.url ?? url);
  if (u.hostname === '127.0.0.1') return real(url, init);
  if (u.href === 'https://downloads.claude.ai/claude-code-releases/latest') return new Response('${NEWEST}');
  throw new Error('offline'); };`;
type Fixture = ReturnType<typeof fixture>;
const script = (file: string, body: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 }); };

function start(t: TestContext): Fixture {
  const f = fixture(t);
  // 바깥 패키지 관리자와 제조사 서버에 닿지 않게 한다.
  f.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(FETCH)}`;
  return f;
}
/** 기기 하나의 가짜 npm과 그것으로 설치한 CLI. 이 뒤에 켜는 데몬이 쓴다. */
function machine(f: Fixture, name: string, installed: Partial<Record<Name, string>>) {
  const at = join(f.home, `${name}-npm`), bin = join(at, 'bin'), log = join(at, 'log'), said = f.env.PATH!;
  const file = (cli: Name, x: string) => join(at, 'lib/node_modules', PKG[cli], x), put = (x: string, v = '') => writeFileSync(join(at, x), v);
  mkdirSync(bin, { recursive: true }); put('log');
  script(join(bin, 'npm'), `case "$1 $2" in
"root -g") echo "${at}/lib/node_modules"; exit 0;;
"--version ") echo 11.0.0; exit 0;;
"config get") echo undefined; exit 0;;
"view "*) [ -f "${at}/offline" ] && exit 1; echo '{"latest":"${NEWEST}","next":"9.0.0-beta.1"}'; exit 0;;
esac
for spec do :; done
echo "start $*" >> "${log}"
pkg=\${spec%@*}; dir="${at}/lib/node_modules/$pkg"
while [ -f "${at}/hold" ]; do sleep 0.05; done
if [ -f "$dir/denied" ]; then echo "end failed" >> "${log}"; echo 'npm error Logged in as gildong@corp.test token=SECRET' | tee /dev/stderr; exit 1; fi
echo "\${spec##*@}" > "$dir/version"
echo "end ok" >> "${log}"`);
  const says: Record<Name, string> = {
    claude: `[ "$1" = --version ] && { echo "$v (Claude Code)"; exit 0; }\nexec '${process.execPath}' '${join(import.meta.dirname, 'fixture-claude.cjs')}' "$@"`,
    codex: `[ "$1" = --version ] && { echo "codex-cli $v"; exit 0; }\n[ "$1 $2" = "login status" ] && { echo 'Logged in using ChatGPT'; exit 0; }\nexit 1`,
    pi: `[ "$1" = --version ] && { echo "$v"; exit 0; }\nexit 1`,
  };
  for (const [cli, v] of Object.entries(installed) as [Name, string][]) {
    script(file(cli, 'cli'), `v=$(cat '${file(cli, 'version')}')\n[ -f '${file(cli, 'broken')}' ] && [ "$v" = ${NEWEST} ] && exit 1\n${says[cli]}`);
    writeFileSync(file(cli, 'version'), v); writeFileSync(file(cli, 'package.json'), JSON.stringify({ name: PKG[cli] }));
    symlinkSync(file(cli, 'cli'), join(bin, cli));
  }
  f.env.PATH = `${bin}:${said}`;
  return {
    done: () => { f.env.PATH = said; }, put, drop: (x: string) => rmSync(join(at, x)), set: (cli: Name, x: string, v = '') => writeFileSync(file(cli, x), v),
    version: (cli: Name) => readFileSync(file(cli, 'version'), 'utf8').trim(),
    /** 설치 명령만. 조회는 적지 않는다. */
    log: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    installs: () => readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('start')).map((l) => l.split(' ').at(-1)),
  };
}
const call = (hub: Daemon, id: string, method: string, params: object = {}, status = 200, headers?: Record<string, string>) => hub.api('POST', `/devices/${id}/call`, { method, params }, status, headers);
const health = async (hub: Daemon, id: string) => (await hub.api('GET', '/state')).devices.find((d: any) => d.id === id).health;
const checked = async (hub: Daemon, id: string) => {
  await call(hub, id, 'health.check');
  await eventually(async () => { const h = await health(hub, id); return !h.busy && h.clis.codex?.versionInfo; }, '버전 확인', 20_000);
};
const task = async (hub: Daemon, id: number) => (await hub.api('GET', `/tasks/${id}`)).task;

test('화면에서 두 기기의 CLI를 확인하고, 하던 일을 지켜 예약·취소·업데이트하고, 일괄 업데이트의 실패를 그 CLI에만 둔다', { skip, timeout: 100_000 }, async (t) => {
  const f = start(t), here = machine(f, 'hub', { claude: '1.0.0', codex: '1.0.0', pi: NEWEST }), hub = await f.daemon('hub');
  here.done();
  const there = machine(f, 'far', { claude: NEWEST, codex: '1.0.0', pi: '1.0.0' }), far = await f.daemon('far');
  there.done(); there.set('codex', 'denied'); there.set('pi', 'broken');
  await hub.api('POST', '/setup', { done: true });
  const self = (await hub.api('GET', '/state')).devices[0].id, remote = (await far.api('GET', '/state')).devices[0].id;
  await far.api('POST', `/devices/${remote}/call`, { method: 'device.rename', params: { name: '먼 기기' } });
  await far.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online), '기기 연결');
  const repo = join(f.home, 'repo');
  mkdirSync(repo);
  const { id: pid } = await project(hub, self, repo, '업데이트');
  const add = async (title: string, job: string) => (await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title, instructions: `Fixture job: ${job}` })).id as number;

  await browser(f.home, hub.origin, async (b) => {
    const card = (id: string, n: number) => `#device-${id}-ai .backends > div:nth-child(${n})`, button = `${card(self, 1)} button[aria-disabled=false]`;
    await b.open('/devices');
    await b.wait(`document.querySelectorAll('.device').length === 2`, '두 기기');
    for (const id of [self, remote]) {
      await b.click(`[aria-controls="device-${id}-ai"], .device:nth-of-type(${id === self ? 1 : 2}) [data-opens=ai]`);
      await b.wait(`!!${el(`#device-${id}-ai`)}`, 'AI 도구');
      await b.button(`#device-${id}-ai .row.health button[aria-disabled=false]`, '지금 점검');
    }
    // 수동 조회: 진짜 공급자가 고른 설치 방식과 버전이 화면까지 온다.
    for (const x of ['1.0.0 → 1.2.0', '업데이트 가능 · npm']) for (const at of [card(self, 1), card(self, 2), card(remote, 2), card(remote, 3)]) await b.text(at, x);
    await b.text(card(self, 3), '최신 · npm'); await b.text(card(remote, 1), '최신 · npm');
    await b.text(card(self, 4), '설치 방식 모름');
    const first = await health(hub, self);
    assert.deepEqual([first.on, first.hours, first.autoUpdate, first.autoInstall], [true, 24, false, false], '기본은 24시간마다 확인만');
    assert.deepEqual([...here.log(), ...there.log()], [], '확인은 설치하지 않는다');

    // 하던 일이 있으면 예약하고, 취소하면 하지 않는다.
    const running = await add('하던 일', 'hold');
    await eventually(() => existsSync(join(f.gates, 'hold.started')), '작업 시작');
    await b.button(button, '업데이트'); await b.text(card(self, 1), '업데이트 예약됨');
    await b.button(button, '예약 취소'); await b.button(button, '업데이트'); await b.text(card(self, 1), '업데이트 예약됨');
    assert.equal((await task(hub, running)).status, 'running');
    assert.deepEqual(here.log(), []);
    here.put('hold');
    f.release('hold');
    await eventually(async () => (await health(hub, self)).updating === 'claude' && here.log().length === 1, '일이 끝나면 시작');
    assert.equal((await task(hub, running)).status, 'done');

    // 업데이트하는 동안 그 CLI의 새 일은 기다린다.
    await b.text(card(self, 1), '업데이트하는 중');
    assert.match((await call(hub, self, 'health.update', { backend: 'claude' }, 409)).error, /이미/);
    await call(hub, self, 'health.cancel', { backend: 'claude' }, 409);
    for (const method of ['health.update', 'health.cancel', 'health.set']) assert.match((await call(hub, self, method, { backend: 'codex', autoInstall: true }, 403, { 'x-aoz-run': 'run_1' })).error, /작업 세션/);
    const waiting = await add('기다릴 일', 'after');
    await eventually(async () => /업데이트하는 중/.test((await task(hub, waiting)).queueWait ?? ''), '대기 까닭');
    assert.equal(existsSync(join(f.gates, 'after.started')), false);
    await call(hub, self, 'health.update', { backend: 'codex' });
    assert.equal((await health(hub, self)).clis.codex.pending, true, '한 기기에서는 하나씩');
    assert.deepEqual(here.installs(), ['@anthropic-ai/claude-code@1.2.0']);
    here.drop('hold');
    await eventually(async () => (await task(hub, waiting)).status === 'done', '끝나면 이어서 시작', 20_000);
    await b.text(card(self, 2), '최신 · npm'); await b.text(card(self, 1), '최신 · npm');
    assert.deepEqual([here.version('claude'), here.version('codex')], [NEWEST, NEWEST]);
    assert.deepEqual(here.log().map((l) => l.split(' ')[0]), ['start', 'end', 'start', 'end'], '겹치지 않는다');

    // 일괄: 한쪽의 실패와 실행되지 않는 새 버전이 나머지를 막지 않는다.
    here.set('codex', 'version', '1.1.0');
    await b.button(`#device-${self}-ai .row.health button[aria-disabled=false]`, '지금 점검');
    await b.text(card(self, 2), '1.1.0 → 1.2.0');
    await b.button('.cli-all button', '모두 업데이트'); await b.button('.cli-all button', '3개 업데이트 시작');
    await eventually(async () => /일괄 업데이트 끝: 완료 1, 실패 2/.test(await b.js(`${el('.cli-all')}?.textContent ?? ''`)), '일괄 결과', 30_000);
    await b.text(card(remote, 2), '업데이트 명령이 실패했습니다(종료 코드 1)'); await b.text(card(remote, 2), '1.0.0 → 1.2.0');
    await b.text(card(remote, 3), '실행할 수 없습니다');
    assert.deepEqual(there.installs(), ['@openai/codex@1.2.0', '@earendil-works/pi-coding-agent@1.2.0']);
    assert.equal(here.version('codex'), NEWEST);
    for (const text of [JSON.stringify(await hub.api('GET', '/state')), readFileSync(join(far.data, 'health.json'), 'utf8'), await b.js(`document.body.textContent`), hub.log(), far.log()]) assert.ok(!/SECRET|gildong/.test(text), 'CLI의 출력은 나가지 않는다');
    // 실패한 것은 고친 뒤 다시 할 수 있다.
    rmSync(join(f.home, 'far-npm/lib/node_modules/@openai/codex/denied'));
    await b.button(`${card(remote, 2)} button[aria-disabled=false]`, '다시 시도'); await b.text(card(remote, 2), '최신 · npm');
    await b.wait(`!${el(card(remote, 2))}.textContent.includes('업데이트 실패')`, '지워진 실패');
  });
});

test('예전 데이터의 Claude 필수 업데이트 동의는 그것만 하고, 자동 설치는 따로 켠 뒤에만 한 번씩 한다', { skip, timeout: 100_000 }, async (t) => {
  const f = start(t), at = machine(f, 'hub', { codex: '1.0.0', pi: '1.0.0' });
  // 공식 설치 프로그램으로 받은, 더 쓸 수 없게 된 Claude Code
  const real = join(f.home, '.local/share/claude/versions/1.0.0'), link = join(f.home, '.local/bin/claude'), used = join(f.home, 'updated'), calls = join(f.home, 'claude-updates');
  script(real, `[ "$1 $2" = "update --help" ] && { echo 'Usage: claude update'; exit 0; }
[ "$1" = update ] && { echo x >> '${calls}'; touch '${used}'; exit 0; }
[ -f '${used}' ] || { echo 'This version of Claude Code is no longer supported.'; exit 1; }
[ "$1" = --version ] && { echo '${NEWEST} (Claude Code)'; exit 0; }
echo '{"loggedIn":true}'`);
  mkdirSync(dirname(link), { recursive: true }); symlinkSync(real, link); rmSync(join(f.bin, 'claude'));
  f.env.PATH = `${dirname(link)}:${f.env.PATH}`;
  // 0.8.0이 남긴 기록. 새 설정이 없다.
  mkdirSync(join(f.home, 'hub')); writeFileSync(join(f.home, 'hub/health.json'), JSON.stringify({ on: true, hours: 24, autoUpdate: true, at: null, clis: {} }));
  const hub = await f.daemon('hub'), id = (await hub.api('GET', '/state')).devices[0].id;
  await checked(hub, id);
  await eventually(async () => { const h = await health(hub, id); return !h.updating && !h.busy && h.clis.claude.versionInfo?.status === 'current'; }, '필수 업데이트', 20_000);
  const after = await health(hub, id);
  assert.equal(readFileSync(calls, 'utf8'), 'x\n', '한 번만');
  assert.deepEqual([after.autoUpdate, after.autoInstall, after.clis.claude.problem, after.clis.claude.updateError], [true, false, undefined, undefined]);
  assert.deepEqual([after.clis.codex.versionInfo.status, after.clis.codex.pending, after.clis.pi.pending], ['available', false, false]);
  await checked(hub, id);
  assert.deepEqual(at.log(), [], '새 버전은 알리기만 한다');

  // 조회하지 못하면 모르는 것이고, 설치하지 않는다.
  at.put('offline'); await checked(hub, id);
  assert.deepEqual([(await health(hub, id)).clis.codex.versionInfo.status, (await health(hub, id)).clis.codex.problem], ['unknown', undefined]);
  await call(hub, id, 'health.set', { autoInstall: true });
  assert.deepEqual(at.log(), []);
  at.drop('offline'); at.set('pi', 'denied'); await checked(hub, id);
  await eventually(async () => at.log().length === 4 && !(await health(hub, id)).updating, '켠 뒤 설치', 20_000);
  await checked(hub, id); await checked(hub, id);
  assert.deepEqual(at.installs(), ['@openai/codex@1.2.0', '@earendil-works/pi-coding-agent@1.2.0'], '실패한 버전을 되풀이하지 않는다');
  const end = await health(hub, id);
  assert.match(end.clis.pi.updateError, /종료 코드 1/); assert.equal(end.clis.codex.versionInfo.current, NEWEST);

  // 데몬을 다시 켜도 설정과 실패가 남는다.
  await hub.stop(); await hub.start();
  const again = await health(hub, id);
  assert.deepEqual([again.autoInstall, again.clis.pi.updateError], [true, end.clis.pi.updateError]);
});
