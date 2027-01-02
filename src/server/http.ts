import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createSecure, type Server as SecureServer } from 'node:https';
import type { Server as NetServer, Socket } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { track } from '../cli/orphans.ts';
import { capture } from '../cli/process.ts';
import { readConfig, saveConfig } from '../config.ts';
import { backendId } from '../device/device.ts';
import { readCharacters, zip, zipName } from '../hub/character.ts';
import { Control, type Parts } from '../hub/control.ts';
import { IMAGE_BACKENDS, PREVIEW_SCOPE, type BusEvent } from '../hub/engine.ts';
import { listProjects, orderProjects } from '../hub/projects.ts';
import type { Message, Project, Task } from '../hub/store.ts';
import { lastTaskExecution, taskDisplay } from '../hub/task-display.ts';
import { unread } from '../hub/unread.ts';
import { projectDailyCost } from '../usage/daily.ts';
import { clip, dataDir, errorText, HttpError, imageType, log, VERSION } from '../util.ts';
import { Access, bare, isLoopback, tailnet, type TailState } from './access.ts';
import { artifacts } from './artifacts.ts';
import { ArtifactMedia, ChatMedia, MediaReply, sendMedia } from './chat-media.ts';
import { Dictation } from './dictation.ts';
import { certificate, front } from './front.ts';
import { Browsers, COOKIE, lanCert, localName, networks, type LanCert } from './lan.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WEB = join(ROOT, 'web');
/** 빌드 단계 없이 브라우저가 바로 읽는 라이브러리 */
const VENDOR: Record<string, string> = {
  'preact.js': 'preact/dist/preact.mjs', 'hooks.js': 'preact/hooks/dist/hooks.mjs', 'htm.js': 'htm/dist/htm.mjs',
  'marked.js': 'marked/lib/marked.esm.js', 'purify.js': 'dompurify/dist/purify.es.mjs',
};
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };
const INDEX = readFileSync(join(WEB, 'index.html'), 'utf8');
/** import map은 인라인일 수밖에 없어 그 내용만 해시로 허용한다. */
const MAP_HASH = createHash('sha256').update(/<script type="importmap">([\s\S]*?)<\/script>/.exec(INDEX)![1]).digest('base64');
const HEADERS = {
  'content-security-policy': `default-src 'self'; script-src 'self' 'sha256-${MAP_HASH}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin',
};
/** 기기에 설치된 프로그램을 바꾸는 요청. 사람의 화면에서만 받는다. */
const INSTALLS = new Set(['health.set', 'health.update', 'health.cancel']);
/** 화면에서 기기에 바로 부를 수 있는 요청. 실행은 프로젝트를 거쳐서만 한다. */
const DEVICE_CALLS = new Set(['folders.add', 'folders.update', 'folders.remove', 'dirs.list', 'models.list', 'secrets.set', 'device.rename', 'device.refresh', 'health.check', 'health.set', 'health.update', 'health.cancel']);

type Handler = (req: IncomingMessage, params: string[], query: URLSearchParams) => unknown;

/** 응답을 직접 쓰는 결과 */
class File { data: Buffer; type: string; name?: string; constructor(data: Buffer, type: string, name?: string) { this.data = data; this.type = type; this.name = name; } }

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > max) throw new HttpError(413, '보낸 내용이 너무 큽니다'); parts.push(c); }
  return Buffer.concat(parts);
}
/** 거절한 본문의 나머지를 버린다. 보내는 중에 답하고 끊으면 브라우저는 까닭 대신 연결 오류만 본다. 끝없이 기다리지는 않는다. */
function discard(req: IncomingMessage): Promise<void> {
  if (req.complete || req.destroyed) return Promise.resolve();
  return new Promise((ok) => {
    const done = (): void => { clearTimeout(timer); ok(); }, timer = setTimeout(done, 10_000);
    req.once('end', done).once('close', done).on('error', done).resume();
  });
}
async function json(req: IncomingMessage, max = 1024 * 1024): Promise<any> {
  const text = (await readBody(req, max)).toString('utf8');
  if (!text) return {};
  try { const v = JSON.parse(text); if (v && typeof v === 'object') return v; } catch { /* 아래에서 알린다 */ }
  throw new HttpError(400, 'JSON이 아닙니다');
}

/** 다른 컴퓨터에 설치할 때 보여 줄 저장소 주소. 주소에 든 비밀번호는 뺀다. */
async function cloneUrl(): Promise<string | null> {
  const url = await capture('git', ['config', '--get', 'remote.origin.url'], { cwd: ROOT, timeout: 5_000 }).then((r) => r.out.trim(), () => '');
  if (/^[\w.-]+@[\w.-]+:[^\s]+$/.test(url)) return url;
  try {
    const u = new URL(url);
    if (!/^(https?|ssh):$/.test(u.protocol)) return null;
    u.password = '';
    if (u.protocol !== 'ssh:') u.username = '';
    return u.href;
  } catch { return null; }
}

export class HttpHub {
  readonly access = new Access();
  private p: Parts;
  private control: Control;
  private port: number;
  private servers = new Map<string, { server: NetServer; sockets: Set<Socket>; lan: boolean }>();
  private plain: Server;
  private secure: SecureServer | null = null;
  /** 인증서. next: 다시 받아 볼 때 */
  private tls: { name: string; error: string | null; next: number; busy: Promise<void> | null } = { name: '', error: null, next: 0, busy: null };
  private tail: { open: boolean; state: TailState; error: string | null } = { open: readConfig().tailnet, state: 'stopped', error: null };
  /** LAN. 열기로 한 네트워크에 붙어 있을 때만 연다. */
  private lan: { nets: string[]; cert: LanCert | null; server: SecureServer | null; error: string | null } = { nets: readConfig().lan, cert: null, server: null, error: null };
  private lanTurn: Promise<void> = Promise.resolve();
  private networkChecks = 0;
  private browsers: Browsers;
  private dictation = new Dictation({ track });
  private repo: string | null = null;
  private wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  private routes: [string, RegExp, Handler][] = [];
  /** 이벤트를 받는 화면. 값은 LAN 브라우저의 id */
  private streams = new Map<ServerResponse, string | null>();
  private measuring = false;
  private requests = 0;
  private responses = 0;
  inFlight(): boolean { return this.requests > 0 || this.responses > 0 || this.networkChecks > 0 || this.measuring || artifacts.busy || !!this.tls.busy; }
  private timers: NodeJS.Timeout[] = [];

  constructor(parts: Parts, port: number) {
    this.p = parts;
    this.port = port;
    this.browsers = new Browsers(parts.store);
    this.control = new Control(parts, { urls: () => this.urls(), access: () => this.accessView(), lan: () => this.lanView(), setTailnet: (open) => this.setTailnet(open) });
    this.plain = this.wire(createServer());
    this.define();
    parts.engine.bus.on('event', (e: BusEvent) => this.broadcast(e));
    artifacts.watch((pid) => !!parts.store.project(pid), (pid) => parts.engine.bus.emit('event', { type: 'project', id: pid }));
    // 화면과 aoz 명령 어느 쪽으로 프로젝트를 지워도 시안을 함께 지운다.
    parts.engine.bus.on('event', (e: BusEvent) => { if (e.type === 'project' && !parts.store.project(e.id)) void artifacts.forget(e.id).catch((err) => log('시안 정리:', errorText(err))); });
    let swept = 0;
    this.timers.push(setInterval(() => {
      // 시험 중인 데몬은 되돌릴 수 있으므로 정식으로 켜진 뒤에만 지운다.
      if (parts.device.updates?.held || parts.device.updates?.once?.draining || Date.now() - swept < 3_600_000) return;
      swept = Date.now();
      void artifacts.sweep().catch((err) => log('시안 정리:', errorText(err)));
    }, 10_000));
    this.timers.push(setInterval(() => { for (const s of this.streams.keys()) s.write(': \n\n'); }, 20_000));
    this.timers.push(setInterval(() => void this.measure(), 5_000));
  }

  // ── 열기

  async listen(localOnly = false): Promise<void> {
    if (localOnly) for (const file of Object.values(VENDOR)) readFileSync(join(ROOT, 'node_modules', file));
    await this.bind('127.0.0.1');
    await this.bind('::1').catch(() => {}); // IPv6가 꺼진 컴퓨터
    if (!localOnly) await this.openNetwork();
  }

  async openNetwork(): Promise<void> {
    if (!this.p.device.updates?.once) this.repo = await cloneUrl();
    if (this.tail.open) await this.follow();
    await this.followLan();
    // Tailscale을 나중에 켜거나 LAN 주소가 바뀌어도 따라간다.
    this.timers.push(setInterval(() => {
      const once = this.p.device.updates?.once;
      if (this.p.device.updates?.held || once?.draining) return;
      this.networkChecks++;
      void Promise.allSettled([this.tail.open && this.follow(), this.followLan()]).finally(() => { this.networkChecks--; });
    }, 30_000));
  }

  /** Tailscale 상태를 다시 보고, 열기로 했으면 그 주소에서 연다. */
  private async follow(): Promise<void> {
    const { state, net } = await tailnet(), before = this.urls().length;
    this.tail.state = state;
    if (this.tail.open) {
      this.access.net = net;
      let error: string | null = null;
      for (const ip of net?.ips ?? []) await this.bind(ip).catch((e) => { error = e.code === 'EADDRINUSE' ? `${this.port}번 포트를 다른 프로그램이 쓰고 있습니다` : e.message; });
      if (error && error !== this.tail.error) log('tailnet에 열지 못했습니다:', error);
      this.tail.error = error;
    }
    if (!this.tail.open) this.shut(); // 확인하는 사이에 닫았다
    else if (net) this.certify(net.names[0]);
    if (this.urls().length !== before) this.broadcast({ type: 'devices' });
  }

  /** 인증서를 받아 같은 포트에서 HTTPS도 받는다. 처음 받을 때는 오래 걸리므로 기다리지 않는다. */
  private certify(name: string | undefined, now = false): void {
    if (!name || this.tls.busy || (this.tls.name === name && this.tls.next > Date.now() && !(now && this.tls.error))) return;
    if (this.tls.name !== name) this.secure = null;
    this.tls.busy = certificate(name).then((pem) => {
      if (this.secure) this.secure.setSecureContext(pem);
      else { this.secure = this.wire(createSecure(pem)); log(`https://${name}:${this.port}`); }
      this.tls = { name, error: null, next: Date.now() + 12 * 3_600_000, busy: null };
    }, (e) => {
      if (this.tls.error !== errorText(e)) log(errorText(e));
      this.tls = { name, error: errorText(e), next: Date.now() + 10 * 60_000, busy: null };
    }).then(() => this.broadcast({ type: 'devices' }));
  }

  private shut(): void {
    this.access.net = null;
    this.tail.error = null;
    for (const [ip, { lan }] of this.servers) if (!isLoopback(ip) && !lan) this.unbind(ip);
  }
  private unbind(ip: string): void {
    const { server, sockets } = this.servers.get(ip)!;
    this.servers.delete(ip);
    server.close();
    for (const s of sockets) s.destroy();
  }

  /** 열기로 한 네트워크의 지금 주소에 HTTPS로 열고, 떠난 주소는 닫는다. */
  private followLan(): Promise<void> { return (this.lanTurn = this.lanTurn.then(() => this.openLan())); }
  private async openLan(): Promise<void> {
    const ips = networks().filter((n) => this.lan.nets.includes(n.net)).flatMap((n) => n.ips), before = this.urls().join();
    for (const [ip, { lan }] of this.servers) if (lan && !ips.includes(ip)) this.unbind(ip);
    let error: string | null = null;
    if (ips.length) try {
      const cert = lanCert(ips), name = localName();
      if (!this.lan.server) this.lan.server = this.wire(createSecure(cert.tls));
      else if (cert.fingerprint !== this.lan.cert?.fingerprint) this.lan.server.setSecureContext(cert.tls);
      this.lan.cert = cert;
      this.access.lan = name ? [...ips, name] : ips;
      for (const ip of ips) await this.bind(ip, true);
    } catch (e: any) { error = e.code === 'EADDRINUSE' ? `${this.port}번 포트를 다른 프로그램이 쓰고 있습니다` : errorText(e); }
    if (error && error !== this.lan.error) log('LAN에 열지 못했습니다:', error);
    this.lan.error = error;
    if (this.urls().join() !== before) this.broadcast({ type: 'devices' });
  }
  private async setLan(net: string | null, open: boolean): Promise<unknown> {
    if (net && open && !networks().some((n) => n.net === net)) throw new HttpError(400, `이 컴퓨터가 붙어 있는 LAN이 아닙니다: ${net}`);
    const rest = net ? this.lan.nets.filter((n) => n !== net) : [];
    this.lan.nets = !open ? rest : [...rest, ...(net ? [net] : networks().map((n) => n.net))];
    if (open && !this.lan.nets.length) throw new HttpError(400, '열 수 있는 LAN이 없습니다. Wi-Fi나 유선 네트워크에 연결되어 있는지 보세요');
    saveConfig({ lan: this.lan.nets });
    await this.followLan();
    this.broadcast({ type: 'devices' });
    return this.lanView();
  }
  private lanUrls(): { net: string; url: string }[] {
    return networks().flatMap((n) => { const ip = n.ips.find((x) => this.servers.get(x)?.lan); return ip ? [{ net: n.net, url: `https://${ip}:${this.port}` }] : []; });
  }
  private lanView(): object {
    const urls = this.lanUrls(), open = urls.length > 0;
    return { networks: networks().map(({ net, name }) => ({ net, name, open: this.lan.nets.includes(net), url: urls.find((u) => u.net === net)?.url ?? null })),
      away: this.lan.nets.filter((n) => !networks().some((x) => x.net === n)), error: this.lan.error, fingerprint: open ? this.lan.cert!.fingerprint : null, browsers: this.browsers.list() };
  }
  /** 다른 컴퓨터가 허브로 넣을 주소. LAN 주소에는 허브의 인증서를 알아볼 값을 붙인다. */
  private hubs(): { kind: 'tailnet' | 'lan'; url: string }[] {
    const tail = this.tailUrl();
    return [...(tail ? [{ kind: 'tailnet' as const, url: tail }] : []), ...this.lanUrls().map((u) => ({ kind: 'lan' as const, url: `${u.url}/pin/${this.lan.cert!.pin}` }))];
  }

  private async accessView(retry = false): Promise<unknown> {
    await this.follow();
    if (retry && this.tail.open) this.certify(this.access.net?.names[0], true);
    const url = this.tailUrl();
    return { ...this.tail, url, https: !url ? null : this.secure ? 'on' : this.tls.busy ? 'pending' : 'off', httpsError: url && !this.secure ? this.tls.error : null };
  }
  private async setTailnet(open: boolean): Promise<unknown> {
    saveConfig({ tailnet: open });
    this.tail.open = open;
    if (!open) { this.shut(); log('tailnet에서 닫았습니다'); }
    await this.follow();
    if (open) {
      this.certify(this.access.net?.names[0], true);
      // 받아 둔 인증서면 바로 끝난다. 처음이면 화면은 먼저 답을 받고 나중에 바뀐다.
      await Promise.race([this.tls.busy, new Promise((r) => setTimeout(r, 8_000).unref())]);
    }
    const view = await this.accessView();
    this.broadcast({ type: 'devices' });
    return view;
  }

  private wire<T extends Server | SecureServer>(server: T): T {
    server.on('request', (req, res) => void this.serve(req, res));
    server.on('clientError', (_e: Error, socket: Socket) => { socket.destroy(); });
    server.on('upgrade', (req, socket, head) => {
      const refuse = (code: number): void => { socket.end(`HTTP/1.1 ${code} Refused\r\nConnection: close\r\n\r\n`); };
      const url = new URL(req.url ?? '/', 'http://x'), device = String(req.headers['x-aoz-device'] ?? ''), token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      socket.on('error', () => {});
      if (url.pathname !== '/device') return refuse(404);
      if (this.p.device.updates?.held) return refuse(503);
      const lan = this.viaLan(req);
      if (!this.access.hostAllowed(req.headers.host, req.socket.remoteAddress ?? '', lan) || (lan && !('encrypted' in req.socket))) return refuse(403);
      // 페어링 때 받은 토큰이 곧 신원이다. 태그가 붙은 서버도 기기로 붙을 수 있다.
      if (!this.p.devices.authorize(device, token)) return refuse(401);
      this.wss.handleUpgrade(req, socket, head, (ws) => this.p.devices.attach(device, ws, () => req.socket.bytesRead));
    });
    return server;
  }

  private bind(ip: string, lan = false): Promise<void> {
    if (this.servers.has(ip)) return Promise.resolve();
    const server = front(this.plain, () => (isLoopback(ip) ? null : lan ? this.lan.server : this.secure)), sockets = new Set<Socket>();
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: ip, port: this.port }, () => {
        this.servers.set(ip, { server, sockets, lan });
        server.on('error', (e) => log('HTTP 오류:', e.message));
        log(`${lan ? 'https' : 'http'}://${ip.includes(':') ? `[${ip}]` : ip}:${this.port}`);
        resolve();
      });
    });
  }

  close(): void {
    this.timers.forEach(clearInterval);
    this.dictation.close();
    for (const s of this.streams.keys()) s.end();
    for (const c of this.wss.clients) c.terminate();
    for (const { server, sockets } of this.servers.values()) { server.close(); for (const s of sockets) s.destroy(); }
  }

  private tailUrl(): string | null {
    const n = this.access.net;
    return n ? `${this.secure ? 'https' : 'http'}://${n.names[0] ?? n.ips[0]}:${this.port}` : null;
  }
  urls(): string[] { return [`http://localhost:${this.port}`, this.tailUrl() ?? [], this.lanUrls().map((u) => u.url)].flat(); }
  /** LAN 주소로 들어온 요청인지. 상대 주소가 아니라 이쪽이 받은 주소로 가린다. */
  private viaLan(req: IncomingMessage): boolean { return !!this.servers.get(bare(req.socket.localAddress ?? ''))?.lan; }

  // ── 요청

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    const url = new URL(req.url ?? '/', 'http://x'), method = req.method ?? 'GET';
    let counted = false;
    try {
      const peer = req.socket.remoteAddress ?? '', lan = this.viaLan(req), page = method === 'GET' && !url.pathname.startsWith('/api/') && !extname(url.pathname);
      if (!this.access.hostAllowed(req.headers.host, peer, lan)) throw new HttpError(403, '허용되지 않은 주소입니다');
      const updates = this.p.device.updates;
      if (updates?.once && method === 'GET' && url.pathname === '/api/update/health' && isLoopback(peer)) return this.reply(res, updates.once.health());
      if (updates?.held) throw new HttpError(503, '데몬이 시작 또는 재시작 중입니다');
      if (updates && (url.pathname.startsWith('/api/') || url.pathname === '/pair')) {
        this.requests++; counted = true;
        if (url.pathname !== '/api/events') {
          this.responses++;
          const settled = (): void => { res.off('finish', settled); res.off('close', settled); this.responses--; };
          res.once('finish', settled); res.once('close', settled);
        }
      }
      // LAN에서는 암호화하지 않은 요청을 받지 않는다. 화면 주소만 https로 옮겨 준다.
      if (lan && !('encrypted' in req.socket)) {
        if (!page) throw new HttpError(403, 'https로 접속하세요');
        return this.move(res, `https://${req.headers.host}${url.pathname}${url.search}`);
      }
      if (method !== 'GET' && method !== 'HEAD') {
        // 다른 사이트의 폼이나 스크립트는 이 헤더를 붙일 수 없다.
        if (req.headers['x-aoz'] !== '1') throw new HttpError(403, 'x-aoz 헤더가 없습니다');
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw new HttpError(403, '다른 사이트에서 온 요청입니다');
      }
      if (url.pathname === '/pair' && method === 'POST') {
        const b = await json(req);
        const name = lan && localName();
        return this.reply(res, { ...this.p.devices.pair(String(b.code ?? ''), b.info), ...(name ? { alt: `https://${name}:${this.port}` } : {}) });
      }
      // 화면은 https로 옮겨 보낸다. 먼저 http로 연결한 기기와 aoz --hub는 그대로 받는다.
      if (page && !lan && this.secure && !('encrypted' in req.socket) && !isLoopback(peer)) return this.move(res, `https://${this.tls.name}:${this.port}${url.pathname}${url.search}`);
      let browser: string | null = null;
      if (lan) {
        // 화면 파일은 공개된 코드라 그냥 준다. 내용은 모두 /api에 있고, 등록한 브라우저만 쓴다.
        if (url.pathname === '/api/login' && method === 'POST') {
          res.setHeader('set-cookie', COOKIE(this.browsers.enroll(String((await json(req)).code ?? '').replace(/\D/g, ''), req.headers['user-agent'] ?? '', bare(peer))));
          this.broadcast({ type: 'devices' });
          return this.reply(res, null);
        }
        browser = this.browsers.check(req.headers.cookie, bare(peer));
        if (!browser && url.pathname.startsWith('/api/')) throw new HttpError(401, '등록하지 않은 브라우저입니다');
      } else if (!(await this.access.sameUser(peer, req.socket.remotePort ?? 0))) throw new HttpError(403, '같은 Tailscale 사용자의 기기에서만 열 수 있습니다');
      if (url.pathname === '/ca.crt' && method === 'GET' && this.lan.cert) return this.reply(res, new File(Buffer.from(this.lan.cert.ca), 'application/x-x509-ca-cert', 'agent-office-zeta-lan.crt'));
      if (url.pathname === '/api/logout' && method === 'POST' && browser) { res.setHeader('set-cookie', COOKIE('')); this.forget(browser); return this.reply(res, null); }
      if (url.pathname === '/api/events' && method === 'GET') return this.stream(res, browser);
      if (!url.pathname.startsWith('/api/')) return this.asset(url.pathname, res);
      for (const [m, pattern, handler] of this.routes) {
        const hit = m === method ? pattern.exec(url.pathname) : null;
        if (!hit) continue;
        let params: string[];
        try { params = hit.slice(1).map(decodeURIComponent); } catch { throw new HttpError(400, '주소가 올바르지 않습니다'); }
        const value = await handler(req, params, url.searchParams);
        if (value instanceof MediaReply) return await value.reply(req, res);
        return this.reply(res, value, method === 'HEAD');
      }
      throw new HttpError(404, '없는 주소입니다');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`${method} ${url.pathname}:`, e);
      if (!res.headersSent) { res.statusCode = status; res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('connection', 'close'); }
      res.end(JSON.stringify({ error: errorText(e) }));
    } finally { if (counted) this.requests--; }
  }

  /** 올리는 본문. 중간에 거절해도 연결은 남겨 까닭을 답할 수 있게 한다. */
  private async *upload(req: IncomingMessage): AsyncGenerator<Uint8Array> {
    try { yield* req.iterator({ destroyOnReturn: false }); }
    catch { throw new HttpError(400, '올리는 중에 연결이 끊겼습니다'); }
    // 올리는 사이에 등록을 푼 LAN 브라우저의 파일은 두지 않는다.
    if (this.viaLan(req) && !this.browsers.check(req.headers.cookie, bare(req.socket.remoteAddress ?? ''))) throw new HttpError(401, '등록하지 않은 브라우저입니다');
  }
  private move(res: ServerResponse, location: string): void { res.writeHead(307, { location, 'cache-control': 'no-store' }); res.end(); }
  /** 등록을 풀고 열려 있는 화면도 끊는다. */
  private forget(browser: string): void {
    this.browsers.remove(browser);
    for (const [s, owner] of this.streams) if (owner === browser) s.destroy();
    this.broadcast({ type: 'devices' });
  }

  private reply(res: ServerResponse, value: unknown, head = false): void {
    res.setHeader('cache-control', 'no-store');
    if (value instanceof File) {
      res.setHeader('content-type', value.type);
      res.setHeader('content-length', value.data.length);
      if (value.name) res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(value.name)}`);
      res.end(head ? undefined : value.data);
      return;
    }
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(value ?? null));
  }

  private asset(path: string, res: ServerResponse): void {
    const vendor = path.startsWith('/vendor/') ? VENDOR[path.slice(8)] : undefined;
    let file = vendor ? join(ROOT, 'node_modules', vendor) : resolve(WEB, `.${decodeURIComponent(path)}`);
    if (!vendor && file !== WEB && !file.startsWith(WEB + sep)) throw new HttpError(404, '없는 파일입니다');
    // 확장자가 없는 주소는 화면 안의 경로다.
    if (!vendor && !extname(file)) file = join(WEB, 'index.html');
    let data: Buffer;
    try { data = readFileSync(file); } catch { throw new HttpError(404, '없는 파일입니다'); }
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    res.setHeader('content-type', /^(text|application\/manifest)/.test(type) ? `${type}; charset=utf-8` : type);
    res.setHeader('cache-control', 'no-cache');
    res.end(data);
  }

  /** 보고 있는 화면이 있을 때만 기기들의 CPU, 메모리, 디스크를 재서 알린다. 디스크는 기기가 45초 동안 같은 값을 다시 쓴다. */
  private async measure(): Promise<void> {
    if (!this.streams.size || this.measuring || this.p.device.updates?.held || this.p.device.updates?.once?.draining) return;
    this.measuring = true;
    try { this.broadcast({ type: 'load', loads: await this.p.devices.loads() }); } finally { this.measuring = false; }
  }
  private stream(res: ServerResponse, browser: string | null): void {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
    res.write('retry: 2000\n\n');
    this.streams.set(res, browser);
    void this.measure();
    res.on('close', () => this.streams.delete(res));
    res.on('error', () => this.streams.delete(res));
  }
  broadcast(e: BusEvent): void {
    const line = `data: ${JSON.stringify(e)}\n\n`;
    for (const s of this.streams.keys()) {
      if (s.writableLength > 4 * 1024 * 1024) { s.destroy(); this.streams.delete(s); continue; } // 받지 못하는 화면은 다시 붙어 새로 읽는다
      s.write(line);
    }
  }

  // ── API

  private project(pid: string): Project {
    const p = this.p.store.project(pid);
    if (!p) throw new HttpError(404, '없는 프로젝트입니다');
    return p;
  }

  private card(p: Project): unknown {
    const s = this.p.store, last = s.one<Message>(`SELECT * FROM messages WHERE project_id=? AND role IN ('user','assistant') ORDER BY id DESC LIMIT 1`, p.id);
    // 보류는 다음 배정만 막는다. 검토·통합 대기 등 대기열 밖의 목표 상태는 세지 않는다.
    const counts = s.one<{ runningTasks: number; queuedTasks: number }>(`SELECT
      count(*) FILTER (WHERE status='running') AS runningTasks, count(*) FILTER (WHERE status='queued') AS queuedTasks
      FROM tasks WHERE project_id=? AND status IN ('running','queued')`, p.id)!;
    return { id: p.id, name: p.name, character_id: p.character_id, backend: p.backend, work_backend: p.work_backend, solo: !!p.solo, archived: !!p.archived, last: last ? { role: last.role, body: clip(last.body, 100), at: last.created_at } : null,
      busy: !!this.p.engine.conversationRun(p.id), ...counts };
  }

  /** runningTasks, queuedTasks: 프로젝트를 가리지 않고 그 기기에서 지금 도는 작업과 기다리는 작업의 수. 기기가 보낸 값이 아니라 허브의 기록으로 센다. */
  private deviceCards(here: boolean): unknown[] {
    const { store, devices, device } = this.p;
    const counts = new Map(store.all<{ id: string; running: number; queued: number }>(`SELECT device_id AS id, count(*) FILTER (WHERE status='running') AS running, count(*) FILTER (WHERE status='queued') AS queued
      FROM tasks WHERE status IN ('running','queued') GROUP BY device_id`).map((r) => [r.id, r]));
    return devices.list().map((d) => ({ ...d, ...(d.self && here && device.updates ? { update: device.updates.view } : {}), runningTasks: counts.get(d.id)?.running ?? 0, queuedTasks: counts.get(d.id)?.queued ?? 0 }));
  }

  private define(): void {
    const { store, devices, engine, link, device } = this.p, c = this.control;
    const on = (method: string, path: string, handler: Handler): void => { this.routes.push([method, new RegExp(`^/api${path.replace(/:[a-z]+/g, '([^/]+)')}$`), handler]); };

    on('GET', '/state', (req) => ({ version: VERSION, pid: process.pid, dataDir: dataDir(), setup: readConfig().setup, here: isLoopback(req.socket.remoteAddress ?? ''), lan: this.viaLan(req), repo: this.repo, entry: join(ROOT, 'bin', 'aoz.mjs'), urls: this.urls(), devices: this.deviceCards(isLoopback(req.socket.remoteAddress ?? '')), link: link.status(), imageBackends: IMAGE_BACKENDS, characters: c.characters.list(),
      projects: listProjects(store).map((p) => this.card(p)) }));

    // 읽은 자리는 브라우저가 들고 있다. 여기서는 그 뒤에 온 것의 번호와 수만 답한다.
    on('POST', '/unread', async (req) => unread(store, engine.goals, await json(req)));

    // 프로젝트
    on('POST', '/chats', async (req) => { const b = await json(req); return c.openChat(c.characters.get(String(b.character_id)), b); });
    on('POST', '/projects', async (req) => c.createProject(await json(req)));
    on('PUT', '/projects/order', async (req) => {
      person(req);
      const [first] = orderProjects(store, (await json(req)).ids);
      if (first) c.changed(first); // 화면은 어느 프로젝트의 소식이든 목록을 새로 읽는다
      return { ok: true };
    });
    on('GET', '/projects/:id', (_r, [pid]) => {
      const p = this.project(pid);
      return { project: p, folders: store.folders(pid), status: engine.status(p), messages: c.messages(pid), tasks: c.projectTasks(pid) };
    });
    on('PATCH', '/projects/:id', async (req, [pid]) => c.updateProject(this.project(pid), await json(req)));
    on('DELETE', '/projects/:id', (_r, [pid]) => c.deleteProject(this.project(pid)));
    on('PUT', '/projects/:id/folders', async (req, [pid]) => { this.project(pid); c.setFolders(pid, (await json(req)).folders); });

    // 대화
    const cursor = (value: unknown): number | undefined => {
      if (value == null) return;
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, '대화 위치가 올바르지 않습니다');
      return n;
    };
    // 상태와 최신 메시지를 같은 시점에 읽는다. 요청 본문에는 UI가 상태를 확인할 메시지 ID만 있다.
    on('POST', '/projects/:id/chat-view', async (req, [pid]) => {
      const b = await json(req), p = this.project(pid), after = cursor(b.after);
      return { project: p, folders: store.folders(pid), status: engine.status(p), tasks: c.projectTasks(pid),
        history: c.chatPage(pid, undefined, after), states: Array.isArray(b.watch) ? c.chatStates(pid, b.watch) : [] };
    });
    on('GET', '/projects/:id/messages', (_r, [pid], q) => {
      if (q.get('page') !== '1') return c.messages(pid, Number(q.get('before')) || undefined);
      this.project(pid);
      return c.chatPage(pid, cursor(q.get('before')), cursor(q.get('after')), true);
    });
    on('POST', '/projects/:id/messages', async (req, [pid]) => { this.project(pid); return { id: engine.say(pid, String((await json(req)).text ?? '')) }; });
    on('POST', '/projects/:id/media', (req, [pid], q) => {
      this.project(pid);
      return sendMedia(req, pid, q.get('name') ?? '', () => !!store.project(pid), (text) => engine.say(pid, text));
    });
    for (const method of ['GET', 'HEAD']) on(method, '/projects/:id/media/:key/:name', (_r, [pid, key, name]) => {
      this.project(pid);
      return new ChatMedia(pid, key, name);
    });

    // 시안. 작업 세션은 기기 연결로만 올리고, 사람은 화면에서 아무 파일이나 올린다.
    on('GET', '/artifacts/settings', (req) => { person(req); return artifacts.settings(); });
    on('PUT', '/artifacts/settings', async (req) => { person(req); return artifacts.configure(await json(req, 8192)); });
    on('GET', '/projects/:id/artifacts', (_r, [pid]) => { this.project(pid); return artifacts.list(pid); });
    on('POST', '/projects/:id/artifacts', async (req, [pid], q) => {
      person(req);
      this.project(pid);
      const length = req.headers['content-length'];
      if (length === '0') throw new HttpError(400, '빈 파일은 올릴 수 없습니다');
      try { return await artifacts.put(pid, q.get('name') ?? '', /^\d+$/.test(length ?? '') ? Number(length) : NaN, this.upload(req), true); }
      catch (e) { await discard(req); throw e; }
    });
    on('PATCH', '/projects/:id/artifacts/:key', async (req, [pid, key]) => {
      person(req);
      this.project(pid);
      const { pinned } = await json(req, 1024);
      if (typeof pinned !== 'boolean') throw new HttpError(400, 'pinned는 true 또는 false입니다');
      return artifacts.pin(pid, key, pinned);
    });
    for (const method of ['GET', 'HEAD']) on(method, '/projects/:id/artifacts/:key/:name', (_r, [pid, key, name], q) => {
      this.project(pid);
      return new ArtifactMedia(() => artifacts.handle(pid, key), name, q.get('download') === '1');
    });

    // 이슈. start만 작업을 만든다. 목록과 본문은 여기서만 주고 프로젝트 응답에는 넣지 않는다. 세션은 자기 프로젝트만 보도록 /control로 온다.
    const issue = (key: string): number => (/^\d+$/.test(key) ? Number(key) : NaN);
    on('GET', '/projects/:id/issues', (req, [pid], q) => {
      person(req);
      const many = (name: string): string[] => q.getAll(name).flatMap((v) => v.split(',')).filter(Boolean);
      return { issues: c.issues.list(pid, { q: q.get('q') ?? '', type: many('type'), priority: many('priority'), status: many('status') }) };
    });
    on('POST', '/projects/:id/issues', async (req, [pid]) => { person(req); return c.createIssue(pid, await json(req)); });
    on('GET', '/projects/:id/issues/:key', (req, [pid, key]) => {
      person(req);
      const i = c.issues.get(pid, issue(key));
      return { ...i, tasks: c.issueTasks(i).map((t) => ({ id: t.id, title: t.title, status: engine.goals.status(t) })) };
    });
    on('PATCH', '/projects/:id/issues/:key', async (req, [pid, key]) => { person(req); return c.updateIssue(pid, issue(key), await json(req)); });
    on('POST', '/projects/:id/issues/:key/start', async (req, [pid, key]) => {
      person(req);
      const { title, instructions, folder, again } = (await json(req)) ?? {};
      return { id: c.beginIssue(c.issues.get(pid, issue(key)), { title, instructions, folder, again }) };
    });
    on('PUT', '/projects/:id/issues/:key/tasks/:task', (req, [pid, key, tid]) => { person(req); return c.linkIssue(pid, issue(key), issue(tid), true); });
    on('DELETE', '/projects/:id/issues/:key/tasks/:task', (req, [pid, key, tid]) => { person(req); return c.linkIssue(pid, issue(key), issue(tid), false); });

    on('POST', '/projects/:id/retry', (_r, [pid]) => engine.retry(pid));
    on('POST', '/projects/:id/stop', (_r, [pid]) => engine.stopTurn(pid));
    on('POST', '/projects/:id/compact', (_r, [pid]) => engine.compact(pid));
    on('POST', '/projects/:id/fresh', (_r, [pid]) => c.freshSession(pid));

    // 받아쓰기. 음성은 대화에 올린 파일과 달리 어디에도 보관하지 않는다.
    on('GET', '/dictation', () => this.dictation.view());
    on('POST', '/dictation', (req) => this.dictation.receive(req));

    // 기억
    on('GET', '/projects/:id/memory', (_r, [pid]) => { this.project(pid); return engine.memory(pid).list(); });
    on('PUT', '/projects/:id/memory/:key', async (req, [pid, key]) => { this.project(pid); const n = engine.memory(pid).save({ ...(await json(req)), key }); c.changed(pid); return n; });
    on('DELETE', '/projects/:id/memory/:key', (_r, [pid, key]) => { this.project(pid); engine.memory(pid).forget(key); c.changed(pid); });

    // 캐릭터
    const chars = c.characters;
    const picture = (file: string): File => {
      try { const data = readFileSync(file); return new File(data, imageType(data) ?? 'application/octet-stream'); } catch { throw new HttpError(404, '사진이 없습니다'); }
    };
    const preview = (scope: unknown): string => {
      if (typeof scope !== 'string' || !PREVIEW_SCOPE.test(scope)) throw new HttpError(400, '새 캐릭터의 시안 범위를 확인하세요');
      return scope;
    };
    const draw = async (req: IncomingMessage, scope: string) => {
      person(req);
      const b = await json(req, 192 * 1024);
      if (!b || typeof b.device_id !== 'string' || !b.device_id) throw new HttpError(400, '이미지를 만들 기기를 선택하세요');
      return { id: engine.draw(scope, backendId(b.backend), b.device_id, b.prompt, b.model) };
    };
    on('POST', '/characters', async (req) => {
      const b = await json(req, 12 * 1024 * 1024);
      if (b?.draft === undefined) return { id: chars.create(b).id };
      if (typeof b.draft?.id !== 'string') throw new HttpError(400, '완료된 이미지 시안을 선택하세요');
      const scope = preview(b.draft.scope), run = b.draft.id;
      const row = chars.create(b, readFileSync(engine.draftFile(scope, run)));
      void engine.dropDraft(scope, run).catch(() => {});
      return { id: row.id };
    });
    on('GET', '/characters/:id', (_r, [cid]) => ({ ...chars.detail(cid), drafts: engine.drafts(cid) }));
    on('PATCH', '/characters/:id', async (req, [cid]) => chars.update(cid, await json(req, 9 * 1024 * 1024)));
    on('DELETE', '/characters/:id', (_r, [cid]) => chars.remove(cid));
    for (const method of ['GET', 'HEAD']) on(method, '/characters/:id/avatar', (_r, [cid]) => picture(chars.avatarFile(chars.get(cid).id)));
    on('PUT', '/characters/:id/avatar', async (req, [cid]) => chars.setAvatar(cid, await readBody(req, 5 * 1024 * 1024)));
    on('DELETE', '/characters/:id/avatar', (_r, [cid]) => chars.setAvatar(cid, null));
    on('GET', '/character-image-models', (req, _p, q) => { person(req); return engine.imageModels(q.get('device') ?? ''); });
    on('GET', '/character-previews/:scope/drafts', (_r, [scope]) => ({ drafts: engine.drafts(preview(scope)) }));
    on('POST', '/character-previews/:scope/drafts', (req, [scope]) => draw(req, preview(scope)));
    for (const method of ['GET', 'HEAD']) on(method, '/character-previews/:scope/drafts/:run', (_r, [scope, run]) => picture(engine.draftFile(preview(scope), run)));
    on('DELETE', '/character-previews/:scope/drafts/:run', (_r, [scope, run]) => engine.dropDraft(preview(scope), run));
    on('POST', '/characters/:id/drafts', (req, [cid]) => draw(req, chars.get(cid).id));
    for (const method of ['GET', 'HEAD']) on(method, '/characters/:id/drafts/:run', (_r, [cid, run]) => picture(engine.draftFile(chars.get(cid).id, run)));
    on('POST', '/characters/:id/drafts/:run/apply', (_r, [cid, run]) => chars.photoFrom(cid, engine.draftFile(chars.get(cid).id, run)));
    on('DELETE', '/characters/:id/drafts/:run', (_r, [cid, run]) => engine.dropDraft(chars.get(cid).id, run));
    // 기존 Agent Office와 주고받는 파일
    on('POST', '/character-files/read', async (req, _p, q) => readCharacters(q.get('name') || 'character.json', await readBody(req, 128 * 1024 * 1024)));
    on('POST', '/character-files/import', async (req, _p, q) => ({ id: chars.import(await json(req, 9 * 1024 * 1024), q.get('over') || undefined).id }));
    on('POST', '/character-files/export', async (req) => {
      const { items, bundle } = await json(req, 64 * 1024 * 1024);
      if (!Array.isArray(items) || !items.length) throw new HttpError(400, '내보낼 캐릭터를 고르세요');
      const files = items.map((x: any) => chars.export(String(x.id), x.portrait));
      return bundle ? new File(zip(files), 'application/zip', zipName()) : new File(files[0].data, 'application/json', files[0].name);
    });

    // 작업
    const task = (tid: string): Task => { const t = store.task(Number(tid)); if (!t) throw new HttpError(404, '없는 작업입니다'); return t; };
    on('GET', '/tasks/:id', (_r, [tid]) => {
      const t = task(tid), run = c.taskRun(t.id), lastExecution = lastTaskExecution(run);
      return { task: { ...t, status: engine.goals.status(t), ...c.taskMode(t, run?.meta.checkout), queuePosition: t.status === 'queued' ? engine.taskQueue.list(t.project_id).find((entry) => entry.id === t.id)?.queuePosition : undefined, hold: c.hold(t), choices: engine.fallback.choices(t), requested: c.requested(t, engine.fallback.requested(t.id)), executionEdit: engine.taskExecution.view(t), execution: taskDisplay(t, lastExecution), lastExecution, executionDevice: c.taskDevice(t, run?.device_id, run?.meta?.deviceName), ...c.taskPermissions(run) }, live: run?.runStatus === 'running' ? engine.liveText(run.id) : '', log: store.all(`SELECT * FROM (SELECT * FROM task_log WHERE task_id=? AND kind NOT IN ('origin','queue','worktree','read-only','skill','dispatch-chain','goal','completion','queue-state','queue-inbox') ORDER BY id DESC LIMIT 400) ORDER BY id`, t.id),
        usage: c.taskUsage(t.id) };
    });
    on('POST', '/projects/:id/tasks', async (req, [pid]) => { this.project(pid); return { id: engine.startTask(pid, await json(req)) }; });
    on('POST', '/tasks/:id/send', async (req, [tid]) => engine.sendTask(task(tid), String((await json(req)).text ?? '')));
    on('PATCH', '/tasks/:id', async (req, [tid]) => c.setTaskFace(task(tid), (await json(req)).character_id));
    on('POST', '/tasks/:id/run', async (req, [tid]) => { person(req); const { revision } = await json(req, 1024); return engine.runTask(task(tid), revision); });
    // 실행 설정, 전환 허용, worktree 정책과 통합은 사용자 제어 경로에서만 받는다.
    const person = (req: IncomingMessage): void => { if (req.headers['x-aoz-run']) throw new HttpError(403, '작업 세션은 할 수 없습니다'); };
    on('GET', '/task-queue', () => engine.goals.pause());
    on('PUT', '/task-queue', async (req) => {
      person(req);
      const b = await json(req, 1024);
      if (typeof b?.paused !== 'boolean') throw new HttpError(400, 'paused는 true 또는 false입니다');
      return engine.setQueuePause(b.paused, 'browser');
    });
    on('POST', '/tasks/:id/move', async (req, [tid]) => { person(req); return engine.moveTask(undefined, task(tid).id, await json(req, 1024)); });
    on('POST', '/tasks/:id/hold', async (req, [tid]) => { person(req); engine.holdTask(task(tid), (await json(req, 4096))?.reason, 'browser'); });
    on('POST', '/tasks/:id/resume', async (req, [tid]) => { person(req); engine.resumeTask(task(tid), (await json(req))?.text, 'browser'); });
    on('POST', '/tasks/:id/done', async (req, [tid]) => { person(req); engine.settleTask(task(tid), (await json(req, 4096))?.reason, 'browser'); return c.taskView(task(tid)); });
    on('GET', '/worktree', () => engine.worktrees.globalView());
    on('PUT', '/worktree', async (req) => { person(req); return engine.setWorktreePolicy(undefined, await json(req, 4096)); });
    on('GET', '/projects/:id/worktree', (_r, [pid]) => { this.project(pid); return engine.worktrees.projectView(pid); });
    on('PUT', '/projects/:id/worktree', async (req, [pid]) => { person(req); this.project(pid); return engine.setWorktreePolicy(pid, await json(req, 4096)); });
    on('POST', '/tasks/:id/integrate', async (req, [tid]) => { person(req); return c.integrateTask(task(tid), (await json(req, 1024)) ?? {}); });
    on('GET', '/tasks/:id/execution', (_r, [tid], q) => engine.taskExecution.options(task(tid).id, q.get('backend') ?? undefined));
    on('POST', '/tasks/:id/execution', async (req, [tid]) => {
      person(req);
      const b = await json(req, 4096);
      return c.taskView(await engine.changeTaskExecution(task(tid).id, b));
    });
    on('POST', '/tasks/:id/switch', async (req, [tid]) => {
      person(req);
      const b = await json(req), t = task(tid);
      if (b.revision !== undefined && b.revision !== (store.taskConfig(t.id)?.id ?? 0)) throw new HttpError(409, '실행 설정이 바뀌었습니다. 새 대기 사유를 확인하세요');
      if (b.action === 'approve') return engine.approveSwitch(t, b);
      if (b.action === 'check') return engine.fallback.check(t.id);
      if (b.action !== 'wait' && b.action !== 'ask') throw new HttpError(400, 'action은 approve, check, wait, ask 중 하나입니다');
      engine.fallback.wait(t.id, b.action === 'wait');
      engine.recheck();
    });
    on('GET', '/fallback', () => engine.fallback.view());
    on('PUT', '/fallback', async (req) => { person(req); const v = await engine.fallback.set(await json(req, 16_384)); engine.recheck(); return v; });
    on('GET', '/fallback/models/:backend', (_r, [b]) => engine.fallback.models(backendId(b)));
    on('GET', '/projects/:id/fallback', (_r, [pid]) => { this.project(pid); return engine.fallback.projectView(pid); });
    on('PUT', '/projects/:id/fallback', async (req, [pid]) => { person(req); this.project(pid); const v = engine.fallback.setProject(pid, await json(req, 4096)); engine.recheck(); c.changed(pid); return v; });
    on('POST', '/tasks/:id/stop', (req, [tid]) => { person(req); return engine.stopTask(task(tid)); });

    // 사용량
    on('GET', '/projects/:id/today-cost', (_r, [pid], q) => {
      this.project(pid);
      const since = Number(q.get('since')), now = Date.now();
      if (!Number.isSafeInteger(since) || since < now - 48 * 3_600_000 || since > now) throw new HttpError(400, '오늘의 시작 시각이 올바르지 않습니다');
      return projectDailyCost(store, pid, since, now);
    });
    on('GET', '/usage', (_r, _p, q) => c.usage(q.get('project'), q.get('days')));
    on('GET', '/limits/policy', () => engine.quota.view());
    on('PUT', '/limits/policy', async (req) => { person(req); return engine.setQuota(await json(req, 1024)); });
    on('GET', '/limits', (_r, _p, q) => c.limits(q.get('force') === '1'));

    // aoz 명령
    on('POST', '/control', async (req) => {
      const b = await json(req), op = String(b.op);
      if (/^(?:aoz\s+)?daemon\s+update(?:-status)?$/.test(op.trim()) && !isLoopback(req.socket.remoteAddress ?? ''))
        throw new HttpError(403, '이 명령은 해당 허브 localhost나 허브의 프로젝트 대화에서만 실행할 수 있습니다');
      return c.run(op, b.params ?? {}, c.caller(b.run || req.headers['x-aoz-run']));
    });

    // 업데이트의 기준 저장소. 여기서 정한 저장소의 코드가 이 컴퓨터에서 돌므로 바꾸는 일은 이 컴퓨터의 화면에서만 한다.
    const source = () => { const s = device.updates?.source; if (!s) throw new HttpError(409, '이 데몬에서는 쓸 수 없습니다'); return s; };
    const owner = (req: IncomingMessage): void => { person(req); if (!isLoopback(req.socket.remoteAddress ?? '')) throw new HttpError(403, '이 컴퓨터의 localhost 화면에서만 바꿀 수 있습니다'); };
    on('GET', '/daemon-update', () => source().read());
    on('POST', '/daemon-update/check', async (req) => {
      const b = await json(req, 8192);
      if (b.source !== undefined || b.branch !== undefined) owner(req); else person(req);
      return source().check(b.source, b.branch);
    });
    on('PUT', '/daemon-update', async (req) => { owner(req); const b = await json(req, 8192); return source().set(b.source, b.branch, b.sha); });
    on('POST', '/daemon-update/cancel', (req) => { owner(req); return source().cancel(); });
    // 기기
    on('POST', '/devices/:id/call', async (req, [did]) => {
      const b = await json(req);
      if (!DEVICE_CALLS.has(b.method)) throw new HttpError(400, '부를 수 없는 요청입니다');
      if (INSTALLS.has(b.method)) person(req);
      return devices.call(did, b.method, b.params ?? {});
    });
    // 사람이 연 화면의 요청만 받는다. 브라우저는 POST에 늘 Origin을 붙이고(값은 serve가 본다), 세션과 aoz 명령은 붙이지 않는다.
    on('POST', '/devices/:id/screenshot', async (req, [did]) => {
      person(req);
      const site = req.headers['sec-fetch-site'];
      if (!req.headers.origin || (site !== undefined && site !== 'same-origin')) throw new HttpError(403, '기기의 화면은 브라우저로 연 AOZ 화면에서만 볼 수 있습니다');
      await json(req, 1024);
      const { data, type } = await devices.screenshot(did);
      // 찍는 사이에 등록을 푼 LAN 브라우저에는 주지 않는다.
      if (this.viaLan(req) && !this.browsers.check(req.headers.cookie, bare(req.socket.remoteAddress ?? ''))) throw new HttpError(401, '등록하지 않은 브라우저입니다');
      return new File(data, type);
    });
    on('DELETE', '/devices/:id', (_r, [did]) => engine.removeDevice(did));
    // 접속과 처음 설정
    on('GET', '/access', (_r, _p, q) => this.accessView(q.get('retry') === '1'));
    on('PUT', '/access', async (req) => {
      // tailnet으로 들어온 화면에서 닫으면 다시 열 길이 없다.
      if (!isLoopback(req.socket.remoteAddress ?? '')) throw new HttpError(403, '이 컴퓨터의 localhost 화면에서만 바꿀 수 있습니다');
      return this.setTailnet((await json(req)).open === true);
    });
    // LAN. 등록된 브라우저가 다른 브라우저를 들이거나 내보내지는 못한다.
    const trusted = (req: IncomingMessage): void => { if (this.viaLan(req)) throw new HttpError(403, '이 컴퓨터나 tailnet의 화면에서만 바꿀 수 있습니다'); };
    on('GET', '/lan', () => this.lanView());
    on('PUT', '/lan', async (req) => {
      if (!isLoopback(req.socket.remoteAddress ?? '')) throw new HttpError(403, '이 컴퓨터의 localhost 화면에서만 바꿀 수 있습니다');
      const b = await json(req);
      return this.setLan(b.net ? String(b.net) : null, b.open === true);
    });
    on('POST', '/lan/code', (req) => {
      trusted(req);
      if (!this.lanUrls().length) throw new HttpError(409, 'LAN에 열려 있지 않습니다');
      const name = localName(); // 이름으로 열면 공유기가 주소를 바꿔도 등록이 남는다
      return { ...this.browsers.code.make(), urls: [...(name ? [`https://${name}:${this.port}`] : []), ...this.lanUrls().map((u) => u.url)], fingerprint: this.lan.cert!.fingerprint };
    });
    on('DELETE', '/browsers/:id', (req, [bid]) => { trusted(req); this.forget(bid); });
    on('POST', '/setup', async (req) => { saveConfig({ setup: (await json(req)).done === true }); this.broadcast({ type: 'devices' }); });

    on('POST', '/pair-code', () => ({ ...devices.newCode(), hubs: this.hubs() }));
    on('POST', '/link', async (req) => {
      const b = await json(req);
      if (device.updates?.once?.draining || device.updates?.source?.busy) throw new HttpError(409, '일회성 업데이트가 끝난 뒤 허브를 연결하세요');
      await link.pair(String(b.url ?? '').trim(), String(b.code ?? '')); saveConfig({ setup: true }); return link.status();
    });
    on('DELETE', '/link', () => { link.unlink(); return link.status(); });
  }
}
