import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { attach, el, type Browser } from './browser.ts';
import { eventually, fixture } from './fixture.ts';

/** 읽음이 되는 데 걸리는 시간보다 넉넉히 길다. 읽음이 되지 않아야 하는 것을 볼 때 기다린다. */
export const LONG_ENOUGH = 2_000;
export const LONG = '긴 글의 한 줄입니다. '.repeat(260);

export async function setup(t: TestContext) {
  const f = fixture(t), hub = await f.daemon('hub'), device = (await hub.api('GET', '/state')).devices[0].id, path = join(f.home, 'repo');
  mkdirSync(path);
  await hub.api('POST', '/setup', { done: true });
  const folder = (await hub.api('POST', `/devices/${device}/call`, { method: 'folders.add', params: { path, access: 'work' } })).id;
  const make = async (name: string) => (await hub.api('POST', '/projects', { name, backend: 'claude', folders: [{ device_id: device, folder_id: folder, label: 'repo' }] })).id as string;
  const idle = () => eventually(async () => {
    for (let i = 0; i < 3; i++) { if ((await hub.api('GET', '/state')).projects.some((p: any) => p.busy || p.runningTasks || p.queuedTasks)) return false; await sleep(60); }
    return true;
  }, '모든 일이 끝남', 20_000);
  const say = async (pid: string, text: string) => { await hub.api('POST', `/projects/${pid}/messages`, { text }); await idle(); };
  const task = async (pid: string, job: string, title = job) => {
    const { id } = await hub.api('POST', `/projects/${pid}/tasks`, { folder: 'repo', title, instructions: `Fixture job: ${job}` });
    await idle();
    return id as number;
  };
  /** 꺼진 허브의 기록에 바로 적는다. 긴 대화나 꺼진 사이의 기록을 만든다. */
  const write = (rows: { project_id: string; role: string; body: string; meta?: object }[]) => {
    const db = new DatabaseSync(join(hub.data, 'aoz.db'));
    try { for (const r of rows) db.prepare('INSERT INTO messages(project_id,role,body,meta,state,created_at) VALUES (?,?,?,?,1,?)').run(r.project_id, r.role, r.body, JSON.stringify(r.meta ?? {}), Date.now()); } finally { db.close(); }
  };
  const home = (name: string) => { const dir = join(f.home, name); mkdirSync(dir, { recursive: true }); return dir; };
  return { f, hub, make, idle, say, task, write, home, a: await make('가 프로젝트'), b: await make('나 프로젝트') };
}

// 포커스는 대역이 아니다. 켜면 브라우저가 이 탭을 앞에 둔 것으로 다루고, 끄면 창은 보이지만 다른 프로그램이 앞에 온 상태가 된다.
export const focus = (page: Pick<Browser, 'send'>, on: boolean) => page.send('Emulation.setFocusEmulationEnabled', { enabled: on });
/** 목록에 나온 새 메시지와 새 작업 결과의 수 */
export const badges = (name: string) => `(() => {
  const card = [...document.querySelectorAll('.projects a')].find((a) => a.querySelector('b').textContent === ${JSON.stringify(name)});
  const label = (s) => card?.querySelector(s)?.getAttribute('aria-label').match(/[0-9]+\\+?/)[0] ?? '0';
  return card && label('.news-messages') + '/' + label('.news-results');
})()`;
export const shows = (page: Pick<Browser, 'wait'>, name: string, value: string) => page.wait(`${badges(name)} === ${JSON.stringify(value)}`, `${name} ${value}`);
export const stays = async (page: Pick<Browser, 'js'>, name: string, value: string, why: string) => { await sleep(LONG_ENOUGH); assert.equal(await page.js(badges(name)), value, why); };
export const visit = async (page: Pick<Browser, 'js' | 'wait'>, path: string) => {
  await page.js(`history.pushState(null, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate')); true`);
  await page.wait(`!!document.querySelector('.chat, .welcome, .page')`, path);
};
export const start = async (page: Browser, path: string) => {
  await page.open(path);
  await page.wait(`!!document.querySelector('.app') && !!localStorage['aoz.read']`, '읽은 자리의 기준');
};
export const scroller = '.chat > .scroll';
export const bottomGap = `(() => { const s = ${el(scroller)}; return s.scrollHeight - s.scrollTop - s.clientHeight; })()`;
/** 구분선 바로 뒤 메시지의 글 */
export const afterDivider = `document.querySelector('.chat-unread-divider')?.nextElementSibling?.textContent ?? ''`;
/** 이 프로필의 Chrome 전체에 붙는다. 다른 탭을 열 때 쓴다. */
export async function chrome(home: string) {
  const [port, root] = readFileSync(join(home, 'chrome', 'DevToolsActivePort'), 'utf8').split('\n'), all = await attach(`ws://127.0.0.1:${port}${root}`);
  return { ...all, open: async (url: string, newWindow: boolean) => {
    const { targetId } = await all.send('Target.createTarget', { url, newWindow });
    return attach(await eventually(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { id: string; webSocketDebuggerUrl: string }[]).find((x) => x.id === targetId)?.webSocketDebuggerUrl, '새 탭'));
  } };
}
