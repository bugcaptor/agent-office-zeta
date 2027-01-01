import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { browser, el } from './browser.ts';
import { eventually, fixture } from './fixture.ts';

test('새 프로젝트에서 기기별로 같은 경로의 폴더를 구분하고 여러 기기를 함께 선택한다', { timeout: 40_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), device = await f.daemon('device');
  const local = (await hub.api('GET', '/state')).devices[0];
  const remote = (await device.api('GET', '/state')).devices[0].id;
  await device.api('POST', `/devices/${remote}/call`, { method: 'device.rename', params: { name: '작업 노트북' } });
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const online = (value: boolean) => eventually(async () =>
    (await hub.api('GET', '/state')).devices.some((d: any) => d.id === remote && d.online === value), '노트북 연결 상태');
  await online(true);
  const path = join(f.home, '같은폴더'.repeat(12));
  mkdirSync(path);
  const register = (id: string) => hub.api('POST', `/devices/${id}/call`, { method: 'folders.add', params: { path, access: 'work' } });
  const a = await register(local.id);
  await browser(f.home, hub.origin, async (page) => {
    const group = 'fieldset.project-folders', boxes = `[...document.querySelectorAll('${group} input')]`;
    await page.open('/setup/hub/project');
    await page.wait(`${boxes}.length === 1 && ${boxes}[0].checked`, '빈 기기는 숨기고 유일한 폴더는 자동 선택');
    const b = await register(remote);
    await page.wait(`${boxes}.length === 2`, '첫 프로젝트에도 두 기기 표시');
    await page.button('main.setup button', '나중에 만들기');
    await page.click('button[aria-label="새 프로젝트"]');
    await page.wait(`${boxes}.length === 2`, '새 프로젝트 기기별 폴더');
    await page.click(`${group}:last-of-type input`);
    assert.deepEqual(await page.js(`${boxes}.map(e => e.checked)`), [false, true]);
    await device.stop();
    await online(false);
    await page.text(`${group}:last-of-type legend`, '작업 노트북 (꺼짐)');
    assert.deepEqual(await page.js(`[...document.querySelectorAll('${group}')].map(g =>
      [g.querySelector('legend').textContent, g.querySelector('small').textContent, g.querySelector('input').checked])`),
      [[local.name, a.path, false], ['작업 노트북 (꺼짐)', b.path, true]]);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
    await page.wait(`${el('dialog')}.scrollWidth <= ${el('dialog')}.clientWidth`, '긴 경로가 좁은 화면 안에서 줄바꿈');
    await page.click(`${group}:first-of-type input`);
    await page.fill('dialog input[required]', '기기별 선택');
    await page.button('dialog button', '만들기');
    await page.text('.chat h1', '기기별 선택');
    const pid = await page.js<string>('location.pathname.split("/")[2]');
    const { folders } = await hub.api('GET', `/projects/${pid}`);
    assert.deepEqual(folders.map((l: any) => [l.device_id, l.folder_id]), [[local.id, a.id], [remote, b.id]]);
  });
});
