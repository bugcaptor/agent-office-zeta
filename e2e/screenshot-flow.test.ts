import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { ServerResponse, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { MAX_SCREENSHOT } from '../src/device/screenshot.ts';
import { Devices } from '../src/hub/devices.ts';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { browser, el } from './browser.ts';
import { png } from './fixture-artifact.ts';
import { screen, standIn } from './fixture-screen.ts';
import { eventually, fixture, pretend, type Daemon } from './fixture.ts';

// 진짜 화면은 찍지 않는다. 데몬, 기기 연결, 브라우저는 진짜이고 화면은 데몬마다 만든 그림이다.
const posix = process.platform === 'win32' && '대역 화면이 셸 스크립트다';
const web = (hub: Daemon) => ({ origin: hub.origin, 'sec-fetch-site': 'same-origin' });
const ask = (hub: Daemon, id: string, headers: Record<string, string> = web(hub)) => hub.request('POST', `/devices/${id}/screenshot`, {}, headers);
const refused = async (r: Response, status: number, message: RegExp) => {
  const text = await r.text();
  assert.equal(r.status, status, text);
  assert.match(r.headers.get('content-type')!, /^application\/json/);
  assert.deepEqual(Object.keys(JSON.parse(text)), ['error']);
  assert.match(JSON.parse(text).error, message);
};

async function pair(t: TestContext) {
  const f = fixture(t);
  standIn(f.env);
  const [hub, device] = await Promise.all([f.daemon('hub'), f.daemon('device')]), here = screen(hub.data), there = screen(device.data);
  await hub.api('POST', '/setup', { done: true });
  const [local, remote] = await Promise.all([hub, device].map(async (d) => (await d.api('GET', '/state')).devices[0].id as string));
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const online = (value: boolean) => eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online === value), `기기 online=${value}`);
  await online(true);
  return { f, hub, device, here, there, local, remote, online };
}

/** 폴더 안의 모든 파일에서 그림이나 그 base64를 찾는다. */
function traces(dir: string, images: Buffer[]): string[] {
  // 줄바꿈 자리와 상관없이 찾도록 그림마다의 가운데 조각만 본다.
  const parts = images.flatMap((b) => { const at = Math.floor(b.length / 6) * 3, cut = b.subarray(at, at + 30); return [cut, Buffer.from(cut.toString('base64'))]; });
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
    .filter((file) => { let b: Buffer; try { b = readFileSync(file); } catch { return false; } return parts.some((p) => b.includes(p)); });
}

test('허브와 원격 기기의 화면을 그림 그대로 주고, 화면에서 온 요청이 아니면 찍지 않는다', { timeout: 60_000, skip: posix }, async (t) => {
  const { hub, device, here, there, local, remote, online } = await pair(t);
  const mine = png(320, 200, [10, 120, 60]), theirs = png(300, 180, [200, 30, 90]);
  here.show(mine); there.show(theirs);
  for (const [id, image] of [[local, mine], [remote, theirs]] as const) {
    const r = await ask(hub, id);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('content-disposition'), null);
    assert(Buffer.from(await r.arrayBuffer()).equals(image));
  }
  // 인증서 없이 http로 연 tailnet 주소에서는 브라우저가 Sec-Fetch-Site를 붙이지 않는다.
  assert.equal((await ask(hub, remote, { origin: hub.origin })).status, 200);
  const before = [here.shots(), there.shots()];

  for (const id of [local, remote]) {
    await refused(await ask(hub, id, { ...web(hub), 'x-aoz': '' }), 403, /x-aoz/);
    await refused(await ask(hub, id, { ...web(hub), origin: 'https://evil.example' }), 403, /다른 사이트/);
    await refused(await ask(hub, id, { ...web(hub), 'sec-fetch-site': 'same-site' }), 403, /브라우저/);
    await refused(await ask(hub, id, {}), 403, /브라우저/);
    await refused(await ask(hub, id, { ...web(hub), 'x-aoz-run': 'run_1' }), 403, /작업 세션/);
    await refused(await hub.request('POST', `/devices/${id}/call`, { method: 'screen.capture' }, web(hub)), 400, /부를 수 없는/);
    await refused(await hub.request('GET', `/devices/${id}/screenshot`), 404, /없는 주소/);
  }
  await refused(await hub.request('POST', `/devices/${remote}/screenshot`, { x: 'x'.repeat(2000) }, web(hub)), 413, /너무 큽니다/);
  await refused(await ask(hub, 'dev_nobody'), 404, /없는 기기/);
  // 기기는 허브를 볼 수 없다. 허브에 페어링한 다른 기기도 마찬가지다.
  await refused(await ask(device, local), 404, /없는 기기/);
  // 기기에 보낸 값으로 도구나 경로를 바꿀 수 없다.
  const r = await hub.request('POST', `/devices/${remote}/screenshot`, { platform: 'linux', find: '/bin/sh', temp: '/', file: '/etc/passwd' }, web(hub));
  assert(Buffer.from(await r.arrayBuffer()).equals(theirs));
  assert.deepEqual([here.shots(), there.shots() - 1], before, '거절한 요청은 찍지 않는다');

  // 한 기기에서 한 번에 하나만. 다른 기기는 기다리지 않는다.
  writeFileSync(there.hold, '');
  const first = ask(hub, remote);
  await eventually(() => there.shots() === before[1] + 2, '원격 캡처 시작');
  await refused(await ask(hub, remote), 429, /이미 캡처/);
  assert.equal((await ask(hub, local)).status, 200);
  rmSync(there.hold);
  assert.equal((await first).status, 200);

  // 기기의 사정을 그대로 알리고, 그 뒤에 다시 찍을 수 있다.
  for (const [id, s] of [[local, here], [remote, there]] as const) {
    for (const [word, status, message] of [['denied', 403, /화면 기록 권한/], ['locked', 423, /잠겨/], ['session', 409, /SSH/], ['what', 502, /확인하지 못했습니다/]] as const) {
      s.answer(word);
      await refused(await ask(hub, id), status, message);
    }
    s.answer('ok');
    assert.equal((await ask(hub, id)).status, 200);
  }
  const old = await pretend(t, hub, 'old', {}, () => { throw new Error('옛 기기에는 보내지 않는다'); });
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === 'old' && d.online), '옛 기기 연결');
  await refused(await ask(hub, 'old'), 409, /AOZ를 업데이트/);
  old.terminate();

  // 찍는 중에 끊기면 바로 알린다.
  writeFileSync(there.hold, '');
  const cut = ask(hub, remote), count = there.shots();
  await eventually(() => there.shots() > count, '끊기기 전의 캡처 시작');
  await device.signal('SIGKILL');
  await refused(await cut, 503, /끊겼습니다/);
  await online(false);
  await refused(await ask(hub, remote), 503, /연결되어 있지 않습니다/);
  rmSync(there.hold);

  assert.deepEqual(readdirSync(here.temp), []);
  await hub.stop();
  for (const d of [hub, device]) {
    assert.deepEqual(traces(d.data, [mine, theirs]), [], '데이터 폴더와 DB에 그림이 없다');
    assert.doesNotMatch(d.log(), /iVBORw0KGgo/, '로그에 그림이 없다');
  }
  assert.ok(traces(here.dir, [mine]).length, '찾는 방법이 맞다');
});

test('기기 목록에서 화면을 열고 새로고침하며, 오류와 받은 시각을 알리고 닫으면 버린다', { timeout: 90_000, skip: posix }, async (t) => {
  const { f, hub, device, here, there, local, remote, online } = await pair(t);
  const images = [png(640, 400, [30, 60, 200]), png(500, 300, [200, 120, 30]), png(420, 260, [90, 20, 140])];
  here.show(images[2]); there.show(images[0]);
  const names = Object.fromEntries((await hub.api('GET', '/state')).devices.map((d: any) => [d.id, d.name]));
  // 두 데몬은 한 컴퓨터라 이름이 같다.
  await hub.api('POST', `/devices/${remote}/call`, { method: 'device.rename', params: { name: '거실' } });
  await browser(f.home, hub.origin, async (b) => {
    const open = '[aria-label="거실 현재 화면 보기"]', dialog = '.screen-dialog', width = (n: number) => b.wait(`${el(`${dialog} img`)}?.naturalWidth === ${n}`, `너비 ${n}의 화면`);
    const at = () => b.js<string>(`${el(`${dialog} time`)}.dateTime`), alert = `${dialog} [role=alert]`;
    await b.open('/devices');
    await b.wait(`!!${el(open)}`, '현재 화면 보기 단추');
    // 다른 칸을 펼치고 접어도 찍지 않는다.
    for (let i = 0; i < 2; i++) for (const id of ['folders', 'load', 'ai', 'manage']) await b.click(`[aria-label="거실"] [data-opens=${id}]`);
    assert.deepEqual([here.shots(), there.shots()], [0, 0], '누르기 전에는 찍지 않는다');
    const began = Date.now();
    await b.click(open);
    await width(640);
    await b.text(`${dialog} [role=status]`, '받은 시각');
    assert.doesNotMatch(await b.js(`${el(dialog)}.textContent`), /캡처 시각/);
    const first = await at();
    assert(Date.parse(first) >= began && Date.parse(first) <= Date.now());
    assert.match(await b.js(`${el(`${dialog} img`)}.alt`), /거실의 현재 화면, .*에 받음/);
    assert.match(await b.js(`${el(`${dialog} img`)}.src`), /^blob:/);

    there.show(images[1]);
    await b.button(`${dialog} button`, '새로고침');
    await width(500);
    assert(Date.parse(await at()) >= Date.parse(first));

    // 오류가 나면 이전 화면을 남기고 까닭을 알린다.
    for (const [word, message] of [['denied', '화면 기록 권한이 없습니다'], ['locked', '잠겨 있습니다']]) {
      there.answer(word);
      await b.button(`${dialog} button`, '새로고침');
      await b.text(alert, message);
      await b.text(alert, '이전에 받은 화면');
      await width(500);
    }
    there.answer('ok');
    writeFileSync(there.hold, '');
    const count = there.shots();
    await b.button(`${dialog} button`, '새로고침');
    await eventually(() => there.shots() > count, '화면에서 시작한 캡처');
    await refused(await ask(hub, remote), 429, /이미 캡처/);
    rmSync(there.hold);
    await b.wait(`!${el(alert)} && !${el(`${dialog} [role=status]`)}.textContent.includes('가져오는 중')`, '다시 받은 화면');

    const url = await b.js<string>(`${el(`${dialog} img`)}.src`);
    await device.stop();
    await online(false);
    await b.text(dialog, '기기가 꺼져 있어');
    await b.button(`${dialog} button`, '닫기');
    await b.wait(`!${el(dialog)} && ${el(open)}.getAttribute('aria-disabled') === 'true' && document.activeElement === ${el(open)}`, '닫힌 창과 꺼진 기기의 단추');
    assert.equal(await b.js(`fetch(${JSON.stringify(url)}).then(() => 'kept', () => 'gone')`), 'gone');
    const taken = [here.shots(), there.shots()];
    await b.click(open);
    await b.js(`new Promise((ok) => setTimeout(ok, 200))`);
    assert.equal(await b.js(`!!${el(dialog)}`), false, '꺼진 기기의 단추는 열리지 않는다');
    assert.deepEqual([here.shots(), there.shots()], taken);

    await b.click(`[aria-label=${JSON.stringify(`${names[local]} 현재 화면 보기`)}]`);
    await width(420);
  });
  for (const d of [hub, device]) assert.deepEqual(traces(d.data, images), []);
  assert.deepEqual(traces(join(f.home, 'chrome'), images), [], '브라우저의 디스크 캐시에도 없다');
});

/** 네트워크를 열지 않고 접속한 곳만 꾸며 HTTP 서버의 판단을 본다. */
test('LAN과 tailnet에서도 확인된 사람의 화면에서만 받는다', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aoz-shot-http-')), before = process.env.AOZ_HOME;
  process.env.AOZ_HOME = home;
  const store = new Store(), image = png(4, 4, [1, 2, 3]);
  let shots = 0, during = (): void => {};
  const devices = { screenshot: async () => { shots++; during(); return { type: 'image/png', data: image }; } };
  const hub = new HttpHub({ store, devices, device: {}, link: {}, engine: { bus: new EventEmitter() } } as any, 7790), inside = hub as any;
  t.after(() => { hub.close(); store.db.close(); if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before; rmSync(home, { recursive: true, force: true }); });
  hub.access.net = { ips: ['100.64.0.1'], names: ['hub.example.ts.net'], user: 7 };
  hub.access.lan = ['192.168.0.5'];
  const nobody = { on() {}, close() {} };
  inside.servers.set('192.168.0.5', { server: nobody, sockets: new Set(), lan: true });
  const who: Record<string, object> = { '100.64.0.2:5': { UserProfile: { ID: 7 } }, '100.64.0.3:5': { UserProfile: { ID: 8 } }, '100.64.0.4:5': { UserProfile: { ID: 7 }, Node: { Tags: ['tag:ci'] } } };
  inside.access.whois = async (peer: string) => who[peer];

  const send = async (peer: string, local: string, host: string, headers: Record<string, string> = {}, encrypted = true) => {
    const req = Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST', url: '/api/devices/dev_1/screenshot', httpVersionMajor: 1, httpVersionMinor: 1,
      headers: { host, origin: `https://${host}`, 'x-aoz': '1', ...headers }, socket: { remoteAddress: peer, remotePort: 5, localAddress: local, ...(encrypted ? { encrypted: true } : {}) } }) as unknown as IncomingMessage;
    const res = new ServerResponse(req);
    let body: unknown;
    res.end = ((data: unknown) => { body = data; return res; }) as any;
    await inside.serve(req, res);
    return { status: res.statusCode, body, cache: res.getHeader('cache-control') };
  };
  const lan = (headers = {}, encrypted = true) => send('192.168.0.9', '192.168.0.5', '192.168.0.5:7790', headers, encrypted);
  const tail = (peer: string, host = 'hub.example.ts.net:7790') => send(peer, '100.64.0.1', host);

  const cookie = `__Host-aoz=${inside.browsers.enroll(inside.browsers.code.make().code, 'Chrome', '192.168.0.9')}`;
  assert.equal((await lan()).status, 401, '등록하지 않은 브라우저');
  assert.equal((await lan({ cookie: `__Host-aoz=${'x'.repeat(43)}` })).status, 401);
  assert.equal((await lan({ cookie }, false)).status, 403, '암호화하지 않은 LAN');
  assert.equal((await lan({ cookie, origin: 'https://192.168.0.77' })).status, 403);
  assert.equal((await lan({ cookie, 'x-aoz-run': 'run_1' })).status, 403);
  assert.equal((await tail('100.64.0.3')).status, 403, '다른 사용자');
  assert.equal((await tail('100.64.0.4')).status, 403, '태그 기기');
  assert.equal((await tail('100.64.0.9')).status, 403, '확인하지 못한 기기');
  assert.equal((await tail('100.64.0.2', 'rebind.example:7790')).status, 403, 'DNS 리바인딩');
  assert.equal(shots, 0);
  for (const ok of [await lan({ cookie }), await tail('100.64.0.2')]) assert.deepEqual(ok, { status: 200, body: image, cache: 'no-store' });
  during = () => inside.browsers.remove(inside.browsers.list()[0].id);
  const late = await lan({ cookie });
  assert.equal(late.status, 401, '찍는 사이에 등록을 푼 브라우저');
  assert.doesNotMatch(String(late.body), /PNG/);
});

test('기기가 보낸 것을 믿지 않고, 답이 없으면 그만 기다리며, 큰 화면을 받는 동안 연결을 끊지 않는다', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const row = { id: 'far', info: {}, last_seen: 0 }, local = { id: 'here', info: () => ({ id: 'here' }), call: (): Promise<unknown> => new Promise(() => {}) };
  const devices = new Devices({ all: () => [row], one: () => null, run() {}, update() {}, insert() {} } as any, local as any);
  const ws = Object.assign(new EventEmitter(), { sent: [] as any[], ended: false, send(m: string) { this.sent.push(JSON.parse(m)); }, ping() {}, terminate() { this.ended = true; }, close() {} });
  let bytes = 0;
  devices.attach('far', ws as any, () => bytes);
  ws.emit('message', JSON.stringify({ t: 'info', info: { screenshots: 1, backends: [], folders: [] } }));
  const shoot = async (value: unknown) => {
    const shot = devices.screenshot('far'), { n, method, params } = ws.sent.at(-1);
    assert.deepEqual([method, params], ['screen.capture', {}]);
    ws.emit('message', JSON.stringify({ t: 'result', n, value }));
    return shot;
  };
  const text = (b: Buffer) => ({ mime: 'image/png', data: b.toString('base64') }), image = png(4, 4, [1, 2, 3]), is = (status: number) => (e: any) => e.status === status;
  assert.deepEqual(await shoot(text(image)), { type: 'image/png', data: image });
  for (const bad of [null, {}, { data: 7 }, { mime: 'image/png', data: '' }, text(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), text(Buffer.from('RIFF0000WEBP'))]) await assert.rejects(shoot(bad), is(502));
  const full = Buffer.concat([image, Buffer.alloc(MAX_SCREENSHOT - image.length)]);
  assert.equal((await shoot(text(full))).data.length, MAX_SCREENSHOT);
  await assert.rejects(shoot(text(Buffer.concat([full, Buffer.alloc(3)]))), /한도보다 큽니다/);

  for (const id of ['far', 'here']) {
    const quiet = devices.screenshot(id);
    await assert.rejects(devices.screenshot(id), is(429));
    t.mock.timers.tick(89_000); ws.emit('pong');
    await assert.rejects(devices.screenshot(id), is(429));
    t.mock.timers.tick(1_000);
    await assert.rejects(quiet, is(504));
    assert.equal(devices.inFlight(), false, '끝난 요청이 업데이트를 막지 않는다');
  }
  ws.ended = false; ws.emit('pong');
  for (let i = 0; i < 4; i++) { bytes += 1000; t.mock.timers.tick(25_000); }
  assert.equal(ws.ended, false, '받는 중');
  t.mock.timers.tick(25_000);
  assert.equal(ws.ended, true, '받는 것도 답도 없다');
});
