import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, request, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { artifactPath, mimeOf } from '../web/media-source.js';
import { browser, el, type Browser } from './browser.ts';
import { eventually, fixture } from './fixture.ts';
import { png } from './fixture-artifact.ts';

const timeout = 55_000, DAY = 86_400_000;
const key = (n: number) => n.toString(16).padStart(32, '0');
interface Sent { pid: string; query: string; name: string; header: unknown; body: Buffer; res: ServerResponse; answer: (status?: number, more?: object) => void }

/** 올리기와 시안 목록만 대역이고 화면과 대화 기록은 진짜 허브의 것이다. 올린 답은 시험이 정한 때에 보낸다. */
async function stage(t: TestContext) {
  const f = fixture(t), hub = await f.daemon('hub');
  await hub.api('POST', '/setup', { done: true });
  const { id: pid } = await hub.api('POST', '/projects', { name: '첨부 시험' }), { id: other } = await hub.api('POST', '/projects', { name: '다른 프로젝트' });
  const files = new Map<string, Buffer>(), gone = new Set<string>(), sent: Sent[] = [], items: { pid: string; key: string; url: string; [k: string]: unknown }[] = [], posts: { path: string; text: string }[] = [];
  const mode = { hold: false, cut: false, messages: null as null | Promise<void> };
  let serial = 0;
  const add = (to: string, name: string, body: Buffer, mime = mimeOf(name) ?? 'application/octet-stream') => {
    const id = key(++serial), url = artifactPath(to, id, name), item = { pid: to, key: id, name, mime, size: body.length, createdAt: Date.now() + serial, expiresAt: Date.now() + 29.5 * DAY, pinned: false, url };
    files.set(url, body); items.push(item);
    return item;
  };
  const to = new URL(hub.origin);
  let origin = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, origin), path = url.pathname, json = (status: number, v: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const list = /^\/api\/projects\/([^/]+)\/artifacts$/.exec(path);
    if (list && req.method === 'POST') {
      if (mode.cut) { req.destroy(); return; }
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c);
      const name = url.searchParams.get('name')!, body = Buffer.concat(parts);
      const answer = (status = 200, more?: object) => json(status, status === 200 ? { ...add(list[1], name.normalize('NFC').replace(/[^\p{L}\p{N}\p{M} _.,()'&+-]/gu, '_'), body), ...more } : { error: '대역의 오류' });
      sent.push({ pid: list[1], query: url.search, name, header: req.headers['x-aoz'], body, res, answer });
      if (!mode.hold) answer();
      return;
    }
    if (path === '/api/artifacts/settings') return json(200, { root: '', maxBytes: 20e9, fileMaxBytes: 1000, days: 30, usedBytes: 0 });
    if (list) return json(200, items.filter((x) => x.pid === list[1]));
    if (/\/artifacts\//.test(path)) {
      const file = files.get(path);
      if (!file || gone.has(path)) return json(gone.has(path) ? 410 : 404, { error: '정리한 시안' });
      res.writeHead(200, { 'content-type': mimeOf(decodeURIComponent(path.split('/').at(-1)!)) ?? 'application/octet-stream', 'content-length': file.length });
      return res.end(req.method === 'HEAD' ? undefined : file);
    }
    if (req.method === 'POST' && path.endsWith('/messages') && mode.messages) await mode.messages;
    const r = request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers: { ...req.headers, host: to.host, ...(req.headers.origin && { origin: hub.origin }) } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }).on('error', () => res.destroy());
    if (req.method === 'POST' && path.endsWith('/messages')) { let text = ''; for await (const c of req) text += c; posts.push({ path, text: JSON.parse(text).text }); r.end(text); } else req.pipe(r);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => { server.close(); server.closeAllConnections(); });
  const say = (body: string, role = 'assistant') => { const db = new DatabaseSync(join(hub.data, 'aoz.db')); try { db.prepare('INSERT INTO messages(project_id,role,body,created_at) VALUES (?,?,?,?)').run(pid, role, body, Date.now()); } finally { db.close(); } };
  const disk = (path: string, body: string | Buffer) => { const at = join(f.home, 'pick', path); mkdirSync(join(at, '..'), { recursive: true }); writeFileSync(at, body); return at; };
  return { f, pid, other, sent, items, posts, gone, mode, add, say, disk, open: (run: (b: Browser) => Promise<void>) => browser(f.home, origin, run) };
}

const ROW = '.attachments li', SEND = '.composer [aria-label="보내기"]', INPUT = '.composer input[type=file][multiple]';
const pick = async (b: Browser, paths: string[]) => {
  await b.wait(`!!${el(INPUT)}`, '첨부 입력');
  const { root } = await b.send('DOM.getDocument'), { nodeId } = await b.send('DOM.querySelector', { nodeId: root.nodeId, selector: INPUT });
  await b.send('DOM.setFileInputFiles', { nodeId, files: paths });
};
const states = (b: Browser) => b.js<string[]>(`[...document.querySelectorAll('${ROW}')].map(e => e.querySelector('.attachment-name').textContent + ':' + e.dataset.state)`);
const settled = (b: Browser, want: string[]) => b.wait(`JSON.stringify([...document.querySelectorAll('${ROW}')].map(e => e.querySelector('.attachment-name').textContent + ':' + e.dataset.state)) === ${JSON.stringify(JSON.stringify(want))}`, want.join(', '));
const click = (b: Browser, label: string) => b.click(`.composer [aria-label="${label}"]`);
const enter = (b: Browser) => b.js(`${el('.composer textarea')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);

test('여러 파일을 첨부해 올리고, 다 올라간 뒤에만 이름이 같아도 저마다의 id로 보낸다', { timeout }, async (t) => {
  const s = await stage(t), { pid, mode, sent, posts } = s;
  const a = s.disk('1/보고 #1 [최종].txt', '하나'), same = s.disk('2/보고 #1 [최종].txt', '둘'), zip = s.disk('data.zip', Buffer.from([0, 1, 2, 255])), bad = s.disk('안 됨.bin', 'x'), image = s.disk('그림.png', png(40, 30, [20, 90, 200])), empty = s.disk('빈 것.txt', '');
  await s.open(async (b) => {
    await b.open(`/p/${pid}`);
    mode.hold = true;
    await pick(b, [a, same, zip, bad, image, empty]);
    const name = '보고 #1 [최종].txt', safe = '보고 _1 _최종_.txt';
    await eventually(() => sent.length === 3, '한꺼번에 세 개까지');
    await settled(b, [`${name}:uploading`, `${name}:uploading`, 'data.zip:uploading', '안 됨.bin:queued', '그림.png:queued', '빈 것.txt:failed']);
    await b.fill('.composer textarea', '# 그대로 *보일* 글');
    assert.equal(await b.js(`${el(SEND)}.disabled`), true, '올리는 동안 보내지 않는다');
    await enter(b);
    await b.text('.toasts', '파일을 모두 올린 뒤');
    const first = sent.find((x) => x.body.toString() === '하나')!;
    assert.deepEqual([first.query, first.header], [`?name=${encodeURIComponent(name)}`, '1']);
    for (const x of [...sent]) x.answer();
    await eventually(() => sent.length === 5, '나머지 올리기');
    sent.find((x) => x.name === '안 됨.bin')!.answer(500);
    sent.find((x) => x.name === '그림.png')!.answer();
    await settled(b, [`${safe}:done`, `${safe}:done`, 'data.zip:done', '안 됨.bin:failed', '그림.png:done', '빈 것.txt:failed']);
    await b.text('.attachments', '대역의 오류');
    await b.text('.attachments [role=status]', '실패 2개');
    assert.equal(await b.js(`${el(SEND)}.disabled`), true, '실패한 파일을 두고 보내지 않는다');
    assert.equal(await b.js(`!!${el('.composer [aria-label="빈 것.txt 다시 시도"]')}`), false);
    await enter(b);
    assert.equal(posts.length, 0);
    mode.hold = false;
    await click(b, '안 됨.bin 다시 시도');
    await b.wait(`document.querySelectorAll('${ROW}[data-state=done]').length === 5`, '다시 올림');
    await click(b, '빈 것.txt 첨부 빼기');
    await click(b, 'data.zip 첨부 빼기');
    await settled(b, [`${safe}:done`, `${safe}:done`, '안 됨.bin:done', '그림.png:done']);
    // 새로 고쳐도 올린 첨부와 초안이 남는다.
    await b.open(`/p/${pid}`);
    await settled(b, [`${safe}:done`, `${safe}:done`, '안 됨.bin:done', '그림.png:done']);
    await b.click(SEND);
    await eventually(() => posts.length === 1, '메시지');
    const at = (n: string, body: string) => s.items.find((x) => x.name === n && x.size === Buffer.byteLength(body))!.url, [one, two] = [at(safe, '하나'), at(safe, '둘')];
    assert.notEqual(one, two);
    assert.equal(posts[0].text, `# 그대로 *보일* 글\n\n[${safe}](<${one}>)\n[${safe}](<${two}>)\n[안 됨.bin](<${at('안 됨.bin', 'x')}>)\n![그림.png](<${s.items.find((x) => x.name === '그림.png')!.url}>)`);
    await b.wait(`!${el(ROW)} && ${el('.composer textarea')}.value === ''`, '보낸 뒤 비운다');
    await b.wait(`${el('.bubble .plain-message')}?.textContent === '# 그대로 *보일* 글'`, '본문은 쓴 그대로');
    await b.wait(`${el('.bubble .media-thumb img')}?.naturalWidth === 40`, '그림 미리보기');
    assert.deepEqual(await b.js(`[...document.querySelectorAll('.bubble .file-preview a')].map(e => [e.getAttribute('href'), e.download])`), [[`${one}?download=1`, safe], [`${two}?download=1`, safe], [`${at('안 됨.bin', 'x')}?download=1`, '안 됨.bin']]);
    await b.js(`${el('.bubble .file-preview')}.scrollIntoView({ block: 'center' })`);
    await b.text('.bubble .file-preview', 'TXT 파일 · 6 B');

    // 글 없이 첨부만 보낸다.
    assert.equal(await b.js(`${el(SEND)}.disabled`), true);
    await pick(b, [zip]);
    await settled(b, ['data.zip:done']);
    await b.click(SEND);
    await eventually(() => posts.length === 2, '첨부만');
    assert.match(posts[1].text, /^\[data\.zip\]\(<\/api\/projects\/prj_[0-9a-f]{12}\/artifacts\/[0-9a-f]{32}\/data\.zip>\)$/);

    // 연결이 끊기면 까닭을 알리고, 다른 프로젝트의 주소를 답으로 받으면 붙이지 않는다.
    mode.cut = true;
    await pick(b, [s.disk('큰 것.bin', Buffer.alloc(2000))]);
    await b.text('.attachments', '파일당 1.0 KB까지');
    mode.cut = false; mode.hold = true;
    await click(b, '큰 것.bin 다시 시도');
    await eventually(() => sent.at(-1)?.name === '큰 것.bin', '다시 올리기');
    sent.at(-1)!.answer(200, { url: artifactPath(s.other, key(1), 'a.bin') });
    await b.text('.attachments', '서버의 답을 확인할 수 없습니다');
    // 올리는 중에 빼면 요청을 끊고 늦은 답을 버린다.
    await pick(b, [zip]);
    await eventually(() => sent.at(-1)?.name === 'data.zip', '올리는 중');
    await click(b, 'data.zip 첨부 빼기');
    await eventually(() => sent.at(-1)!.res.destroyed, '요청 중단');
    await click(b, '큰 것.bin 첨부 빼기');
    await b.wait(`!${el('.attachments')}`, '모두 뺌');
  });
});

test('프로젝트를 옮겨도 첨부와 초안이 섞이지 않고 올리기는 이어진다', { timeout }, async (t) => {
  const s = await stage(t), { pid, other, mode, sent, posts } = s, go = (b: Browser, id: string) => b.click(`.projects a[href^="/p/${id}"]`);
  await s.open(async (b) => {
    await b.open(`/p/${pid}`);
    mode.hold = true;
    await pick(b, [s.disk('가.txt', '가')]);
    await eventually(() => sent.length === 1, '올리기');
    await go(b, other);
    await b.wait(`${el('.project')}?.dataset.project === '${other}' && !${el('.attachments')}`, '다른 프로젝트');
    await pick(b, [s.disk('나.txt', '나')]);
    await eventually(() => sent.length === 2, '다른 프로젝트의 올리기');
    assert.deepEqual(sent.map((x) => x.pid), [pid, other]);
    for (const x of sent) x.answer();
    await settled(b, ['나.txt:done']);
    await b.fill('.composer textarea', '다른 쪽 초안');
    await go(b, pid);
    await settled(b, ['가.txt:done']);
    assert.equal(await b.js(`${el('.composer textarea')}.value`), '');
    // 보내는 사이 옮겨도 옮겨 간 쪽의 글과 첨부가 남는다.
    let release = () => {};
    mode.messages = new Promise((ok) => { release = ok; });
    await b.fill('.composer textarea', '가를 보냄');
    await b.click(SEND);
    await go(b, other);
    await settled(b, ['나.txt:done']);
    release(); mode.messages = null;
    await eventually(() => posts.length === 1, '보냄');
    await b.wait(`localStorage.getItem('attachments:${pid}') === null && localStorage.getItem('draft:${pid}') === null`, '보낸 쪽만 비운다');
    assert.deepEqual([posts[0].path, await b.js(`${el('.composer textarea')}.value`), await states(b)], [`/api/projects/${pid}/messages`, '다른 쪽 초안', ['나.txt:done']]);
    assert.match(posts[0].text, new RegExp(`^가를 보냄\n\n\\[가\\.txt\\]\\(</api/projects/${pid}/`));
  });
});

test('대화에 끌어다 놓아 첨부하고, 폴더와 대화 밖과 화면 안의 그림은 받지 않는다', { timeout }, async (t) => {
  const s = await stage(t), { pid } = s, one = s.disk('끌기 1.txt', '1'), two = s.disk('끌기 2.tar.gz', '22');
  s.disk('폴더/안.txt', '안');
  await s.open(async (b) => {
    await b.open(`/p/${pid}`);
    await b.wait(`!!${el('.composer textarea')}`, '입력창');
    const drag = async (selector: string, files: string[], drop = true) => {
      const [x, y] = await b.js<number[]>(`(() => { const r = ${el(selector)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      const data = { items: [], files, dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', ...drop ? ['drop'] : []]) await b.send('Input.dispatchDragEvent', { type, x, y, data });
    };
    await drag('.chat .scroll', [one], false);
    await b.text('.drop-hint', '여기에 놓으면');
    await drag('.composer textarea', [one, two]);
    await settled(b, ['끌기 1.txt:done', '끌기 2.tar.gz:done']);
    assert.equal(await b.js(`!!${el('.drop-hint')} || ${el('.composer textarea')}.value !== ''`), false);
    await drag('.chat .scroll', [join(s.f.home, 'pick', '폴더'), one]);
    await settled(b, ['끌기 1.txt:done', '끌기 2.tar.gz:done', '끌기 1.txt:done']);
    await b.text('.toasts', '폴더는 첨부할 수 없습니다');
    await drag('.panel', [one]);
    assert.equal((await states(b)).length, 3);
    assert.equal(await b.js('location.pathname'), `/p/${pid}`, '밖에 놓아도 화면을 떠나지 않는다');
    const prevented = await b.js(`(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'x.png')); const at = ${el('.chat .scroll')};
      at.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: d })); const e = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: d }); at.dispatchEvent(e); at.dispatchEvent(new DragEvent('dragend', { bubbles: true })); return e.defaultPrevented; })()`);
    assert.equal(prevented, false);
    assert.equal((await states(b)).length, 3);
    for (const width of [375, 320]) {
      await b.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 2, mobile: true });
      await b.wait(`innerWidth === ${width}`, '모바일 폭');
      assert.deepEqual(await b.js(`[...document.querySelectorAll('.composer *')].filter(e => e.checkVisibility() && e.getClientRects().length && (e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1)).map(e => e.outerHTML.slice(0, 100))`), [], `${width}px`);
    }
  });
});

test('시안 목록에서 일반 파일을 가려 보고 내려받고 다시 첨부하며, 답이 링크한 파일도 내려받는다', { timeout }, async (t) => {
  const s = await stage(t), { pid, other, posts } = s;
  const image = s.add(pid, '첫 안.png', png(40, 30, [200, 30, 30])), doc = s.add(pid, '기획 (1).pdf', Buffer.from('%PDF')), fake = s.add(pid, '가짜.png', Buffer.from('글'), 'application/octet-stream'), lost = s.add(pid, '지난.csv', Buffer.from('1')), far = s.add(other, '남의 것.pdf', Buffer.from('x'));
  s.gone.add(lost.url); s.items.splice(s.items.indexOf(lost), 1);
  s.say(`정리했습니다. [기획](<${doc.url}>)과 [지난 자료](<${lost.url}>), [남의 것](<${far.url}>)\n\n\`\`\`\n[코드](<${fake.url}>)\n\`\`\``);
  const card = (x: { key: string }) => `.artifacts [data-artifact="${x.key}"]`;
  await s.open(async (b) => {
    await b.open(`/p/${pid}/artifacts`);
    await b.text('.said .shared-files', 'PDF 파일 · 4 B');
    await b.text('.said .shared-files', '찾을 수 없는 파일입니다');
    assert.deepEqual(await b.js(`[...document.querySelectorAll('.said .file-preview a')].map(e => e.getAttribute('href'))`), [`${doc.url}?download=1`]);
    assert.equal(await b.js(`${el('.said .shared-files')}.textContent.includes('남의 것')`), false);

    await b.text('.panel .row', '시안 1개 · 파일 2개');
    assert.deepEqual(await b.js(`[...document.querySelectorAll('.artifacts > li')].map(e => [e.dataset.artifact, !!e.querySelector('.file-preview a[download]'), !!e.querySelector('input[type=checkbox]')])`), [[fake.key, true, false], [doc.key, true, false], [image.key, false, true]]);
    const count = (n: number) => b.wait(`document.querySelectorAll('.artifacts > li').length === ${n}`, `${n}개`);
    await b.button('.artifact-filter button', '파일'); await count(2);
    await b.button('.artifact-filter button', '시안'); await count(1);
    await b.button('.artifact-filter button', '전체'); await count(3);

    await b.button(`${card(doc)} button`, '대화에 첨부');
    await b.button(`${card(image)} button`, '대화에 첨부');
    await settled(b, ['기획 (1).pdf:done', '첫 안.png:done']);
    await b.text(card(doc), '첨부됨');
    await b.button(`${card(doc)} button`, '첨부됨');
    assert.equal((await states(b)).length, 2, '같은 것을 두 번 붙이지 않는다');
    for (const width of [375, 320]) {
      await b.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 2, mobile: true });
      await b.wait(`innerWidth === ${width}`, '모바일 폭');
      assert.deepEqual(await b.js(`[...document.querySelectorAll('.panel .artifacts *, .artifact-filter *')].filter(e => e.checkVisibility() && (e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1)).map(e => e.outerHTML.slice(0, 100))`), [], `${width}px`);
    }
    await b.click(SEND);
    await eventually(() => posts.length === 1, '다시 보냄');
    assert.equal(posts[0].text, `[기획 (1).pdf](<${doc.url}>)\n![첫 안.png](<${image.url}>)`);
    await b.text(card(doc), '대화에 첨부');
    assert.equal(s.sent.length, 0, '다시 올리지 않는다');
  });
});
