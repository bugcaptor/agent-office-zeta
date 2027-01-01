import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, parse } from 'node:path';
import { promisify } from 'node:util';
import { eachLine, which } from '../cli/process.ts';
import { clip, dataDir } from '../util.ts';

/**
 * label: 경로가 아닌 볼륨 이름. 크기는 바이트. available은 사용자가 쓸 수 있는 여유 공간이다.
 * free는 macOS가 지워서 마련할 공간을 available에 넣었을 때만 있고, 지우지 않고 바로 쓸 수 있는 공간이다.
 */
export interface Disk { label: string; total: number; available: number; free?: number }
/** key가 같으면 같은 공간을 나눠 쓰는 볼륨이다. at은 기기 밖으로 보내지 않는다. */
export interface Volume { key: string; at: string; label: string }
interface Mount { at: string; key: string; usable: boolean }
interface Space { real: string | null; total: number; available: number }

const FRESH = 45_000, OLD = 3 * 60_000;
const LOCAL = /^(apfs|hfs|hfsplus|exfat|msdos|vfat|ntfs3?|ufsd\w*|tuxera\w*|fuseblk|ext[234]|xfs|btrfs|bcachefs|f2fs|jfs|reiserfs|zfs|overlay)$/i;

/** macOS `mount`의 출력. 시스템 볼륨(/)은 읽기 전용이지만 데이터 볼륨과 공간을 나눠 쓰므로 센다. */
function macMounts(text: string): Mount[] {
  return text.split('\n').flatMap((line) => {
    const m = /^(.+?) on (\/.*) \(([^()]*)\)$/.exec(line.trimEnd());
    if (!m) return [];
    const [type, ...flags] = m[3].split(',').map((s) => s.trim());
    // 같은 APFS 컨테이너의 볼륨은 여유 공간이 하나다.
    return [{ at: m[2], key: (type === 'apfs' && /^\/dev\/disk\d+/.exec(m[1])?.[0]) || m[1], usable: LOCAL.test(type) && flags.includes('local') && (m[2] === '/' || !flags.includes('read-only')) }];
  });
}

/** Linux의 /proc/self/mountinfo */
function linuxMounts(text: string): Mount[] {
  return text.split('\n').flatMap((line) => {
    const f = line.split(' '), dash = f.indexOf('-', 6);
    if (dash < 0) return [];
    const type = f[dash + 1], source = f[dash + 2] ?? '', at = f[4].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    const ro = [f[5], f[dash + 3] ?? ''].some((o) => o.split(',').includes('ro'));
    return [{ at, key: type === 'zfs' ? source.split('/')[0] : f[2], usable: LOCAL.test(type) && !ro && (type !== 'overlay' || at === '/') }];
  });
}

/** 마운트 위치에서 볼륨의 이름만 꺼낸다. 흔한 자리가 아니면 개인 폴더 이름일 수 있어 쓰지 않는다. */
function mountLabel(at: string, home: string): string {
  if (at === '/') return '시스템';
  const name = /^(?:\/Volumes|\/mnt|\/media\/[^/]+|\/run\/media\/[^/]+)\/([^/]+)$/.exec(at)?.[1] ?? /^(?:\/media)?\/([^/]+)$/.exec(at)?.[1];
  if (name && name !== basename(home)) return name;
  return home === at || home.startsWith(`${at}/`) ? '홈' : '디스크';
}

/**
 * 시스템, 홈, 데이터, 작업 폴더가 놓인 로컬 볼륨. 경로 글자와 마운트 목록만 보고 고르며 디스크에는 손대지 않는다.
 * 네트워크, 가상, 읽기 전용 볼륨에 놓인 경로는 상위 볼륨으로 세지 않고 뺀다.
 */
export function mainVolumes(platform: string, paths: { system: string; home: string; data: string; folders: string[] }, mounts = ''): Volume[] {
  const all = [paths.system, paths.home, paths.data, ...paths.folders], found = new Map<string, Volume>();
  if (platform === 'win32') {
    for (const p of all) {
      const letter = /^(?:\\\\\?\\)?([a-z]):/i.exec(p)?.[1].toUpperCase();
      if (letter && !found.has(letter)) found.set(letter, { key: letter, at: `${letter}:\\`, label: `${letter}:` });
    }
    return [...found.values()];
  }
  const mac = platform === 'darwin', same = (p: string): string => (mac ? p.normalize('NFC').toLowerCase() : p);
  const table = (mac ? macMounts : linuxMounts)(mounts).map((m) => ({ ...m, low: same(m.at) }));
  for (const p of all.map(same)) {
    let best: (typeof table)[number] | undefined;
    for (const m of table) if ((m.low === '/' || p === m.low || p.startsWith(`${m.low}/`)) && m.low.length >= (best?.low.length ?? 0)) best = m;
    if (best?.usable && !found.has(best.key)) found.set(best.key, { key: best.key, at: best.at, label: mountLabel(best.at, paths.home) });
  }
  return [...found.values()];
}

/** 이름을 짧고 서로 다르게 하고 말이 안 되는 값은 버린다. 다른 기기가 보낸 값에도 쓴다. 남는 것이 없으면 undefined */
export function cleanDisks(list: unknown): Disk[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const out: Disk[] = [], used = new Set<string>();
  for (const d of list.slice(0, 32)) {
    const total = d?.total, available = d?.available, free = d?.free;
    if (typeof d?.label !== 'string' || !Number.isFinite(total) || !Number.isFinite(available) || total <= 0 || available < 0) continue;
    const name = clip(d.label.replace(/[\p{C}/\\]+/gu, ' ').trim(), 24) || '디스크';
    let label = name;
    for (let n = 2; used.has(label); n++) label = `${name} ${n}`;
    used.add(label);
    out.push({ label, total, available: Math.min(total, available), ...(Number.isFinite(free) && free >= 0 && free < Math.min(total, available) && { free }) });
  }
  return out.length ? out : undefined;
}

/**
 * 끊긴 디스크의 statfs는 스레드를 붙잡고 취소되지 않는다. 데몬의 스레드 풀이 막히지 않도록 자식 프로세스에서 부른다.
 * 디스크마다 끝나는 대로 한 줄씩 쓴다. Windows의 네트워크 드라이브는 실제 경로가 \\서버로 나오므로 크기를 묻지 않는다.
 */
const SCRIPT = `
const fs = require('node:fs'), { promisify } = require('node:util'), native = promisify(fs.realpath.native);
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 10000).unref();
JSON.parse(process.argv[1]).forEach(async (at, i) => {
  try {
    const real = process.platform === 'win32' ? await native(at) : null;
    if (real && real.startsWith('\\\\\\\\')) return;
    const s = await fs.promises.statfs(at), unit = s.frsize || s.bsize;
    console.log(JSON.stringify({ i, real, total: s.blocks * unit, available: s.bavail * unit }));
  } catch {}
});`;

/**
 * macOS 시스템 볼륨의 사용 가능 용량. Finder처럼 필요할 때 지울 수 있는 공간(캐시, 로컬 스냅샷 등)을 더한 공식 값이다.
 * statfs와 NSURLVolumeAvailableCapacityKey에는 이 공간이 없다. Finder에 묻지 않으므로 자동화 권한이 필요 없다.
 */
const IMPORTANT = `ObjC.import('Foundation');
const value = Ref();
$.NSURL.fileURLWithPath('/').getResourceValueForKeyError(value, $.NSURLVolumeAvailableCapacityForImportantUsageKey, null) ? ObjC.unwrap(value[0]) : ''`;

const defaults = {
  platform: process.platform as string, system: process.platform === 'win32' ? process.env.SystemDrive || 'C:' : '/', home: homedir, data: dataDir,
  // 둘 다 커널이 가진 목록만 읽어 끊긴 디스크를 기다리지 않는다.
  mounts: async (): Promise<string> => (process.platform === 'win32' ? '' : process.platform === 'darwin' ? (await promisify(execFile)('/sbin/mount', { timeout: 2_500, maxBuffer: 8 << 20 })).stdout : await readFile('/proc/self/mountinfo', 'utf8')),
  script: SCRIPT, important: ['/usr/bin/osascript', '-l', 'JavaScript', '-e', IMPORTANT], now: Date.now, timeout: 2_500, wait: 1_000,
};

/** 부를 때만 재고 45초 동안 다시 쓴다. 그 뒤에는 지난 값으로 바로 답하며 새로 잰다. 쓸 값이 없을 때만 1초까지 기다리고, 그래도 없으면 undefined를 준다. */
export class DiskMeter {
  private folders: () => string[];
  private o: typeof defaults;
  private last: { at: number; roots: string; disks?: Disk[] } | null = null;
  private busy: Promise<void> | null = null;
  private own: Promise<[string, string]> | null = null;
  /** 멈추라고 해도 아직 끝나지 않은 조회가 붙잡은 볼륨. 끝날 때까지 다시 묻지 않는다. */
  private stuck = new Set<string>();
  private asking = false;
  constructor(folders: () => string[], options: Partial<typeof defaults> = {}) { this.folders = folders; this.o = { ...defaults, ...options }; }

  async get(): Promise<Disk[] | undefined> {
    const folders = this.folders(), roots = JSON.stringify(folders), same = this.last?.roots === roots, usable = (): Disk[] | undefined => (this.last && this.o.now() - this.last.at < OLD ? this.last.disks : undefined);
    if (!same || this.o.now() - this.last!.at >= FRESH) {
      this.busy ??= this.measure(folders).catch(() => undefined).then((disks) => { this.last = { at: this.o.now(), roots, disks }; this.busy = null; });
      if (!same || !usable()) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([this.busy, new Promise((r) => { timer = setTimeout(r, this.o.wait); })]);
        clearTimeout(timer);
      }
    }
    return usable();
  }

  private async measure(folders: string[]): Promise<Disk[] | undefined> {
    const real = (p: string): Promise<string> => realpath(p).catch(() => p);
    const [home, data] = await (this.own ??= Promise.all([real(this.o.home()), real(this.o.data())]));
    const volumes = mainVolumes(this.o.platform, { system: this.o.system, home, data, folders }, await this.o.mounts()).filter((v) => !this.stuck.has(v.at));
    if (!volumes.length) return undefined;
    const mac = this.o.platform === 'darwin' && volumes.some((v) => v.at === '/');
    const [spaces, important] = await Promise.all([this.probe(volumes.map((v) => v.at)), mac ? this.important().catch(() => null) : null]), seen = new Set<string>();
    return cleanDisks(volumes.flatMap(({ label, key, at }, i) => {
      const s = spaces.get(i);
      if (!s) return [];
      // SUBST로 만든 드라이브는 원래 드라이브로 센다.
      const letter = s.real && /^([a-z]):/i.exec(s.real)?.[1].toUpperCase(), id = letter || key;
      if (seen.has(id)) return [];
      seen.add(id);
      // 샌드박스 안이나 지원하지 않는 볼륨에서는 오류 없이 0이 나온다. 바로 쓸 수 있는 공간보다 작거나 전체보다 크면 믿지 않는다.
      if (mac && at === '/' && important !== null && important > s.available && important <= s.total) return [{ label, total: s.total, available: important, free: s.available }];
      return [{ label: letter ? `${letter}:` : label, total: s.total, available: s.available }];
    }));
  }

  /** 오류나 시간 초과는 null. 멈추라고 해도 끝나지 않은 조회가 있으면 새로 띄우지 않는다. */
  private important(): Promise<number | null> {
    if (this.asking) return Promise.resolve(null);
    return new Promise((resolve) => {
      const [file, ...args] = this.o.important;
      const child = execFile(file, args, { cwd: '/', env: {} }, (error, out) => { this.asking = false; clearTimeout(timer); resolve(!error && /^\d+$/.test(out.trim()) ? Number(out) : null); });
      this.asking = true;
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, this.o.timeout);
    });
  }

  private probe(at: string[]): Promise<Map<number, Space>> {
    return new Promise((resolve) => {
      const found = new Map<number, Space>();
      // 데몬이 도는 동안 Node를 업데이트했으면 처음 실행 파일이 없을 수 있다.
      const node = existsSync(process.execPath) ? process.execPath : which('node') ?? process.execPath;
      const child = spawn(node, ['-e', this.o.script, JSON.stringify(at)], { cwd: parse(node).root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        env: { UV_THREADPOOL_SIZE: String(at.length + 1), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
      const timer = setTimeout(() => { for (const [i, p] of at.entries()) if (!found.has(i)) this.stuck.add(p); child.kill('SIGKILL'); resolve(new Map(found)); }, this.o.timeout);
      const end = (): void => { clearTimeout(timer); for (const p of at) this.stuck.delete(p); resolve(found); };
      child.on('error', () => { if (!child.pid) end(); }).on('close', end);
      void eachLine(child.stdout, (line) => { try { const s = JSON.parse(line); found.set(s.i, s); } catch { /* 잘린 줄 */ } });
    });
  }
}
