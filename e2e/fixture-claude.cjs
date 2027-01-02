// A local stream-json Claude stand-in. The daemon still resolves, spawns, parses and cancels a real subprocess.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const args = process.argv.slice(2), gates = process.env.AOZ_FIXTURE_GATES;
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const emit = (event) => console.log(JSON.stringify(event));
const git = (...args) => execFileSync(process.env.AOZ_FIXTURE_GIT, args, { encoding: 'utf8', timeout: 5000 }).trim();
const mark = (name, value) => {
  const path = join(gates, `${name}.started`), draft = `${path}.${process.pid}.tmp`; // 같은 이름의 작업이 함께 시작해도 서로의 파일을 옮기지 않는다.
  writeFileSync(draft, JSON.stringify(value));
  renameSync(draft, path);
};
async function gate(name) {
  for (const deadline = Date.now() + 20_000; !existsSync(join(gates, `${name}.release`));) {
    assert.ok(Date.now() < deadline, `fixture gate timed out: ${name}`);
    await sleep(20);
  }
}

async function main() {
  if (args.includes('--version')) { console.log('9.9.9'); return; }
  if (args[0] === 'auth') { const out = existsSync(join(gates, 'signed-out')); console.log(JSON.stringify({ loggedIn: !out })); process.exitCode = out ? 1 : 0; return; }
  let prompt = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
  const resumed = flag('--resume'), session = resumed ?? flag('--session-id'), permissionMode = flag('--permission-mode');
  const cwd = realpathSync(process.cwd());
  emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-haiku-5-5', permissionMode, cwd });
  const finish = (result) => emit({ type: 'result', subtype: 'success', session_id: session, result });
  const report = (body, status = 'success') => finish(`${body}\n\n\`\`\`aoz\n${JSON.stringify({ do: 'task.result', status })}\n\`\`\``);
  // The lead and its workers run with the same arguments; only the prompt tells them apart.
  if (!/^End your final message with a fenced aoz block/m.test(prompt)) {
    const message = [...prompt.matchAll(/<person message="#\d+">\n([^]*?)\n<\/person>/g)].at(-1)?.[1];
    const actions = (body, list) => finish(`${body}\n\n\`\`\`aoz\n${list.map((a) => JSON.stringify(a)).join('\n')}\n\`\`\``);
    // 데몬이 아무 때나 부르는 구독 한도 조회(`claude -p /usage`)는 총괄의 실행이 아니다.
    if (!args.includes('/usage')) mark('lead', { cwd, args, runId: process.env.AOZ_RUN, prompt });
    if (prompt.includes('The host will soon replace this conversation')) return existsSync(join(gates, 'no-summary')) ? finish('요약 블록을 빠뜨린 답')
      : finish(`${'```'}aoz\n${JSON.stringify({ do: 'memory.save', key: '색', type: 'rule', description: '사용자는 초록을 좋아한다', body: '초록' })}\n${'```'}\n\n${'```'}summary\n요약: 초록 단추를 만들기로 했다\n${'```'}`);
    const follow = { 'partial-release': 'Fixture job: release-finished' };
    const decisions = [...prompt.matchAll(/^task (\d+) "([^\n]*)" \([^\n]+?\) (\w+) \(run run_\w+\)/gm)].flatMap(([, task, title, outcome]) =>
      outcome === 'integration' && title === '자동 통합' ? [{ do: 'aoz', run: 'task integrate', args: { task: Number(task) } }]
        : outcome === 'review' && title === 'unclear' ? [{ do: 'task.done', task: Number(task), reason: '실제 결과를 직접 확인함' }]
        : (outcome === 'partial' || outcome === 'review') && follow[title] ? [{ do: 'task.send', task: Number(task), text: follow[title] }] : []);
    if (decisions.length) return actions('결과를 보고 다음 일을 정했습니다.', decisions);
    const action = /^Delegate fixture: ([a-z-]+)$/.exec(message ?? '');
    if (action) return actions('작업을 맡겼습니다.', [{ do: 'task.start', folder: 'repo', title: '대화로 맡긴 작업', instructions: `Fixture job: ${action[1]}` }]);
    if (message === '이어지는 작업 맡기기') return actions('두 작업을 맡겼습니다.', [
      { do: 'task.start', as: 'first', folder: 'repo', title: '앞 작업', instructions: 'Fixture job: hold' },
      { do: 'task.start', folder: 'repo', title: '뒤 작업', instructions: 'Fixture job: after', dependsOn: ['first'] },
      { do: 'task.send', task: 'first', text: '덧붙인 지시' },
    ]);
    if (message === '빈 답') return finish('');
    if (message === '브라우저 첫 메시지') {
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '스트리밍 중' } } });
      await gate('chat');
    }
    return finish(message ? `${resumed ? '이어서' : '처음'}: ${message}` : '작업 결과를 받았습니다.');
  }
  const job = /^Fixture job: ([a-z-]+)$/m.exec(prompt)?.[1];
  assert.ok(job, 'missing fixture job in worker prompt');
  const isolated = /^edit-([a-z]+)$/.exec(job)?.[1];
  if (isolated) {
    const file = `${isolated}.txt`;
    assert.match(cwd, /[\\/]\.worktrees[\\/]/, 'do not write to an original checkout');
    writeFileSync(file, `after ${isolated}\n`);
    mark(job, { cwd, branch: git('branch', '--show-current'), runId: process.env.AOZ_RUN });
    await gate(job);
    assert.equal(readFileSync(file, 'utf8'), `after ${isolated}\n`);
    git('add', '--', file);
    git('commit', '-qm', `Fixture: ${job}`);
    return report(`Verified ${file}`);
  }
  mark(job, { cwd, runId: process.env.AOZ_RUN, session, resumed, prompt });
  if (job === 'hold' || job === 'worker-stop') await gate(job);
  if (job === 'draw') {
    writeFileSync('draw.png', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(300_000, 7)]));
    return report(execFileSync(process.execPath, [join(__dirname, '../bin/aoz.mjs'), 'artifact', 'put', './draw.png'], { encoding: 'utf8', timeout: 15_000 }));
  }
  if (job === 'fail-release') return report('테스트 실패로 릴리스하지 못했습니다.', 'failed');
  if (job === 'partial-release') return report('준비만 끝냈고 검증을 실행하지 않았습니다.', 'partial');
  if (job === 'unclear') return finish('결과 블록 없이 끝난 보고');
  if (job === 'worker-stop') return report('작업을 안전하게 중단했습니다.', 'stopped');
  report(`완료 응답: ${job}`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
