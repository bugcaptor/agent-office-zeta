import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { browser, el, type Tab } from './browser.ts';
import { afterDivider, badges, bottomGap, chrome, focus, LONG_ENOUGH, scroller, setup, shows, start, stays, visit } from './fixture-unread.ts';

const timeout = 100_000;

test('건너뛴 글은 남고, 오래된 첫 새 메시지로 가서 앞뒤를 이어 읽는다', { timeout }, async (t) => {
  const { hub, a, b, write, home } = await setup(t);
  const fill = (from: number, n: number) => write(Array.from({ length: n }, (_, i) => ({ project_id: b, role: i % 2 ? 'assistant' : 'user', body: `글 ${from + i}\n\n${'자리를 차지하는 줄\n\n'.repeat(4)}` })));
  await hub.stop(); fill(1, 60); await hub.start();
  const one = home('one');
  await browser(one, hub.origin, async (page) => { await focus(page, true); await start(page, `/p/${a}`); await shows(page, '나 프로젝트', '0/0'); });
  // 브라우저를 닫은 사이에 한 쪽(50개)보다 많이 왔다.
  await hub.stop(); fill(61, 140); await hub.start();
  await browser(one, hub.origin, async (page) => {
    await focus(page, true);
    await page.open(`/p/${a}`);
    await shows(page, '나 프로젝트', '70/0');
    await visit(page, `/p/${b}`);
    await page.wait(`document.querySelectorAll('[data-message-id]').length === 50 && ${bottomGap} < 2`, '처음에는 마지막 한 쪽만');
    await page.wait(`/새 메시지 6[0-9]개 보기/.test(document.querySelector('.unread-bar')?.textContent)`, '보인 것만 빠진다');
    await sleep(LONG_ENOUGH);
    const left = Number((await page.js<string>(badges('나 프로젝트'))).split('/')[0]);
    assert.ok(left >= 66 && left < 70, `맨 아래에 보인 몇 개만 읽었다: ${left}`);
    await page.click('.unread-bar button');
    await page.wait(`${afterDivider}.includes('글 62')`, '첫 새 메시지로 이동');
    const place = `(() => { const d = document.querySelector('.chat-unread-divider').getBoundingClientRect(), s = ${el(scroller)}.getBoundingClientRect(); return d.top - s.top; })()`;
    assert.ok(await page.js(`Math.abs(${place} - 12) < 3`), '선이 화면 위쪽에 있다');
    assert.equal(await page.js(`document.activeElement.className`), 'chat-unread-divider');
    assert.equal(await page.js(`document.querySelectorAll('[data-message-id]').length`), 100, '앞뒤 한 쪽씩만 읽어 온다');
    await page.wait(`Number(${badges('나 프로젝트')}.split('/')[0]) < ${left}`, '보이는 글부터 읽음');
    assert.ok(await page.js(`Math.abs(${place} - 12) < 3`), '읽음 처리가 자리를 옮기지 않는다');
    // 앞뒤 쪽을 더 불러도 보던 줄이 그대로 있다.
    await page.js(`${el(scroller)}.scrollTop = 0; true`);
    await sleep(200);
    const seen = `document.querySelector('[data-message-id]')`, id = await page.js(`${seen}.dataset.messageId`), y = await page.js(`${seen}.getBoundingClientRect().top`);
    await page.click('.history-older');
    await page.wait(`document.querySelectorAll('[data-message-id]').length > 100`, '이전 쪽');
    assert.ok(Math.abs(await page.js<number>(`document.querySelector('[data-message-id="${id}"]').getBoundingClientRect().top`) - y) < 2);
    await page.button('.chat nav button', '↓ 다음 대화 50개 더 보기');
    await page.wait(`document.querySelectorAll('[data-message-id]').length > 150`, '다음 쪽');
    const ids = await page.js<number[]>(`[...document.querySelectorAll('[data-message-id]')].map((e) => Number(e.dataset.messageId))`);
    assert.deepEqual(ids, [...new Set(ids)].sort((x, y) => x - y), '빠지거나 겹치지 않는다');
    // 남은 것은 한꺼번에 읽음으로 둔다.
    await page.js(`${el(scroller)}.scrollTop = 0; true`);
    await page.button('.unread-bar button', '모두 읽음');
    await shows(page, '나 프로젝트', '0/0');
    const at = JSON.parse(await page.js(`localStorage['aoz.read:${b}']`));
    assert.deepEqual(at.r, [], '읽은 구간이 쌓이지 않는다');
  });
});

test('브라우저마다 따로 세고, 같은 브라우저의 탭은 맞추며, 닫았거나 끊긴 사이의 것도 나온다', { timeout }, async (t) => {
  const { hub, a, b, say, task, write, home } = await setup(t), one = home('one'), two = home('two');
  await browser(one, hub.origin, async (page) => { await focus(page, true); await start(page, `/p/${a}`); });
  await say(b, '닫은 사이 1');
  await task(b, 'fail-release');
  await browser(two, hub.origin, async (other) => {
    await focus(other, true);
    await start(other, `/p/${a}`);
    await shows(other, '나 프로젝트', '0/0'); // 처음 연 브라우저에는 지난 기록이다
    await browser(one, hub.origin, async (page) => {
      await focus(page, true);
      await page.open(`/p/${a}`);
      await shows(page, '나 프로젝트', '2/1');
      await say(b, '둘 다 연 사이');
      await shows(page, '나 프로젝트', '3/1');
      await shows(other, '나 프로젝트', '1/0');

      // 데몬이 꺼져 이벤트가 끊긴 동안 기록이 늘었다.
      await hub.stop();
      await page.wait(`!!document.querySelector('.offline')`, '연결 끊김');
      assert.equal(await page.js(badges('나 프로젝트')), '3/1', '끊겨도 세던 것을 지우지 않는다');
      write([{ project_id: b, role: 'assistant', body: '끊긴 사이' }]);
      await hub.start();
      await shows(page, '나 프로젝트', '4/1');
      await shows(other, '나 프로젝트', '2/0');

      const all = await chrome(one);
      let tab: Tab | undefined;
      try {
        tab = await all.open(`${hub.origin}/p/${a}`, true);
        await shows(tab, '나 프로젝트', '4/1');
        await visit(page, `/p/${b}`);
        await shows(page, '나 프로젝트', '0/0');
        await shows(tab, '나 프로젝트', '0/0'); // 서버의 이벤트가 아니라 저장소의 변화로 맞춘다
      } finally { tab?.close(); all.close(); }
      await stays(other, '나 프로젝트', '2/0', '다른 브라우저가 읽어도 남는다');
    });
    await other.click('.side header button.quiet');
    await other.click('.side header button.danger');
    await shows(other, '나 프로젝트', '0/0');
    // 허브의 기록이 백업으로 되돌아가 읽은 자리가 끝 번호보다 크면 물린다. 그대로 두면 새 글이 읽은 것이 된다.
    await other.js(`localStorage['aoz.read:${b}'] = JSON.stringify({ m: 1e9, r: [], t: 1e9, s: {} }); location.reload()`);
    await other.wait(`JSON.parse(localStorage['aoz.read:${b}']).m < 1e9`, '읽은 자리를 물림');
    await say(b, '되돌린 뒤');
    await shows(other, '나 프로젝트', '1/0');
  });
});
