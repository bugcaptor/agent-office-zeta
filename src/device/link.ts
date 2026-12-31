import { lookup } from 'node:dns/promises';
import { readFileSync, rmSync } from 'node:fs';
import { request as plain } from 'node:http';
import { request as secure } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { connect as tls, type PeerCertificate } from 'node:tls';
import { WebSocket } from 'ws';
import { PROTOCOL } from '../hub/devices.ts';
import { pinOf } from '../server/x509.ts';
import { dataDir, DEFAULT_PORT, errorText, HttpError, log, writeAtomic } from '../util.ts';
import type { RunEvent } from '../cli/types.ts';
import type { Device } from './device.ts';

/** ca: LAN 허브가 직접 만든 CA. 이 허브에는 이것만 믿는다. alt: 주소가 바뀌었을 때 찾아볼 이름 */
interface Saved { url: string; token: string; ca?: string; alt?: string }
export interface LinkStatus { url: string | null; lan: boolean; state: 'off' | 'connecting' | 'online'; error: string | null }

const file = (): string => join(dataDir(), 'hub.json');

/** 암호화하지 않은 주소로는 이 컴퓨터 안과 tailnet(WireGuard)에서만 토큰을 보낸다. */
const PRIVATE = new BlockList();
PRIVATE.addSubnet('127.0.0.0', 8); PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('100.64.0.0', 10); PRIVATE.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

/** 사람이 넣은 허브 주소. 포트와 http://는 빼도 되고 뒤에 붙은 경로는 버린다. */
export async function hubUrl(input: string): Promise<string> {
  const text = input.trim(), full = /^[a-z]+:\/\//i.test(text) ? text : `http://${text}`;
  let u: URL;
  try { u = new URL(full); } catch { throw new HttpError(400, '허브 주소가 올바르지 않습니다'); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.username) throw new HttpError(400, '허브 주소가 올바르지 않습니다');
  if (u.protocol === 'https:') return u.origin;
  if (!u.port && !/^http:\/\/[^/]*:80(\/|$)/i.test(full)) u.port = String(DEFAULT_PORT);
  const found = await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true }).catch(() => []);
  if (!found.length) throw new HttpError(400, '허브를 찾을 수 없습니다. 주소를 확인하고, 두 컴퓨터가 같은 Tailscale에 로그인되어 있는지 보세요');
  if (!found.every((a) => PRIVATE.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'))) throw new HttpError(400, '암호화되지 않은 주소입니다. 허브 화면에 나온 주소를 그대로 넣으세요');
  return u.origin;
}

/** LAN 허브의 주소에는 그 허브의 CA를 알아볼 값이 붙어 있다: https://192.168.0.5:7790/pin/… */
export function hubPin(input: string): string | null {
  const pin = /^https:\/\/[^/]+\/pin\/([\w-]{22})\/?$/i.exec(input.trim())?.[1] ?? null, host = /^https:\/\/(\[[^\]]+\]|[^/:]+)/i.exec(input.trim())?.[1] ?? '';
  if (!pin && (isIP(host.replace(/[[\]]/g, '')) || /\.local$/i.test(host))) throw new HttpError(400, 'LAN 주소가 온전하지 않습니다. 허브 화면에서 /pin/ 뒤까지 모두 복사해 넣으세요');
  return pin;
}
/** 허브가 내놓은 CA가 주소에 적힌 그것인지 확인하고 받아 온다. 아직 아무것도 보내지 않는다. */
function fetchCa(base: string, pin: string): Promise<string> {
  const u = new URL(base);
  return new Promise((ok, no) => {
    const s = tls({ host: u.hostname, port: Number(u.port) || 443, rejectUnauthorized: false, timeout: 10_000 }, () => {
      let c = s.getPeerCertificate(true) as PeerCertificate & { issuerCertificate?: any };
      while (c.issuerCertificate && c.issuerCertificate !== c && c.issuerCertificate.fingerprint256 !== c.fingerprint256) c = c.issuerCertificate;
      s.destroy();
      if (!c.raw || pinOf(c.raw) !== pin) no(new HttpError(502, '허브의 인증서가 주소에 적힌 것과 다릅니다. 주소를 다시 복사해 넣어도 같으면, 다른 기기가 허브인 척하는 것일 수 있으니 연결하지 마세요'));
      else ok(`-----BEGIN CERTIFICATE-----\n${c.raw.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`);
    });
    s.on('timeout', () => s.destroy(new Error('응답이 없습니다'))).on('error', no);
  });
}
function post(url: URL, body: unknown, ca?: string): Promise<{ status: number; body: any }> {
  return new Promise((ok, no) => {
    const r = (url.protocol === 'https:' ? secure : plain)(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aoz': '1' }, timeout: 10_000, ...(ca ? { ca } : {}) }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d) => parts.push(d)).on('error', no).on('end', () => { let v: any = {}; try { v = JSON.parse(Buffer.concat(parts).toString()); } catch { /* 허브가 아닌 곳의 답 */ } ok({ status: res.statusCode ?? 0, body: v ?? {} }); });
    });
    r.on('timeout', () => r.destroy(new Error('응답이 없습니다'))).on('error', no).end(JSON.stringify(body));
  });
}
const why = (e: any): string => (e.code === 'EHOSTUNREACH' && process.platform === 'darwin' ? '이 Mac이 LAN 접속을 막았습니다. 시스템 설정 > 개인정보 보호 및 보안 > 로컬 네트워크에서 node를 허용하세요' : errorText(e));

/** 이 컴퓨터를 다른 허브의 기기로 붙인다. 접속은 늘 기기 쪽에서 건다. */
export class HubLink {
  private device: Device;
  private saved: Saved | null = null;
  private ws: WebSocket | null = null;
  private delay = 1000;
  private timer: NodeJS.Timeout | null = null;
  private error: string | null = null;
  private other = false;
  private calls = 0;
  /** 허브가 새 일을 보내지 않겠다고 답한 보류. 연결이 바뀌면 다시 묻는다. */
  private held: number | undefined;
  onChange: () => void = () => {};

  constructor(device: Device) {
    this.device = device;
    try { this.saved = JSON.parse(readFileSync(file(), 'utf8')); } catch { /* 연결 안 함 */ }
  }

  status(): LinkStatus {
    return { url: this.saved?.url ?? null, lan: !!this.saved?.ca, state: !this.saved ? 'off' : this.ws?.readyState === WebSocket.OPEN ? 'online' : 'connecting', error: this.error };
  }

  async pair(url: string, code: string): Promise<void> {
    const pin = hubPin(url), base = await hubUrl(url);
    let ca: string | undefined, r: { status: number; body: any };
    try {
      if (pin) ca = await fetchCa(base, pin);
      r = await post(new URL('/pair', base), { code: code.replace(/\D/g, ''), info: this.device.info() }, ca);
    } catch (e) { throw e instanceof HttpError ? e : new HttpError(502, `허브에 연결하지 못했습니다: ${why(e)}`); }
    if (r.status !== 200 || !r.body.token) throw new HttpError(r.status === 200 ? 502 : r.status, r.body.error ?? `허브가 거절했습니다 (${r.status})`);
    this.saved = { url: base, token: r.body.token, ...(ca ? { ca, ...(typeof r.body.alt === 'string' ? { alt: r.body.alt } : {}) } : {}) };
    this.other = false;
    writeAtomic(file(), JSON.stringify(this.saved));
    this.connect();
  }

  unlink(): void {
    this.saved = null; this.error = null;
    rmSync(file(), { force: true });
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
    this.onChange();
  }

  /** 이 기기의 데몬을 바꾸기 전에 허브 쪽에서 기다릴 일 */
  blocker(): string | null {
    if (!this.saved) return null;
    const online = this.ws?.readyState === WebSocket.OPEN;
    if (this.calls) return '허브가 보낸 요청이 끝나기를 기다립니다.';
    if (this.device.undelivered(online)) return '끝난 작업의 결과를 허브가 받기를 기다립니다.';
    if (online && this.held !== this.device.updates?.once?.holding) return '허브가 새 일을 보내지 않겠다고 답하기를 기다립니다. 오래 걸리면 허브의 AOZ를 먼저 업데이트하세요.';
    return null;
  }

  /** Validate saved startup inputs without connecting a trial to its upstream hub. */
  checkUpdateStartup(): void {
    if (!this.saved) return;
    for (const value of [this.saved.url, this.saved.alt].filter(Boolean)) {
      const url = new URL(value!);
      if (!['http:', 'https:'].includes(url.protocol) || url.hash || url.username || url.password) throw new Error('저장된 허브 주소가 올바르지 않습니다');
    }
    if (typeof this.saved.token !== 'string' || /[^\x20-\x7e]/.test(this.saved.token)) throw new Error('저장된 허브 연결 토큰이 올바르지 않습니다');
  }

  connect(): void {
    if (!this.saved) return;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.terminate();
    const ws = new WebSocket(`${(this.other && this.saved.alt ? this.saved.alt : this.saved.url).replace(/^http/, 'ws')}/device`, {
      ...(this.saved.ca ? { ca: this.saved.ca } : {}),
      headers: { authorization: `Bearer ${this.saved.token}`, 'x-aoz-device': this.device.id, 'x-aoz-protocol': String(PROTOCOL) }, handshakeTimeout: 10_000 });
    this.ws = ws;
    this.held = undefined;
    let quiet: NodeJS.Timeout;
    const heard = (): void => { clearTimeout(quiet); quiet = setTimeout(() => ws.terminate(), 70_000); };
    const send = (m: unknown): void => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    ws.on('open', () => { this.delay = 1000; this.error = null; heard(); send({ t: 'info', info: this.device.info() }); this.onChange(); });
    ws.on('ping', heard);
    ws.on('unexpected-response', (_req, res) => {
      this.error = res.statusCode === 401 ? '허브가 이 기기를 모릅니다. 다시 페어링하세요.' : `허브 응답 ${res.statusCode}`;
      ws.terminate();
    });
    // LAN 주소가 바뀌었을 수 있으니 다음에는 다른 이름으로 찾아본다.
    ws.on('error', (e) => { this.error ??= why(e); this.other = !this.other; });
    ws.on('close', (code) => {
      clearTimeout(quiet);
      if (this.ws !== ws) return;
      this.ws = null;
      if (code === 4001) { log('허브에서 이 기기의 연결을 해제했습니다'); this.unlink(); this.error = '허브에서 연결을 해제했습니다'; return; }
      this.timer = setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 30_000);
      this.onChange();
    });
    ws.on('message', async (data) => {
      heard();
      let m: any;
      try { m = JSON.parse(String(data)); } catch { return; }
      if (m.t === 'replay') this.device.replay(m.runId, m.seq);
      if (m.t === 'held' && this.ws === ws) this.held = m.holding;
      if (m.t !== 'call' || this.device.updates?.once?.held) return;
      this.calls++;
      try { send({ t: 'result', n: m.n, value: (await this.device.call(m.method, m.params)) ?? null }); }
      catch (e) { send({ t: 'result', n: m.n, error: errorText(e), status: e instanceof HttpError ? e.status : 500 }); }
      finally { this.calls--; }
    });
  }

  event(runId: string, seq: number, event: RunEvent): void { this.send({ t: 'event', runId, seq, event }); }
  info(): void { this.send({ t: 'info', info: this.device.info() }); }
  private send(m: unknown): void { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }
}
