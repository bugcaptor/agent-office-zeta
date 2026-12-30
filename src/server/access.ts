import { capture, which } from '../cli/process.ts';

export interface Tailnet { ips: string[]; names: string[]; user: number }

export type TailState = 'missing' | 'stopped' | 'login' | 'ready';

/** Tailscale이 깔려 있고 로그인되어 있는지, 이 컴퓨터의 주소가 무엇인지 */
export async function tailnet(): Promise<{ state: TailState; net: Tailnet | null }> {
  if (!which('tailscale')) return { state: 'missing', net: null };
  try {
    const s = JSON.parse((await capture('tailscale', ['status', '--json', '--peers=false'], { timeout: 8_000 })).out);
    if (s.BackendState !== 'Running' || !s.Self?.UserID) return { state: /^Needs/.test(s.BackendState) ? 'login' : 'stopped', net: null };
    const dns = String(s.Self.DNSName ?? '').replace(/\.$/, '').toLowerCase();
    return { state: 'ready', net: { ips: s.TailscaleIPs ?? [], names: dns ? [dns, dns.split('.')[0]] : [], user: s.Self.UserID } };
  } catch { return { state: 'stopped', net: null }; }
}

export const bare = (ip: string): string => ip.replace(/^::ffff:/, '');
export const isLoopback = (ip: string): boolean => { const a = bare(ip); return a === '::1' || a.startsWith('127.'); };
const LOCAL_NAMES = ['localhost', '127.0.0.1', '[::1]'];

/** 누가 접속했는지 확인한다. 확인하지 못하면 거절한다. */
export class Access {
  net: Tailnet | null = null;
  /** LAN에 연 주소와 이름 */
  lan: string[] = [];
  private seen = new Map<string, { ok: boolean; until: number }>();
  private whois: (peer: string) => Promise<any>;

  constructor(whois = async (peer: string): Promise<any> => JSON.parse((await capture('tailscale', ['whois', '--json', peer], { timeout: 5_000 })).out)) { this.whois = whois; }

  /** 다른 사이트가 이름을 이 주소로 돌려놓는 공격(DNS rebinding)과, 로컬 프록시로 바깥에 열린 접속을 막는다. */
  hostAllowed(host: string | undefined, peer: string, lan = false): boolean {
    const name = (host ?? '').toLowerCase().replace(/:\d+$/, '');
    if (isLoopback(peer)) return LOCAL_NAMES.includes(name);
    if (lan) return this.lan.includes(name);
    return !!this.net && [...this.net.names, ...this.net.ips.map((ip) => (ip.includes(':') ? `[${ip}]` : ip))].includes(name);
  }

  /** 웹 화면과 API는 이 컴퓨터와, 같은 사용자의 태그 없는 tailnet 기기만 쓴다. */
  async sameUser(ip: string, port: number): Promise<boolean> {
    if (isLoopback(ip)) return true;
    const addr = bare(ip), hit = this.seen.get(addr);
    if (hit && hit.until > Date.now()) return hit.ok;
    let ok = false;
    try {
      const w = await this.whois(addr.includes(':') ? `[${addr}]:${port}` : `${addr}:${port}`);
      ok = !!this.net && w.UserProfile?.ID === this.net.user && !w.Node?.Tags?.length;
    } catch { /* 확인하지 못했다 */ }
    if (this.seen.size > 500) this.seen.clear();
    this.seen.set(addr, { ok, until: Date.now() + (ok ? 60_000 : 5_000) });
    return ok;
  }
}
