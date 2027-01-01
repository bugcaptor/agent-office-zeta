import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { artifactPath, mediaPath, mediaSource, mimeOf } from '../web/media-source.js';
import { chatMarkdown } from '../web/markdown-source.js';
import { browser, el, type Browser } from './browser.ts';
import { fixture } from './fixture.ts';

const timeout = 55_000, DAY = 86_400_000;
const key = (n: number) => n.toString(16).padStart(32, '0');

/** 한 가지 색의 진짜 PNG */
function png(width: number, height: number, rgb: number[]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  const line = Buffer.from([0, ...Array.from({ length: width }, () => rgb).flat()]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => line)))), chunk('IEND', Buffer.alloc(0))]);
}
function wav(): Buffer {
  const out = Buffer.alloc(844);
  out.write('RIFF'); out.writeUInt32LE(836, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(8000, 24); out.writeUInt32LE(8000, 28); out.writeUInt16LE(1, 32); out.writeUInt16LE(8, 34); out.write('data', 36); out.writeUInt32LE(800, 40); out.fill(128, 44);
  return out;
}
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><script>parent.hacked = true</script><rect width="120" height="80" fill="teal"/></svg>');
const webm = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIoEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE0TbuMU6uEHFO7a1OsggIS7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiEB5AAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYgd8tIhy6x5/JyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBILqBEpqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjMuMTYuMTAwc3PWY8CLY8WIHfLSIcusefxnyKFFo4dFTkNPREVSRIeUTGF2YzYzLjI0LjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjQwMDAwMDAwMAAfQ7Z12OeBAKO8gQAAgNACAJ0BKiAAEgAARwiFhYiFhIgCAgJ1qgP4AgghKZ5w/vtol/89M15g/yc//bkf7cj/bkf/tsIAo5WBAMgAsQEAARAQABgAGFgv9AAIcAAcU7trkbuPs4EAt4r3gQHxggG18IED', 'base64');

interface Item { key: string; name: string; mime: string; size: number; createdAt: number; expiresAt: number | null; pinned: boolean; url: string }
/** 시안 저장소만 대역이고 화면, 대화 기록, 나머지 API는 진짜 허브의 것이다. */
async function stage(t: TestContext) {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const { id: pid } = await hub.api('POST', '/projects', { name: '시안 시험' }), { id: other } = await hub.api('POST', '/projects', { name: '다른 프로젝트' });
  const files = new Map<string, Buffer>(), gone = new Map<string, number>(), calls: { method: string; path: string; body: any }[] = [], fail = { next: '' };
  let items: Item[] = [], settings = { root: '', maxBytes: 20_000_000_000, fileMaxBytes: 500_000_000, days: 30, usedBytes: 15_200_000_000 };
  const add = (n: number, name: string, body: Buffer, left: number | null = 29.5) => {
    const url = artifactPath(pid, key(n), name);
    files.set(url, body);
    items.push({ key: key(n), name, mime: mimeOf(name)!, size: body.length, createdAt: Date.now() - DAY / 2 + n * 1000, expiresAt: left === null ? null : Date.now() + left * DAY, pinned: left === null, url });
    return url;
  };
  const expire = (n: number, status = 410) => { const a = items.find((x) => x.key === key(n))!; items = items.filter((x) => x !== a); files.delete(a.url); gone.set(a.url, status); };
  const read = async (req: IncomingMessage) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : undefined; };
  const to = new URL(hub.origin);
  let origin = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, origin), path = url.pathname, json = (status: number, v: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (path === '/api/artifacts/settings' || /^\/api\/projects\/[^/]+\/artifacts/.test(path)) {
      const body = req.method === 'PUT' || req.method === 'PATCH' ? await read(req) : undefined;
      calls.push({ method: req.method!, path: path + url.search, body });
      if (body && fail.next) { const error = fail.next; fail.next = ''; return json(400, { error }); }
      if (path === '/api/artifacts/settings') { if (body) settings = { ...settings, ...body }; return json(200, settings); }
      if (path === `/api/projects/${pid}/artifacts`) return json(200, items);
      if (req.method === 'PATCH') {
        const a = items.find((x) => path === `/api/projects/${pid}/artifacts/${x.key}`);
        if (!a) return json(404, { error: '시안이 없습니다' });
        Object.assign(a, { pinned: body.pinned, expiresAt: body.pinned ? null : Date.now() + 30 * DAY });
        return json(200, a);
      }
      const file = files.get(path), name = decodeURIComponent(path.split('/').at(-1)!);
      if (!file) return json(gone.get(path) ?? 404, { error: '정리한 시안' });
      res.writeHead(200, { 'content-type': mimeOf(name)!, 'content-length': file.length, 'cache-control': 'no-store', ...(url.searchParams.has('download') || name.endsWith('.svg') ? { 'content-disposition': 'attachment' } : {}) });
      return res.end(req.method === 'HEAD' ? undefined : file);
    }
    const headers = { ...req.headers, host: to.host, ...(req.headers.origin && { origin: hub.origin }) };
    req.pipe(request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }).on('error', () => res.destroy()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => { server.close(); server.closeAllConnections(); });
  const sql = (run: (db: DatabaseSync) => unknown) => { const db = new DatabaseSync(join(hub.data, 'aoz.db')); try { return run(db); } finally { db.close(); } };
  const say = (body: string, role = 'assistant') => sql((db) => db.prepare('INSERT INTO messages(project_id,role,body,created_at) VALUES (?,?,?,?)').run(pid, role, body, Date.now()));
  return { f, hub, pid, other, add, expire, say, sql, calls, fail, origin, settings: () => settings, changes: () => calls.filter((c) => c.body), open: (run: (b: Browser) => Promise<void>) => browser(f.home, origin, run) };
}

const loaded = (b: Browser, selector: string) => b.wait(`${el(selector)}?.complete && ${el(selector)}.naturalWidth > 0`, `이미지 ${selector}`);
const press = async (b: Browser, k: string) => {
  const code = ({ Escape: 27, Tab: 9, ArrowRight: 39, ' ': 32, Enter: 13 } as Record<string, number>)[k] ?? k.toUpperCase().charCodeAt(0);
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, windowsVirtualKeyCode: code, ...(k.length === 1 ? { text: k } : k === 'Enter' ? { text: '\r' } : {}) });
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: code });
};
const mobile = async (b: Browser, width = 375, height = 812) => {
  await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
  await b.send('Emulation.setTouchEmulationEnabled', { enabled: true });
};
const fits = (b: Browser, selector: string) => b.js<string[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.checkVisibility() && (e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1)).map(e => e.outerHTML.slice(0, 120))`);

test('시안 주소는 같은 프로젝트의 지원 형식만 미리보기로 바꾸고 SVG는 여는 링크를 만들지 않는다', () => {
  const pid = 'prj_0123456789ab', other = 'prj_ba9876543210', at = artifactPath(pid, key(1), '첫 안.png');
  assert.equal(at, `/api/projects/${pid}/artifacts/${key(1)}/${encodeURIComponent('첫 안.png')}`);
  assert.deepEqual(mediaSource(at, pid, true), { url: at, name: '첫 안.png', mime: 'image/png', kind: 'image', head: true, link: at, artifact: key(1), download: `${at}?download=1` });
  const draw = mediaSource(artifactPath(pid, key(1), 'a.svg'), pid, true)!;
  assert.deepEqual([draw.kind, draw.link, draw.download], ['image', undefined, `/api/projects/${pid}/artifacts/${key(1)}/a.svg?download=1`]);
  for (const href of [artifactPath(other, key(1), 'a.png'), artifactPath(pid, key(1), 'a.html'), artifactPath(pid, 'A'.repeat(32), 'a.png'), artifactPath(pid, key(1).slice(1), 'a.png'),
    `${at}?download=1`, `${at}#x`, `https://example.com${at}`, `/api/projects/${pid}/artifacts/${key(1)}/..%2Fa.png`, `/api/projects/${pid}/other/${key(1)}/a.png`]) assert.equal(mediaSource(href, pid, true), null, href);
  // 사람이 올린 파일은 그대로다.
  const upload = mediaPath(pid, key(2), 'a.png');
  assert.deepEqual(mediaSource(upload, pid, true), { url: upload, name: 'a.png', mime: 'image/png', kind: 'image', head: true, link: upload });
  const page = chatMarkdown(`![첫 안](${at})\n\n[소리](${artifactPath(pid, key(3), 'a.mp3')})\n\n![남의 것](${artifactPath(other, key(4), 'a.png')})`, pid, true);
  assert.deepEqual(page.items.map((x) => [x.label, x.kind, x.artifact]), [['첫 안', 'image', key(1)], ['소리', 'audio', key(3)]]);
  assert.match(page.html, /남의 것 \(미리보기 없음\)/);
});

test('대화와 작업 보고에서 시안을 미리 보고 확대, 내려받기, 고정을 하며 사라진 시안은 안내로 바꾼다', { timeout }, async (t) => {
  const s = await stage(t), { pid } = s;
  const shot = s.add(1, '첫 안.png', png(640, 400, [40, 90, 200])), draw = s.add(2, '그림.svg', svg), clip = s.add(3, '움직임.webm', webm), sound = s.add(4, '소리.wav', wav());
  const late = s.add(5, '지난 안.png', png(40, 40, [200, 0, 0])), quiet = s.add(6, '지난 소리.wav', wav()), lost = s.add(7, '없는 영상.webm', webm), report = s.add(8, '보고.png', png(300, 200, [20, 160, 90]));
  s.expire(5); s.expire(6); s.expire(7, 404);
  s.say(`시안입니다.\n\n![첫 안](${shot})\n\n![그림](${draw})\n\n[움직임](${clip})\n\n[소리](${sound})\n\n![지난 안](${late})\n\n[지난 소리](${quiet})\n\n[없는 영상](${lost})\n\n![남의 것](${shot.replace(pid, s.other)})`);
  s.say(`![올린 파일](${mediaPath(pid, key(9), '올린 것.png')})`, 'user');
  const now = Date.now(), task = Number((s.sql((db) => db.prepare("INSERT INTO tasks(project_id,device_id,folder_id,label,title,backend,status,result,created_at,updated_at) VALUES (?,'none','none','repo','시안 작업','claude','done',?,?,?)")
    .run(pid, `결과\n\n![보고](${report})`, now, now)) as { lastInsertRowid: number }).lastInsertRowid);
  s.sql((db) => db.prepare("INSERT INTO task_log(task_id,kind,body,created_at) VALUES (?,'text',?,?)").run(task, `중간 보고\n\n![지난 안](${late})`, now));
  await s.open(async (b) => {
    await b.open(`/p/${pid}`);
    for (const url of [shot, draw]) await loaded(b, `.chat img[src="${url}"]`);
    await b.js(`${el('.chat video')}.scrollIntoView()`);
    await b.wait(`${el(`.chat video[src="${clip}"]`)}?.readyState > 0`, '영상 미리보기');
    await b.wait(`!!${el(`.chat audio[src="${sound}"]`)}`, '오디오 미리보기');
    const notes = `[...document.querySelectorAll('.chat .media-gone')].map(e => e.textContent)`;
    await b.js(`document.querySelector('.chat .media-preview:last-of-type').closest('.said').scrollIntoView({ block: 'end' })`);
    await b.wait(`${notes}.length === 3`, '사라진 시안 안내');
    const text = await b.js<string[]>(notes);
    assert.match(text[0], /보관 기간이 끝났거나/); assert.match(text[1], /보관 기간이 끝났거나/); assert.match(text[2], /정리했거나 찾을 수 없는/);
    for (const url of [late, quiet, lost]) assert.equal(await b.js(`!!${el(`.chat [src="${url}"]`)}`), false, '깨진 파일이 남지 않는다');
    await b.text('.chat .said', '남의 것 (미리보기 없음)');
    assert.equal(s.calls.some((c) => c.path.includes(s.other)), false, '다른 프로젝트의 시안은 요청하지 않는다');
    // 사람이 올린 파일은 예전 안내를 그대로 쓰고 내려받기를 붙이지 않는다.
    await b.text('.bubble .media-thumb', '파일이 없거나 이 브라우저에서 표시할 수 없습니다.');
    assert.equal(await b.js(`${el('.bubble')}.textContent.includes('원본 다운로드')`), false);
    assert.equal(await b.js('window.hacked'), undefined);

    // 상세 보기: 사라진 시안을 건너뛰고, 확대와 키보드, 만료일과 고정을 쓴다.
    await b.js(`${el('.chat .media-thumb')}.focus()`);
    await press(b, 'Enter');
    await b.text('.media-dialog header', '1 / 5 · 첫 안.png');
    await loaded(b, '.media-dialog img');
    await b.text('.media-dialog output', '100%');
    await press(b, '0'); await press(b, '+');
    await b.text('.media-dialog output', '125%');
    await b.text('.media-dialog .artifact-detail', '29일 남음');
    const link = (label: string) => `[...document.querySelectorAll('.media-dialog .media-links a')].find(a => a.textContent === '${label}')`;
    assert.deepEqual(await b.js(`[${link('원본 다운로드')}.getAttribute('href'), ${link('원본 다운로드')}.download, ${link('원본 열기')}.getAttribute('href')]`), [`${shot}?download=1`, '첫 안.png', shot]);
    await b.button('.artifact-detail button', '고정 보관');
    await b.text('.media-dialog .artifact-detail', '만료 없음');
    assert.deepEqual(s.changes().at(-1), { method: 'PATCH', path: `/api/projects/${pid}/artifacts/${key(1)}`, body: { pinned: true } });
    s.fail.next = '고정하지 못했습니다';
    await b.button('.artifact-detail button', '고정 해제');
    await b.text('.artifact-detail [role=alert]', '고정하지 못했습니다');
    await b.button('.artifact-detail button', '고정 해제');
    await b.text('.media-dialog .artifact-detail', '남음)');
    await press(b, 'ArrowRight');
    await b.text('.media-dialog header', '2 / 5 · 그림.svg');
    assert.equal(await b.js(`!!${link('원본 열기')}`), false, 'SVG는 직접 열지 않는다');
    assert.equal(await b.js(`!!${link('원본 다운로드')}`), true);
    await press(b, 'Escape');
    await b.wait(`!${el('.media-dialog')} && document.activeElement?.matches('.chat .media-thumb')`, '닫으면 초점이 돌아온다');
    // 보는 사이 만료된 시안은 열 때 안내한다.
    s.expire(2);
    await b.js(`document.querySelectorAll('.chat .media-thumb')[1].click()`);
    await b.text('.media-dialog .media-stage', '보관 기간이 끝났거나');
    assert.equal(await b.js(`!!${el('.media-dialog .media-info')}`), false);
    await press(b, 'Escape');

    await b.open(`/p/${pid}/tasks/${task}`);
    await b.text('.log .media-gone', '보관 기간이 끝났거나');
    await b.click('.panel details[data-row=result] summary');
    await loaded(b, `.panel details img[src="${report}"]`);
  });
});

test('시안 목록에서 고정하고 나란히 비교하며 모바일에서도 넘치지 않는다', { timeout }, async (t) => {
  const s = await stage(t), { pid } = s;
  for (const [n, name] of ['가.png', '나.png', '다.png', '라.png'].entries()) s.add(n + 1, name, png(900, 600, [60 * n, 120, 255 - 60 * n]));
  s.add(5, '긴-이름의-시안-'.repeat(5) + '마.png', png(200, 300, [90, 30, 90]), null); s.add(6, '움직임.webm', webm, 0.3); s.add(7, '소리.wav', wav());
  const card = (n: number) => `.artifacts [data-artifact="${key(n)}"]`, box = (n: number) => `${card(n)} input[type=checkbox]`;
  await s.open(async (b) => {
    await b.open(`/p/${pid}`);
    await b.button('.tabs [role=tab]', '시안');
    await b.wait(`document.querySelectorAll('.artifacts > li').length === 7`, '시안 목록');
    assert.equal(await b.js('location.pathname'), `/p/${pid}/artifacts`);
    assert.deepEqual(await b.js(`[...document.querySelectorAll('.artifacts > li')].map(e => e.dataset.artifact)`), [7, 6, 5, 4, 3, 2, 1].map(key), '새것부터');
    await b.text(`${card(5)} .artifact-expiry`, '만료 없음');
    await b.text(`${card(6)} .artifact-expiry`, '7시간');
    await b.button(`${card(1)} button`, '고정 보관');
    await b.text(`${card(1)} .artifact-expiry`, '고정 보관');
    await b.button(`${card(1)} button`, '고정 해제');
    await b.text(`${card(1)} .artifact-expiry`, '일 남음');
    assert.deepEqual(s.changes().map((c) => c.body), [{ pinned: true }, { pinned: false }]);

    assert.equal(await b.js(`${el('.artifact-bar .primary')}.disabled`), true);
    for (const n of [1, 2, 3, 6]) await b.click(box(n));
    await b.text('.artifact-bar', '4개 고름 (최대)');
    assert.equal(await b.js(`${el(box(4))}.disabled`), true);
    await b.click(box(3));
    await b.click('.artifact-bar .primary');
    const names = `[...document.querySelectorAll('.compare > li > b')].map(e => e.textContent)`;
    await b.wait(`JSON.stringify(${names}) === '["가.png","나.png","움직임.webm"]'`, '고른 차례로 비교');
    for (const n of [1, 2]) await loaded(b, `.compare [data-artifact="${key(n)}"] img`);
    const row = `[...document.querySelectorAll('.compare > li')].map(e => e.getBoundingClientRect())`;
    assert.ok(await b.js(`${row}.every((r, i, all) => r.top === all[0].top && r.width > 100 && (!i || r.left >= all[i - 1].right))`), '한 줄에 겹치지 않게 놓는다');
    // 확대와 이동은 함께 움직인다.
    await press(b, '+'); await press(b, '+'); await press(b, '+');
    await b.text('.compare-dialog output', '195%');
    const at = `[...document.querySelectorAll('.compare-stage.image')].map(e => [Math.round(e.scrollLeft), Math.round(e.scrollTop)])`;
    await b.js(`(() => { const e = ${el('.compare-stage.image')}; e.focus(); e.scrollTo(37, 21); })()`);
    await b.wait(`JSON.stringify(${at}) === '[[37,21],[37,21]]'`, '같은 자리로 이동');
    await press(b, 'f');
    await b.text('.compare-dialog output', '100%');
    // 비교 위에 상세 보기를 열고 닫아도 비교는 남는다.
    await b.button('.compare button', '크게 보기');
    await b.text('.compare-dialog .media-dialog header', '1 / 3 · 가.png');
    await press(b, 'Escape');
    await b.wait(`!${el('.compare-dialog .media-dialog')} && ${el('.compare-dialog')}?.open && document.activeElement?.textContent === '크게 보기'`, '상세 보기만 닫힌다');
    await press(b, 'Escape');
    await b.wait(`!${el('.compare-dialog')} && document.activeElement?.textContent === '나란히 비교'`, '비교를 닫으면 초점이 돌아온다');

    for (const width of [375, 320]) {
      await mobile(b, width, 700);
      await b.wait(`innerWidth === ${width}`, '모바일 폭');
      assert.deepEqual(await fits(b, '.panel .tabs button, .artifacts *, .artifact-bar *'), [], `${width}px 목록`);
      await b.click('.artifact-bar .primary');
      await b.wait(`!!${el('.compare-dialog[open]')}`, '모바일 비교');
      assert.equal(await b.js(`${row}.filter(r => r.left >= 0 && r.right <= innerWidth).length`), 2, `${width}px에서도 두 개가 나란히 보인다`);
      assert.deepEqual(await fits(b, '.compare-dialog header *, .compare-dialog .media-tools *'), [], `${width}px 비교`);
      await b.button('.compare-dialog header button', '닫기');
    }
  });
});

test('설정에서 시안 저장소의 위치, 한도, 보존일과 사용량을 보고 바꾼다', { timeout }, async (t) => {
  const s = await stage(t), form = '.artifact-settings', field = (n: number) => `document.querySelectorAll('${form} input')[${n}]`;
  const type = (n: number, v: string) => b0!.js(`(() => { const e = ${field(n)}; e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  let b0: Browser | undefined;
  await s.open(async (b) => {
    b0 = b;
    await b.open('/settings');
    await b.text(form, '15.2 GB / 20.0 GB');
    assert.deepEqual(await b.js(`[...document.querySelectorAll('${form} input')].map(e => e.value)`), ['', '20', '500', '30']);
    for (const text of ['전체 한도를 넘으면 기간이 남았어도 오래된 시안부터', '고정을 풀면 그때부터 보존일을 다시']) await b.text(form, text);
    assert.equal(await b.js(`!!${el(`${form} button`)}`), false, '바꾼 것이 없으면 저장 버튼도 없다');
    await type(0, 'drive/zeta');
    await b.text(`${form} [role=alert]`, '절대 경로');
    assert.equal(await b.js(`${el(`${form} .primary`)}.disabled`), true);
    await type(0, '/Volumes/큰 드라이브/zeta'); await type(2, '30000');
    await b.text(`${form} [role=alert]`, '파일당 한도는');
    await type(2, '1500'); await type(1, '10'); await type(3, '14');
    await b.text(`${form} .outside`, '지금 사용량이 새 전체 한도보다 많습니다');
    s.fail.next = '저장 위치가 없거나 폴더가 아닙니다';
    await b.button(`${form} button`, '저장');
    await b.text(`${form} [role=alert]`, '저장 위치가 없거나 폴더가 아닙니다');
    assert.equal(await b.js(`${field(0)}.value`), '/Volumes/큰 드라이브/zeta', '실패해도 적은 값은 남는다');
    await b.button(`${form} button`, '저장');
    await b.text(form, '15.2 GB / 10.0 GB');
    assert.deepEqual(s.changes().at(-1), { method: 'PUT', path: '/api/artifacts/settings', body: { root: '/Volumes/큰 드라이브/zeta', maxBytes: 10_000_000_000, fileMaxBytes: 1_500_000_000, days: 14 } });
    await b.wait(`!${el(`${form} button`)}`, '저장 뒤 정리');
    await mobile(b, 320, 700);
    await b.wait('innerWidth === 320', '모바일 폭');
    assert.deepEqual(await fits(b, `${form} *`), []);
  });
});
