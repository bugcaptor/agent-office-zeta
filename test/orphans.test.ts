import { cleanup, home } from './helpers.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { reap, track } from '../src/cli/orphans.ts';

const dir = join(home, 'children'), started: number[] = [];
const lives = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const node = (script: string): ChildProcess => { const c = spawn(process.execPath, ['-e', script], { detached: process.platform !== 'win32', stdio: 'ignore', env: { ...process.env, AOZ_RUN: '' } }); started.push(c.pid!); return c; };
async function wait<T>(get: () => T | undefined | false, what: string): Promise<T> {
  for (const end = Date.now() + 20_000; ;) { const v = get(); if (v) return v; if (Date.now() > end) throw new Error(`시간 초과: ${what}`); await new Promise((r) => setTimeout(r, 50)); }
}
cleanup.push(() => { for (const pid of started) try { process.kill(pid, 'SIGKILL'); } catch { /* 끝났다 */ } });

/** CLI처럼 한참 뒤에 다른 그룹으로 명령을 띄운다. */
const CLI = `setTimeout(()=>require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'}),2500);setTimeout(()=>{},60000)`;

for (const dead of [false, true]) test(`다시 켠 데몬이 CLI가 띄운 명령까지 멈춘다 (CLI가 ${dead ? '함께 죽음' : '살아 있음'})`, async () => {
  const before = Date.now(), cli = node(CLI), other = node('setTimeout(()=>{},60000)');
  track(cli, 'run_x', before);
  const file = join(dir, `run_x-${cli.pid}.json`), row = await wait(() => { const r = JSON.parse(readFileSync(file, 'utf8')); return r.tree.length && r; }, '띄운 명령을 적음');
  const command = row.tree.at(-1).pid as number;
  started.push(command);
  assert.ok(lives(command));
  if (dead) {
    cli.kill('SIGKILL'); await once(cli, 'exit');
    assert.ok(!existsSync(file), '끝나면 기록을 지운다');
    mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify(row)); // 데몬도 함께 죽어 지우지 못했다
    assert.ok(lives(command), '명령은 남았다');
  }
  await reap();
  await wait(() => !lives(command) && !lives(cli.pid!), '멈춤');
  assert.ok(lives(other.pid!), '관계없는 프로세스는 둔다');
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.json')), []);
});
