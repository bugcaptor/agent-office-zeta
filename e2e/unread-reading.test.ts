import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { browser, el, type Tab } from './browser.ts';
import { afterDivider, bottomGap, chrome, focus, LONG, scroller, setup, shows, start, stays, visit } from './fixture-unread.ts';

const timeout = 100_000;

test('보지 않는 프로젝트의 새 메시지와 결과를 실시간으로 세고, 열어서 볼 때까지 지우지 않는다', { timeout }, async (t) => {
  const { hub, a, b, say, task, home } = await setup(t);
  await say(b, '도입 전 기록');
  await browser(home('one'), hub.origin, async (page) => {
    await focus(page, true);
    await start(page, `/p/${a}`);
    await shows(page, '나 프로젝트', '0/0');
    assert.notEqual(await page.js('Notification.permission'), 'granted', '알림 권한과 상관없다');
    await say(b, '첫 소식');
    await shows(page, '나 프로젝트', '1/0');
    await task(b, 'plain'); // 보고를 받은 총괄의 답도 메시지다
    await shows(page, '나 프로젝트', '2/1');
    await page.wait(`document.title === '(3) 가 프로젝트 - Zeta'`, '탭 이름');
    // 갱신을 받거나 그 프로젝트의 글을 내려받는 것만으로는 읽은 것이 아니다.
    await page.js(`fetch('/api/projects/${b}/chat-view', { method: 'POST', headers: { 'x-aoz': '1' }, body: '{}' }).then((r) => r.json()).then((v) => v.history.messages.length)`);
    await visit(page, '/settings');
    await stays(page, '나 프로젝트', '2/1', '다른 화면을 보는 동안');
    await page.send('Page.reload');
    await page.wait(`!!document.querySelector('.app')`, '새로고침');
    await shows(page, '나 프로젝트', '2/1');
    await visit(page, `/p/${b}`);
    await page.wait(`${afterDivider}.includes('첫 소식')`, '첫 새 메시지 앞의 구분선');
    await shows(page, '나 프로젝트', '0/0');
    assert.ok(await page.js(`!!document.querySelector('.chat-unread-divider')`), '읽은 뒤에도 선은 남는다');
    await page.wait(`document.title === '나 프로젝트 - Zeta'`, '탭 이름의 수가 사라짐');
    await page.send('Page.reload');
    await page.wait(`!!document.querySelector('.msg')`, '새로고침');
    await stays(page, '나 프로젝트', '0/0', '읽은 것은 새로고침해도 읽은 것이다');
    assert.ok(!await page.js(`!!document.querySelector('.chat-unread-divider')`), '새것이 없으면 선도 없다');
    // 보고 있는 대화에 온 답에는 선을 긋지 않고 바로 읽은 것으로 둔다.
    await say(b, '보는 중에 온 말');
    await page.wait(`document.querySelector('.thread').textContent.includes('이어서: 보는 중에 온 말')`, '보는 중의 답');
    await stays(page, '나 프로젝트', '0/0', '보고 있는 답');
    assert.ok(!await page.js(`!!document.querySelector('.chat-unread-divider, .unread-bar')`));
  });
});

test('포커스를 잃었거나, 탭이 가려졌거나, 최신 글이 화면 밖이면 읽은 것으로 두지 않는다', { timeout }, async (t) => {
  const { hub, b, say, home } = await setup(t), one = home('one');
  await say(b, LONG);
  await say(b, LONG);
  await browser(one, hub.origin, async (page) => {
    await focus(page, true);
    await start(page, `/p/${b}`);
    await page.wait(`document.querySelectorAll('.msg').length >= 4 && ${bottomGap} < 2`, '긴 대화의 맨 아래');
    await sleep(500);

    await focus(page, false); // 창은 그대로 보이고 다른 프로그램이 앞에 왔다
    assert.deepEqual(await page.js('[document.visibilityState, document.hasFocus()]'), ['visible', false]);
    await say(b, '자리를 비운 사이');
    await page.wait(`${afterDivider}.includes('이어서: 자리를 비운 사이')`, '비운 사이의 구분선');
    await stays(page, '나 프로젝트', '1/0', '포커스가 없는 동안');
    await focus(page, true);
    await shows(page, '나 프로젝트', '0/0');

    // 같은 창의 다른 탭을 앞에 두면 이 탭은 실제로 숨는다.
    await focus(page, false);
    await page.send('Page.bringToFront');
    const all = await chrome(one);
    let tab: Tab | undefined;
    try {
      tab = await all.open('about:blank', false);
      await page.wait(`document.visibilityState === 'hidden'`, '가려진 탭');
      await say(b, '가려진 사이 1');
      await say(b, '가려진 사이 2');
      await shows(page, '나 프로젝트', '2/0');
      await stays(page, '나 프로젝트', '2/0', '가려진 동안');
      assert.match(await page.js(afterDivider), /가려진 사이 1/, '선은 새로 비운 사이의 첫 글로 옮긴다');
      await page.send('Page.bringToFront');
      await shows(page, '나 프로젝트', '0/0');
    } finally { tab?.close(); all.close(); }

    // 지난 글을 읽는 동안: 자리를 지키고, 세고, 아래를 가리킨다.
    await page.js(`${el(scroller)}.scrollTop = 300; true`);
    await sleep(300);
    const top = await page.js(`${el(scroller)}.scrollTop`);
    await say(b, '위를 읽는 사이');
    await page.text('.unread-bar', '새 메시지 1개 보기');
    await stays(page, '나 프로젝트', '1/0', '화면 밖의 새 글');
    assert.equal(await page.js(`${el(scroller)}.scrollTop`), top, '읽던 자리를 옮기지 않는다');
    assert.ok(await page.js(`!!document.querySelector('.unread-bar .down')`));
    await page.click('.unread-bar button');
    await shows(page, '나 프로젝트', '0/0');
    await page.wait(`!document.querySelector('.unread-bar')`, '안내가 사라짐');

    // 손을 오래 떼었으면 앞에 있는 창이라도 자리를 비운 것이다.
    await page.js(`(() => { const now = Date.now.bind(Date); Date.now = () => now() + 10 * 60_000; })()`);
    await say(b, '손을 뗀 사이');
    await stays(page, '나 프로젝트', '1/0', '만지지 않는 동안');
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 500, y: 400 });
    await shows(page, '나 프로젝트', '0/0');

    // 대화상자에 덮인 글도 본 것이 아니다.
    await page.click('.side [aria-label="새 프로젝트"]');
    await page.wait(`!!document.querySelector('dialog[open]')`, '대화상자');
    await say(b, '덮인 사이');
    await stays(page, '나 프로젝트', '1/0', '대화상자 뒤');
    await page.click('dialog [aria-label="닫기"]');
    await shows(page, '나 프로젝트', '0/0');
  });
});
