import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { verifyDeviceScreen } from './update-browser.ts';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanup, home } from './helpers.ts';
import { compare, DATA_EPOCH, manifest, MAX_BUNDLE, PACKAGE, pinnedKey, sha, stable, unpack, verifyTree } from '../src/update/release.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ENTRY = join(ROOT, 'bin/aoz.mjs');
const keys = generateKeyPairSync('ed25519');
const pem = keys.publicKey.export({ type: 'spki', format: 'pem' });
const delay = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const signManifest = (version: string, bundle: Buffer, patch: Record<string, unknown> = {}): Buffer => {
  const issuedAt = Date.now();
  return Buffer.from(JSON.stringify({ package: PACKAGE, channel: 'stable', format: 1, dataEpoch: DATA_EPOCH, version, issuedAt,
    expiresAt: issuedAt + 60_000, bytes: bundle.length, sha256: sha(bundle), ...patch }));
};

test('안정 SemVer와 서명·유효 기간·채널·파일 경로를 검증한다', { skip: process.platform === 'win32' }, () => {
  assert.equal(compare('0.10.0', '0.9.999'), 1);
  assert.equal(compare('99999999999999999999.10.0', '99999999999999999999.9.0'), 1);
  for (const v of ['00.1.1', '1.2.3-beta', '1.2.3+build', '1.2', 'v1.2.3', '1.2.3\n', 1]) assert.equal(stable(v), false);
  const key = pinnedKey(Buffer.from(pem));
  assert.throws(() => pinnedKey(Buffer.from(keys.privateKey.export({ type: 'pkcs8', format: 'pem' }))), /공개키/);
  const bundle = Buffer.from('[]'), m = signManifest('9.1.0', bundle), sig = sign(null, m, keys.privateKey);
  assert.equal(manifest(m, sig, key).version, '9.1.0');
  assert.throws(() => manifest(m, sig, generateKeyPairSync('ed25519').publicKey), /서명/);
  for (const patch of [{ expiresAt: Date.now() - 10 }, { channel: 'preview' }, { dataEpoch: DATA_EPOCH + 1 }, { bytes: MAX_BUNDLE + 1 }, { version: '9.1.0-rc.1' }]) {
    const bad = signManifest('9.1.0', bundle, patch);
    assert.throws(() => manifest(bad, sign(null, bad, keys.privateKey), key), /채널/);
  }
  const dir = join(home, 'unpack'); mkdirSync(dir);
  for (const path of ['web/../../escape', 'src/.git/hooks/post-checkout', 'node_modules/foo.node', '/tmp/escape', 'web/a\\b', 'web/x/y/../z']) {
    const evil = Buffer.from(JSON.stringify([[path, 'QQ==']]));
    const i = signManifest('9.1.0', evil);
    writeFileSync(join(dir, 'bundle.json'), evil);
    assert.throws(() => unpack(dir, join(dir, 'dst'), manifest(i, sign(null, i, keys.privateKey), key)), /지원하지 않는/);
  }
  const release = Buffer.from(JSON.stringify([['package.json', Buffer.from(JSON.stringify({ name: PACKAGE, version: '9.1.0' })).toString('base64')],
    ['bin/aoz.mjs', 'QQ=='], ['src/main.ts', 'QQ=='], ['web/index.html', 'QQ==']]));
  const clean = signManifest('9.1.0', release), m2 = manifest(clean, sign(null, clean, keys.privateKey), key);
  writeFileSync(join(dir, 'bundle.json'), release);
  const tree = join(dir, 'tree'), paths = unpack(dir, tree, m2);
  verifyTree(tree, paths, m2);
  writeFileSync(join(tree, 'src/main.ts'), 'B');
  assert.throws(() => verifyTree(tree, paths, m2), /검증한 묶음/);
});

const env = { HOME: home, AOZ_HOME: join(home, 'unused'), PATH: `${join(home, 'fixture-bin')}:/usr/bin:/bin`, TMPDIR: home };
const children = new Set<ChildProcess>();
function child(args: string[]): ChildProcess {
  const proc = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(proc);
  proc.once('exit', () => children.delete(proc));
  proc.stdout!.on('data', () => {}); // never let a test daemon block on a full log pipe
  proc.stderr!.on('data', () => {});
  return proc;
}
function exited(p: ChildProcess): Promise<number | null> {
  return p.exitCode !== null || p.signalCode !== null ? Promise.resolve(p.exitCode) : new Promise((ok) => p.once('exit', (code) => ok(code)));
}
cleanup.push(async () => { for (const p of children) p.kill(); await Promise.all([...children].map(exited)); });
const port = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  await new Promise<void>((ok, no) => server.close((e) => e ? no(e) : ok()));
  return addr.port;
};
const client = (p: number) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> => {
  const r = await fetch(`http://127.0.0.1:${p}/api${path}`, { method, headers: { 'x-aoz': '1', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  const v = await r.json() as any;
  if (!r.ok) throw new Error(`${r.status} ${v.error}`);
  return v;
};
async function eventually<T>(f: () => T | Promise<T>, name: string, time = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + time;
  let last: unknown;
  do {
    try { const v = await f(); if (v) return v; } catch (e) { last = e; }
    await delay(80);
  } while (Date.now() < end);
  throw new Error(`시간 초과: ${name} ${last ?? ''}`);
}
async function code(p: ChildProcess, action: string): Promise<string> {
  return new Promise((ok, no) => {
    let text = '';
    const finish = (): void => { clearTimeout(timer); p.stderr!.off('data', read); };
    const read = (b: Buffer): void => {
      text += b;
      const c = /: ([\w-]{22})\n/.exec(text)?.[1];
      if (c) { finish(); ok(c); }
    };
    const timer = setTimeout(() => { finish(); no(new Error(`승인 코드가 없습니다: ${text}`)); }, 4000);
    p.stderr!.on('data', read);
    p.stdin!.write(`update-code ${action}\n`);
  });
}

// Use the production packer on a temporary, self-contained export, then make fixture releases over the same file list.
function fixtures(): Map<string, string> {
  const exp = join(home, 'export'), out = join(home, 'packed'), priv = join(home, 'pack.key');
  mkdirSync(exp);
  for (const d of ['bin', 'src', 'web']) cpSync(join(ROOT, d), join(exp, d), { recursive: true });
  const pj = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')), lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  pj.version = lock.version = lock.packages[''].version = '9.1.0';
  writeFileSync(join(exp, 'package.json'), JSON.stringify(pj));
  writeFileSync(join(exp, 'package-lock.json'), JSON.stringify(lock));
  const util = join(exp, 'src/util.ts');
  writeFileSync(util, readFileSync(util, 'utf8').replace(/export const VERSION = '[^']+';/, "export const VERSION = '9.1.0';"));
  for (const [name, dep] of Object.entries<any>(lock.packages)) if (name && !dep.dev) cpSync(join(ROOT, name), join(exp, name), { recursive: true });
  writeFileSync(priv, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const packed = spawnSync(process.execPath, [join(ROOT, 'scripts/update-release.ts'), exp, 'v9.1.0', priv, out], { env, encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  return new Map(JSON.parse(readFileSync(join(out, 'bundle.json'), 'utf8')));
}
function publish(root: string, base: Map<string, string>, version: string, type?: 'corrupt' | 'crash' | 'hang'): void {
  const loc = join(root, 'inbox'), files = new Map(base);
  const get = (path: string): string => Buffer.from(files.get(path)!, 'base64').toString();
  const put = (path: string, text: string): void => { files.set(path, Buffer.from(text).toString('base64')); };
  put('src/util.ts', get('src/util.ts').replace('9.1.0', version));
  put('package.json', JSON.stringify({ ...JSON.parse(get('package.json')), version }));
  if (type === 'crash') put('bin/aoz.mjs', 'process.exit(37);\n');
  if (type === 'hang') put('bin/aoz.mjs', 'await new Promise(r => setTimeout(r, 7000));\n' + get('bin/aoz.mjs').replace(/^#![^\n]*\n/, ''));
  const bundle = Buffer.from(JSON.stringify([...files])), m = signManifest(version, bundle), sig = sign(null, m, keys.privateKey);
  for (const [name, buf] of [['bundle.json', type === 'corrupt' ? Buffer.alloc(bundle.length) : bundle], ['manifest.sig', sig], ['manifest.json', m]] as const) {
    writeFileSync(join(loc, `${name}.new`), buf); renameSync(join(loc, `${name}.new`), join(loc, name));
  }
}

test('격리된 서명 릴리스: 예약·실행 중 보호, 승인, 건강 확인, 복구와 재연결', { skip: !['linux', 'darwin'].includes(process.platform) || process.getuid?.() === 0, timeout: 100_000 }, async () => {
  const [a, b] = [await port(), await port()], api = client(a), worker = client(b);
  const root = join(home, 'managed'), pub = join(home, 'release.pub');
  const bin = join(home, 'fixture-bin'), released = join(home, 'finish-chat'), releasedTask = join(home, 'finish-task');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, 'fake.cjs')}' "$@"\n`, { mode: 0o700 });
  writeFileSync(join(bin, 'fake.cjs'), `const { existsSync } = require('node:fs');\nif(process.argv.includes('--version')){console.log('9.9.9');process.exit()}\nlet input='';process.stdin.setEncoding('utf8').on('data',x=>input+=x).on('end',()=>{const a=process.argv;const emit=x=>console.log(JSON.stringify(x));emit({type:'system',subtype:'init',session_id:a[a.indexOf('--session-id')+1],model:'claude-haiku-5-5'});const done=input.includes('원격장시간작업')?${JSON.stringify(releasedTask)}:${JSON.stringify(released)};const t=setInterval(()=>{if(!existsSync(done))return;clearInterval(t);emit({type:'result',subtype:'success',result:'완료',usage:{input_tokens:2,output_tokens:2}})},40)});`);
  writeFileSync(pub, pem);
  const provision = spawnSync(process.execPath, [ENTRY, 'update', 'init', root, pub], { env, encoding: 'utf8' });
  assert.equal(provision.status, 0, provision.stderr);
  const base = fixtures();
  publish(root, base, '9.1.0');
  const file = pathToFileURL(join(ROOT, 'src/update/supervisor.ts')).href;
  // Pipe a fake operator terminal into the supervisor's dependency; the shipped CLI admits a real TTY only.
  const supervisor = (bootstrap: boolean, dir = root, p = a) => child(['--input-type=module', '-e', `import {supervise} from ${JSON.stringify(file)}; await supervise(${JSON.stringify(dir)}, ${p}, ${bootstrap}, process.stdin);`]);
  let sup = supervisor(true);
  const first = await eventually(() => api('GET', '/state'), '관리형 데몬');
  assert.equal(first.version, '9.1.0');
  assert.equal(first.devices[0].update.policy, 'manual');
  assert.equal(await exited(supervisor(false)), 1, '다른 관리 프로세스는 잠금으로 거절한다');
  assert.equal((await api('POST', '/update', { action: 'check' })).phase, 'current');
  const mf = join(root, 'inbox/manifest.json');
  renameSync(mf, mf + '.hold');
  assert.equal((await api('POST', '/update', { action: 'check' })).phase, 'no-release');
  renameSync(mf + '.hold', mf);
  await api('POST', '/setup', { done: true });
  const spoke = child([ENTRY, 'serve', '--port', String(b)]);
  await eventually(() => worker('GET', '/state'), '기기 데몬');
  assert.equal((await worker('GET', '/update')).phase, 'unsupported');
  await assert.rejects(worker('POST', '/update', { action: 'check' }), /409/);
  const pairing = await api('POST', '/pair-code');
  await worker('POST', '/link', { url: `http://127.0.0.1:${a}`, code: pairing.code });
  const remote = await eventually(async () => (await api('GET', '/state')).devices.find((d: any) => !d.self && d.online), '페어링');
  const remoteHealth = async () => (await api('GET', '/state')).devices.some((d: any) => d.id === remote.id && d.online);
  await assert.rejects(api('POST', `/devices/${remote.id}/update-check`, {}), /409/);

  publish(root, base, '9.2.0');
  const { latest } = await api('POST', '/update', { action: 'check' });
  assert.equal(latest.version, '9.2.0');
  if (process.env.AOZ_TEST_CHROME) await verifyDeviceScreen(process.env.AOZ_TEST_CHROME, home, a);
  assert.equal((await api('GET', '/state')).pid, first.pid, '확인만 해서는 설치하지 않는다');
  const apply = (c: string) => ({ action: 'apply', ...latest, code: c });
  const wrong = 'a'.repeat(22), approval = await code(sup, 'apply');
  await assert.rejects(api('POST', '/update', apply(approval), { 'x-aoz': '' }), /403/);
  await assert.rejects(api('POST', '/update', apply(approval), { origin: 'https://unrelated.example' }), /403/);
  await assert.rejects(api('POST', '/update', apply(approval), { 'x-aoz-run': 'run_example' }), /403/);
  await assert.rejects(api('POST', '/update', apply(wrong)), /403/);
  await assert.rejects(api('POST', '/update', { ...apply(approval), url: 'https://unrelated.example' }), /400/);
  await assert.rejects(api('POST', '/control', { op: 'update apply', params: apply(approval) }), /400|404/);
  const denied = spawnSync(process.execPath, [ENTRY, 'update', 'apply', '--port', String(a)], { env: { ...env, AOZ_RUN: 'run_test' }, encoding: 'utf8' });
  assert.equal(denied.status, 1); assert.match(denied.stderr, /작업 세션/);

  const p = await api('POST', '/projects', { name: '업데이트 동안 대화 보호', backend: 'claude', device_id: first.devices[0].id });
  await api('POST', `/projects/${p.id}/messages`, { text: '응답을 기다리는 중' });
  await eventually(async () => (await api('GET', `/projects/${p.id}`)).status.running, '활성 대화');
  const submitted = spawnSync(process.execPath, [ENTRY, 'update', 'apply', '--port', String(a)], { env, input: `${approval}\n`, encoding: 'utf8' });
  assert.equal(submitted.status, 0, submitted.stderr);
  assert.equal(JSON.parse(submitted.stdout).phase, 'waiting');
  await assert.rejects(api('POST', '/update', apply(approval)), /403/);
  await eventually(async () => /진행 중인 대화/.test((await api('GET', '/update')).detail), '유휴 대기 상태');
  assert.equal((await api('GET', '/state')).pid, first.pid);
  const workDir = join(home, 'work'); mkdirSync(workDir);
  const remoteFolder = await api('POST', `/devices/${remote.id}/call`, { method: 'folders.add', params: { path: workDir } });
  const work = await api('POST', '/projects', { name: '원격 작업 보호', backend: 'claude' });
  await api('PUT', `/projects/${work.id}/folders`, { folders: [{ device_id: remote.id, folder_id: remoteFolder.id, label: 'remote-work' }] });
  const task = await api('POST', `/projects/${work.id}/tasks`, { folder: 'remote-work', title: '원격 작업', instructions: '원격장시간작업' });
  writeFileSync(released, 'continue');
  await eventually(async () => !(await api('GET', `/projects/${p.id}`)).status.running, '로컬 대화만 완료');
  await delay(5300); // another scheduled retry cannot restart the hub while its remote worker is running
  assert.equal((await api('GET', `/tasks/${task.id}`)).task.status, 'running');
  assert.equal((await api('GET', '/state')).pid, first.pid);
  writeFileSync(releasedTask, 'continue');
  const second = await eventually(async () => { const s = await api('GET', '/state'); return s.version === '9.2.0' && s; }, '재시작과 버전 확인');
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.devices[0].id, first.devices[0].id);
  assert.equal(second.setup, true);
  assert.equal((await api('GET', `/projects/${p.id}`)).messages.at(-1).body, '완료');
  await eventually(remoteHealth, '토큰으로 기존 허브에 재연결');

  publish(root, base, '9.1.0');
  assert.match((await api('POST', '/update', { action: 'check' })).detail, /낮거나/);
  publish(root, base, '9.3.0', 'corrupt');
  let check = await api('POST', '/update', { action: 'check' });
  await api('POST', '/update', { action: 'apply', ...check.latest, code: await code(sup, 'apply') });
  await eventually(async () => /해시 또는 크기/.test((await api('GET', '/update')).detail), '바이트 위조의 설치 거부');
  assert.equal((await api('GET', '/state')).pid, second.pid, '손상된 묶음은 구버전 종료 전에 거절한다');
  publish(root, base, '9.4.0', 'crash');
  check = await api('POST', '/update', { action: 'check' });
  await api('POST', '/update', { action: 'apply', ...check.latest, code: await code(sup, 'apply') });
  const restored = await eventually(async () => { const s = await api('GET', '/state'); return s.pid !== second.pid && s.devices[0].update.phase === 'rolled-back' && s; }, '실패 후 직전 릴리스 자동 복구');
  assert.equal(restored.version, '9.2.0');
  await eventually(remoteHealth, '실패 후 재연결');

  publish(root, base, '9.5.0', 'hang');
  check = await api('POST', '/update', { action: 'check' });
  await api('POST', '/update', { action: 'apply', ...check.latest, code: await code(sup, 'apply') });
  const state = () => JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'));
  await eventually(() => state().attempt?.version === '9.5.0', '시도 기록');
  sup.kill('SIGKILL'); await exited(sup);
  sup = supervisor(false);
  await eventually(async () => { const s = await api('GET', '/state'); return s.pid !== restored.pid && s.version === '9.2.0'; }, '관리 프로그램 중단 후 복구');
  assert.equal(state().active.version, '9.2.0'); assert.equal(state().attempt, null);
  await eventually(remoteHealth, '복구 후 연결');

  // Opt-in is itself protected; an approved interval can then apply a signed version without a second approval.
  publish(root, base, '9.6.0');
  await assert.rejects(api('POST', '/update', { action: 'policy', policy: 'idle', code: wrong }), /403/);
  assert.equal((await api('GET', '/update')).policy, 'manual');
  const policy = await api('POST', '/update', { action: 'policy', policy: 'idle', code: await code(sup, 'policy') });
  assert.equal(policy.policy, 'idle');
  await eventually(async () => (await api('GET', '/state')).version === '9.6.0', 'opt-in 유휴 자동 업데이트');
  assert.equal((await api('GET', '/update')).policy, 'idle');
  assert.equal((await api('POST', '/update', { action: 'check' })).phase, 'current');
  await eventually(remoteHealth, '자동 업데이트 후 연결');
  spoke.kill(); await exited(spoke);

  const linkedRoot = join(home, 'linked-managed'), c = await port(), linked = client(c);
  const init = spawnSync(process.execPath, [ENTRY, 'update', 'init', linkedRoot, pub], { env, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  publish(linkedRoot, base, '9.1.0');
  const linkedSup = supervisor(true, linkedRoot, c);
  const linkedBefore = await eventually(() => linked('GET', '/state'), '두 번째 관리형 데몬');
  const pairLinked = await api('POST', '/pair-code');
  await linked('POST', '/link', { url: `http://127.0.0.1:${a}`, code: pairLinked.code });
  const did = linkedBefore.devices[0].id;
  await eventually(async () => (await api('GET', '/state')).devices.find((d: any) => d.id === did && d.online), '관리형 기기 연결');
  publish(linkedRoot, base, '9.2.0');
  await assert.rejects(api('POST', `/devices/${did}/update-check`, { action: 'apply' }), /400/);
  await assert.rejects(api('POST', `/devices/${did}/call`, { method: 'update.apply', params: {} }), /400/);
  const linkedCheck = await api('POST', `/devices/${did}/update-check`, {});
  assert.equal(linkedCheck.latest.version, '9.2.0', '허브의 확인은 해당 기기의 공급원만 읽는다');
  await linked('POST', '/update', { action: 'apply', ...linkedCheck.latest, code: await code(linkedSup, 'apply') });
  await eventually(async () => /원격 작업을 보호/.test((await linked('GET', '/update')).detail), '연결 중인 작업 기기는 파괴적 전환을 보류');
  assert.equal((await linked('GET', '/state')).pid, linkedBefore.pid);
  assert.equal((await linked('POST', '/update', { action: 'cancel', code: await code(linkedSup, 'cancel') })).scheduled, null);
});
