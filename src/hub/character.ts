import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { errorText, HttpError, imageType } from '../util.ts';

/** 기존 Agent Office의 캐릭터 파일(`*.aoc.json`, schemaVersion 1). 여기서 쓰지 않는 값도 그대로 둔다. */
export interface Bundle { kind: string; schemaVersion: number; profile: Record<string, unknown> & { name: string }; portraitPngBase64?: string; [more: string]: unknown }
export interface Read { file: string; bundle?: Bundle; error?: string }
/** Zeta가 화면과 대화에 쓰는 값 */
export interface Face { name: string; role: string; look: string }

const KIND = 'agent-office.character', MB = 1024 * 1024, MAX_FILE = 8 * MB;
export const MAX_PORTRAIT = 2 * MB;
const IMAGES = { portraitPngBase64: ['초상화', MAX_PORTRAIT], spritePngBase64: ['스프라이트', MB], minimiPngBase64: ['미니미', MB] } as const;
const KNOWN: Record<string, string> = { seed: '시드', archetype: '종족', colors: '색', spriteRequest: '스프라이트 프롬프트', minimiRequest: '미니미 프롬프트', personalityPrompt: '성격', keyboardSound: '키보드 소리', note: '메모', appearance: '외모 힌트', spritePngBase64: '스프라이트', minimiPngBase64: '미니미' };
const bad = (m: string): never => { throw new HttpError(400, m); };
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** 기존 앱과 같은 규칙으로 확인한다. 그림 하나라도 상한을 넘으면 전체를 거절한다. */
export function checkBundle(v: any): Bundle {
  if (v?.kind !== KIND) bad('Agent Office 캐릭터 파일이 아닙니다');
  if (v.schemaVersion !== 1) bad(v.schemaVersion > 1 ? '더 새로운 Agent Office가 만든 파일이라 읽을 수 없습니다' : '캐릭터 파일의 버전을 알 수 없습니다');
  if (!v.profile || typeof v.profile !== 'object' || !str(v.profile.name)) bad('캐릭터 이름이 없는 파일입니다');
  for (const [key, [label, max]] of Object.entries(IMAGES)) {
    const s = v[key];
    if (s === undefined || s === null || s === '') continue;
    if (typeof s !== 'string') bad(`${label}가 그림이 아닙니다`);
    if (Math.floor((s.length * 3) / 4) > max + 4) bad(`${label}가 ${max / MB}MB를 넘습니다`);
    if (imageType(Buffer.from(s.slice(0, 64), 'base64')) !== 'image/png') bad(`${label}가 PNG가 아닙니다`);
  }
  return v;
}
function parse(file: string, data: Buffer): Read {
  let v: unknown;
  try { v = JSON.parse(data.toString('utf8').replace(/^\ufeff/, '')); } catch { return { file, error: 'JSON 파일이 아닙니다' }; }
  try { return { file, bundle: checkBundle(v) }; } catch (e) { return { file, error: errorText(e) }; }
}
/** 한 명 파일이나 묶음 zip을 읽는다. */
export function readCharacters(file: string, data: Buffer): Read[] {
  if (data.length > 4 && data.readUInt32LE(0) === 0x04034b50) {
    const list = unzip(data, (n) => /\.json$/i.test(n) && !n.startsWith('__MACOSX/') && !n.split('/').at(-1)!.startsWith('._'));
    return list.length ? list.map((e) => (e.data ? parse(e.name, e.data) : { file: e.name, error: '읽지 못한 파일입니다' })) : bad('zip 안에 캐릭터 파일이 없습니다');
  }
  return data.length > MAX_FILE ? bad('캐릭터 파일은 8MB까지입니다') : [parse(file, data)];
}

export const faceOf = (b: Bundle): Face => ({ name: b.profile.name.trim(), role: str(b.profile.role), look: str(b.profile.portraitRequest ?? b.profile.appearance) });
/** 화면에 알려 줄, 쓰지 않고 보관하는 값의 이름 */
export const keptOf = (b: Bundle | null): string[] => (b ? [...new Set([...Object.keys(b.profile).filter((k) => !['name', 'role', 'portraitRequest'].includes(k)), ...Object.keys(b).filter((k) => !['kind', 'schemaVersion', 'profile', 'portraitPngBase64'].includes(k))]
  .filter((k) => { const v = b.profile[k] ?? b[k]; return v !== undefined && v !== null && v !== ''; }).map((k) => KNOWN[k] ?? k))] : []);

/** 들여온 원본 위에 지금 값을 덮는다. 원본이 없으면 기존 앱이 읽는 최소한의 파일을 만든다. */
export function buildBundle(kept: Bundle | null, face: Face, portrait: Buffer | null): Bundle {
  const profile: Bundle['profile'] = { ...kept?.profile, name: face.name, role: face.role, seed: str(kept?.profile.seed) };
  if (face.look) profile.portraitRequest = face.look;
  // 비운 외모를 옛 "외모 힌트"가 되살리지 않게 빈 값을 남긴다.
  else if (kept?.profile.appearance) profile.portraitRequest = '';
  else delete profile.portraitRequest;
  const { portraitPngBase64: _old, kind: _kind, schemaVersion: _version, profile: _profile, ...more } = kept ?? {} as Partial<Bundle>;
  return { kind: KIND, schemaVersion: 1, profile, ...(portrait ? { portraitPngBase64: portrait.toString('base64') } : {}), ...more };
}
export const bundleFile = (name: string): string => `${name.trim().replace(/[/\\:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').replace(/^\.+/, '').trim() || 'character'}.aoc.json`;
export function zipName(now = new Date()): string {
  return `agent-office-characters-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}.zip`;
}

// ── zip. 묶음 파일에 필요한 만큼만 다룬다.

export function unzip(data: Buffer, want: (name: string) => boolean): { name: string; data: Buffer | null }[] {
  let end = data.length - 22;
  while (end >= 0 && end > data.length - 65_558 && data.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || data.readUInt32LE(end) !== 0x06054b50) bad('zip 파일이 깨졌습니다');
  const out: { name: string; data: Buffer | null }[] = [];
  let total = 0;
  try {
    for (let at = data.readUInt32LE(end + 16), n = data.readUInt16LE(end + 10); n > 0; n--) {
      if (data.readUInt32LE(at) !== 0x02014b50) throw new Error();
      const flags = data.readUInt16LE(at + 8), method = data.readUInt16LE(at + 10), packed = data.readUInt32LE(at + 20), size = data.readUInt32LE(at + 24), len = data.readUInt16LE(at + 28), local = data.readUInt32LE(at + 42);
      const name = data.toString('utf8', at + 46, at + 46 + len).replace(/\\/g, '/');
      at += 46 + len + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
      if (name.endsWith('/') || !want(name)) continue;
      if (out.length >= 200) break;
      const from = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28), body = data.subarray(from, from + packed);
      let file: Buffer | null = null;
      // 헤더의 크기를 믿지 않고 상한까지만 푼다.
      try { if (!(flags & 1) && size <= MAX_FILE && total + size <= 256 * MB) file = method === 0 ? body : method === 8 ? inflateRawSync(body, { maxOutputLength: MAX_FILE }) : null; } catch { /* 읽지 못한 파일로 알린다 */ }
      total += file?.length ?? 0;
      out.push({ name, data: file });
    }
  } catch { bad('zip 파일이 깨졌습니다'); }
  return out;
}

export function zip(files: { name: string; data: Buffer }[], now = new Date()): Buffer {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const used = new Set<string>(), body: Buffer[] = [], index: Buffer[] = [];
  let at = 0;
  for (const f of files) {
    // 대소문자를 가리지 않는 파일 시스템에서 풀어도 겹치지 않게 한다.
    let name = f.name;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = f.name.replace(/(\.aoc\.json)?$/, ` (${n})$1`);
    used.add(name.toLowerCase());
    const title = Buffer.from(name), packed = deflateRawSync(f.data), head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0); head.writeUInt16LE(0x800, 2); head.writeUInt16LE(8, 4); head.writeUInt16LE(time, 6); head.writeUInt16LE(date, 8);
    head.writeUInt32LE(crc32(f.data), 10); head.writeUInt32LE(packed.length, 14); head.writeUInt32LE(f.data.length, 18); head.writeUInt16LE(title.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((0o100644 << 16) >>> 0, 6); tail.writeUInt32LE(at, 10);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), head, title, packed]);
    body.push(local); index.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([20, 3]), head, tail, title]));
    at += local.length;
  }
  const dir = Buffer.concat(index), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...body, dir, end]);
}
