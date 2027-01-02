import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
import { eventually, fixture, root, type Daemon } from './fixture.ts';

// 시안 시험이 함께 쓰는 생성 미디어와 작업자 대역

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
export const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>\n';

/** 한 가지 색의 진짜 PNG */
export function png(width: number, height: number, rgb: number[]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  const line = Buffer.from([0, ...Array.from({ length: width }, () => rgb).flat()]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => line)))), chunk('IEND', Buffer.alloc(0))]);
}
export function wav(): Buffer {
  const out = Buffer.alloc(844);
  out.write('RIFF'); out.writeUInt32LE(836, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(8000, 24); out.writeUInt32LE(8000, 28); out.writeUInt16LE(1, 32); out.writeUInt16LE(8, 34); out.write('data', 36); out.writeUInt32LE(800, 40); out.fill(128, 44);
  return out;
}
export const webm = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIoEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE0TbuMU6uEHFO7a1OsggIS7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiEB5AAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYgd8tIhy6x5/JyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBILqBEpqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjMuMTYuMTAwc3PWY8CLY8WIHfLSIcusefxnyKFFo4dFTkNPREVSRIeUTGF2YzYzLjI0LjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjQwMDAwMDAwMAAfQ7Z12OeBAKO8gQAAgNACAJ0BKiAAEgAARwiFhYiFhIgCAgJ1qgP4AgghKZ5w/vtol/89M15g/yc//bkf7cj/bkf/tsIAo5WBAMgAsQEAARAQABgAGFgv9AAIcAAcU7trkbuPs4EAt4r3gQHxggG18IED', 'base64');

/**
 * 정해 준 차례대로 일하는 작업자. 한 턴에 한 걸음씩, 파일을 만들고 셸 명령을 돌린 뒤 정해 준 블록이나 보고로 끝낸다.
 * {path}, {id}, {markdown}은 바로 앞의 결과에서, {verify}는 기기가 알려 준 확인용 폴더에서 채운다.
 */
const WORKER = `
const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
(async () => {
  const args = process.argv.slice(2), gates = process.env.AOZ_FIXTURE_GATES, flag = (n) => args.includes(n) ? args[args.indexOf(n) + 1] : undefined;
  if (args.includes('--version')) return console.log('9.9.9');
  if (args[0] === 'auth') return console.log('{"loggedIn":true}');
  let prompt = '';
  for await (const c of process.stdin.setEncoding('utf8')) prompt += c;
  const session = flag('--resume') ?? flag('--session-id'), emit = (e) => console.log(JSON.stringify(e));
  emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-haiku-5-5', permissionMode: 'auto', cwd: process.cwd() });
  const finish = (result) => emit({ type: 'result', subtype: 'success', session_id: session, result });
  const fence = (list) => '\\n\\n\`\`\`aoz\\n' + list.map((a) => JSON.stringify(a)).join('\\n') + '\\n\`\`\`';
  if (!/^End your final message with a fenced aoz block/m.test(prompt)) {
    const shown = /!\\[[^\\]]*\\]\\(<[^>]+>\\)/.exec(prompt.slice(prompt.lastIndexOf('<event>')));
    writeFileSync(join(gates, 'lead.txt'), prompt);
    // 사람이 첨부하며 가져오라고 하면 메시지의 링크에서 id를 읽어 모두 가져온다.
    const person = /<person message="#\\d+">\\n([^]*?)\\n<\\/person>/.exec(prompt)?.[1] ?? '';
    if (person.startsWith('첨부를 가져와')) {
      writeFileSync(join(gates, 'lead-asked.txt'), prompt);
      return finish('첨부를 가져옵니다.' + fence([{ do: 'aoz', run: 'artifact list' }, ...[...person.matchAll(/\\/artifacts\\/([0-9a-f]{32})\\//g)].map((m) => ({ do: 'aoz', run: 'artifact get', args: { id: m[1] } }))]));
    }
    if (prompt.includes('aoz artifact get ')) writeFileSync(join(gates, 'lead-got.txt'), prompt);
    return finish(shown ? '시안을 받았습니다.\\n\\n' + shown[0] : '확인했습니다.');
  }
  const file = join(gates, session + '.json'), told = /^PROGRAM (.+)$/m.exec(prompt);
  const state = existsSync(file) ? JSON.parse(readFileSync(file)) : { at: 0, ...JSON.parse(told[1]) };
  const step = state.steps[state.at++], last = (k) => [...prompt.matchAll(new RegExp('"' + k + '":("(?:[^"\\\\\\\\]|\\\\\\\\.)*")', 'g'))].map((m) => JSON.parse(m[1])).at(-1);
  const known = { verify: /OUTSIDE the task checkout: ("[^\\n]*?")\\. Use/.exec(prompt)?.[1], path: last('path'), id: last('id'), markdown: last('markdown') };
  if (known.verify) known.verify = JSON.parse(known.verify);
  const fill = (v) => typeof v === 'string' ? v.replace(/\\{(verify|path|id|markdown)\\}/g, (_, k) => known[k]) : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
  writeFileSync(join(gates, state.name + '-' + state.at + '.txt'), prompt);
  writeFileSync(file, JSON.stringify(state));
  for (const [from, to] of fill(step.copy ?? [])) copyFileSync(from, to);
  for (const [to, text] of fill(step.write ?? [])) writeFileSync(to, text);
  for (const [cmd, ...rest] of fill(step.run ?? [])) writeFileSync(join(gates, state.name + '-run.txt'), execFileSync(cmd === 'node' ? process.execPath : cmd, rest, { encoding: 'utf8' }));
  finish('걸음 ' + state.at + ' ' + (fill(step.say) ?? '') + fence(fill(step.block ?? [{ do: 'task.result', status: 'success' }])));
})().catch((e) => { console.error(e); process.exitCode = 1; });
`;

export interface Step { copy?: [string, string][]; write?: [string, string][]; run?: string[][]; say?: string; block?: object[] }
export const put = (file: string, more = {}) => ({ do: 'aoz', run: 'artifact put', args: { file, ...more } });
export const get = (id: string) => ({ do: 'aoz', run: 'artifact get', args: { id } });

/** AI CLI만 대역인 작업자와 그 결과를 보는 도구 */
export function setup(t: TestContext) {
  const f = fixture(t), script = join(f.home, 'worker.cjs');
  writeFileSync(script, WORKER);
  f.shim('claude', script);
  const folder = (name: string): string => { const path = join(f.home, name); mkdirSync(path); return realpathSync(path); };
  const task = async (hub: Daemon, pid: string, label: string, name: string, steps: Step[], more: object = {}): Promise<number> =>
    (await hub.api('POST', `/projects/${pid}/tasks`, { folder: label, title: name, instructions: `PROGRAM ${JSON.stringify({ name, steps })}`, ...more })).id;
  const settled = (hub: Daemon, id: number) => eventually(async () => { const { task } = await hub.api('GET', `/tasks/${id}`); return ['done', 'integration', 'blocked', 'failed', 'stopped'].includes(task.status) && task.goal?.reason !== '데몬 명령의 결과를 기다립니다' && task; }, `작업 ${id} 종료`, 30_000);
  const said = (name: string, turn: number): string => readFileSync(join(f.gates, `${name}-${turn}.txt`), 'utf8');
  const aoz = async (hub: Daemon, ...args: string[]): Promise<any> => JSON.parse((await promisify(execFile)(process.execPath, [join(root, 'bin/aoz.mjs'), ...args], { env: { ...f.env, AOZ_HOME: hub.data, AOZ_PORT: new URL(hub.origin).port } })).stdout);
  return { f, folder, task, settled, said, aoz };
}
export const view = (text: string): any => JSON.parse(/artifact (?:put|get)[^\n]* →\n(\{.*\})/.exec(text)![1]);
