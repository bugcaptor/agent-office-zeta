import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, readFileSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { eventually, stopProcess } from './fixture.ts';

function executable(): string {
  const { AOZ_TEST_CHROME: configured, PATH, PROGRAMFILES, LOCALAPPDATA } = process.env;
  const names = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome'];
  const defaults = process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : process.platform === 'win32' ? [
    ...[PROGRAMFILES, process.env['ProgramFiles(x86)'], LOCALAPPDATA].filter(Boolean).map((dir) => join(dir!, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    ...LOCALAPPDATA ? [join(LOCALAPPDATA, 'Chromium', 'Application', 'chrome.exe')] : [],
  ] : [];
  const candidates = configured ? [configured] : [...defaults, ...(PATH ?? '').split(delimiter).filter(Boolean).flatMap((dir) => names.map((name) => join(dir, process.platform === 'win32' ? `${name}.exe` : name)))];
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* 다음 후보 */ }
  }
  throw new Error(`실제 Chrome/Chromium을 실행해야 합니다. AOZ_TEST_CHROME에 실행 파일 경로를 지정하세요.${configured ? ` 확인한 경로: ${configured}` : ''}`);
}

export const el = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
export const browserExecutable = executable(); // Missing prerequisites fail npm test, rather than skipping the suite.

type Send = (method: string, params?: object) => Promise<any>;
export interface Browser {
  send: Send;
  js: <T = any>(code: string) => Promise<T>;
  open: (path?: string) => Promise<void>;
  wait: (code: string, label: string) => Promise<void>;
  text: (selector: string, value: string) => Promise<void>;
  click: (selector: string) => Promise<void>;
  button: (selector: string, label: string) => Promise<void>;
  fill: (selector: string, value: string, event?: 'input' | 'change') => Promise<void>;
}

export async function browser(home: string, origin: string, task: (browser: Browser) => Promise<void>): Promise<void> {
  const profile = join(home, 'chrome');
  rmSync(join(profile, 'DevToolsActivePort'), { force: true }); // 같은 프로필을 다시 열 때 지난 포트를 읽지 않는다
  const proc = spawn(browserExecutable, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-sync', '--disable-extensions', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter',
    '--metrics-recording-only', '--use-mock-keychain', '--password-store=basic', '--proxy-server=http://127.0.0.1:1',
    '--proxy-bypass-list=localhost;127.0.0.1;[::1]', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], {
    env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  let log = '';
  proc.stderr!.on('data', (chunk) => { log = (log + chunk).slice(-3000); });
  const exited = new Promise<void>((ok) => { proc.once('close', () => ok()); proc.once('error', (e) => { log += String(e); ok(); }); });
  let socket: WebSocket | undefined;
  try {
    const port = await eventually(() => readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 'Chrome 디버그 포트');
    const target = await eventually(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      return (await res.json() as { type: string; webSocketDebuggerUrl: string }[]).find((page) => page.type === 'page');
    }, 'Chrome 탭');
    const ws = socket = new WebSocket(target.webSocketDebuggerUrl);
    await eventually(() => ws.readyState === WebSocket.OPEN, 'Chrome CDP 연결');
    const errors: string[] = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    });
    let serial = 0;
    const send: Send = (method, params = {}) => new Promise((ok, no) => {
      const id = ++serial;
      const onMessage = (event: MessageEvent) => {
        const msg = JSON.parse(event.data);
        if (msg.id !== id) return;
        clearTimeout(timer); ws.removeEventListener('message', onMessage);
        if (msg.error) no(new Error(`${method}: ${JSON.stringify(msg.error)}`)); else ok(msg.result);
      };
      const timer = setTimeout(() => { ws.removeEventListener('message', onMessage); no(new Error(`CDP 시간 초과: ${method}`)); }, 5000);
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify({ id, method, params }));
    });
    const js: Browser['js'] = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const wait: Browser['wait'] = async (code, label) => { await eventually(() => js(code), label); };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await task({ send, js, wait,
      open: async (path = '/') => { const { errorText } = await send('Page.navigate', { url: origin + path }); assert.equal(errorText, undefined); },
      text: (selector, value) => wait(`${el(selector)}?.textContent.includes(${JSON.stringify(value)})`, `${selector}: ${value}`),
      click: (selector) => wait(`(() => { const e = ${el(selector)}; if (!e || e.disabled) return false; e.click(); return true; })()`, selector),
      button: (selector, label) => wait(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find(b => !b.disabled && b.textContent.trim() === ${JSON.stringify(label)}); e?.click(); return !!e; })()`, `버튼 ${label}`),
      fill: (selector, value, event = 'input') => wait(`(() => { const e = ${el(selector)}; if (!e || e.disabled) return false; e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true })); return true; })()`, selector),
    });
    assert.deepEqual(errors, [], '브라우저에서 처리되지 않은 예외');
  } catch (error) {
    throw new Error(`${error}${log ? `\nChrome:\n${log}` : ''}`, { cause: error });
  } finally { socket?.close(); await stopProcess(proc, exited); }
}

export type Tab = Pick<Browser, 'js' | 'wait' | 'send'> & { close: () => void };

/** 같은 프로필의 다른 탭이나 서비스 워커에 붙는다. */
export async function attach(url: string): Promise<Tab> {
  const ws = new WebSocket(url);
  await eventually(() => ws.readyState === WebSocket.OPEN, '탭 CDP 연결');
  let serial = 0;
  const send: Browser['send'] = (method, params = {}) => new Promise((ok, no) => {
    const id = ++serial, timer = setTimeout(() => no(new Error(`CDP 시간 초과: ${method}`)), 5000);
    const answer = (event: MessageEvent) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== id) return;
      clearTimeout(timer); ws.removeEventListener('message', answer);
      if (msg.error) no(new Error(JSON.stringify(msg.error))); else ok(msg.result);
    };
    ws.addEventListener('message', answer);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const js: Browser['js'] = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return { js, send, wait: async (code, label) => { await eventually(() => js(code), label); }, close: () => ws.close() };
}
