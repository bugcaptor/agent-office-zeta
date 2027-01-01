import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, root } from './fixture.ts';

test('task start 위치 인자는 폴더를 지정해도 생략해도 지시와 구분한다', { timeout: 30_000 }, async (t) => {
  const f = fixture(t), hub = await f.daemon('hub');
  const device_id = (await hub.api('GET', '/state')).devices[0].id;
  const folders = [];
  for (const label of ['primary', 'other']) {
    const path = join(f.home, label);
    mkdirSync(path);
    const { id } = await hub.api('POST', `/devices/${device_id}/call`, { method: 'folders.add', params: { path, access: 'work' } });
    folders.push({ device_id, folder_id: id, label });
  }
  const { id } = await hub.api('POST', '/projects', { name: '위치 인자', backend: 'claude', folders });
  await hub.api('PUT', '/task-queue', { paused: true });
  const start = (...args: string[]) => {
    const result = JSON.parse(execFileSync(process.execPath, [join(root, 'bin/aoz.mjs'), 'task', 'start', ...args], {
      env: { ...f.env, AOZ_HOME: hub.data, AOZ_PORT: new URL(hub.origin).port }, encoding: 'utf8', timeout: 5000,
    }));
    return [result.folder, result.title];
  };
  assert.deepEqual(start(id, 'other', '직접 지정'), ['other', '직접 지정']);
  assert.deepEqual(start('--project', id, 'other', '혼합 지정'), ['other', '혼합 지정']);
  assert.deepEqual(start(id, '--folder', 'other', '옵션 지정'), ['other', '옵션 지정']);
  assert.deepEqual(start(id, '자동 선택'), ['primary', '자동 선택']);
});
