import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { OneTimeCode } from '../hub/devices.ts';
import type { Store } from '../hub/store.ts';
import { clip, dataDir, HttpError, log, machineName, sha256, writeAtomic } from '../util.ts';
import { createCa, issue, pinOf, read, type Pair } from './x509.ts';

export interface Network { net: string; name: string; ips: string[] }

/** 가상 머신, 컨테이너, VPN이 만든 것은 LAN으로 보지 않는다. */
const VIRTUAL = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|bridge|utun|tun|tap|wg|tailscale|zt|awdl|llw|podman|cni|flannel)|vEthernet|virtual|vmware|hyper-v|wsl|loopback/i;
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** 이 컴퓨터가 붙어 있는 사설 IPv4 네트워크 */
export function networks(all = networkInterfaces()): Network[] {
  const out = new Map<string, Network>();
  for (const [name, list] of Object.entries(all)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of list ?? []) {
      const bits = Number(a.cidr?.split('/')[1]);
      if (a.family !== 'IPv4' || a.internal || !PRIVATE.test(a.address) || !(bits < 31)) continue;
      const mask = a.netmask.split('.').map(Number), net = `${a.address.split('.').map((n, i) => Number(n) & mask[i]).join('.')}/${bits}`;
      const known = out.get(net);
      if (known) known.ips.push(a.address); else out.set(net, { net, name, ips: [a.address] });
    }
  }
  return [...out.values()];
}
/** 같은 LAN에서 mDNS로 찾는 이름. 공유기가 주소를 바꿔도 이어진다. */
export const localName = (): string | null => { const n = hostname().toLowerCase().split('.')[0]; return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(n) ? `${n}.local` : null; };

export interface LanCert { tls: Pair; ca: string; pin: string; fingerprint: string }

/** 이 컴퓨터만의 CA를 한 번 만들고, 지금 주소를 담은 서버 인증서를 낸다. 주소가 바뀌면 서버 인증서만 새로 낸다. */
export function lanCert(ips: string[], name = localName(), now = Date.now()): LanCert {
  const file = join(dataDir(), 'lan-tls.json'), hosts = [...ips].sort().concat(name ?? []).join(' ');
  let s: { ca: Pair & { name: string }; leaf?: Pair & { hosts: string } } | null = null;
  try { s = JSON.parse(readFileSync(file, 'utf8')); read(s!.ca.cert); } catch { s = null; }
  if (!s) { const label = `Agent Office Zeta LAN (${clip(machineName(), 40)})`; s = { ca: { ...createCa(label, now), name: label } }; }
  if (s.leaf?.hosts !== hosts || Date.parse(read(s.leaf.cert).validTo) - now < 30 * 86_400_000) {
    s.leaf = { ...issue(s.ca, ips, name ? [name] : [], now), hosts };
    writeAtomic(file, JSON.stringify(s));
  }
  return { tls: { cert: s.leaf.cert + s.ca.cert, key: s.leaf.key }, ca: s.ca.cert, pin: pinOf(read(s.ca.cert).raw), fingerprint: read(s.leaf.cert).fingerprint256 };
}

const IDLE = 30 * 86_400_000;
export interface Browser { id: string; name: string; created_at: number; last_seen: number; last_ip: string }

/** LAN에는 누구인지 알려 주는 것이 없으므로 브라우저마다 한 번 등록하고 쿠키로 알아본다. */
export class Browsers {
  readonly code = new OneTimeCode('등록 코드');
  private store: Store;
  constructor(store: Store) { this.store = store; }

  list(): Browser[] {
    this.store.run('DELETE FROM browsers WHERE last_seen<?', Date.now() - IDLE);
    return this.store.all('SELECT id,name,created_at,last_seen,last_ip FROM browsers ORDER BY last_seen DESC');
  }
  /** 쿠키에 넣을 토큰을 돌려준다. 데이터베이스에는 해시만 둔다. */
  enroll(code: string, agent: string, ip: string): string {
    this.code.use(code);
    const token = randomBytes(32).toString('base64url'), name = agentName(agent), now = Date.now();
    this.store.insert('browsers', { id: `web_${randomBytes(6).toString('hex')}`, name, token_hash: sha256(token), created_at: now, last_seen: now, last_ip: ip });
    log(`LAN 브라우저를 등록했습니다: ${name} (${ip})`);
    return token;
  }
  check(cookie: string | undefined, ip: string): string | null {
    const token = /(?:^|;\s*)__Host-aoz=([\w-]{43})(?:;|$)/.exec(cookie ?? '')?.[1];
    const b = token ? this.store.one<Browser>('SELECT * FROM browsers WHERE token_hash=?', sha256(token)) : null, now = Date.now();
    if (!b || now - b.last_seen > IDLE) return null;
    if (now - b.last_seen > 60_000 || b.last_ip !== ip) this.store.update('browsers', { id: b.id }, { last_seen: now, last_ip: ip });
    return b.id;
  }
  remove(id: string): void {
    if (!this.store.one('SELECT 1 FROM browsers WHERE id=?', id)) throw new HttpError(404, '없는 브라우저입니다');
    this.store.run('DELETE FROM browsers WHERE id=?', id);
  }
}
export const COOKIE = (token: string): string => `__Host-aoz=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${token ? 400 * 86_400 : 0}`;

function agentName(ua: string): string {
  const os = /iPhone|iPad|Android|Windows|Macintosh|CrOS|Linux/.exec(ua)?.[0] ?? '', app = /EdgA?|OPR|SamsungBrowser|Firefox|FxiOS|CriOS|Chrome|Safari/.exec(ua.replace(/Chrome(?=.*(EdgA?|OPR|SamsungBrowser)\/)/, ''))?.[0] ?? '';
  const say: Record<string, string> = { Macintosh: 'Mac', CrOS: 'Chromebook', Edg: 'Edge', EdgA: 'Edge', OPR: 'Opera', SamsungBrowser: 'Samsung Internet', FxiOS: 'Firefox', CriOS: 'Chrome' };
  return [os, app].filter(Boolean).map((x) => say[x] ?? x).join(' ') || '알 수 없는 브라우저';
}
