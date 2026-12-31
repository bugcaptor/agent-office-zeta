import { home } from './helpers.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createSecure, request as secureRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { certError, front } from '../src/server/front.ts';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inside, toolsFor, useTool } from '../src/api/tools.ts';
import { withCacheMarks } from '../src/api/openrouter.ts';
import { ADAPTERS } from '../src/cli/adapters.ts';
import { childEnv, cmdArg, eachLine } from '../src/cli/process.ts';
import type { CliId, RunEvent, RunSpec } from '../src/cli/types.ts';
import { accounts } from '../web/accounts.js';
import { PassThrough } from 'node:stream';
import { parseReply } from '../src/hub/actions.ts';
import { compactDue, decide, type State } from '../src/hub/continuity.ts';
import { Memory } from '../src/hub/memory.ts';
import { Access } from '../src/server/access.ts';
import { lanCert, networks } from '../src/server/lan.ts';
import { service } from '../src/server/service.ts';
import { read } from '../src/server/x509.ts';
import { descendants, ours, parseList, targets, type Proc } from '../src/cli/orphans.ts';
import { readSize } from '../src/device/device.ts';
import { broken, windowIn } from '../src/hub/failure.ts';
import { hubPin } from '../src/device/link.ts';
import { LoadMeter, macUsed } from '../src/device/load.ts';
import { parseAgyUsage, parseClaudeUsage } from '../src/usage/limits.ts';
import { cacheProfile, costOf } from '../src/usage/pricing.ts';
import { noTokens } from '../src/cli/types.ts';

const spec = (o: Partial<RunSpec> = {}): RunSpec => ({ runId: 'r', backend: 'claude', mode: 'chat', prompt: '안녕', ...o });
const parse = (cli: CliId, lines: object[], s = spec()): { events: RunEvent[]; text: string; error?: string } => {
  const p = ADAPTERS[cli].parser(s, 'new', 'work'), events = lines.flatMap((l) => p.line(l));
  return { events, ...p.result() };
};
const usage = (events: RunEvent[]): any => events.find((e) => e.t === 'usage');

test('codex: 캐시를 뺀 입력과 마지막 답', () => {
  const r = parse('codex', [{ type: 'thread.started', thread_id: 'th' }, { type: 'item.completed', item: { type: 'agent_message', text: '중간' } }, { type: 'item.completed', item: { type: 'agent_message', text: '끝' } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } }]);
  assert.equal(r.text, '끝');
  assert.deepEqual([usage(r.events).tokens.input, usage(r.events).tokens.cacheRead, usage(r.events).cumulative], [20, 80, true]);
});

test('agy: 단계별 사용량을 더한다', () => {
  const step = (o: object) => ({ event: 'step_update', step_update: { step_type: 'agent_response', ...o } });
  const r = parse('agy', [{ event: 'init', conversation_id: 'c' }, step({ text_delta: '안' }), step({ text_delta: '녕', usage: { input_tokens: 10, cache_read_tokens: 90, output_tokens: 2 } }), step({ usage: { input_tokens: 5, cache_read_tokens: 100, output_tokens: 3 } }),
    { event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 9999 } } }]);
  assert.equal(r.text, '안녕');
  assert.deepEqual([usage(r.events).tokens.input, usage(r.events).tokens.cacheRead, usage(r.events).context], [15, 190, 108]);
});

test('대화·작업 어댑터: 실제 모델만 따로 알리고 Pi 모델 전환은 중복 없이 보고한다', () => {
  const models = (cli: CliId, lines: object[], mode: RunSpec['mode'] = 'chat') =>
    parse(cli, lines, spec({ backend: cli, model: '설정값', mode })).events.filter((e) => e.t === 'model').map((e) => e.model);
  assert.deepEqual(models('codex', [{ type: 'thread.started', thread_id: 'th' }]), []);
  assert.deepEqual(models('codex', [{ type: 'thread.started', thread_id: 'th', model: 'gpt-6.2-sol' }]), ['gpt-6.2-sol']);
  const agyInit = [{ event: 'init', conversation_id: 'c', model: 'gemini-4-neon-xhigh' }];
  assert.deepEqual(models('agy', agyInit), ['gemini-4-neon-xhigh']);
  assert.deepEqual(models('agy', agyInit, 'work'), ['gemini-4-neon-xhigh']);
  assert.deepEqual(models('agy', agyInit, 'image'), []);
  assert.deepEqual(models('claude', [{ type: 'system', subtype: 'init', session_id: 'c', model: 'claude-sonnet-5-6' },
    { type: 'assistant', parent_tool_use_id: 'worker', message: { model: 'worker-only' } },
    { type: 'assistant', message: { model: 'claude-haiku-5-5' } }]), ['claude-haiku-5-5']);
  const pi = (type: string, model: string) => ({ type, message: { role: 'assistant', provider: 'openai', model } });
  const lines = [pi('message_start', 'first'), pi('message_end', 'first'), pi('message_start', 'second')];
  assert.deepEqual(models('pi', lines), ['openai/first', 'openai/second']);
  assert.deepEqual(models('pi', lines, 'work'), ['openai/first', 'openai/second']);
});

test('대화 실행에는 도구를 주지 않고, 읽기 폴더에서는 쓰기를 주지 않는다', () => {
  const args = (cli: CliId, o: Partial<RunSpec>, access: 'read' | 'work' | 'full' = 'work'): string => ADAPTERS[cli].launch(spec(o), { access, systemFile: null, newSession: 'n' }).args.join(' ');
  assert.match(args('claude', {}), /--tools( |$)/);
  assert.match(args('codex', {}), /-s read-only/);
  assert.match(args('pi', {}), /--no-tools/);
  assert.match(args('agy', {}), /--sandbox/);
  assert.match(args('codex', { mode: 'work' }, 'read'), /-s read-only/);
  assert.doesNotMatch(args('claude', { mode: 'work' }, 'read'), /Edit|Write|Bash/);
  for (const cli of ['claude', 'codex', 'pi', 'agy'] as const) assert.doesNotMatch(args(cli, { mode: 'work' }), /bypass|dangerously/);
});

test('구독 한도 글을 읽는다', () => {
  const now = Date.UTC(2026, 11, 30, 3);
  const w = parseClaudeUsage('Current session: 19% used · 81% left · resets Dec 30 at 5:50pm (Asia/Seoul)\nCurrent week (all models): 11% used · resets Jan 5 at 3am (Asia/Seoul)\nCurrent week (Fable): 0% used', now);
  assert.deepEqual(w.map((x) => [x.name, x.usedPercent]), [['5시간', 19], ['주간', 11], ['주간 Fable', 0]]);
  assert.equal(w[0].resetsAt, Date.UTC(2026, 11, 30, 8, 50));
  assert.equal(w[1].resetsAt, Date.UTC(2027, 0, 4, 18), '해를 넘긴 날짜');
  const comma = parseClaudeUsage('Current session: 1% used · resets Dec 30, 10:50pm (Asia/Seoul)\nCurrent week (all models): 1% used · resets Jan 5, 2027, 1pm (Asia/Seoul)', now);
  assert.deepEqual(comma.map((x) => x.resetsAt), [Date.UTC(2026, 11, 30, 13, 50), Date.UTC(2027, 0, 5, 4)], '쉼표로 쓰는 버전');
  assert.deepEqual(parseAgyUsage('Gemini models\tWeekly limit\t98%\t2027-01-05T00:00:00Z\nhead\tx\ty\tz')[0].usedPercent, 2);
});

test('비용은 캐시 종류마다 다르게 센다', () => {
  const t = (o: object) => ({ ...noTokens(), ...o });
  const plain = costOf('claude-haiku-5-5', t({ input: 1e6 }))!, read = costOf('claude-haiku-5-5', t({ cacheRead: 1e6 }))!, hour = costOf('claude-haiku-5-5', t({ cacheWrite1h: 1e6 }))!;
  assert.ok(read < plain && plain < hour);
  assert.equal(costOf('no-such-model', t({ input: 1 })), null);
});

test('이어 갈지 새로 열지', () => {
  const s = (o: Partial<State>): State => ({ tokens: 30_000, openTokens: 6000, idleMs: 60_000, incoming: 100, summarized: false, complete: true, failed: false, gaveUp: false, window: null, maxContext: 100_000, cache: cacheProfile('claude', 'claude-haiku-5-5', '1h'), ...o });
  assert.equal(decide(s({})).fresh, false);
  assert.equal(decide(s({ idleMs: 2 * 3_600_000 })).fresh, true);
  const all = (o: Partial<State>) => { const c = decide(s(o)); return c.compact ? 'compact' : c.fresh ? 'fresh' : 'resume'; };
  assert.equal(all({ tokens: 100_001 }), 'compact', '상한에 닿으면 요약부터 한다');
  assert.equal(all({ tokens: 100_001, summarized: true }), 'fresh');
  assert.equal(all({ tokens: 100_001, failed: true }), 'resume', '요약에 실패했다고 앞 내용을 버리지 않는다');
  assert.equal(all({ tokens: 100_001, failed: true, gaveUp: true }), 'fresh');
  assert.equal(all({ tokens: 80_000, failed: true }), 'resume');
  assert.equal(all({ tokens: 30_000, openTokens: 28_000, maxContext: 20_000 }), 'resume', '새로 열어도 줄지 않으면 되풀이하지 않는다');
  assert.equal(all({ window: 200_000, incoming: 160_000 }), 'compact', '이번 입력까지 더해 모델 한도를 본다');
  assert.equal(all({ window: 200_000, incoming: 160_000, failed: true }), 'fresh');
  assert.equal(all({ idleMs: 2 * 3_600_000, complete: false }), 'resume', '식었어도 요약하지 못한 내용이 있으면 이어 간다');
  assert.equal(decide(s({ tokens: 6200, idleMs: 2 * 3_600_000 })).fresh, true, '식었으면 더 짧은 쪽');
  assert.equal(compactDue(s({ idleMs: 45 * 60_000 })), true);
  assert.equal(compactDue(s({ idleMs: 58 * 60_000 })), false, '식기 직전에는 늦었다');
  assert.equal(compactDue(s({ idleMs: 45 * 60_000, summarized: true })), false);
  assert.equal(compactDue(s({ idleMs: 45 * 60_000, failed: true })), false);
});

test('답에서 명령을 떼어 낸다', () => {
  const r = parseReply('앞\n```aoz\n{"do":"task.stop","task":1}\n{깨짐}\n```\n뒤\n```js\ncode\n```');
  assert.equal(r.body, '앞\n\n뒤\n```js\ncode\n```');
  assert.deepEqual([r.actions.length, r.errors.length], [1, 1]);
  assert.equal(parseReply('```aoz\n{"do":"a","text":"줄\\n바꿈"}').actions[0].text, '줄\n바꿈', '닫지 않은 블록');
  assert.equal(parseReply('```summary\n요약\n```').summary, '요약');
  assert.equal(parseReply('```aoz\n{"do":"a"}\n```aoz\n{"do":"b"}\n```').actions.length, 2, '닫는 줄을 빠뜨렸다');
  const one = '```aoz\n{"do":"task.start"}\n```';
  for (const example of [`예시:\n\`\`\`\`\n${one}\n\`\`\`\``, `\`\`\`markdown\n${one}\n\`\`\``, `~~~\n${one}\n~~~`, '> ```aoz\n> {"do":"task.start"}\n> ```', '`' + '```aoz` 블록을 쓴다']) {
    const r = parseReply(example);
    assert.deepEqual([r.actions.length, r.errors.length, r.body], [0, 0, example], example);
  }
  assert.equal(parseReply(`\`\`\`\`\n${one}\n\`\`\`\`\n이제 시작\n${one}`).actions.length, 1, '예시 뒤의 진짜 명령');
  assert.equal(parseReply('```js\ncode\n```\n' + one).actions.length, 1);
  const F = '```';
  for (const before of [`1. 먼저\n\n    ${F}sh\n    npm test\n    ${F}`, `- 먼저\n\t${F}sh\n\tnpm test\n\t${F}`, `1. ${F}sh\n   npm test\n   ${F}`, `> ${F}\n> x\n> ${F}`, `> ${F}\n> 닫지 않은 인용`, `${F}markdown\n# a\n${F}js\nx\n${F}\n${F}`, `~~~\n${F}\n~~~`, `${F}js\r\nx\r\n${F}\r`]) {
    const r = parseReply(`${before}\n\n${one}`);
    assert.deepEqual([r.actions.length, r.errors.length], [1, 0], before);
  }
  // 진짜인지 예시인지 알 수 없으면 실행하지 않되 반드시 알린다.
  for (const unsure of [`${F}js\nx\n\n${one}`, `${F}js\nx\n\n${one}\n${F}py\ny\n${F}`, `1. 이렇게\n    ${one.replace(/\n/g, '\n    ')}`, `${F}aoz {"do":"a"} ${F}`, `${F}aoz {"do":"a"}\n${F}`, `${F}\`\n${one}`, `${F}js\nx\n\n${one}\n- ${F}\n  y\n  ${F}`, `${F}js\nx\n\n${F}\`\n${one}\n${F}\``, `1. a\n    ${F}sh\n    b\n\n${one}\n${F}\nc\n${F}\n${F}`, one.replace('aoz', 'aoz json'), one.replace('aoz', 'AOZ')]) {
    const r = parseReply(unsure);
    assert.deepEqual([r.actions.length, r.errors.length], [0, 1], unsure);
  }
  const kept = parseReply(`${F}aoz\n{"do":"memory.save"}\n${F}\n${F}summary\n앞\n${F}\nx\n${F}\n뒤: 열린 작업 3\n${F}\n${F}aoz\n{"do":"memory.forget"}\n${F}`);
  assert.deepEqual([kept.summary, kept.actions.length, kept.body], [`앞\n${F}\nx\n${F}\n뒤: 열린 작업 3`, 2, ''], '이름 없는 코드가 있어도 요약이 잘리지 않는다');
  assert.equal(parseReply(`${F}summary\n앞\n${F}js\nx\n${F}\n뒤\n${F}`).summary, `앞\n${F}js\nx\n${F}\n뒤`);
  const stuck = parseReply('시작할게요. ' + one + '\n' + one);
  assert.deepEqual([stuck.actions.length, stuck.errors.length], [1, 1], '글 뒤에 붙여 쓴 것은 알려서 다시 쓰게 한다');
});

test('기억은 예산을 넘으면 저장하지 않고 거절한다', () => {
  const m = new Memory(join(home, 'mem'));
  m.save({ key: '규칙-1', type: 'rule', description: 'd', body: '가'.repeat(1300) });
  m.save({ key: '규칙-2', type: 'rule', description: 'd', body: '나'.repeat(1300) });
  assert.throws(() => m.save({ key: '규칙-3', type: 'rule', description: 'd', body: '다'.repeat(1300) }), /저장하지 않았습니다/);
  assert.equal(m.list().length, 2);
  assert.throws(() => m.save({ key: '../밖', body: 'x' }), /key/);
  assert.throws(() => m.save({ key: 'big', body: 'x'.repeat(5000) }), /바이트/);
  const seen = m.marks();
  m.save({ key: '규칙-1', body: '바뀜' }); m.forget('규칙-2');
  assert.deepEqual(m.changes(seen).map((c) => c.split(':')[0]), ['changed', 'removed']);
});

test('API 도구는 폴더를 벗어나지 못한다', async () => {
  const root = join(home, 'box'), out = join(home, 'outside'), sig = new AbortController().signal;
  mkdirSync(root); mkdirSync(out); writeFileSync(join(out, 'secret'), 's'); writeFileSync(join(root, 'a.txt'), 'one\ntwo\n');
  symlinkSync(out, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const p of ['../outside/secret', 'link/secret', 'link/new', join(out, 'secret'), '../box2']) assert.throws(() => inside(root, p), /폴더 밖/, p);
  assert.match(await useTool('read_file', { path: 'a.txt' }, root, 'read', sig), /2\ttwo/);
  await assert.rejects(useTool('write_file', { path: 'b', content: '' }, root, 'read', sig), /권한/);
  await assert.rejects(useTool('run_command', { command: 'ls' }, root, 'work', sig), /권한/);
  await useTool('edit_file', { path: 'a.txt', old_text: 'one', new_text: '$&' }, root, 'work', sig);
  assert.match(await useTool('search', { pattern: '\\$&' }, root, 'read', sig), /a\.txt:1/);
  assert.equal(toolsFor('full').length, 6);
});

test('캐시 표시는 처음과 마지막에만 단다', () => {
  const m = ['system', 'user', 'assistant', 'user'].map((role) => ({ role, content: role }));
  assert.deepEqual(withCacheMarks('anthropic/claude', m, '1h').map((x) => typeof x.content), ['object', 'string', 'string', 'object']);
  assert.equal(withCacheMarks('openai/gpt', m, '1h'), m);
});

test('접속: 주소와 사용자를 모두 확인한다', async () => {
  const a = new Access(async (peer) => { if (peer.startsWith('100.0.0.9')) throw new Error('모름'); return { UserProfile: { ID: peer.startsWith('100.0.0.2') ? 1 : 2 }, Node: peer.includes(':7') ? { Tags: ['tag:x'] } : {} }; });
  a.net = { ips: ['100.0.0.1'], names: ['mac.tail.ts.net', 'mac'], user: 1 };
  assert.ok(a.hostAllowed('localhost:7790', '127.0.0.1') && a.hostAllowed('mac.tail.ts.net:7790', '100.0.0.2') && a.hostAllowed('[::1]:7790', '::1'));
  assert.ok(!a.hostAllowed('evil.com', '127.0.0.1') && !a.hostAllowed('mac.tail.ts.net', '127.0.0.1') && !a.hostAllowed('localhost', '100.0.0.2') && !a.hostAllowed(undefined, '127.0.0.1'));
  assert.equal(await a.sameUser('100.0.0.2', 5), true);
  assert.equal(await a.sameUser('100.0.0.3', 5), false);
  assert.equal(await a.sameUser('100.0.0.9', 5), false);
  a.net = null;
  assert.equal(await a.sameUser('100.0.0.4', 5), false);
});

test('자식 CLI에 바깥 세션의 표시를 넘기지 않는다. Windows 인자는 모두 가린다', () => {
  process.env.CLAUDE_CODE_SESSION = 'x'; process.env.CLAUDECODE = '1';
  const env = childEnv();
  assert.ok(!('CLAUDE_CODE_SESSION' in env) && !('CLAUDECODE' in env));
  assert.ok(!/(^|[^^])[&|<>]/.test(cmdArg('a & b | c > d')));
});

test('서비스 파일: 세 운영체제', () => {
  const mac = service('/x/a&b.mjs', 7790, 'darwin');
  assert.match(mac.text, /<array><string>[^<]*[\\/]Agent Office Zeta<\/string><string>\/x\/a&amp;b\.mjs<\/string><string>serve<\/string>/, '로그인 항목에 이름이 보인다');
  assert.match(mac.launcher!.text, /^#!\/bin\/sh\nexec '[^']+' "\$@"\n$/);
  assert.match(service('/x/aoz.mjs', 7790, 'linux').text, /ExecStart=".*" "\/x\/aoz\.mjs" "serve" "--port" "7790"/);
  assert.match(service('C:\\a b\\aoz.mjs', 7790, 'win32').text, /""C:\\a b\\aoz\.mjs"" ""serve"" ""--port"" ""7790"" ""--keep"" >>/);
  const once = service('/x/aoz.mjs', 7790, 'darwin', '/srv/once');
  assert.match(once.text, /<array><string>[^<]*once[\\/]Agent Office Zeta<\/string><string>\/x\/aoz\.mjs<\/string><string>update<\/string><string>once-serve<\/string><string>\/srv\/once<\/string><\/array>/);
  assert.match(once.text, /<string>[^<]*once[\\/]daemon\.log<\/string>/, '복원하면서 바뀌는 데이터 폴더에 로그를 두지 않는다');
  assert.equal(once.file, mac.file);
  const win = service('C:\\a b\\aoz.mjs', 7790, 'win32', 'C:\\once');
  assert.match(win.text, /""C:\\a b\\aoz\.mjs"" ""update"" ""once-serve"" ""C:\\once"" ""--keep"" >> ""C:\\once[\\/]daemon\.log""/);
  assert.match(win.blocked()!, /aoz install/);
});

const openssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', '-', '-out', '-', '-days', '2', '-subj', '/CN=localhost'], { encoding: 'utf8' });
test('한 포트에서 HTTP와 HTTPS를 함께 받는다', { skip: openssl.status !== 0 && 'openssl 없음' }, async () => {
  const pick = (re: RegExp): string => re.exec(openssl.stdout)![0], big = 'x'.repeat(300_000);
  const answer = (req: IncomingMessage, res: ServerResponse): void => { let n = 0; req.on('data', (c) => { n += c.length; }).on('end', () => res.end(`${'encrypted' in req.socket ? 'https' : 'http'} ${n}`)); };
  const plain = createServer(answer), secure = createSecure({ key: pick(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/), cert: pick(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/) }, answer);
  let ready = false;
  const server = front(plain, () => (ready ? secure : null));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const ask = (tls: boolean, body: string): Promise<string> => new Promise((ok, no) => {
    const req = (tls ? secureRequest : request)({ host: '127.0.0.1', port, method: 'POST', rejectUnauthorized: false, agent: false } as object, (res) => { let s = ''; res.on('data', (c) => { s += c; }).on('end', () => ok(s)); });
    req.on('error', no); req.end(body);
  });
  await assert.rejects(ask(true, ''), '인증서가 없으면 끊는다');
  ready = true;
  assert.equal(await ask(false, big), 'http 300000');
  assert.equal(await ask(true, big), 'https 300000');
  server.close();
  assert.match(certError('Access denied: cert access denied'), /operator/);
  assert.match(certError('500: your Tailscale account does not support getting TLS certs'), /HTTPS Certificates/);
});

test('LAN 인증서: 사설 주소에만 통하고, 주소가 바뀌면 서버 인증서만 새로 낸다', () => {
  const a = lanCert(['192.168.0.5'], 'mac.local'), leaf = read(a.tls.cert), ca = read(a.ca);
  assert.ok(leaf.checkIssued(ca) && leaf.verify(ca.publicKey) && ca.ca && !leaf.ca);
  assert.equal(leaf.checkIP('192.168.0.5'), '192.168.0.5');
  assert.equal(leaf.checkHost('mac.local'), 'mac.local');
  assert.ok(Date.parse(leaf.validTo) - Date.parse(leaf.validFrom) <= 398 * 86_400_000, 'Apple 기기가 받는 기간');
  assert.equal(lanCert(['192.168.0.5'], 'mac.local').fingerprint, a.fingerprint, '그대로면 다시 쓴다');
  const b = lanCert(['10.0.0.9'], 'mac.local');
  assert.equal(b.pin, a.pin, '연결한 기기가 계속 알아본다');
  assert.notEqual(b.fingerprint, a.fingerprint);
  assert.notEqual(lanCert(['10.0.0.9'], 'mac.local', Date.now() + 380 * 86_400_000).fingerprint, b.fingerprint, '만료가 가까우면 새로 낸다');
});

test('LAN 네트워크: 사설 IPv4만 고르고 가상 어댑터와 tailnet은 뺀다', () => {
  const at = (address: string, netmask: string, bits: number): any => ({ address, netmask, cidr: `${address}/${bits}`, family: 'IPv4', internal: false, mac: '' });
  assert.deepEqual(networks({ en0: [at('192.168.0.20', '255.255.255.0', 24)], en1: [at('192.168.0.21', '255.255.255.0', 24)], docker0: [at('172.17.0.1', '255.255.0.0', 16)], utun3: [at('100.88.1.2', '255.255.255.255', 32)], 'vEthernet (WSL)': [at('172.20.0.1', '255.255.240.0', 20)], eth9: [at('8.8.4.4', '255.255.255.0', 24)] }),
    [{ net: '192.168.0.0/24', name: 'en0', ips: ['192.168.0.20', '192.168.0.21'] }]);
});

test('LAN 허브 주소: 인증서를 알아볼 값이 없으면 받지 않는다', () => {
  assert.equal(hubPin(`https://192.168.0.5:7790/pin/${'a'.repeat(22)}`), 'a'.repeat(22));
  assert.equal(hubPin('https://mac.tail1234.ts.net:7790'), null);
  for (const bad of ['https://192.168.0.5:7790', 'https://mac.local:7790/', 'https://192.168.0.5:7790/pin/short']) assert.throws(() => hubPin(bad), /온전하지/);
});

test('CPU와 메모리: 이 컴퓨터에서 재고, macOS에서는 파일 캐시를 뺀다', async () => {
  const l = await new LoadMeter().get();
  assert.ok(l.cpu >= 0 && l.cpu <= 100 && l.used > 0 && l.used <= l.total, JSON.stringify(l));
  const text = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\nPages inactive:   500.\nPages wired down:   3.\nAnonymous pages:   5.\nPages occupied by compressor:   2.\n';
  assert.equal(macUsed(text), 10 * 16384);
  assert.equal(macUsed('?'), null);
});

test('오류 문구에서 한도 초과와 세션 유실을 가려내고 모델 한도를 읽는다', () => {
  const over: [string, number | null][] = [
    ['Prompt is too long', null],
    ['OpenRouter 400: prompt is too long: 210000 tokens > 200000 maximum', 200_000],
    ["OpenRouter 400: This endpoint's maximum context length is 131072 tokens. However, you requested about 140000 tokens", 131_072],
    ["This model's maximum context length is 32,768 tokens.", 32_768],
    ["Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.", null],
    ['Your input exceeds the context window of this model. Please adjust your input and try again.', null],
    ['The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', 1_048_576],
    ['input length and `max_tokens` exceed context limit: 190000 + 21333 > 200000, decrease input length', 200_000],
    ['context_length_exceeded', null],
    ['OpenRouter 413: Payload Too Large', null],
  ];
  for (const [text, window] of over) assert.deepEqual([broken(text), windowIn(text)], ['overflow', window], text);
  for (const text of ['error: conversation "00000000-0000-4000-8000-000000000000" not found', 'No conversation found with session ID: x', 'session not found: 저장된 API 대화가 없습니다']) assert.equal(broken(text), 'lost', text);
  for (const text of ["You've hit your session limit", 'Request too large for gpt-6 on tokens per min (TPM): Limit 30000', 'OpenRouter 429: Rate limit exceeded', 'OpenRouter 400: temperature is not supported', 'OpenRouter 400: Provider returned error', '중단됨', '기기의 데몬이 재시작되어 실행이 끊겼습니다', undefined]) assert.equal(broken(text), null, text);
  assert.deepEqual([readSize('200K'), readSize('1M'), readSize('1.05M'), readSize('?')], [200_000, 1_000_000, 1_050_000, 0]);
});

test('앞선 데몬이 남긴 실행만 가려낸다', () => {
  const T = 1_700_000_000_000, p = (pid: number, born: number, parent = 1, group = pid, run?: string): Proc => ({ pid, parent, group, born, run });
  const row = { runId: 'run_a', pid: 100, from: T, to: T + 20, tree: [] as { pid: number; born: number }[] }, pids = (r: typeof row, all: Proc[], windows = false) => ours(r, all, windows).map((x) => x.pid);
  // POSIX
  assert.deepEqual(pids(row, [p(100, T - 500)]), [100], 'ps는 초 단위다');
  assert.deepEqual(pids(row, [p(100, T + 60_000)]), [], '번호를 물려받은 다른 프로그램');
  assert.deepEqual(pids(row, [p(100, T + 60_000, 1, 100, 'run_a')]), [100], '시계가 바뀌어도 표시가 있으면 우리 것이다');
  assert.deepEqual(pids(row, [p(100, T, 1, 50)]), [], '그룹을 이끌지 않으면 우리가 띄운 것이 아니다');
  assert.deepEqual(pids(row, [p(103, T + 9), p(102, T + 9, 101), p(101, T + 5, 100, 100), p(100, T)]), [100, 101, 102], '다른 그룹으로 띄운 셸');
  const tree = { ...row, tree: [{ pid: 101, born: T + 100 }, { pid: 102, born: T + 5_000 }] };
  assert.deepEqual(pids(tree, [p(102, T + 5_000), p(104, T + 6_000, 102, 102), p(105, T)]), [102, 104], 'CLI가 죽고 남은 셸');
  assert.deepEqual(pids(tree, [p(100, T + 60_000), p(102, T + 60_000), p(104, T + 61_000, 102)]), [], '모두 번호를 물려받은 것');
  assert.deepEqual(pids(row, [p(110, T + 9_000, 1, 109, 'run_a'), p(111, T, 1, 111, 'run_b')]), [110], '표시로만 찾은 것');
  assert.deepEqual(pids(row, [p(100, T, 1, 100, 'run_a'), p(process.pid, T + 9, 100, 100, 'run_a'), p(120, T + 9, 100, 120, 'run_a')]), [120], '작업이 다시 켠 데몬은 스스로를 멈추지 않는다');
  assert.deepEqual(targets([p(100, T), p(101, T, 100, 100), p(102, T, 101), p(103, T, 1, 99)], undefined, false), [-100, -102, 103], '남이 이끄는 그룹은 그룹째로 멈추지 않는다');
  // Windows
  assert.deepEqual(pids(row, [p(100, T + 10)], true), [100]);
  assert.deepEqual(pids(row, [p(100, T + 900)], true), [], 'Windows는 번호를 곧바로 다시 쓴다');
  assert.deepEqual(pids(tree, [p(101, T + 100, 100, 0), p(102, T + 5_000, 101, 0), p(103, T, 1, 0)], true), [101, 102], '셸이 죽고 남은 CLI');
  assert.deepEqual(pids(tree, [p(101, T + 9_000, 7, 0), p(102, T + 5_100, 7, 0)], true), []);
  assert.deepEqual(targets([p(100, T, 1, 0), p(101, T, 100, 0)], undefined, true), [100, 101]);
  assert.deepEqual(targets([p(100, T), p(101, T, 100, 100), p(102, T, 101)], 100, false), [100, 101, -102], '이 데몬이 속한 그룹은 하나씩 멈춘다');
  const root = p(1, T);
  assert.deepEqual(descendants([root, p(2, T + 5, 1), p(3, T + 9, 2), p(4, T - 5, 1), p(5, T, 9)], [root]).map((x) => x.pid), [2, 3], '부모보다 먼저 태어난 것은 자식이 아니다');
  assert.deepEqual(parseList('  12     1    12 Wed Dec 30 18:59:46 2026    \n', (s) => Date.parse(`${s} UTC`)), [{ pid: 12, parent: 1, group: 12, born: Date.UTC(2026, 11, 30, 18, 59, 46) }]);
  assert.deepEqual(parseList('12 1 0 1700000000123\r\n\r\n', Number), [{ pid: 12, parent: 1, group: 0, born: 1_700_000_000_123 }]);
});

test('사용량은 계정이 다를 때만 나눠 보인다', () => {
  const devices = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase() })), w = (usedPercent: number, resetsAt: number | null = 5_000) => [{ name: '주간', usedPercent, resetsAt }];
  const l = (device: string, backend: string, more: object) => ({ device, backend, windows: w(10), at: 1, ...more });
  const show = (...x: any[]) => accounts(x, devices).map((r) => [r.on.join('+'), r.windows[0]?.usedPercent, !!r.error]);
  assert.deepEqual(show(l('a', 'claude', { account: 'x', at: 9, read: 2 }), l('b', 'claude', { account: 'x', windows: w(12, 9_000), read: 8 }), l('c', 'claude', { account: 'y' })), [['A+B', 12, false], ['C', 10, false]], '더하지 않고 가장 최근 값을 쓴다');
  assert.deepEqual(show(l('a', 'claude', { account: 'x', read: 9, error: '실패' }), l('b', 'claude', { account: 'x', windows: w(12), read: 3 })), [['A+B', 12, false]], '읽지 못한 기기보다 읽은 기기의 값');
  assert.deepEqual(show(l('a', 'claude', {}), l('b', 'claude', {}), l('c', 'claude', { account: 'x' })), [['A', 10, false], ['B', 10, false], ['C', 10, false]], '계정을 모르면 짐작하지 않는다');
  assert.deepEqual(show(l('a', 'agy', {}), l('b', 'agy', { read: 5, windows: w(11) }), l('c', 'agy', { windows: w(10, 6_000) })), [['A+B', 11, false], ['C', 10, false]], '초기화 시각이 같으면 같은 한도다');
  assert.equal(show(l('a', 'agy', { windows: w(0, null) }), l('b', 'agy', { windows: w(0, null) })).length, 2);
});

test('CLI의 출력은 \\n으로만 나눈다', async () => {
  const s = new PassThrough(), got: string[] = [], closed = eachLine(s, (l) => got.push(l)), all = Buffer.from('{"a":"가\u2028나\u2029다\r라"}\r\n\n둘째\n끝');
  for (const b of all) s.write(Buffer.from([b])); // 글자 가운데서 끊겨 온다
  s.end(); await closed;
  assert.deepEqual(got, ['{"a":"가\u2028나\u2029다\r라"}\r', '', '둘째', '끝']);
});
