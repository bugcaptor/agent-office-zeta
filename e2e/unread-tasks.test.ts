import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browser } from './browser.ts';
import { focus, setup, shows, start, stays, visit } from './fixture-unread.ts';

const timeout = 100_000;

test('작업 목록에서 확인하지 않은 결과를 구분하고, 보이는 결과만 확인한 것으로 둔다', { timeout }, async (t) => {
  const { f, hub, a, b, task, idle, home } = await setup(t);
  const old = await task(b, 'plain', '도입 전 작업');
  await browser(home('one'), hub.origin, async (page) => {
    await focus(page, true);
    await start(page, `/p/${a}`);
    const done = await task(b, 'plain', '끝난 일'), failed = await task(b, 'fail-release', '실패한 일'), review = await task(b, 'unclear', '다시 볼 일');
    await shows(page, '나 프로젝트', '3/3');
    await focus(page, false);
    await visit(page, `/p/${b}`);
    await page.wait(`document.querySelectorAll('.tasks .task-new').length === 3`, '새 결과 표시');
    const row = (id: number) => `document.getElementById('task-${id}').closest('li')`;
    assert.equal(await page.js(`${row(failed)}.querySelector('.task-news').textContent`), '새 실패');
    assert.equal(await page.js(`${row(done)}.querySelector('.task-news').textContent`), '새 완료');
    assert.equal(await page.js(`${row(review)}.querySelector('.task-news').textContent`), '새 확인 필요');
    assert.ok(await page.js(`document.querySelector('.tasks .task-divider').previousElementSibling === ${row(review)}`), '완료된 작업 구분선은 그대로다');
    assert.ok(await page.js(`!${row(old)}.querySelector('.task-news') && !!${row(old)}.querySelector('.task-muted .dot.done')`), '확인한 작업은 전과 같다');
    assert.ok(await page.js(`!!${row(done)}.querySelector('.task-muted .dot.done')`), '완료 체크와 흐림은 새 결과에도 남는다');
    await stays(page, '나 프로젝트', '3/3', '포커스가 없는 동안');
    await focus(page, true);
    await shows(page, '나 프로젝트', '0/0');
    assert.equal(await page.js(`document.querySelectorAll('.tasks .task-new').length`), 3, '보는 동안에는 무엇이 새것이었는지 남는다');
    await focus(page, false);
    await page.wait(`!document.querySelector('.tasks .task-new')`, '자리를 비우면 본 표시를 거둔다');

    // 진행 중인 작업과 나란히 있을 때의 구분선, 그리고 다른 탭을 보는 동안의 결과
    await focus(page, true);
    await visit(page, `/p/${b}/memory`);
    await page.js(`document.querySelector('.chat').style.visibility = 'hidden'; true`); // 대화의 보고도 결과를 보인 것이므로 가린다
    const held = (await hub.api('POST', `/projects/${b}/tasks`, { folder: 'repo', title: '오래 걸리는 일', instructions: 'Fixture job: hold' })).id as number;
    await shows(page, '나 프로젝트', '0/0');
    f.release('hold');
    await idle();
    await shows(page, '나 프로젝트', '1/1');
    await stays(page, '나 프로젝트', '1/1', '기억 탭을 보는 동안');
    assert.ok(await page.js(`!!document.querySelector('[role=tab] .news-results')`), '작업 탭에 표시한다');
    await visit(page, `/p/${b}/tasks/${done}`);
    await stays(page, '나 프로젝트', '1/1', '다른 작업의 상세');
    await visit(page, `/p/${b}/tasks/${held}`);
    await shows(page, '나 프로젝트', '1/0');
    await page.js(`document.querySelector('.chat').style.visibility = ''; true`);
    await shows(page, '나 프로젝트', '0/0');

    // 같은 작업을 다시 시켜 나온 결과는 다시 새것이다. 도는 동안에는 결과가 없다.
    await visit(page, `/p/${a}`);
    await hub.api('POST', `/tasks/${failed}/send`, { text: 'Fixture job: again' });
    await idle();
    await shows(page, '나 프로젝트', '1/1');
    // 대화에서 그 결과의 보고를 보아도 확인한 것이다.
    await visit(page, `/p/${b}/memory`);
    await shows(page, '나 프로젝트', '0/0');

    // 일괄 확인
    await focus(page, false);
    await task(b, 'plain'); await task(b, 'plain');
    await visit(page, `/p/${b}/tasks`);
    await page.text('.new-results', '확인하지 않은 결과 2개');
    await page.button('.new-results button', '모두 확인함');
    await shows(page, '나 프로젝트', '2/0');
  });
});

test('좁은 화면에서 목록이 닫혀 있어도 새 소식을 알리고, 옆 패널에 덮인 대화는 읽은 것이 아니다', { timeout }, async (t) => {
  const { hub, a, b, say, task, home } = await setup(t);
  await browser(home('one'), hub.origin, async (page) => {
    await focus(page, true);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true });
    await start(page, `/p/${a}`);
    await say(b, '소식');
    await task(b, 'fail-release');
    const back = `document.querySelector('.top .only-small')`;
    await page.wait(`${back}.getAttribute('aria-label') === '프로젝트 목록, 다른 프로젝트에 새 메시지 2개, 새 작업 결과 1개, 실패나 확인 필요 있음'`, '닫힌 목록의 새 소식');
    assert.ok(await page.js(`document.querySelector('.news-dot').getBoundingClientRect().width > 0 && getComputedStyle(document.querySelector('.side')).display === 'none'`));
    for (const path of ['/settings', '/devices', '/usage', '/characters']) { await visit(page, path); await page.wait(`${back}?.textContent === '3'`, `${path}의 새 소식`); }
    await visit(page, `/p/${a}/tasks`);
    await say(a, '덮인 대화');
    await page.wait(`document.querySelector('.panel .news-dot')?.textContent === '4' && document.querySelector('.panel [aria-label^="닫기"]').getAttribute('aria-label').startsWith('닫기, 대화에 새 메시지 1개, 다른 프로젝트에 새 메시지 2개')`, '패널을 닫는 단추의 새 메시지');
    await stays(page, '가 프로젝트', '1/0', '패널에 덮인 대화');
    await page.click('.panel [aria-label^="닫기"]');
    await shows(page, '가 프로젝트', '0/0');
    await visit(page, '/');
    await stays(page, '나 프로젝트', '2/1', '목록만 본 것');
    for (const scheme of ['light', 'dark']) {
      await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      const contrast = await page.js<number[]>(`[...document.querySelectorAll('.news-messages, .news-results')].map((e) => {
        const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const light = (color) => { c.fillStyle = color; c.fillRect(0, 0, 1, 1); const [r, g, b] = [...c.getImageData(0, 0, 1, 1).data].map((v) => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
        const s = getComputedStyle(e), [hi, lo] = [light(s.color), light(s.backgroundColor)].sort((a, b) => b - a);
        return (hi + .05) / (lo + .05);
      })`);
      assert.ok(contrast.length === 2 && contrast.every((x) => x >= 4.5), `${scheme} 대비 ${contrast}`);
    }
    assert.ok(await page.js('document.documentElement.scrollWidth <= innerWidth'), '가로로 넘치지 않는다');
  });
});
