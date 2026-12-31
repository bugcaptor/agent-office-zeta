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
  const path = join(gates, `${name}.started`);
  writeFileSync(path + '.tmp', JSON.stringify(value));
  renameSync(path + '.tmp', path);
};
async function gate(name) {
  for (const deadline = Date.now() + 20_000; !existsSync(join(gates, `${name}.release`));) {
    assert.ok(Date.now() < deadline, `fixture gate timed out: ${name}`);
    await sleep(20);
  }
}

async function main() {
  if (args.includes('--version')) { console.log('9.9.9'); return; }
  let prompt = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
  const resumed = flag('--resume'), session = resumed ?? flag('--session-id'), permissionMode = flag('--permission-mode');
  const cwd = realpathSync(process.cwd());
  emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-haiku-5-5', permissionMode, cwd });
  const finish = (result) => emit({ type: 'result', subtype: 'success', session_id: session, result });
  const report = (body, status = 'success', verify) => finish(`${body}\n\n\`\`\`aoz\n${JSON.stringify({ do: 'task.result', status })}${verify === undefined ? '' : `\n${JSON.stringify({ do: 'worktree.verify', passed: verify })}`}\n\`\`\``);
  if (!permissionMode) {
    const message = [...prompt.matchAll(/<person message="#\d+">\n([^]*?)\n<\/person>/g)].at(-1)?.[1];
    const action = /^Delegate fixture: ([a-z-]+)$/.exec(message ?? '');
    if (action) return finish('작업을 맡겼습니다.\n\n```aoz\n' + JSON.stringify({ do: 'task.start', folder: 'repo', title: '대화로 맡긴 작업', instructions: `Fixture job: ${action[1]}` }) + '\n```');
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
    return report(`Verified ${file}`, 'success', true);
  }
  mark(job, { cwd, runId: process.env.AOZ_RUN, session, resumed, prompt });
  if (job === 'hold' || job === 'worker-stop') await gate(job);
  if (job === 'serial-commit') {
    assert.equal(readFileSync('left.txt', 'utf8'), 'scoped recover\n');
    assert.equal(readFileSync('src/right.txt', 'utf8'), 'scoped right\n');
    git('commit', '-qm', 'Fixture: scoped edits only', '--only', '--', 'left.txt', 'src/right.txt');
  }
  if (job === 'fail-release') return report('테스트 실패로 릴리스하지 못했습니다.', 'failed');
  if (job === 'worker-stop') return report('작업을 안전하게 중단했습니다.', 'stopped');
  report(`완료 응답: ${job}`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
