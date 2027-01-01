import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { browser, el, type Browser } from './browser.ts';
import { eventually, project, type Daemon } from './fixture.ts';
import { get, png, put, setup, view, wav, webm } from './fixture-artifact.ts';

/** 시안이 지나는 길 전체. 허브와 페어링한 기기 둘, 저장소, 화면은 모두 진짜이고 AI CLI만 대역이다. */
test('한 기기에서 만든 시안이 그 기기가 꺼진 뒤에도 대화에 보이고, 다른 기기로 그대로 가며, 고정·만료·위치 변경을 거친다', { timeout: 150_000 }, async (t) => {
  const { f, folder, task, settled, said } = setup(t), [hub, maker, editor] = await Promise.all(['hub', 'maker', 'editor'].map((n) => f.daemon(n)));
  await hub.api('POST', '/setup', { done: true });
  const pair = async (d: Daemon): Promise<string> => {
    const { code } = await hub.api('POST', '/pair-code');
    await d.api('POST', '/link', { url: hub.origin, code });
    return (await d.api('GET', '/state')).devices[0].id;
  };
  const made = await pair(maker), edits = await pair(editor);
  const online = (id: string, yes: boolean) => eventually(async () => (await hub.api('GET', '/state')).devices.some((d: any) => d.id === id && d.online === yes), `기기 연결 ${yes}`);
  await online(made, true); await online(edits, true);

  const draw = folder('draw'), edit = folder('edit'), elsewhere = folder('elsewhere'), drive = folder('drive'), sources = folder('sources'), downloads = folder('downloads');
  const p = await project(hub, made, draw, '시안 공유'), other = await project(hub, edits, elsewhere, '다른 프로젝트');
  const second = (await hub.api('POST', `/devices/${edits}/call`, { method: 'folders.add', params: { path: edit, access: 'work' } })).id;
  await hub.api('PUT', `/projects/${p.id}/folders`, { folders: [{ device_id: made, folder_id: p.folder, label: 'repo' }, { device_id: edits, folder_id: second, label: 'edit' }] });
  const list = async (): Promise<any[]> => hub.api('GET', `/projects/${p.id}/artifacts`);
  const bytes = async (url: string) => { const r = await fetch(hub.origin + url); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }; };

  // 사람이 대화에 올린 파일과 저장할 드라이브에 원래 있던 파일. 시안의 정책이 건드리면 안 된다.
  const attached = png(60, 60, [9, 9, 9]);
  const sent = await fetch(`${hub.origin}/api/projects/${p.id}/media?name=${encodeURIComponent('내 사진.png')}`, { method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'image/png' }, body: new Uint8Array(attached) });
  assert.equal(sent.status, 200, await sent.text());
  writeFileSync(join(drive, '내 영상.webm'), 'mine');
  const attachment = (await hub.api('GET', `/projects/${p.id}/messages`)).map((m: any) => /\/api\/projects\/[^)>\s]+\/media\/[^)>\s]+/.exec(m.body)?.[0]).find(Boolean);

  // 올리기 → 작업 보고
  const media: Record<string, Buffer> = { '첫 안.png': png(640, 400, [40, 90, 200]), '둘째 안.png': png(640, 400, [200, 90, 40]), '움직임.webm': webm, '소리.wav': wav() };
  for (const [name, body] of Object.entries(media)) writeFileSync(join(sources, name), body);
  const names = Object.keys(media), first = await settled(hub, await task(hub, p.id, 'repo', 'make', [
    { copy: names.map((n): [string, string] => [join(sources, n), n]), block: [...names.slice(1), names[0]].map((n) => put(n)) },
    { say: '시안을 만들었습니다.\n\n{markdown}' },
  ]));
  assert.equal(first.status, 'done', first.result);
  const shots = Object.fromEntries((await list()).map((a) => [a.name, a]));
  assert.deepEqual(Object.keys(shots).sort(), [...names].sort());
  assert.ok(first.result.includes(`![첫 안.png](<${shots['첫 안.png'].url}>)`), first.result);

  // 총괄 대화 표시 → 원본 기기 종료
  await eventually(async () => (await hub.api('GET', `/projects/${p.id}/messages`)).some((m: any) => m.role === 'assistant' && m.body.includes(shots['첫 안.png'].url)), '총괄의 시안 표시');
  await maker.stop();
  await online(made, false);

  // 다른 기기로 가져와 원본과 견주고, 고쳐서 다시 올린다.
  const fixed = png(640, 400, [90, 200, 90]);
  writeFileSync(join(sources, 'fixed.png'), fixed);
  const next = await settled(hub, await task(hub, p.id, 'edit', 'edit', [
    { block: names.map((n) => get(shots[n].key)) },
    { copy: [[join(sources, 'fixed.png'), '고친 안.png']], block: [put('고친 안.png')] }, {},
  ]));
  assert.equal(next.status, 'done', next.result);
  const copies = [...said('edit', 2).matchAll(/"path":("[^"]+")/g)].map((m) => JSON.parse(m[1]) as string);
  assert.deepEqual(copies.map((c) => basename(c)), names);
  for (const c of copies) assert.ok(c.startsWith(realpathSync(editor.data)) && readFileSync(c).equals(media[basename(c)]), c);
  const redo = view(said('edit', 3));

  // 다른 프로젝트의 작업자와 주소로는 닿지 않는다.
  await settled(hub, await task(hub, other.id, 'repo', 'spy', [{ block: [get(shots['첫 안.png'].key), get(shots['첫 안.png'].url), { do: 'aoz', run: 'artifact list', args: { project: '시안 공유' } }] }, {}]));
  assert.equal(said('spy', 2).match(/^aoz artifact [^\n]* failed: /gm)?.length, 3);
  assert.ok(!existsSync(join(editor.data, 'transfers', other.id)));
  assert.equal((await bytes(shots['첫 안.png'].url.replace(p.id, other.id))).status, 404);

  const open = (name: string, run: (b: Browser) => Promise<void>) => browser(folder(name), hub.origin, run);
  // 접힌 작업 보고 안에도 같은 그림이 있으므로 보이는 것만 본다.
  const shown = (b: Browser, selector: string) => b.wait(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.checkVisibility()); e?.scrollIntoView({ block: 'center' }); return e?.complete && e.naturalWidth === 640; })()`, `그림 ${selector}`);
  const card = (key: string) => `.artifacts [data-artifact="${key}"]`, one = shots['첫 안.png'];
  await open('before', async (b) => {
    // 만든 기기가 꺼져 있어도 대화와 작업 보고에 보인다.
    await b.open(`/p/${p.id}`);
    await shown(b, `.chat img[src="${one.url}"]`);
    await b.open(`/p/${p.id}/tasks/${first.id}`);
    await b.click('.panel details[data-row=result] summary');
    await shown(b, `.panel details img[src="${one.url}"]`);

    await b.open(`/p/${p.id}/artifacts`);
    await b.wait(`document.querySelectorAll('.artifacts > li').length === 5`, '시안 목록');
    await b.wait(`${el(`${card(shots['움직임.webm'].key)} video`)}?.readyState > 0`, '영상 미리보기');
    for (const key of [one.key, redo.id]) await b.click(`${card(key)} input[type=checkbox]`);
    await b.click('.artifact-bar .primary');
    for (const key of [one.key, redo.id]) await shown(b, `.compare [data-artifact="${key}"] img`);
    await b.button('.compare-dialog header button', '닫기');

    await b.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await b.click(`${card(one.key)} [data-media-open]`);
    await b.click('.media-dialog a[download]');
    const file = await eventually(() => readdirSync(downloads).find((n) => n.endsWith('.png')), '내려받기');
    assert.equal(file.normalize('NFC'), '첫 안.png');
    await eventually(() => readFileSync(join(downloads, file)).equals(media['첫 안.png']), '내려받은 원본');
    await b.button('.artifact-detail button', '고정 보관');
    await b.text('.media-dialog .artifact-detail', '만료 없음');
    assert.equal((await list()).find((a) => a.key === one.key).pinned, true);

    // 저장 위치를 바꾸면 새 시안부터 그곳에 둔다.
    await b.open('/settings');
    await b.fill('.artifact-settings input', drive);
    await b.button('.artifact-settings button', '저장');
    await eventually(async () => (await hub.api('GET', '/artifacts/settings')).root === drive, '저장 위치 변경');
  });
  const filesIn = (at: string) => readdirSync(at).filter((n) => n.startsWith('aoz-artifacts-')).flatMap((d) => readdirSync(join(at, d)).filter((n) => !n.startsWith('.')));
  const late = await settled(hub, await task(hub, p.id, 'edit', 'late', [{ copy: [[join(sources, '둘째 안.png'), '새 위치.png']], block: [put('새 위치.png')] }, {}]));
  assert.equal(late.status, 'done', late.result);
  const moved = view(said('late', 2));
  assert.deepEqual([filesIn(hub.data).length, filesIn(drive)], [5, [moved.id]]);
  assert.ok((await bytes(one.url)).body.equals(media['첫 안.png']), '먼저 올린 시안은 제자리에서 읽힌다');

  // 한도를 넘는 시안은 까닭을 알리고 아무것도 밀어내지 않는다.
  await hub.api('PUT', '/artifacts/settings', { fileMaxBytes: 100 });
  const big = await settled(hub, await task(hub, p.id, 'edit', 'big', [{ copy: [[join(sources, '둘째 안.png'), '큰 것.png']], block: [put('큰 것.png')] }, {}]));
  assert.equal(big.status, 'done');
  assert.match(said('big', 2), /artifact put 큰 것\.png failed: 시안은 파일당/);
  assert.equal((await list()).length, 6);

  // 보존 기간이 지난 것처럼 기록을 당겨 놓고 다시 켠다.
  await hub.stop();
  const record = join(hub.data, 'artifacts.json'), state = JSON.parse(readFileSync(record, 'utf8'));
  for (const i of state.items) if (i.key !== moved.id) i.since -= 31 * 86_400_000;
  writeFileSync(record, JSON.stringify(state));
  await hub.start();
  assert.deepEqual((await list()).map((a) => a.key).sort(), [one.key, moved.id].sort(), '고정한 시안과 새 시안만 남는다');
  for (const n of names.slice(1)) assert.equal((await bytes(shots[n].url)).status, 410);
  await eventually(() => filesIn(hub.data).join() === one.key, '만료된 파일 정리', 20_000);
  await open('after', async (b) => {
    await b.open(`/p/${p.id}`);
    await shown(b, `.chat img[src="${one.url}"]`);
    await b.open(`/p/${p.id}/artifacts`);
    await b.button(`${card(one.key)} button`, '고정 해제');
    await b.text(`${card(one.key)} .artifact-expiry`, '일 남음');
    assert.equal(await b.js(`document.querySelectorAll('.artifacts > li').length`), 2);
  });
  const [free] = (await list()).filter((a) => a.key === one.key);
  assert.ok(Math.abs(free.expiresAt - Date.now() - 30 * 86_400_000) < 60_000, '고정을 푼 때부터 보존일을 다시 센다');

  // 사용자의 것은 그대로다.
  assert.equal(readFileSync(join(drive, '내 영상.webm'), 'utf8'), 'mine');
  assert.ok(attachment, '첨부 주소');
  assert.ok((await bytes(attachment)).body.equals(attached), '대화에 올린 파일은 시안 정책을 따르지 않는다');
  await hub.api('DELETE', `/projects/${p.id}`);
  await eventually(() => !filesIn(hub.data).length && !filesIn(drive).length, '프로젝트와 함께 시안 삭제');
  assert.equal(readFileSync(join(drive, '내 영상.webm'), 'utf8'), 'mine');
  for (const c of copies) assert.ok(existsSync(c), '받은 사본은 기기의 기한을 따른다');
});
