// A local pi stand-in with pi's own session rules: --session needs an existing session, --session-id creates one.
const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const args = process.argv.slice(2), flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const emit = (event) => console.log(JSON.stringify(event)), file = (id) => join(process.env.AOZ_FIXTURE_GATES, `pi-${id}.session`);
async function main() {
  if (args.includes('--version')) return console.log('1.12.0');
  if (args.includes('--list-models')) return console.log('provider model context max-out thinking images\nlocal   small 200K    8K      no       no');
  let prompt = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
  const resumed = flag('--session'), id = resumed ?? flag('--session-id');
  if (resumed && !existsSync(file(resumed))) { console.error(`No session found matching '${resumed}'`); process.exitCode = 1; return; }
  writeFileSync(file(id), '');
  const text = `${resumed ? '이어서' : '처음'}: ${/<earlier_conversation>/.test(prompt) ? '앞 대화 있음' : '앞 대화 없음'}`;
  emit({ type: 'message_end', message: { role: 'assistant', provider: 'local', model: 'small', stopReason: 'stop', content: [{ type: 'text', text }], usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, totalTokens: 15 } } });
  emit({ type: 'agent_end' });
}
main();
