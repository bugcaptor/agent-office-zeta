import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { createCliHealth, type CliHealthReport, type HealthApproval, type HealthReport, type Location, type ProbeCommand, type ProbeRun } from '../src/health/index.ts';
import { createLocalLocator, executeLocalProbe } from '../src/health/local-process.ts';

const node = realpathSync(process.execPath);
const found: Location = { state: 'found', file: node };
const present = (stdout = '', stderr = '', code = 0): ProbeRun => ({ state: 'exited', code, stdout, stderr });
const cli = (report: HealthReport): CliHealthReport => {
  if (report.kind !== 'cli') throw new Error('Not a CLI');
  return report;
};
const approval = (backend: HealthApproval['consent']['backend'], action: HealthApproval['consent']['action']): HealthApproval =>
  ({ allowed: true, consent: { backend, action, confirmed: true } });

test('uses only the supported non-interactive switches and never reports auth data or paths', async () => {
  const calls: ProbeCommand[] = [];
  const token = 'sk-example-secret';
  const mail = 'someone@example.invalid';
  const device = createCliHealth({ locate: () => found, execute: async (c) => {
    calls.push(c);
    if (c.purpose === 'version') return calls.length === 1 ? present('', 'codex-cli 0.94.2') : present('2.1.97 (Claude Code)\nVersion noise ' + mail);
    return c.args[0] === 'login' ? present('', `Logged in using an API key - ${token}`)
      : present(JSON.stringify({ loggedIn: true, email: mail, orgId: 'private-org', token }));
  } });
  const codex = cli(await device.probe('codex'));
  const claude = cli(await device.probe('claude'));
  assert.deepEqual(calls.map(({ args }) => args), [['--version'], ['login', 'status'], ['--version'], ['auth', 'status']]);
  assert.ok(calls.every((c) => isAbsolute(c.file) && c.timeoutMs === 3_000 && c.maxOutputBytes === 16_384));
  assert.equal(codex.installation, 'found');
  assert.deepEqual(codex.version, { state: 'known', version: '0.94.2' });
  assert.deepEqual(claude.version, { state: 'known', version: '2.1.97' });
  assert.equal(codex.auth.state, 'reported-present');
  assert.equal(claude.auth.state, 'reported-present');
  for (const secret of [token, mail, 'private-org', 'Version noise', JSON.stringify(node)])
    assert.ok(!JSON.stringify([codex, claude]).includes(secret));
});

test('not logged in, expired, invalid, transient, unsupported and unknown differ from a version success', async () => {
  const cases = [
    ['codex', present('', 'Not logged in', 1), 'signed-out'],
    ['claude', present('{"loggedIn":false,"email":"hidden"}', '', 1), 'signed-out'],
    ['codex', present('', 'Error: Your session has expired. Secret=do-not-show', 1), 'expired'],
    ['claude', present('', 'Error: Invalid API key: secret', 1), 'invalid'],
    ['codex', present('', 'Error: HTTP 503 Service Unavailable', 1), 'temporary-failure'],
    ['claude', present('', 'error: unknown command \'auth\'', 1), 'unsupported'],
    ['codex', present('', 'error: unexpected argument \'status\' found', 2), 'unsupported'],
    ['claude', present('{"loggedIn":"true"}'), 'unknown'],
    ['codex', present('Logged in using ChatGPT\nNot logged in'), 'unknown'],
    ['codex', present('Logged in using ChatGPT', '', 1), 'unknown'],
    ['codex', present('Welcome to Codex!'), 'unknown'],
    ['claude', present('', 'Some operational error', 70), 'command-failed'],
    ['codex', { state: 'timeout' }, 'timeout'],
  ] as const satisfies ReadonlyArray<readonly ['codex' | 'claude', ProbeRun, string]>;
  for (const [backend, auth, expected] of cases) {
    const device = createCliHealth({ locate: () => found, execute: async ({ purpose }) => purpose === 'auth' ? auth
      : present(backend === 'codex' ? 'codex-cli 1.2.3' : '1.2.3 (Claude Code)') });
    const report = cli(await device.probe(backend));
    assert.equal(report.version.state, 'known');
    assert.equal(report.auth.state, expected, JSON.stringify(auth));
    assert.equal(report.attempts, 1);
  }
});

test('required-update signals do not come from newest-version banners or version comparisons', async () => {
  const calls: ProbeCommand[] = [];
  const device = createCliHealth({ locate: () => found, execute: async (c) => {
    calls.push(c);
    if (c.purpose === 'version') return present('codex-cli 0.94.2', 'Update available: 0.94.2 -> 1.0.0');
    return present('', 'Error: This version of Codex is no longer supported. Please update. hidden@example.invalid', 1);
  } });
  const report = cli(await device.probe('codex'));
  assert.deepEqual(report.version, { state: 'known', version: '0.94.2' });
  assert.deepEqual(report.update, { requirement: 'required', observedIn: 'auth', latest: 'not-checked' });
  assert.equal(calls.length, 2);
  assert.ok(!JSON.stringify(report).includes('hidden'));
  const newerOnly = createCliHealth({ locate: () => found, execute: async ({ purpose }) => purpose === 'version'
    ? present('codex-cli 0.94.2', 'Update available: 0.94.2 -> 1.0.0') : present('Upgrade recommended', '', 1),
    optIn: { latestVersion: async () => '1.0.0' } });
  assert.deepEqual((await newerOnly.probe('codex')).update, { requirement: 'unknown', latest: 'not-checked' });
  assert.deepEqual(await newerOnly.lookupLatest('codex', approval('codex', 'remote-version')), { state: 'known', version: '1.0.0' });
  const blocked = createCliHealth({ locate: () => found, execute: async ({ purpose }) => {
    assert.equal(purpose, 'version');
    return present('', 'Error: Claude Code version 1.0.2 is no longer supported.', 1);
  } });
  assert.deepEqual((await blocked.probe('claude')).update, { requirement: 'required', observedIn: 'version', latest: 'not-checked' });
});

test('Pi and Antigravity get versions only; OpenRouter neither executes nor assumes valid credentials', async () => {
  let runs = 0;
  const device = createCliHealth({ locate: () => found, execute: async (c) => {
    runs++;
    assert.deepEqual(c.args, ['--version']);
    return present(runs === 1 ? '0.73.1' : 'Antigravity CLI version 1.2.3');
  }, openRouterConfigured: () => true });
  for (const backend of ['pi', 'agy'] as const) {
    const report = cli(await device.probe(backend));
    assert.equal(report.version.state, 'known');
    assert.equal(report.auth.state, 'unsupported');
    assert.equal(report.update.requirement, 'unsupported');
  }
  assert.equal(runs, 2);
  const api = await device.probe('openrouter');
  assert.equal(api.kind, 'api');
  assert.equal(api.configuration, 'configured');
  assert.equal(api.auth.state, 'unsupported');
  assert.equal(runs, 2);
  const noMetadata = await createCliHealth().probe('openrouter');
  assert.equal(noMetadata.kind, 'api');
  assert.equal(noMetadata.configuration, 'unknown');
});

test('bounded retry re-discovers the path, or reuses it when configured; errors are not returned', async () => {
  let locations = 0, runs = 0;
  const device = createCliHealth({ locate: () => ++locations === 1 ? { state: 'missing' } : found, execute: async () => {
    runs++;
    if (runs === 1) throw new Error('retry me with secret/path');
    return present('0.73.1');
  } });
  const report = cli(await device.probe('pi', { retries: 2, retryDelayMs: 0 }));
  assert.equal(report.attempts, 3);
  assert.equal(locations, 3);
  assert.equal(runs, 2);
  assert.equal(report.version.state, 'known');
  const timeout = createCliHealth({ locate: () => { locations++; return found; }, execute: async () => ({ state: 'timeout' }) });
  const timedOut = cli(await timeout.probe('codex', { retries: 99, retryDelayMs: 0, rediscover: false }));
  assert.equal(locations, 4);
  assert.equal(timedOut.attempts, 4);
  assert.equal(timedOut.version.state, 'timeout');
  assert.equal(timedOut.auth.state, 'not-checked');
});

test('rejects command failure, oversized output and unrecognized version output without leaking it', async () => {
  for (const [run, expected] of [
    [present('codex-cli 0.99.1', 'private path', 2), 'command-failed'],
    [present('codex-cli 0.99.1\n'.concat('SECRET'.repeat(4_000))), 'output-limit'],
    [present('tool log 0.99.1 SECRET'), 'unknown'],
    [present('codex-cli 0.99.1+SECRET'), 'unknown'],
    [present('codex-cli 0.99.1\ncodex-cli 0.99.2'), 'unknown'],
  ] as const) {
    const device = createCliHealth({ locate: () => found, execute: async () => run });
    const report = await device.probe('codex');
    assert.equal(report.version.state, expected);
    assert.ok(!JSON.stringify(report).includes('SECRET'));
  }
});

test('update is explicit, one-shot and only for a verified native Claude install', async () => {
  const calls: ProbeCommand[] = [];
  let location: Location = found;
  const device = createCliHealth({ locate: () => location, execute: async (c) => {
    calls.push(c);
    return present('', 'private update logs');
  } });
  assert.deepEqual(await device.update('claude'), { state: 'denied' });
  assert.deepEqual(await device.update('claude', { ...approval('claude', 'update'), allowed: false }), { state: 'denied' });
  assert.deepEqual(await device.update('claude', approval('claude', 'ai-test')), { state: 'denied' });
  assert.deepEqual(await device.update('claude', approval('codex', 'update')), { state: 'denied' });
  assert.deepEqual(await device.update('codex', approval('codex', 'update')), { state: 'manual', reason: 'no-supported-updater' });
  assert.deepEqual(await device.update('claude', approval('claude', 'update')), { state: 'manual', reason: 'unverified-installation' });
  assert.equal(calls.length, 0);
  location = { ...found, install: 'claude-native' };
  assert.deepEqual(await device.update('claude', approval('claude', 'update')), { state: 'completed' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['update']);
  assert.equal(calls[0].purpose, 'update');
  const failure = createCliHealth({ locate: () => location, execute: async () => present('', 'secret output', 1) });
  assert.deepEqual(await failure.update('claude', approval('claude', 'update')), { state: 'command-failed' });
});

test('remote checks and AI tests require separate scoped opt-ins and sanitize callback results', async () => {
  let remote = 0;
  const device = createCliHealth({ locate: () => ({ state: 'missing' }), optIn: {
    latestVersion: async () => { remote++; return '1.2.3+private-token'; },
    validateAuth: async () => { remote++; throw new Error('account@example.invalid'); },
    testAi: async () => { remote++; return 'passed'; },
  } });
  await device.probe('codex');
  await device.probe('openrouter');
  assert.deepEqual(await device.lookupLatest('codex'), { state: 'denied' });
  assert.deepEqual(await device.validateRemoteAuth('openrouter', approval('codex', 'remote-auth')), { state: 'denied' });
  assert.deepEqual(await device.testAi('openrouter', approval('openrouter', 'remote-auth')), { state: 'denied' });
  assert.equal(remote, 0);
  assert.deepEqual(await device.lookupLatest('codex', approval('codex', 'remote-version')), { state: 'unknown' });
  assert.deepEqual(await device.validateRemoteAuth('openrouter', approval('openrouter', 'remote-auth')), { state: 'unknown' });
  assert.deepEqual(await device.testAi('openrouter', approval('openrouter', 'ai-test')), { state: 'passed' });
  assert.equal(remote, 3);
  assert.deepEqual(await createCliHealth().testAi('codex', approval('codex', 'ai-test')), { state: 'unsupported' });
});

test('local locator rejects untrusted PATH shadows and Windows shims without running them', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'aoz-cli-health-fixture-'));
  const before = process.env.PATH;
  const beforeExt = process.env.PATHEXT;
  const win = process.platform === 'win32';
  try {
    const fixture = join(cwd, win ? 'codex.cmd' : 'codex');
    writeFileSync(fixture, 'not a real CLI');
    if (!win) chmodSync(fixture, 0o755);
    process.env.PATHEXT = '.EXE;.CMD';
    process.env.PATH = [cwd, before ?? ''].join(delimiter);
    assert.deepEqual(createLocalLocator()('codex'), { state: 'untrusted' });
    const pinned = createLocalLocator({ pins: { codex: fixture } })('codex');
    assert.deepEqual(pinned, win ? { state: 'unsupported-wrapper' } : { state: 'found', file: realpathSync(fixture) });
    assert.deepEqual(createLocalLocator({ pins: { codex: win ? 'C:codex.exe' : 'codex' } })('codex'), { state: 'untrusted' });
    assert.deepEqual(createLocalLocator({ pins: { codex: join(cwd, 'no-such-file') } })('codex'), { state: 'missing' });
  } finally {
    if (before === undefined) delete process.env.PATH; else process.env.PATH = before;
    if (beforeExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = beforeExt;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('only the exact POSIX native Claude installation layout gets an update route', { skip: process.platform === 'win32' }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aoz-cli-health-home-')));
  const before = process.env.HOME;
  try {
    process.env.HOME = home;
    const versions = join(home, '.local', 'share', 'claude', 'versions');
    const bin = join(home, '.local', 'bin');
    mkdirSync(versions, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const file = join(versions, '2.1.0');
    writeFileSync(file, 'fixture only', { mode: 0o755 });
    const entry = join(bin, 'claude');
    symlinkSync(file, entry);
    assert.deepEqual(createLocalLocator({ pins: { claude: entry } })('claude'), { state: 'found', file, install: 'claude-native' });
    assert.deepEqual(createLocalLocator({ pins: { claude: file } })('claude'), { state: 'found', file });
  } finally {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});

const runNode = (script: string, options: { timeoutMs?: number; maxOutputBytes?: number; args?: string[] } = {}) =>
  executeLocalProbe({ file: node, args: ['-e', script, '--', ...(options.args ?? [])], purpose: 'auth',
    timeoutMs: options.timeoutMs ?? 3_000, maxOutputBytes: options.maxOutputBytes ?? 16_384 });

test('real runner uses private scratch cwd, closed stdin, literal argv and bounded streams', async () => {
  const arg = 'literally & %PATH% | < > \' with spaces';
  const result = await runNode(`process.stdin.resume(); process.stdin.on('end', () => {
    console.log(JSON.stringify({ cwd: process.cwd(), arg: process.argv[1], quiet: process.env.DISABLE_AUTOUPDATER }));
    console.error('simulated stderr');
  });`, { args: [arg] });
  assert.equal(result.state, 'exited');
  assert.equal(result.code, 0);
  assert.equal(result.stderr.trim(), 'simulated stderr');
  const { cwd, arg: echoed, quiet } = JSON.parse(result.stdout);
  assert.notEqual(cwd, process.cwd());
  assert.equal(dirname(cwd).toLowerCase(), realpathSync(tmpdir()).toLowerCase());
  assert.equal(existsSync(cwd), false);
  assert.equal(echoed, arg);
  assert.equal(quiet, '1');
  assert.deepEqual(await runNode('process.stdout.write("x".repeat(900)); process.stderr.write("y".repeat(900)); setInterval(()=>{},200);',
    { maxOutputBytes: 1_024 }), { state: 'output-limit' });
  assert.deepEqual(await executeLocalProbe({ file: join(tmpdir(), 'invalid-missing-executable.exe'), args: [], purpose: 'version', timeoutMs: 500,
    maxOutputBytes: 1_000 }), { state: 'launch-failed' });
});

test('real runner times out and stops a mock CLI and the child it started', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'aoz-cli-health-tree-'));
  const ready = join(fixture, 'started');
  const leaked = join(fixture, 'leaked');
  try {
    const leaf = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(ready)}, 'yes');
      setTimeout(() => fs.writeFileSync(${JSON.stringify(leaked)}, 'yes'), 1800);`;
    const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], { stdio: 'inherit' }); setInterval(()=>{}, 200);`;
    assert.deepEqual(await runNode(parent, { timeoutMs: 950 }), { state: 'timeout' });
    assert.ok(existsSync(ready), 'mock descendant was started before the timeout');
    await new Promise<void>((done) => setTimeout(done, 1_250));
    assert.ok(!existsSync(leaked), 'mock descendant was terminated');
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
