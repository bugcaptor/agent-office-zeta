import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { chromeSession, eventually } from './chat-chrome.ts';

// The baseline browser uses its unmodified web tree. Both browsers use the same SQL/HTTP/SSE fixture.
export async function baselineWeb(t: TestContext, ref: string, port: number): Promise<string> {
  const assets = new Map<string, Buffer>();
  for (const p of execFileSync('git', ['ls-tree', '-r', '--name-only', ref, '--', 'web'], { encoding: 'utf8' }).trim().split('\n')) {
    if (/\.(html|js|css)$/.test(p)) assets.set(`/${p.slice(4)}`, execFileSync('git', ['show', `${ref}:${p}`]));
  }
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    const local = path.startsWith('/p/') ? '/index.html' : path, file = assets.get(local);
    if (file) {
      res.setHeader('content-type', local.endsWith('.js') ? 'text/javascript' : local.endsWith('.css') ? 'text/css' : 'text/html');
      res.end(file); return;
    }
    const proxy = request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers }, (upstream) => {
      res.writeHead(upstream.statusCode!, upstream.headers); upstream.pipe(res);
    });
    proxy.on('error', () => res.destroy()); res.on('close', () => proxy.destroy()); req.pipe(proxy);
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

export async function benchmark(options: {
  exe: string; profile: string; url: string; old: boolean; start: () => Promise<string>; push: (run: string, text: string) => void;
  task: () => number; finish: (run: string) => void;
}): Promise<unknown> {
  const pageSize = options.old ? 60 : 50, row = `.thread > :is(.msg,.notice,details):not(.live-reply)`;
  let result;
  await chromeSession(options.exe, options.profile, async ({ send, js, errors }) => {
    const wait = (s: string, name: string) => eventually(() => js(s), name);
    const grab = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map((m: { name: string, value: number }) => [m.name, m.value])) as Record<string, number>;
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.long = []; new PerformanceObserver(r => long.push(...r.getEntries().map(x=>x.duration))).observe({type:'longtask',buffered:true});
      window.formatCalls = 0; const oldFormat = Date.prototype.toLocaleTimeString;
      Date.prototype.toLocaleTimeString = function(...p) { formatCalls++; return oldFormat.apply(this,p); };` });
    await send('Performance.enable');
    await send('Page.navigate', { url: options.url });
    const count = `document.querySelectorAll(${JSON.stringify(row)}).length`;
    const scroll = `document.querySelector('.chat > .scroll')`;
    const bottom = `${scroll}.scrollTop = ${scroll}.scrollHeight`;
    const atBottom = `${scroll}.scrollHeight - ${scroll}.scrollTop - ${scroll}.clientHeight < 2`;
    const viewNetwork = `performance.getEntriesByType('resource').filter(x=> /\\/api\\/projects\\/[^/]+(?:\\/chat-view)?$/.test(x.name))`;
    await wait(`${count} === ${pageSize} && ${atBottom}`, '벤치마크: 초기 화면');
    await js(`import('/vendor/purify.js').then(({default: purify}) => { const sanitize = purify.sanitize;
      purify.sanitize = (...args) => { window.sanitizes++; return sanitize(...args); }; window.sanitizes = 0; })`);
    const initial = await js(`({messages:${count}, nodes:document.querySelectorAll('.thread *').length, firstViewBytes:${viewNetwork}[0]?.decodedBodySize, long:long.slice()})`);
    for (let n = pageSize; n < 600; n += pageSize) {
      await js(`document.querySelector('.thread > button').click()`);
      await wait(`${count} === ${n + pageSize} && !document.querySelector('.thread > button').disabled`, '벤치마크: 600개까지 페이지 추가');
    }
    await js(bottom);
    await sleep(250);
    const reset = () => js(`(() => {
      window.probe?.disconnect(); window.fixed = Array.from(document.querySelectorAll(${JSON.stringify(row)})).slice(0,600);
      window.mut = { added:0, removed:0, commits:0 }; window.netStart = performance.now(); long.length=0; formatCalls=0; sanitizes=0;
      const size = n => 1 + (n.querySelectorAll?.('*').length || 0);
      window.probe = new MutationObserver((list) => { mut.commits++; for (const r of list) {
        for(const n of r.addedNodes) mut.added += size(n);
        for(const n of r.removedNodes) mut.removed += size(n);
      }}); probe.observe(document.querySelector('.thread'), {childList:true,subtree:true,characterData:true});
    })()`);
    const resultFor = async (metrics: Record<string, number>) => {
      const end = await grab();
      const updates = await js(`({nodes:document.querySelectorAll('.thread *').length, detached:fixed.filter(n=>!n.isConnected).length, ...mut, long:long.slice(), formatCalls, sanitizes,
        refreshes:${viewNetwork}.filter(x => x.startTime >= netStart).map(x=>x.decodedBodySize)})`);
      const cdp = Object.fromEntries(['ScriptDuration', 'TaskDuration', 'LayoutCount', 'LayoutDuration', 'RecalcStyleCount', 'RecalcStyleDuration'].map(k => [k,
        k.endsWith('Duration') ? Math.round((end[k] - metrics[k]) * 1000) : end[k] - metrics[k]]));
      return { ...updates, cdp };
    };
    await reset();
    const onlyTasks = await grab();
    for (let i = 0; i < 8; i++) {
      const rev = options.task();
      await wait(`document.querySelector('.task-summary')?.textContent.includes('합성 작업 ${rev}')`, '벤치마크: 작업 상태만 갱신');
    }
    const tasks = await resultFor(onlyTasks);
    if (!options.old) {
      assert.equal(tasks.detached, 0);
      assert.equal(tasks.added + tasks.removed + tasks.sanitizes, 0, '작업만 바뀔 때 본문 노드와 마크다운 그대로');
      assert.ok(tasks.formatCalls < 600, '작업 상태 이벤트가 전체 대화의 시간 표시를 다시 만들지 않음');
    }
    const run = await options.start();
    await wait(`!!document.querySelector('.thread .waiting')`, '벤치마크: 답변 시작');
    await sleep(250);
    await reset();
    const metrics = await grab(), start = performance.now();
    for (let i = 0; i < 320; i++) {
      // Force fragments across task/stream frame boundaries without waiting on the browser between events.
      options.push(run, i % 16 === 15 ? '\n\n' : ' **항목** `value`');
      if (i % 16 === 0) options.task();
      await sleep(5);
    }
    options.push(run, '\n\n벤치마크 스트림 끝');
    await wait(`document.querySelector('.thread > .task-summary')?.previousElementSibling?.textContent.includes('벤치마크 스트림 끝')`, '벤치마크: 끝까지 표시');
    await sleep(300);
    const stream = await resultFor(metrics);
    assert.equal(stream.detached, 0, '스트리밍에 과거 메시지 DOM 교체 없음');
    result = { initial, tasks, stream, elapsedMs: Math.round(performance.now() - start), chrome: await js('navigator.userAgent') };
    if (errors.length) throw new Error(errors.join('\n'));
    options.finish(run);
  });
  return result;
}
