import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADAPTERS } from '../src/cli/adapters.ts';
import { CLI_IDS, type RunSpec } from '../src/cli/types.ts';
import { EFFORTS } from '../web/backends.js';

const spec = (more: Partial<RunSpec>): RunSpec => ({ runId: 'run_test', backend: 'codex', mode: 'chat', prompt: '할 일', system: '안내', ...more });
const ctx = { access: 'work' as const, newSession: '00000000-0000-4000-8000-000000000000', version: '0.180.0' };

test('총괄과 작업자의 CLI 호출은 같다', () => {
  for (const backend of CLI_IDS) for (const access of ['read', 'work', 'full'] as const) for (const session of [undefined, 'session-1']) {
    const [chat, work] = (['chat', 'work'] as const).map((mode) => ADAPTERS[backend].launch(spec({ backend, mode, session, model: 'm', effort: 'high' }), { ...ctx, access }));
    assert.deepEqual(chat, work, `${backend} ${access} ${session ?? '새 세션'}`);
  }
});

test('codex의 effort는 설치된 버전이 아는 인자로 넘긴다', () => {
  const args = (version: string | null) => ADAPTERS.codex.launch(spec({ effort: 'high' }), { ...ctx, version }).args.join(' ');
  for (const version of ['0.180.0', '0.181.2', 'codex-cli 0.200.0', '1.0.0']) assert.match(args(version), /--effort high/, version);
  for (const version of ['0.179.3', '0.99.0', null]) {
    assert.doesNotMatch(args(version), /--effort/, String(version));
    assert.match(args(version), /model_reasoning_effort="?high/, String(version));
  }
  assert.ok(!EFFORTS.codex.includes('minimal'), '지금 모델들이 거절하는 값');
});
