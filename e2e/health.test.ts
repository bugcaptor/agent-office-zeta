import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'aoz-health-'));
process.env.AOZ_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { diagnose, HealthMonitor, publicHealth, unwell } = await import('../src/device/health.ts');
type Look = ConstructorParameters<typeof HealthMonitor>[1];
const HOUR = 3_600_000, said = (out: string, code = 0, err = '') => ({ out, err, code });

test('확실한 응답만 실행할 수 없는 상태로 본다', () => {
  const ok = said('1.2.3');
  const blocked = (cli: 'claude' | 'codex', auth: ReturnType<typeof said>, version = ok) => !!diagnose(cli, version, auth).blocked;
  assert.ok(blocked('codex', said('', 1, 'Not logged in')));
  assert.ok(blocked('claude', said('{"loggedIn":false}', 1)));
  assert.ok(blocked('claude', said('', 1, 'Error: OAuth token has expired.')));
  assert.ok(blocked('codex', said('', 1, 'Error: refresh token was revoked')) === false, '모르는 문구는 막지 않는다');
  assert.ok(blocked('codex', said('', 1, 'invalid_grant')));
  assert.deepEqual(diagnose('codex', ok, said('Logged in using ChatGPT')), {});
  assert.deepEqual(diagnose('claude', ok, said('{"loggedIn":true}')), {});
  assert.deepEqual(diagnose('claude', ok, said('unknown command', 1)), {}, '모르는 형식');
  assert.deepEqual(diagnose('codex', said('codex-cli 0.9.0', 0, 'Update available: 0.9.0 -> 1.0.0'), said('Logged in using ChatGPT')), {}, '새 버전 안내');
  assert.equal(diagnose('codex', ok, said('', 1, 'Error: This version of Codex is no longer supported. Please update.')).update, 'required');
  const broken = diagnose('pi', said('SECRET', 1));
  assert.ok(broken.problem && !broken.blocked && !JSON.stringify(broken).includes('SECRET'));
});

test('정한 간격으로 점검하고, 문제와 회복을 이어 기억하며, 겹쳐 돌지 않는다', async () => {
  let now = Date.now(), calls = 0, signedOut = false, release: (() => void) | undefined;
  const look: Look = async (cli) => {
    if (cli !== 'claude') return null;
    calls++;
    if (release === undefined) await new Promise<void>((ok) => { release = ok; });
    return signedOut ? { problem: '로그인되어 있지 않습니다', blocked: true } : {};
  };
  const host = { detect: async () => {}, using: () => false, changed: () => {} }, create = () => new HealthMonitor(host, look, () => now);
  const m = create(), first = m.check();
  assert.equal(m.check(), first);
  await new Promise((ok) => setImmediate(ok));
  assert.equal(m.view().busy, true);
  release!();
  await first;
  assert.equal(calls, 1);
  const tick = async (monitor = m) => { const before = calls; monitor.tick(); if (monitor.view().busy) await monitor.check(); return calls - before; };
  now += 23 * HOUR; assert.equal(await tick(), 0);
  signedOut = true;
  now += 2 * HOUR; assert.equal(await tick(), 1, '잠들어 때를 넘겼으면 바로');
  const since = m.view().clis.claude!.since;
  assert.equal(since, now);
  const again = create(); // 다시 켜도 상태가 남는다
  assert.equal(again.view().clis.claude!.since, since);
  now += 31 * 60_000; assert.equal(await tick(again), 1, '문제가 있으면 더 자주');
  assert.equal(again.view().clis.claude!.since, since, '같은 문제는 새 알림이 아니다');
  signedOut = false;
  now += 31 * 60_000; await tick(again);
  assert.equal(again.view().clis.claude!.problem, undefined);
  again.set({ hours: 6 });
  now += 7 * HOUR; assert.equal(await tick(again), 1);
  again.set({ on: false });
  now += 100 * HOUR; assert.equal(await tick(again), 0);
  assert.throws(() => again.set({ hours: 0 }));
  await assert.rejects(again.update('codex'), /직접 업데이트/);
});

test('꺼 둔 점검, 오래된 결과, 예전 기기는 작업을 막지 않고, 받은 값은 걸러 쓴다', () => {
  const view = (over = {}, at = Date.now()) => publicHealth({ on: true, hours: 24, at, clis: { claude: { at, problem: 'x', blocked: true, secret: 's' } }, ...over });
  assert.equal(unwell({ health: view() }, 'claude'), 'x');
  assert.equal(unwell({ health: view() }, 'codex'), undefined);
  assert.equal(unwell({ health: view({ on: false }) }, 'claude'), undefined);
  assert.equal(unwell({ health: view({}, Date.now() - 3 * HOUR) }, 'claude'), undefined);
  assert.equal(unwell({ health: publicHealth(undefined) }, 'claude'), undefined);
  assert.ok(!JSON.stringify(view()).includes('secret'));
});
