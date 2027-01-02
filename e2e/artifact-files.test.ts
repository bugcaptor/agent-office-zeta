import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseRecord } from '../src/artifact-record.ts';
import { KEEP_DAYS, Transfers } from '../src/device/transfers.ts';
import { Artifacts } from '../src/server/artifacts.ts';
import { fileName } from '../src/server/chat-media.ts';
import { mediaSource, plainName } from '../web/media-source.js';
import { browser } from './browser.ts';
import { eventually, fixture, pretend, project, type Daemon } from './fixture.ts';
import { get, PNG, setup, SVG, view } from './fixture-artifact.ts';

// 사람이 화면에서 올리는 임의 파일: 저장, 내려받기, 다른 기기로 가져가기

const timeout = 90_000, windows = process.platform === 'win32', FILE = 'application/octet-stream', DAY = 86_400_000;
const pid = 'prj_0123456789ab', html = Buffer.from('<!doctype html><script>alert(document.domain)</script>');
const digest = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const fails = (status: number) => (e: any) => { assert.equal(e.status, status, String(e)); return true; };
async function* parts(data: Buffer, step = 1000): AsyncGenerator<Uint8Array> { for (let i = 0; i < data.length; i += step) yield data.subarray(i, i + step); }

/** 화면과 같은 방법으로 올린다. */
const send = (hub: Daemon, id: string, name: string, body: Buffer, headers: Record<string, string> = {}) =>
  fetch(`${hub.origin}/api/projects/${id}/artifacts?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-aoz': '1', origin: hub.origin, 'content-type': 'text/html', ...headers }, body: new Uint8Array(body) });
async function upload(hub: Daemon, id: string, name: string, body: Buffer): Promise<any> {
  const r = await send(hub, id, name, body), text = await r.text();
  assert.equal(r.status, 200, text);
  return JSON.parse(text);
}
/** 허브의 저장소에 있는 파일. 표시 파일은 뺀다. */
const stored = (data: string): string[] => readdirSync(data).filter((n) => n.startsWith('aoz-artifacts-')).flatMap((d) => readdirSync(join(data, d)).filter((n) => !n.startsWith('.')));

function place(t: TestContext): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-files-'))), before = process.env.AOZ_HOME, data = join(home, 'data');
  mkdirSync(data);
  process.env.AOZ_HOME = data;
  t.after(() => { if (before === undefined) delete process.env.AOZ_HOME; else process.env.AOZ_HOME = before; rmSync(home, { recursive: true, force: true, maxRetries: 10 }); });
  return data;
}

test('파일 이름은 경로, 숨김, 예약된 이름, 방향 문자를 없애고 확장자를 남긴다', () => {
  const cases: [string, string][] = [
    ['보고서 v2 (최종).pdf', '보고서 v2 (최종).pdf'], ['../../etc/passwd', 'passwd'], ['C:\\Users\\me\\비밀\\a.docx', 'a.docx'], ['.env', 'env'], ['...', ''], ['', ''], ['   ', ''],
    ['CON', '_CON'], ['nul.txt', '_nul.txt'], ['com¹.log', '_com¹.log'], ['console.log', 'console.log'], ['setup.exe. .', 'setup.exe'], ['a\u202Egpj.exe', 'a_gpj.exe'], ['a\0b\r\n<c>:"|?*.txt', 'a_b___c______.txt'],
    ['archive.tar.gz', 'archive.tar.gz'], ['Makefile', 'Makefile'], ['한글.txt'.normalize('NFD'), '한글.txt'],
  ];
  for (const [given, name] of cases) assert.equal(fileName(given), name, JSON.stringify(given));
  for (const given of [...cases.map(([g]) => g), `${'가'.repeat(300)}.xlsx`, `a.${'b'.repeat(300)}`, `con.${'x'.repeat(300)}`, `${'😀'.repeat(60)}.zip`, `${'𝒜'.repeat(60)}.zip`, `${'a. '.repeat(90)}b`]) {
    const name = fileName(given);
    assert.equal(fileName(name), name, '두 번 고쳐도 같다');
    assert.ok(!name || (plainName(name) && Buffer.byteLength(name) <= 255), name);
  }
  assert.match(fileName(`${'가'.repeat(300)}.xlsx`), /^가{50,}\.xlsx$/);
  // 일반 파일은 대화의 미디어 미리보기 대상이 아니다.
  for (const name of ['a.html', 'a.txt', 'Makefile']) assert.equal(mediaSource(`/api/projects/${pid}/artifacts/${'a'.repeat(32)}/${name}`, pid, true), null);
});

test('일반 파일도 같은 용량·고정·만료 정책을 따르고, 미디어만 받는 길은 그대로다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const data = place(t), a = new Artifacts(), body = randomBytes(1000), add = (name: string) => a.put(pid, name, body.length, parts(body), true);
  await assert.rejects(a.put(pid, 'a.bin', body.length, parts(body)), fails(415));
  await assert.rejects(a.put(pid, 'a.png', body.length, parts(body)), fails(415));
  for (const name of ['', '..', ' . ']) await assert.rejects(a.put(pid, name, body.length, parts(body), true), fails(400));
  await assert.rejects(a.put('../x', 'a.bin', body.length, parts(body), true), fails(404));
  for (const size of [999, 1001]) await assert.rejects(a.put(pid, 'a.bin', size, parts(body), true), fails(400));
  await a.configure({ maxBytes: 2000, fileMaxBytes: 1000, days: 5 });
  const one = await add('a.bin'), two = await add('a.bin');
  assert.notEqual(one.key, two.key);
  await a.pin(pid, one.key, true);
  const three = await add('fake.png');
  assert.deepEqual((await a.list(pid)).map((x) => [x.key, x.mime, x.pinned]), [[three.key, FILE, false], [one.key, FILE, true]], '오래된 미고정부터 비운다');
  await assert.rejects(a.open(pid, two.key), fails(410));
  await assert.rejects(a.put(pid, 'b.bin', 1001, parts(randomBytes(1001)), true), fails(413));
  t.mock.timers.tick(5 * DAY);
  await a.sweep();
  assert.deepEqual([(await new Artifacts().list(pid)).map((x) => x.key), stored(data)], [[one.key], [one.key]]);
  // 한 바이트씩 와도, 4KB보다 짧아도 미디어를 확인한다.
  await a.configure({ maxBytes: 1_000_000 });
  assert.equal((await a.put(pid, 'a.png', PNG.length, parts(PNG, 1), true)).mime, 'image/png');
  assert.equal((await a.put(pid, 'b.png', html.length, parts(html, 1), true)).mime, FILE);
});

test('앞선 버전의 기록은 그대로 읽고, 일반 파일의 기록은 표시와 이름이 맞을 때만 받는다', async (t) => {
  const data = place(t), a = new Artifacts();
  await a.put(pid, '.첫 시안.png', PNG.length, parts(PNG));
  const file = join(data, 'artifacts.json'), old = readFileSync(file, 'utf8');
  assert.ok(!old.includes('raw'), '미디어의 기록은 앞선 버전과 같은 모양이다');
  const b = new Artifacts(), made = await b.put(pid, 'a.sh', html.length, parts(html), true);
  assert.deepEqual((await new Artifacts().list(pid)).map((x) => [x.name, x.mime]), [['a.sh', FILE], ['.첫 시안.png', 'image/png']]);
  const change = (more: object): string => { const s = JSON.parse(readFileSync(file, 'utf8')); Object.assign(s.items.find((i: any) => i.key === made.key), more); return JSON.stringify(s); };
  assert.equal(parseRecord(change({})).items.length, 2);
  for (const bad of [{ raw: undefined }, { raw: false }, { raw: 1 }, { name: '../a.sh' }, { name: '.sh' }, { name: '' }, { name: 'a\n.sh' }]) assert.throws(() => parseRecord(change(bad)), /형식/, JSON.stringify(bad));
});

test('HTTP: 올린 파일은 목록과 같은 모양으로 나오고, 확인한 미디어만 화면에서 열린다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), { id } = await hub.api('POST', '/projects', { name: '파일' }), { id: other } = await hub.api('POST', '/projects', { name: '별도' });
  const big = randomBytes(5_000_000), from = Date.now(), pdf = await upload(hub, id, '/Users/me/보고서 (1).pdf', big);
  assert.deepEqual(pdf, { key: pdf.key, name: '보고서 (1).pdf', mime: FILE, size: big.length, createdAt: pdf.createdAt, expiresAt: pdf.createdAt + 30 * DAY, pinned: false, url: `/api/projects/${id}/artifacts/${pdf.key}/${encodeURIComponent('보고서 (1).pdf')}` });
  assert.ok(pdf.createdAt >= from);
  const twin = await upload(hub, id, '보고서 (1).pdf', html);
  assert.notEqual(twin.key, pdf.key);
  // 요청이 알린 형식(text/html)은 쓰지 않는다. 실행될 수 있는 형식과 내용을 속인 미디어는 모두 내려받기만 된다.
  const names = ['a.html', 'a.htm', 'a.xhtml', 'a.js', 'a.mjs', 'a.css', 'a.xml', 'a.svgz', 'a.exe', 'a.png.html', 'fake.png', 'fake.svg', 'fake.mp4', 'fake.mp3', 'fake.webp', 'README'], files = [pdf, twin];
  for (const name of names) files.push(await upload(hub, id, name, html));
  const image = await upload(hub, id, '그림.png', PNG), vector = await upload(hub, id, 'a.svg', Buffer.from(SVG));
  assert.deepEqual([image.mime, vector.mime], ['image/png', 'image/svg+xml']);
  const list = () => hub.api('GET', `/projects/${id}/artifacts`), all = [...files, image, vector].reverse();
  assert.deepEqual(await list(), all);

  const fetchFile = (url: string, headers = {}, method = 'GET') => fetch(hub.origin + url, { method, headers });
  const check = async () => {
    for (const a of files) for (const [method, headers] of [['GET', {}], ['HEAD', {}], ['GET', { range: 'bytes=0-3' }], ['GET', { range: 'bytes=99999999-' }]] as const) {
      const r = await fetchFile(a.url, headers, method);
      assert.deepEqual([r.headers.get('content-type'), r.headers.get('x-content-type-options')], [FILE, 'nosniff'], a.name);
      assert.match(r.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''[\w.%-]+$/, a.name);
      assert.match(r.headers.get('content-security-policy')!, /^sandbox; default-src 'none'/);
      await r.arrayBuffer();
    }
    assert.equal(digest(Buffer.from(await (await fetchFile(pdf.url)).arrayBuffer())), digest(big));
    const shown = await fetchFile(image.url);
    assert.deepEqual([shown.headers.get('content-type'), shown.headers.get('content-disposition'), shown.headers.get('x-content-type-options')], ['image/png', null, 'nosniff']);
    assert.ok(Buffer.from(await shown.arrayBuffer()).equals(PNG));
    assert.equal((await fetchFile(vector.url)).headers.get('content-disposition'), 'attachment');
  };
  await check();
  await hub.stop(); await hub.start();
  assert.deepEqual(await list(), all, '재시작 뒤에도 남는다');
  await check();

  // 다른 프로젝트에서는 보이지도 열리지도 않는다.
  assert.deepEqual(await hub.api('GET', `/projects/${other}/artifacts`), []);
  for (const url of [pdf.url.replace(id, other), pdf.url.replace(/[^/]+$/, 'a.html')]) assert.equal((await fetchFile(url)).status, 404);
  await hub.api('PATCH', `/projects/${other}/artifacts/${pdf.key}`, { pinned: true }, 404);
  assert.equal((await hub.api('PATCH', `/projects/${id}/artifacts/${pdf.key}`, { pinned: true })).expiresAt, null);
  await hub.api('DELETE', `/projects/${id}`);
  await eventually(() => stored(hub.data).length === 0, '프로젝트와 함께 삭제');
});

test('HTTP: 권한과 한도를 지키고, 거절한 까닭을 알리며, 그만둔 업로드를 남기지 않는다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), { id } = await hub.api('POST', '/projects', { name: '파일' });
  const refused = async (r: Response, status: number, why: RegExp) => { const text = await r.text(); assert.equal(r.status, status, text); assert.match(JSON.parse(text).error, why); };
  await refused(await send(hub, id, 'a.txt', html, { 'x-aoz': '' }), 403, /x-aoz/);
  await refused(await send(hub, id, 'a.txt', html, { origin: 'https://evil.example' }), 403, /다른 사이트/);
  await refused(await send(hub, id, 'a.txt', html, { 'x-aoz-run': 'run_1' }), 403, /작업 세션/);
  await refused(await send(hub, 'prj_000000000000', 'a.txt', html), 404, /./);
  await refused(await send(hub, id, '', html), 400, /이름/);
  await refused(await send(hub, id, 'a.txt', Buffer.alloc(0)), 400, /빈 파일/);
  await refused(await fetch(`${hub.origin}/api/projects/${id}/artifacts?name=a.txt`, { method: 'POST', headers: { 'x-aoz': '1' }, duplex: 'half', body: new Blob([html]).stream() } as RequestInit), 400, /크기/);
  assert.deepEqual([await hub.api('GET', `/projects/${id}/artifacts`), stored(hub.data)], [[], []]);

  // 크기는 알린 값으로 먼저 거절한다. 보내던 중이어도 까닭을 읽을 수 있다.
  await hub.api('PUT', '/artifacts/settings', { maxBytes: 3_000_000, fileMaxBytes: 2_000_000 });
  await refused(await send(hub, id, 'a.bin', randomBytes(30_000_000)), 413, /파일당 2MB/);
  const kept = await upload(hub, id, 'a.bin', randomBytes(2_000_000));
  await hub.api('PATCH', `/projects/${id}/artifacts/${kept.key}`, { pinned: true });
  await refused(await send(hub, id, 'b.bin', randomBytes(1_500_000)), 507, /공간이 모자랍니다/);
  const loose = await upload(hub, id, 'c.bin', randomBytes(900_000));

  // 온 만큼 바로 디스크에 적는다. 도중에 끊으면 조각과 잡아 둔 자리를 돌려주고, 먼저 올린 것은 밀어내지 않는다.
  const begin = (name: string) => {
    const r = request(`${hub.origin}/api/projects/${id}/artifacts?name=${name}`, { method: 'POST', headers: { 'x-aoz': '1', 'content-length': 1_000_000 } });
    r.on('error', () => {});
    r.write(Buffer.alloc(600_000));
    return r;
  };
  const part = () => stored(hub.data).find((n) => n.endsWith('.part'));
  const size = () => { const name = part(), dir = readdirSync(hub.data).find((n) => n.startsWith('aoz-artifacts-'))!; return name ? statSync(join(hub.data, dir, name)).size : 0; };
  const cut = begin('cut.bin');
  await eventually(() => size() === 600_000, '받는 만큼 적기');
  await refused(await send(hub, id, 'd.bin', randomBytes(500_000)), 507, /공간이 모자랍니다/);
  cut.destroy();
  await eventually(() => !part(), '끊긴 조각 청소');
  assert.deepEqual((await hub.api('GET', `/projects/${id}/artifacts`)).map((a: any) => a.key), [loose.key, kept.key]);
  assert.deepEqual(stored(hub.data).sort(), [kept.key, loose.key].sort());
  assert.ok(!/올리는 중에 연결이|aborted/.test(hub.log()), '그만둔 업로드는 서버의 오류가 아니다');

  // 받던 중에 꺼져도 다음 정리에서 조각을 치운다.
  if (!windows) {
    begin('dead.bin');
    await eventually(() => size() === 600_000, '받는 중');
    await hub.signal('SIGKILL');
    assert.ok(part());
    await hub.start();
    await hub.api('PUT', '/artifacts/settings', { days: 9 });
    assert.equal(part(), undefined);
  }
  // 받던 중에 프로젝트를 지우면 버린다.
  const gone = begin('gone.bin'), answer = new Promise<number>((ok) => gone.on('response', (r) => { r.resume(); ok(r.statusCode!); }));
  await eventually(() => size() === 600_000, '받는 중');
  await hub.api('DELETE', `/projects/${id}`);
  gone.end(Buffer.alloc(400_000));
  assert.equal(await answer, 404);
  await eventually(() => stored(hub.data).length === 0, '프로젝트와 함께 삭제');
});

test('브라우저: File을 그대로 올리고 그만둘 수 있으며, 거절한 까닭을 읽고, 일반 파일은 화면에서 열리지 않는다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), { id } = await hub.api('POST', '/projects', { name: '파일' });
  await hub.api('POST', '/setup', { done: true });
  await hub.api('PUT', '/artifacts/settings', { fileMaxBytes: 20_000_000 });
  await browser(f.home, hub.origin, async ({ open, js }) => {
    await open();
    const post = (name: string, file: string, more = '') => js(`fetch('/api/projects/${id}/artifacts?name=' + encodeURIComponent(${JSON.stringify(name)}), { method: 'POST', headers: { 'x-aoz': '1' }, body: new File(${file}, 'x', { type: 'text/html' })${more} }).then(async (r) => ({ status: r.status, body: await r.json() }), (e) => ({ error: e.name }))`);
    const page = (await post('100% #1 & 보고서?.html', `['<script>top.hit = 1</script>']`)).body, fake = (await post('fake.png', `['<script>1</script>']`)).body, image = (await post('a.png', `[Uint8Array.from(atob('${PNG.toString('base64')}'), (c) => c.charCodeAt(0))]`)).body;
    assert.deepEqual([page.name, page.mime, fake.mime, image.mime], ['100_ _1 & 보고서_.html', FILE, FILE, 'image/png']);
    assert.deepEqual(await hub.api('GET', `/projects/${id}/artifacts`), [image, fake, page]);
    const refused = await post('big.bin', '[new Uint8Array(60_000_000)]');
    assert.equal(refused.status, 413, JSON.stringify(refused));
    assert.match(refused.body.error, /파일당 20MB/);
    const shows = (url: string) => js(`new Promise((ok) => { const i = new Image(); i.onload = () => ok(true); i.onerror = () => ok(false); i.src = ${JSON.stringify(url)}; })`);
    assert.deepEqual([await shows(image.url), await shows(fake.url)], [true, false]);
    // 그만두면 조각이 남지 않는다.
    assert.deepEqual(await post('cut.bin', '[new Uint8Array(19_000_000)]', ', signal: AbortSignal.timeout(1)'), { error: 'TimeoutError' });
    await eventually(() => !stored(hub.data).some((n) => n.endsWith('.part')), '그만둔 조각 청소');
    // 주소로 직접 열어도 문서가 되지 않는다.
    await js(`(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(page.url)}; a.click(); })()`);
    await new Promise((ok) => setTimeout(ok, 500));
    assert.deepEqual(await js('[location.pathname.startsWith("/api/"), window.hit ?? null]'), [false, null]);
  });
});

test('사람이 올린 파일을 허브와 원격 기기의 작업자가 목록에서 찾아 같은 바이트로 가져온다', { timeout }, async (t) => {
  const { f, folder, task, settled, said } = setup(t), hub = await f.daemon('hub'), remote = await f.daemon('remote');
  await remote.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const away = (await remote.api('GET', '/state')).devices[0].id, here = (await hub.api('GET', '/state')).devices[0].id;
  await eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === away && d.online), '원격 기기 연결');
  const p = await project(hub, away, folder('far'), '파일'), q = await project(hub, here, folder('near'), '별도');
  const { id: near } = await hub.api('POST', `/devices/${here}/call`, { method: 'folders.add', params: { path: folder('mine'), access: 'work' } });
  await hub.api('PUT', `/projects/${p.id}/folders`, { folders: [{ device_id: away, folder_id: p.folder, label: 'repo' }, { device_id: here, folder_id: near, label: 'near' }] });

  const big = randomBytes(2_500_000), made = [await upload(hub, p.id, '자료 모음.tar.gz', big), await upload(hub, p.id, 'Makefile', html), await upload(hub, p.id, '.env', html), await upload(hub, p.id, 'fake.png', html), await upload(hub, p.id, '그림.png', PNG)];
  const bodies = [big, html, html, html, html, PNG];
  for (const [label, daemon] of [['repo', remote], ['near', hub]] as const) {
    const ids = [made[0].key, made[1].url, made[1].key, made[2].key, made[3].key, made[4].key];
    const done = await settled(hub, await task(hub, p.id, label, label, [{ block: [{ do: 'aoz', run: 'artifact list' }, ...ids.map(get)] }, {}]));
    assert.equal(done.status, 'done', done.result);
    const text = said(label, 2), paths = [...text.matchAll(/"path":("[^"]+")/g)].map((m) => JSON.parse(m[1]) as string);
    for (const a of made) assert.ok(text.includes(a.key));
    assert.match(text, new RegExp(`"markdown":"\\[fake\\.png\\]`), '확인하지 못한 그림은 링크로 준다');
    assert.deepEqual(paths.map((x) => x.split(/[\\/]/).at(-1)), ['자료 모음.tar.gz', 'Makefile', 'Makefile-2', 'env', 'fake.png', '그림.png'], text);
    for (const [n, path] of paths.entries()) {
      assert.ok(path.startsWith(realpathSync(daemon.data)));
      assert.equal(digest(readFileSync(path)), digest(bodies[n]), path);
      if (!windows) assert.equal(lstatSync(path).mode & 0o777, 0o600, '실행 권한이 없다');
    }
  }
  // 다른 프로젝트의 작업자는 가져가지 못한다.
  await settled(hub, await task(hub, q.id, 'repo', 'theirs', [{ block: [get(made[0].key), get(made[0].url)] }, {}]));
  assert.equal(said('theirs', 2).match(/artifact get [^\n]* failed: /g)?.length, 2);
  assert.ok(!existsSync(join(hub.data, 'transfers', q.id)));
  assert.equal(view(said('near', 2)).mime, FILE);
});

test('일반 파일을 모르는 옛 기기에는 업데이트하라고 알린다', { timeout }, async (t) => {
  const { f, settled } = setup(t), hub = await f.daemon('hub'), prompts: string[] = [], got: any[] = [];
  const folder = { id: 'dir_0123456789ab', name: 'old', path: '/work/old', access: 'work' };
  let id = '';
  const ws = await pretend(t, hub, 'dev_old', { backends: [{ id: 'claude', label: 'Claude', kind: 'cli', ready: true, detail: '1' }], folders: [folder], artifacts: 1 }, (m) => {
    if (m.method === 'artifact.receive') { got.push(m.params); return { error: '그림, 영상, 소리 파일만 주고받을 수 있습니다', status: 415 }; }
    if (m.method !== 'run.start') return { value: null };
    const turn = prompts.push(m.params.prompt), text = `\`\`\`aoz\n${JSON.stringify(turn === 1 ? get(id) : { do: 'task.result', status: 'success' })}\n\`\`\``;
    setTimeout(() => { for (const [i, event] of [{ t: 'session', id: 's-old' }, { t: 'end', ok: true, text }].entries()) ws.send(JSON.stringify({ t: 'event', runId: m.params.runId, seq: i + 1, event })); }, 20);
    return { value: null };
  });
  const { id: p } = await hub.api('POST', '/projects', { name: 'old', backend: 'claude', folders: [{ device_id: 'dev_old', folder_id: folder.id, label: 'repo' }] });
  id = (await upload(hub, p, 'a.zip', html)).key;
  const { id: tid } = await hub.api('POST', `/projects/${p}/tasks`, { folder: 'repo', title: 'old', instructions: '파일' });
  await settled(hub, tid);
  assert.match(prompts[1], /artifact get[^\n]* failed: [^\n]*AOZ를 업데이트하세요/);
  assert.deepEqual([got[0].name, got[0].raw], ['a.zip', true]);
});

test('기기는 받은 일반 파일도 기한이 지나면 그대로인 것만 치운다', async (t) => {
  place(t);
  const desk = new Transfers(), clock = Date.now;
  t.after(() => { Date.now = clock; });
  const receive = async (name: string) => {
    const { id } = await desk.receive({ extra: [], check: () => {} }, { pid, owner: '7', name, size: html.length, raw: true });
    await desk.write(id, 0, html.toString('base64'));
    return (await desk.finish(id)).path;
  };
  await assert.rejects(receive('..'), fails(400));
  const same = [await receive('run.sh'), await receive('Makefile'), await receive('Makefile')], edited = await receive('b.sh');
  writeFileSync(edited, 'mine');
  Date.now = () => clock() + (KEEP_DAYS + 1) * DAY;
  await desk.sweep();
  assert.deepEqual([...same, edited].map((x) => existsSync(x)), [false, false, false, true]);
});
