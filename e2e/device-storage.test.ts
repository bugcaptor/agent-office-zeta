import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LoadMeter, publicLoad } from '../src/device/load.ts';
import { cleanDisks, DiskMeter, mainVolumes, type Disk } from '../src/device/storage.ts';
import { eventually, fixture, pretend } from './fixture.ts';

const timeout = 55_000, windows = process.platform === 'win32';
const slow = { wait: 8_000 }; // 첫 값을 꼭 받아야 하는 검사는 오래 기다린다
const labels = (list: Disk[] | undefined) => list?.map((d) => d.label);
/** 크기를 지어 내는 조회. 이 컴퓨터에 없는 경로도 쓸 수 있다. */
const fake = (body: string) => `const say = (i, real, total = 100, available = 40) => console.log(JSON.stringify({ i, real, total, available })); const at = JSON.parse(process.argv[1]); ${body}`;
const linux = (...rows: [string, string, string, string, string?][]) => rows.map(([dev, at, type, source, opts = 'rw'], i) => `${30 + i} 1 ${dev} / ${at} ${opts},relatime shared:1 - ${type} ${source} ${opts}`).join('\n');

/** 화면처럼 이벤트를 듣고 조건에 맞는 것을 기다린다. */
async function watch(origin: string, ok: (event: any) => boolean): Promise<any> {
  const stop = AbortSignal.timeout(30_000), res = await fetch(`${origin}/api/events`, { headers: { 'x-aoz': '1' }, signal: stop });
  let text = '';
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    const parts = text.split('\n\n'); text = parts.pop()!;
    for (const p of parts) {
      const data = /^data: (.*)$/m.exec(p)?.[1], e = data && JSON.parse(data);
      if (e && ok(e)) return e;
    }
  }
  throw new Error('기다린 이벤트가 오지 않았습니다');
}

test('이 컴퓨터의 디스크를 실제로 재고, 같은 볼륨은 한 번만, 경로 없이 알린다', { timeout }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-disk-'))), here = realpathSync(import.meta.dirname);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const list = await new DiskMeter(() => [here, join(here, '..'), dir, homedir()], slow).get();
  assert.ok(list?.length);
  assert.equal(new Set(labels(list)).size, list.length);
  assert.equal(list[0].label, windows ? process.env.SystemDrive!.toUpperCase() : '시스템');
  for (const d of list) {
    assert.deepEqual(Object.keys(d), ['label', 'total', 'available', ...(d.free === undefined ? [] : ['free'])]);
    assert.ok(d.free === undefined || (process.platform === 'darwin' && d.label === '시스템' && d.free < d.available));
    assert.ok(d.total > 0 && d.available >= 0 && d.available <= d.total && !/[\\/]/.test(d.label), JSON.stringify(d));
  }
  // 이 저장소가 놓인 볼륨도 들어 있고 값이 운영체제와 맞는다.
  const fs = statfsSync(here), unit = (fs as any).frsize || fs.bsize, near = list.find((d) => d.total === fs.blocks * unit);
  assert.ok(near, '저장소가 놓인 볼륨');
  assert.ok(Math.abs((near.free ?? near.available) - fs.bavail * unit) < 2 ** 30 * 5);
  const volume = /^\/Volumes\/([^/]+)/.exec(here)?.[1];
  if (volume) assert.equal(near.label, volume);
});

test('macOS: 컨테이너가 같은 볼륨은 하나로 세고 네트워크, 읽기 전용, 가상 볼륨은 뺀다', () => {
  const mounts = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
/dev/disk8s1 on /Volumes/ssd4tb (apfs, local, nodev, nosuid, journaled, noowners)
/dev/disk9s1 on /Volumes/${'작업 디스크 (새것)'.normalize('NFD')} (apfs, local, nodev, nosuid, journaled)
/dev/disk10s2 on /Volumes/USB (exfat, local, nodev, nosuid, noowners)
/dev/disk11s1 on /Volumes/Installer (hfs, local, nodev, nosuid, read-only, noowners)
//me@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by me)
/dev/disk12s1 on /Volumes/unused (apfs, local, journaled)
`;
  const volumes = mainVolumes('darwin', { system: '/', home: '/Users/me', data: '/System/Volumes/Data/aoz', folders: ['/Volumes/ssd4tb/dev/a', '/volumes/SSD4TB/dev/b', '/Volumes/작업 디스크 (새것)/c',
    '/Volumes/USB', '/Volumes/Installer/x', '/Volumes/share/y', '/Volumes/unplugged/z', '/Volumes/ssd4tb-2/w'] }, mounts);
  assert.deepEqual(volumes.map((v) => v.label.normalize('NFC')), ['시스템', 'ssd4tb', '작업 디스크 (새것)', 'USB']);
  assert.deepEqual(volumes.slice(0, 2).map((v) => v.at), ['/', '/Volumes/ssd4tb']);
});

test('macOS: 시스템 디스크만 지울 수 있는 공간까지 세고, 믿을 수 없는 답이면 statfs 값을 쓴다', { timeout }, async (t) => {
  const mounts = async () => `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
/dev/disk8s1 on /Volumes/work (apfs, local, nodev, nosuid, journaled)
`;
  let now = 1_000_000;
  const make = (body: string, more: object = {}) => new DiskMeter(() => ['/Volumes/work/a'], { ...slow, platform: 'darwin', system: '/', home: () => '/System/Volumes/Data/me', data: () => '/', mounts, now: () => now,
    script: fake('at.forEach((_, i) => say(i, null));'), important: [process.execPath, '-e', body], ...more });
  const work = { label: 'work', total: 100, available: 40 }, plain = [{ label: '시스템', total: 100, available: 40 }, work], finder = [{ label: '시스템', total: 100, available: 70, free: 40 }, work];
  assert.deepEqual(await make('console.log(70)').get(), finder);
  // 샌드박스의 0, 바로 쓸 수 있는 공간보다 작은 값, 전체보다 큰 값, 숫자가 아닌 답, 값을 쓰고 실패한 것
  for (const body of ['console.log(0)', 'console.log(39)', 'console.log(40)', 'console.log(101)', 'console.log(-70)', 'console.log("")', 'console.log("null")', 'console.log("70 GB")', 'console.log(70); process.exitCode = 1']) assert.deepEqual(await make(body).get(), plain, body);
  assert.deepEqual(await make('', { important: ['/no/such/aoz-osascript'] }).get(), plain);
  // macOS가 아니면 부르지 않는다.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-disk-'))), mark = join(dir, 'asked');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ask = `require('node:fs').appendFileSync(${JSON.stringify(mark)}, 'x'); console.log(70)`;
  assert.deepEqual(await make(ask, { platform: 'linux', mounts: async () => linux(['8:1', '/', 'ext4', '/dev/a'], ['8:2', '/Volumes/work', 'ext4', '/dev/b']) }).get(), plain);
  assert.ok(!existsSync(mark));
  // 답하지 않으면 시간 제한 뒤에 대체하고, 다음에 다시 물어 회복한다.
  const from = Date.now(), slowly = make(`const fs = require('node:fs'); if (fs.existsSync(${JSON.stringify(mark)})) console.log(70); else { fs.writeFileSync(${JSON.stringify(mark)}, ''); setInterval(() => {}, 1000); }`, { timeout: 1_500 });
  assert.deepEqual(await slowly.get(), plain);
  assert.ok(Date.now() - from < 6_000, `${Date.now() - from}ms`);
  now += 50_000;
  await eventually(async () => { now += 50_000; return (await slowly.get())?.[0].free === 40; }, '회복');
});

test('Linux: bind 마운트와 하위 볼륨은 하나로 세고, 이름에 사용자 이름이나 폴더 이름을 쓰지 않는다', () => {
  const mounts = linux(['0:25', '/', 'btrfs', '/dev/nvme0n1p2'], ['0:25', '/home', 'btrfs', '/dev/nvme0n1p2'], ['0:5', '/proc', 'proc', 'proc'], ['0:30', '/run/user/1000', 'tmpfs', 'tmpfs'],
    ['8:1', '/mnt/data', 'ext4', '/dev/sda1'], ['8:1', '/srv/bind', 'ext4', '/dev/sda1'], ['8:17', '/media/alice/My\\040USB', 'exfat', '/dev/sdb1'], ['8:33', '/home/alice/secret', 'xfs', '/dev/sdc1'],
    ['0:50', '/mnt/nas', 'nfs4', 'nas:/x'], ['0:51', '/home/alice/remote', 'fuse.sshfs', 'host:'], ['7:0', '/snap/x/1', 'squashfs', '/dev/loop0', 'ro'], ['8:49', '/mnt/ro', 'ext4', '/dev/sdd1', 'ro']);
  const folders = ['/srv/bind/p', '/mnt/data/q', '/media/alice/My USB/r', '/home/alice/secret/s', '/mnt/nas/t', '/home/alice/remote/u', '/mnt/ro/v', '/run/user/1000/w', '/snap/x/1/y'];
  const volumes = mainVolumes('linux', { system: '/', home: '/home/alice', data: '/home/alice/.agent-office-zeta', folders }, mounts);
  assert.deepEqual(volumes.map((v) => v.label), ['시스템', '디스크', 'My USB', '디스크']);
  assert.ok(!/alice|secret|bind/.test(JSON.stringify(volumes.map((v) => v.label))));
  // 홈이 다른 디스크에 있고, 루트는 읽기 전용 이미지인 배포판
  const split = linux(['0:40', '/', 'overlay', 'composefs', 'ro'], ['259:3', '/home/alice', 'ext4', '/dev/nvme1n1p1'], ['259:4', '/data', 'xfs', '/dev/nvme2n1p1']);
  assert.deepEqual(mainVolumes('linux', { system: '/', home: '/home/alice', data: '/data/aoz', folders: [] }, split).map((v) => v.label), ['홈', 'data']);
});

test('Windows: 드라이브 글자로 나누고 네트워크 드라이브와 SUBST 중복을 뺀다', { timeout }, async () => {
  const folders = ['C:\\work', 'e:\\repo', 'E:\\other', '\\\\?\\F:\\long', '\\\\nas\\share\\x', 'S:\\alias', 'D:\\gone', 'X:\\cut'];
  assert.deepEqual(mainVolumes('win32', { system: 'C:', home: 'C:\\Users\\me', data: 'C:\\Users\\me\\.aoz', folders }).map((v) => v.at), ['C:\\', 'E:\\', 'F:\\', 'S:\\', 'D:\\', 'X:\\']);
  // S:는 E:의 폴더, D:는 조회 실패, X:는 잘린 답
  const script = fake(`say(0, 'C:\\\\', 500, 0); say(1, 'E:\\\\', 2000, 900); say(2, 'F:\\\\'); say(3, 'E:\\\\alias', 2000, 900); process.stdout.write('{"i":5,"to');`);
  const meter = new DiskMeter(() => folders, { ...slow, platform: 'win32', system: 'C:', home: () => 'C:\\Users\\me', data: () => 'C:\\Users\\me\\.aoz', mounts: async () => '', script });
  assert.deepEqual(await meter.get(), [{ label: 'C:', total: 500, available: 0 }, { label: 'E:', total: 2000, available: 900 }, { label: 'F:', total: 100, available: 40 }]);
});

test('사라진 경로는 그 디스크만 빠지고, 실제 조회로 나머지를 잰다', { timeout, skip: windows }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-disk-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mounts = async () => linux(['8:1', '/', 'ext4', '/dev/a'], ['8:2', '/mnt/aoz-no-such-disk', 'ext4', '/dev/b'], ['8:3', dir, 'ext4', '/dev/c']);
  const list = await new DiskMeter(() => ['/mnt/aoz-no-such-disk/x', join(dir, 'y')], { ...slow, platform: 'linux', home: () => '/', data: () => '/', mounts }).get();
  assert.deepEqual(labels(list), ['시스템', '디스크']);
  // 모두 실패하거나 목록을 읽지 못하면 0이 아니라 값이 없다.
  const only = { ...slow, platform: 'linux', system: '/mnt/aoz-no-such-disk', home: () => '/mnt/aoz-no-such-disk', data: () => '/mnt/aoz-no-such-disk' };
  assert.equal(await new DiskMeter(() => [], { ...only, mounts }).get(), undefined);
  assert.equal(await new DiskMeter(() => [], { ...only, mounts: async () => { throw new Error('없음'); } }).get(), undefined);
});

test('동시 요청은 한 번만 재고 45초 동안 다시 쓰며, 폴더가 바뀌면 바로 다시 잰다', { timeout }, async () => {
  let now = 1_000_000, count = 0, folders = ['/mnt/a/x'];
  const mounts = async () => { count++; return linux(['8:1', '/', 'ext4', '/dev/a'], ['8:2', '/mnt/a', 'ext4', '/dev/b'], ['8:3', '/mnt/b', 'ext4', '/dev/c']); };
  const meter = new DiskMeter(() => folders, { ...slow, platform: 'linux', system: '/', home: () => '/', data: () => '/', mounts, now: () => now, script: fake('at.forEach((_, i) => say(i, null));') });
  const all = await Promise.all([meter.get(), meter.get(), meter.get()]);
  for (const list of all) assert.deepEqual(labels(list), ['시스템', 'a']);
  now += 44_000; await meter.get();
  assert.equal(count, 1);
  now += 2_000;
  assert.deepEqual(labels(await meter.get()), ['시스템', 'a']);
  await eventually(() => count === 2, '다시 재기');
  folders = [...folders, '/mnt/b/y'];
  await eventually(async () => labels(await meter.get())?.join() === '시스템,a,b', '새 폴더의 디스크');
  assert.equal(count, 3);
});

test('멈춘 디스크는 혼자만 빠지고 CPU와 메모리를 붙잡지 않는다', { timeout }, async () => {
  const base = { platform: 'linux', system: '/', home: () => '/', data: () => '/', mounts: async () => linux(['8:1', '/', 'ext4', '/dev/a'], ['8:2', '/mnt/hung', 'ext4', '/dev/b'], ['8:3', '/mnt/ok', 'ext4', '/dev/c']) };
  const folders = () => ['/mnt/hung/x', '/mnt/ok/y'], script = fake(`process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); at.forEach((p, i) => { if (p !== '/mnt/hung') say(i, null); });`);
  let now = 1_000_000;
  const disks = new DiskMeter(folders, { ...base, script, now: () => now }), meter = new LoadMeter(disks), from = Date.now(), first = await meter.get();
  assert.ok(Date.now() - from < 2_400, `${Date.now() - from}ms`);
  assert.ok(first.total > 0 && first.used > 0 && !('disks' in first), JSON.stringify(first));
  const seen = await eventually(async () => (await meter.get()).disks, '멈추지 않은 디스크');
  assert.deepEqual(labels(seen), ['시스템', 'ok']);
  // 다시 잴 때가 되어도 지난 값으로 바로 답하고, 오래된 값은 쓰지 않는다.
  now += 50_000;
  assert.deepEqual(labels(await disks.get()), ['시스템', 'ok']);
  now += 10 * 60_000;
  assert.equal(await disks.get(), undefined);
  // 마운트 목록조차 답하지 않아도 마찬가지다.
  const dead = await new LoadMeter(new DiskMeter(folders, { ...base, mounts: () => new Promise(() => {}) })).get();
  assert.ok(dead.total > 0 && !('disks' in dead));
});

test('다른 기기가 보낸 디스크 값은 확인하고, 이상하면 CPU와 메모리만 남긴다', () => {
  const old = { cpu: 5, used: 1, total: 2 }, disk = { label: 'C:', total: 10, available: 4 };
  assert.deepEqual(publicLoad(old), old);
  assert.equal(publicLoad(null), null);
  for (const disks of ['x', {}, [], [null], [{ label: 'C:', total: 0, available: 0 }], [{ label: 'C:', total: 10, available: null }], [{ total: 10, available: 1 }]]) assert.deepEqual(publicLoad({ ...old, disks } as any), old);
  assert.deepEqual(cleanDisks([{ ...disk, path: '/home/me' }, disk, { ...disk, label: '/Users/me', available: 99 }]), [disk, { ...disk, label: 'C: 2' }, { label: 'Users me', total: 10, available: 10 }]);
  // free는 남은 공간보다 작을 때만 뜻이 있다.
  assert.deepEqual(cleanDisks([{ ...disk, free: 0 }]), [{ ...disk, free: 0 }]);
  for (const free of [4, 9, -1, null, '1', NaN]) assert.deepEqual(cleanDisks([{ ...disk, free }]), [disk]);
  assert.ok(cleanDisks([{ ...disk, label: '가'.repeat(200) }])![0].label.length <= 25);
});

test('허브는 화면과 CLI에 디스크를 알리고, 옛 기기와 응답 없는 기기도 전처럼 다룬다', { timeout }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub'), device = await f.daemon('device');
  await hub.api('POST', '/setup', { done: true });
  const local = (await hub.api('GET', '/state')).devices[0].id as string, remote = (await device.api('GET', '/state')).devices[0].id as string;
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  const path = join(f.home, 'private-folder'); mkdirSync(path);
  await hub.api('POST', `/devices/${local}/call`, { method: 'folders.add', params: { path, access: 'read' } });
  // load.get에 정해 준 대로 답하는 기기
  const asked: string[] = [];
  const cpuOnly = { cpu: 7, used: 1, total: 2 }, pair = (id: string, answer: object | null) => pretend(t, hub, id, {}, (m) => { asked.push(m.method); return answer; });
  await pair('dev-old', { value: cpuOnly });
  await pair('dev-older', { error: '모르는 요청: load.get', status: 400 });
  await pair('dev-silent', null);
  await pair('dev-odd', { value: { ...cpuOnly, disks: [{ label: 'E:', total: 10, available: 3, path: 'E:\\me' }, { label: 'bad', total: 0, available: 0 }] } });
  await eventually(async () => (await hub.api('GET', '/state')).devices.filter((d: any) => d.online).length === 6, '기기 연결');
  assert.deepEqual(asked, [], '보는 화면이 없으면 재지 않는다');

  const { loads } = await watch(hub.origin, (e) => e.type === 'load' && e.loads[local]?.disks && e.loads[remote]?.disks && 'dev-odd' in e.loads);
  for (const id of [local, remote]) {
    assert.equal(loads[id].disks[0].label, windows ? process.env.SystemDrive!.toUpperCase() : '시스템');
    assert.ok(loads[id].cpu >= 0 && loads[id].total > 0);
    assert.ok(!/private-folder|aoz-e2e|[\\/]/.test(JSON.stringify(loads[id])), JSON.stringify(loads[id]));
  }
  assert.deepEqual([loads['dev-old'], loads['dev-older'], loads['dev-silent']], [cpuOnly, null, null]);
  assert.deepEqual(loads['dev-odd'], { ...cpuOnly, disks: [{ label: 'E:', total: 10, available: 3 }] });

  const from = Date.now(), rows = await (await fetch(`${hub.origin}/api/control`, { method: 'POST', headers: { 'x-aoz': '1', 'content-type': 'application/json' }, body: JSON.stringify({ op: 'device load', params: {} }) })).json() as any[];
  assert.ok(Date.now() - from < 4_900);
  assert.equal(rows.length, 6);
  assert.equal(rows.filter((r) => r.disks?.length).length, 3);
  assert.deepEqual(rows.find((r) => r.name === 'dev-silent'), { name: 'dev-silent', cpu: null });
});

test('기기마다 지금 도는 작업만 프로젝트를 가리지 않고 허브의 기록으로 센다', { timeout }, async (t) => {
  // 이미지 요청을 받고 답하지 않는 공급자
  let drawing = false;
  const model = createServer((req, res) => { if (req.url === '/chat/completions') drawing = true; else res.end(JSON.stringify({ data: [{ id: 'fixture/image', architecture: { input_modalities: ['text'], output_modalities: ['image'] } }] })); });
  t.after(() => { model.close(); model.closeAllConnections(); });
  await new Promise<void>((ok) => model.listen(0, '127.0.0.1', ok));
  const f = fixture(t), hub = await f.daemon('hub', { url: `http://127.0.0.1:${(model.address() as { port: number }).port}`, key: 'fixture' }), device = await f.daemon('device');
  await hub.api('POST', '/setup', { done: true });
  const local = (await hub.api('GET', '/state')).devices[0].id as string, remote = (await device.api('GET', '/state')).devices[0].id as string;
  await device.api('POST', '/link', { url: hub.origin, code: (await hub.api('POST', '/pair-code')).code });
  // 제 마음대로 센 값을 보내는 기기
  await pretend(t, hub, 'dev-liar', { runningTasks: 99, queuedTasks: 99 }, () => null);
  await eventually(async () => (await hub.api('GET', '/state')).devices.filter((d: any) => d.online).length === 3, '기기 연결');
  const counts = async () => { const { devices } = await hub.api('GET', '/state'); return [local, remote, 'dev-liar'].map((id) => devices.find((d: any) => d.id === id).runningTasks); };
  const queued = async () => { const { devices } = await hub.api('GET', '/state'); return [local, remote, 'dev-liar'].map((id) => devices.find((d: any) => d.id === id).queuedTasks); };
  assert.deepEqual(await queued(), [0, 0, 0]);
  assert.deepEqual(await counts(), [0, 0, 0]);

  const add = async (device_id: string, name: string, git = false) => {
    const path = join(f.home, name); mkdirSync(path);
    if (git) { f.git(path, 'init', '--quiet', '--initial-branch=main', '--template='); writeFileSync(join(path, 'left.txt'), 'before left\n'); writeFileSync(join(path, '.gitignore'), 'node_modules/\n'); f.git(path, 'add', '.'); f.git(path, 'commit', '-qm', 'Fixture base'); }
    return { device_id, label: name, folder_id: (await hub.api('POST', `/devices/${device_id}/call`, { method: 'folders.add', params: { path, access: 'work' } })).id as string };
  };
  const create = async (name: string, ...folders: object[]) => (await hub.api('POST', '/projects', { name, backend: 'claude', device_id: local, folders })).id as string;
  const one = await create('하나', await add(local, 'near'), await add(remote, 'far')), two = await create('둘', await add(local, 'other', true), await add(local, 'repo', true));
  await hub.api('PUT', `/projects/${two}/worktree`, { enabled: true, max: 2 });
  const start = async (project: string, folder: string, job: string, more: object = {}) => (await hub.api('POST', `/projects/${project}/tasks`, { folder, title: job, instructions: `Fixture job: ${job}`, ...more })).id as number;
  const task = async (id: number) => (await hub.api('GET', `/tasks/${id}`)).task, started = (job: string) => eventually(() => existsSync(join(f.gates, `${job}.started`)), job);

  // 총괄 대화와 이미지는 작업이 아니다.
  await hub.api('POST', `/projects/${one}/messages`, { text: '브라우저 첫 메시지' });
  await hub.api('POST', `/character-previews/${randomUUID()}/drafts`, { device_id: local, backend: 'openrouter', model: 'fixture/image', prompt: '그림' });
  await started('lead'); await eventually(() => drawing, '이미지 요청');
  assert.equal((await hub.api('GET', '/state')).projects.find((p: any) => p.id === one).busy, true);
  assert.deepEqual(await counts(), [0, 0, 0]);
  f.release('chat');

  // 서로 다른 프로젝트의 작업을 더하고, 같은 폴더를 기다리는 작업과 보류한 작업은 세지 않는다.
  const a = await start(one, 'near', 'hold'), b = await start(two, 'other', 'hold'), far = await start(one, 'far', 'worker-stop'), tree = await start(two, 'repo', 'edit-left', { worktree: true, paths: ['left.txt'] });
  await eventually(async () => (await counts()).join() === '3,1,0', '도는 작업');
  const waiting = await start(one, 'near', 'after'), held = await start(one, 'near', 'after-held');
  await hub.api('POST', `/tasks/${held}/hold`, { reason: '보류' });
  assert.deepEqual([(await task(waiting)).status, (await task(held)).status], ['queued', 'queued']);
  assert.deepEqual(await counts(), [3, 1, 0]);
  assert.deepEqual(await queued(), [2, 0, 0], '보류한 작업도 대기로 센다');

  // 끝난 작업과 통합 대기는 빠지고, 화면이 다시 읽을 때를 작업 이벤트로 안다.
  await started('edit-left');
  const told = watch(hub.origin, (e) => e.type === 'task' && e.id === tree);
  await new Promise((r) => setTimeout(r, 300));
  f.release('edit-left'); await told;
  await eventually(async () => (await task(tree)).goal?.outcome === 'integration', '통합 대기');
  assert.deepEqual(await counts(), [2, 1, 0]);
  f.release('worker-stop');
  await eventually(async () => (await task(far)).status === 'stopped', '중단');
  assert.deepEqual(await counts(), [2, 0, 0]);
  await hub.api('PUT', '/task-queue', { paused: true });
  f.release('hold');
  await eventually(async () => (await task(a)).status === 'done' && (await task(b)).status === 'done', '완료');
  assert.deepEqual(await counts(), [0, 0, 0]);

  // 다른 필드는 그대로다.
  const { devices } = await hub.api('GET', '/state'), self = devices.find((d: any) => d.id === local);
  assert.ok(self.self && self.online && self.folders.length === 3 && self.backends.length && self.version);
  assert.equal(devices.find((d: any) => d.id === 'dev-liar').platform, 'linux');
});
