import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Optional isolated UI smoke test, enabled with AOZ_TEST_CHROME=/path/to/chromium. */
export async function verifyDeviceScreen(chrome: string, root: string, port: number): Promise<void> {
  const profile = join(root, 'chrome-update'), origin = `http://127.0.0.1:${port}`;
  const browser = spawn(chrome, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-sync', '--disable-extensions', '--disable-component-update', '--metrics-recording-only', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, `${origin}/devices`], { stdio: 'ignore' });
  let ws: WebSocket | undefined;
  const exit = new Promise<void>((ok) => { browser.once('exit', () => ok()); browser.once('error', () => ok()); });
  async function until<T>(read: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
    let err: unknown;
    for (const end = Date.now() + 8000; Date.now() < end;) {
      try { const res = await read(); if (res) return res; } catch (e) { err = e; }
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error(`브라우저 시간 초과: ${what} ${err ?? ''}`);
  }
  try {
    const debug = await until(() => readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], '디버깅 포트');
    const target = await until(() => fetch(`http://127.0.0.1:${debug}/json/list`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json()).then((r: any) => r.find((x: any) => x.url === `${origin}/devices`)), '기기 페이지');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((ok, no) => {
      const timer = setTimeout(() => no(new Error('브라우저 WebSocket 연결 시간 초과')), 3000);
      ws!.addEventListener('open', () => { clearTimeout(timer); ok(); }, { once: true });
      ws!.addEventListener('error', () => { clearTimeout(timer); no(new Error('브라우저 WebSocket 연결 오류')); }, { once: true });
    });
    let serial = 0;
    const messages: string[] = [];
    ws.addEventListener('message', (event) => {
      const v = JSON.parse(event.data);
      if (v.method === 'Log.entryAdded') messages.push(v.params.entry.text);
      if (v.method === 'Runtime.exceptionThrown') messages.push(v.params.exceptionDetails.exception?.description ?? v.params.exceptionDetails.text);
    });
    ws.send(JSON.stringify({ id: ++serial, method: 'Log.enable' }));
    ws.send(JSON.stringify({ id: ++serial, method: 'Runtime.enable' }));
    const evaluate = (expression: string): Promise<any> => new Promise((ok, no) => {
      const id = ++serial;
      const done = (event: MessageEvent): void => {
        const res = JSON.parse(event.data);
        if (res.id !== id) return;
        ws!.removeEventListener('message', done); clearTimeout(timer);
        if (res.error || res.result.exceptionDetails) no(new Error(JSON.stringify(res.error ?? res.result.exceptionDetails)));
        else ok(res.result.result.value);
      };
      const timer = setTimeout(() => { ws!.removeEventListener('message', done); no(new Error('브라우저 실행 시간 초과')); }, 3000);
      ws!.addEventListener('message', done);
      ws!.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    const summary = await until(() => evaluate(`document.querySelector('.device .update summary')?.textContent`), '업데이트 요약').catch(async (e) => {
      throw new Error(`${e.message}: ${await evaluate('document.body?.innerText.slice(0, 400)')} ${messages.join('; ')}`);
    });
    assert.match(summary, /현재 9\.1\.0.*확인된 안정 9\.2\.0.*업데이트 가능/);
    await evaluate(`document.querySelector('.device .update summary').click()`);
    const click = (text: string) => evaluate(`Array.from(document.querySelectorAll('.device .update button')).find(b=>b.textContent.includes(${JSON.stringify(text)}))?.click()`);
    await click('업데이트 확인');
    await click('유휴 시 적용 예약');
    const dialog = await until(() => evaluate(`document.querySelector('[role=dialog]')?.textContent || document.querySelector('dialog')?.textContent`), '승인 모달');
    assert.match(dialog, /update-code apply/);
    assert.match(dialog, /AOZ 9\.2\.0/);
  } finally { ws?.close(); browser.kill(); await exit; }
}
