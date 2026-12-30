import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';

/** Node는 인증서를 읽기만 하고 만들지는 못한다. LAN HTTPS에 필요한 두 가지(CA, 서버 인증서)만 DER로 적는다. */
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts), n = body.length;
  const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const seq = (...p: Buffer[]): Buffer => tlv(0x30, ...p);
const text = (tag: number, s: string): Buffer => tlv(tag, Buffer.from(s, 'utf8'));
const octets = (b: Buffer): Buffer => tlv(0x04, b);
const bits = (b: Buffer, unused = 0): Buffer => tlv(0x03, Buffer.from([unused]), b);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);
function oid(s: string): Buffer {
  const [a, b, ...rest] = s.split('.').map(Number), out = [a * 40 + b];
  for (const n of rest) { const part = [n & 127]; for (let v = n >> 7; v; v >>= 7) part.unshift((v & 127) | 128); out.push(...part); }
  return tlv(0x06, Buffer.from(out));
}
/** 2049년까지는 UTCTime으로 적는다. */
const time = (ms: number): Buffer => text(0x17, new Date(ms).toISOString().replace(/^20|[-:T]|\.\d+/g, ''));
const dn = (name: string): Buffer => seq(...[['2.5.4.10', 'Agent Office Zeta'], ['2.5.4.3', name]].map(([k, v]) => tlv(0x31, seq(oid(k), text(0x0c, v)))));
const ext = (id: string, critical: boolean, value: Buffer): Buffer => seq(oid(id), ...(critical ? [TRUE] : []), octets(value));
const spki = (key: KeyObject): Buffer => createPublicKey(key).export({ type: 'spki', format: 'der' });
const keyId = (key: KeyObject): Buffer => createHash('sha1').update(spki(key).subarray(-65)).digest();
const ipv4 = (ip: string): Buffer => Buffer.from(ip.split('.').map(Number));
const ALG = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
const DAY = 86_400_000;

function certificate(o: { subject: string; issuer: string; key: KeyObject; signer: KeyObject; days: number; now: number; extensions: Buffer[] }): string {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const body = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, serial), ALG, dn(o.issuer), seq(time(o.now - DAY), time(o.now + o.days * DAY)), dn(o.subject), spki(o.key), tlv(0xa3, seq(...o.extensions)));
  const der = seq(body, ALG, bits(sign('sha256', body, o.signer)));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}
const newKey = (): KeyObject => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
const pem = (key: KeyObject): string => key.export({ type: 'pkcs8', format: 'pem' }) as string;

export interface Pair { cert: string; key: string }

/** 사설 주소와 .local 이름에만 쓸 수 있는 CA. 이것을 설치한 기기에서도 다른 사이트를 흉내 낼 수 없다. */
export function createCa(name: string, now = Date.now()): Pair {
  const key = newKey(), subtree = (tag: number, v: Buffer): Buffer => seq(tlv(tag, v));
  const nets = [['10.0.0.0', '255.0.0.0'], ['172.16.0.0', '255.240.0.0'], ['192.168.0.0', '255.255.0.0']];
  return { key: pem(key), cert: certificate({ subject: name, issuer: name, key, signer: key, days: 3650, now, extensions: [
    ext('2.5.29.19', true, seq(TRUE, tlv(0x02, Buffer.from([0])))),
    ext('2.5.29.15', true, bits(Buffer.from([0x06]), 1)), // keyCertSign, cRLSign
    ext('2.5.29.30', true, seq(tlv(0xa0, subtree(0x82, Buffer.from('local')), ...nets.map(([ip, mask]) => subtree(0x87, Buffer.concat([ipv4(ip), ipv4(mask)])))))),
    ext('2.5.29.14', false, octets(keyId(key))),
  ] }) };
}

/** Apple 기기가 받는 기간(398일)보다 짧게 낸다. */
export function issue(ca: Pair & { name: string }, ips: string[], names: string[], now = Date.now()): Pair {
  const key = newKey(), signer = createPrivateKey(ca.key);
  return { key: pem(key), cert: certificate({ subject: 'Agent Office Zeta', issuer: ca.name, key, signer, days: 397, now, extensions: [
    ext('2.5.29.19', true, seq()),
    ext('2.5.29.15', true, bits(Buffer.from([0x80]), 7)), // digitalSignature
    ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // serverAuth
    ext('2.5.29.17', false, seq(...names.map((n) => text(0x82, n)), ...ips.map((ip) => tlv(0x87, ipv4(ip))))),
    ext('2.5.29.14', false, octets(keyId(key))),
    ext('2.5.29.35', false, seq(tlv(0x80, keyId(signer)))),
  ] }) };
}

/** 기기가 허브의 CA를 알아보는 값. 연결 주소에 넣어 전한다. */
export const pinOf = (der: Buffer): string => createHash('sha256').update(der).digest('base64url').slice(0, 22);
export const read = (cert: string): X509Certificate => new X509Certificate(cert);
