import { home, FakeDevice } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readCharacters, zip } from '../src/hub/character.ts';
import { Characters } from '../src/hub/characters.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';

const png = (n: number): Buffer => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(40, n)]);
const b64 = (n: number): string => png(n).toString('base64');
function open(file = ':memory:') {
  const store = new Store(file), dev = new FakeDevice();
  return { store, chars: new Characters(store, new Engine(store, new Devices(store, dev as any))) };
}

const profile = { seed: 42, archetype: 'elf', colors: { hair: '#abc123', clothes: ['#fff', '#000'] }, appearance: '레거시 외모 힌트',
  spriteRequest: '스프라이트 프롬프트', minimiRequest: '미니미 프롬프트', personalityPrompt: '성격 프롬프트', keyboardSound: 'topre', note: '설명', futureFlag: false };
const extensions = JSON.parse('{"__proto__":{"version":1},"futureExtension":[1,null,false,{"x":"y"}],"constructor":"compatibility metadata"}');

test('캐릭터 프로필: 생성과 부분 수정, DB 재접속 및 zip 재가져오기에서 모든 호환 입력을 유지한다', () => {
  const file = join(home, 'profile.db');
  const first = open(file);
  const { id } = first.chars.create({ name: '도담', role: '기획자', look: '노란 스카프', profile, extensions, portrait_extra: '추가 이미지 프롬프트\n두 번째 줄',
    assets: { sprite: b64(1), minimi: b64(2) }, avatarPngBase64: b64(3), created_at: 0, id: '입력으로 바꿀 수 없는 값' });
  assert.deepEqual([first.chars.get(id).name, first.chars.get(id).role, first.chars.get(id).look], ['도담', '기획자', '노란 스카프']);
  assert.ok(first.chars.get(id).created_at > 0);
  assert.deepEqual(readFileSync(first.chars.avatarFile(id)), png(3));
  first.chars.update(id, { role: '프로그래머', look: '', profile: { ...profile, note: '수정한 메모' }, assets: { sprite: null } });
  first.store.close();

  const { store, chars } = open(file);
  const detail = chars.detail(id);
  assert.deepEqual([detail.character.name, detail.character.role, detail.character.look], ['도담', '프로그래머', '']);
  assert.equal(detail.portrait_extra, '추가 이미지 프롬프트\n두 번째 줄');
  assert.deepEqual(detail.profile, { ...profile, note: '수정한 메모' });
  assert.deepEqual(detail.extensions, extensions);
  assert.deepEqual(detail.assets, { minimi: b64(2) });
  assert.equal(({} as any).version, undefined, '확장 키를 객체 프로토타입으로 적용하지 않는다');
  const bundle = readCharacters('character.zip', zip([chars.export(id)]))[0].bundle!;
  assert.equal(bundle.profile.portraitRequest, '', '비운 외모가 레거시 힌트로 되돌아가지 않는다');
  assert.equal(bundle.portraitPngBase64, b64(3));
  assert.equal(bundle.aozPortraitExtra, detail.portrait_extra);
  const restored = chars.detail(chars.import(bundle).id);
  for (const k of ['profile', 'extensions', 'assets', 'portrait_extra'] as const) assert.deepEqual(restored[k], detail[k]);
  assert.equal(restored.character.look, '');
  store.close();
});

test('캐릭터 프로필: 이전 파일의 타입, 외모 힌트, 이미지와 다른 확장값은 정보만 수정해도 남는다', () => {
  const { store, chars } = open();
  const legacy = { kind: 'agent-office.character', schemaVersion: 1, profile: { ...profile, role: '  서기'.repeat(100) + '  ', name: '레거시' },
    aozPortraitExtra: { legacyCollision: true }, unknown: null, spritePngBase64: b64(4), minimiPngBase64: b64(5) };
  const { id, look, role } = chars.import(legacy);
  assert.equal(look, profile.appearance);
  assert.match(role, /…$/, 'AOZ 표시 길이를 제한해도 호환 원문은 남긴다');
  assert.deepEqual(JSON.parse(chars.export(id).data.toString()), legacy);
  assert.throws(() => chars.update(id, { name: '오류로 저장되지 않음', portrait_extra: '충돌' }), /함께 쓸 수 없습니다/);
  assert.equal(chars.get(id).name, '레거시');
  chars.update(id, { name: '기존 정보를 유지', profile: { ...chars.detail(id).profile, note: null } });
  assert.deepEqual(JSON.parse(chars.export(id).data.toString()), { ...legacy, profile: { ...legacy.profile, name: '기존 정보를 유지', note: null } });
  chars.update(id, { portrait_extra: '이제 입력 가능', extensions: { unknown: null } });
  assert.deepEqual(chars.detail(id).extensions, { unknown: null });
  assert.equal(chars.detail(id).portrait_extra, '이제 입력 가능');
  store.close();
});

test('캐릭터 프로필: 잘못된 호환 데이터나 사진은 먼저 거절하고 기존 정보·사진은 바꾸지 않는다', () => {
  const { store, chars } = open();
  const root = join(home, 'characters');
  const folders = () => existsSync(root) ? readdirSync(root).sort() : [];
  const before = folders();
  assert.throws(() => chars.create({ name: '입력 실패', avatarPngBase64: 'aGk=' }), /PNG가 아닙니다/);
  assert.throws(() => chars.create({ name: '입력 실패', avatarPngBase64: b64(1) }, png(2)), /하나만/);
  assert.throws(() => chars.create({ name: '입력 실패', assets: { sprite: 'A'.repeat(1_500_000) } }), /1MB/);
  assert.deepEqual(chars.list(), []);
  assert.deepEqual(folders(), before);
  const { id } = chars.create({ name: '시안 적용', portrait_extra: '그대로 보존' }, png(6));
  assert.throws(() => chars.update(id, { name: '입력 실패', profile: { name: '탈출' }, portrait_extra: '' }), /별도 항목/);
  assert.throws(() => chars.update(id, { name: '입력 실패', extensions: { minimiPngBase64: b64(1) } }), /별도 항목/);
  assert.throws(() => chars.update(id, { name: '입력 실패', assets: { minimi: 'aGk=' } }), /PNG가 아닙니다/);
  assert.equal(chars.get(id).name, '시안 적용');
  assert.equal(chars.detail(id).portrait_extra, '그대로 보존');
  assert.deepEqual(readFileSync(chars.avatarFile(id)), png(6));
  const original = join(root, id, 'original.json');
  writeFileSync(original, '{');
  assert.throws(() => chars.update(id, { name: '입력 실패', portrait_extra: '원본을 덮을 수 없음' }), /보관한 캐릭터 정보를 읽을 수 없습니다/);
  assert.equal(readFileSync(original, 'utf8'), '{');
  assert.equal(chars.get(id).name, '시안 적용');
  store.close();
});
