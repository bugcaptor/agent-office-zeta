import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function eventually<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  let last;
  for (const end = Date.now() + 12_000; Date.now() < end;) {
    try { last = await read(); if (last) return last; } catch (e) { last = e; }
    await sleep(35);
  }
  throw new Error(`시간 초과: ${label}: ${last}`);
}

export async function chromeSession(exe: string, profile: string, task: (cdp: {
  send: (method: string, params?: object) => Promise<any>; js: (expression: string) => Promise<any>; errors: string[];
}) => Promise<void>): Promise<void> {
  const proc = spawn(exe, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
    '--disable-extensions', '--disable-component-update', '--metrics-recording-only', '--no-proxy-server', '--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const exit = new Promise<void>((ok) => { proc.once('exit', () => ok()); proc.once('error', () => ok()); });
  let ws: WebSocket | undefined;
  try {
    const port = await eventually(() => readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], '디버그 포트');
    const target = await eventually(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as any[]).find((p) => p.type === 'page'), 'Chrome 탭');
    const socket = ws = new WebSocket(target.webSocketDebuggerUrl);
    await eventually(() => socket.readyState === WebSocket.OPEN, 'CDP 연결');
    const errors: string[] = [];
    socket.addEventListener('message', (e) => {
      const obj = JSON.parse(e.data);
      if (obj.method === 'Runtime.exceptionThrown') errors.push(obj.params.exceptionDetails.exception?.description ?? obj.params.exceptionDetails.text);
    });
    let serial = 0;
    const send = (method: string, params = {}): Promise<any> => new Promise((resolve, reject) => {
      const id = ++serial;
      const handler = (e: MessageEvent) => {
        const obj = JSON.parse(e.data);
        if (obj.id !== id) return;
        clearTimeout(timer); socket.removeEventListener('message', handler);
        if (obj.error) reject(new Error(JSON.stringify(obj.error))); else resolve(obj.result);
      };
      const timer = setTimeout(() => { socket.removeEventListener('message', handler); reject(new Error(`CDP 시간 초과: ${method}`)); }, 12_000);
      socket.addEventListener('message', handler);
      socket.send(JSON.stringify({ id, method, params }));
    });
    const js = async (expression: string): Promise<any> => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await task({ send, js, errors });
  } finally { ws?.close(); proc.kill(); await exit; }
}
