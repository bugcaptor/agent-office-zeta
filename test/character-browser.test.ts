import { home } from './helpers.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RunSpec } from '../src/cli/types.ts';
import { saveConfig } from '../src/config.ts';
import { Device, type DeviceInfo } from '../src/device/device.ts';
import { HubLink } from '../src/device/link.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { composePortraitPrompt, portraitPrompt } from '../web/prompt.js';
import { chromeSession, eventually } from './chat-chrome.ts';

const chrome = process.env.AOZ_TEST_CHROME;
const fixture = readFileSync(new URL('../web/default-avatar.jpg', import.meta.url));
const portraitFile = join(home, 'photo.jpg');

class ImageDevice extends Device {
  specs: RunSpec[] = [];
  override info(): DeviceInfo {
    return { ...super.info(), name: '시안 테스트 기기', backends: [
      { id: 'codex', label: 'Codex', kind: 'cli', ready: true, detail: '1.0', image: true },
      { id: 'agy', label: 'Antigravity', kind: 'cli', ready: true, detail: '1.0' },
    ] };
  }
  override async call(method: string, params: any): Promise<unknown> {
    if (method === 'run.start') this.specs.push(params);
    if (method === 'limits.get') return { windows: [], at: Date.now(), now: Date.now() };
    return null;
  }
  finish(spec: RunSpec, error?: string) {
    if (!error) this.onEvent(spec.runId, 1, { t: 'image', data: fixture.toString('base64') });
    this.onEvent(spec.runId, error ? 1 : 2, { t: 'end', text: '', ok: !error, error });
  }
}

test('기본 프롬프트는 기존 스타일과 작성 중인 외형을 반영하고 추가 프롬프트는 별도로 합친다', () => {
  const form = { name: ' 새벽 ', role: 'engineer', look: '청록색 머리', profile: { archetype: 'elf', colors: { hair: '#024' }, personalityPrompt: '대화 전용 정보' }, portrait_extra: '구름 배경\n창가 빛' };
  const base = portraitPrompt(form);
  assert.match(base, /PC-98 era/);
  assert.match(base, /새벽, an engineer/);
  assert.match(base, /elf/);
  assert.match(base, /#024/);
  assert.match(base, /청록색 머리/);
  assert.doesNotMatch(base, /대화 전용 정보|구름 배경/);
  assert.equal(composePortraitPrompt(form), `${base}\n\n구름 배경\n창가 빛`);
  assert.equal(composePortraitPrompt({ ...form, portrait_extra: '' }), base);
  assert.match(composePortraitPrompt({ ...form, name: '하루' }), /하루[^]*\n\n구름 배경\n창가 빛$/);
});

test('Chrome: 작성·복사·시안 실패와 재시도·선택·저장·수정·업로드 적용', { timeout: 50_000, skip: !chrome }, async (t) => {
  writeFileSync(portraitFile, fixture);
  saveConfig({ setup: true });
  const store = new Store(), device = new ImageDevice(), devices = new Devices(store, device), engine = new Engine(store, devices);
  const hub = new HttpHub({ store, device, devices, engine, link: new HubLink(device) }, 0);
  t.after(() => { engine.pause(); hub.close(); store.close(); });
  await hub.listen(true);
  engine.start();
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  await chromeSession(chrome!, join(home, 'chrome-character'), async ({ send, js, errors }) => {
    // The browser's clipboard boundary is mocked so it cannot overwrite the host clipboard.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (text) => { window.fixtureClipboard = text; }}});` });
    await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 920, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${origin}/characters` });
    const button = (label: string) => `[...document.querySelectorAll('main button')].find(e => e.textContent.trim() === ${JSON.stringify(label)})`;
    const click = (label: string) => eventually(() => js(`(() => { const e = ${button(label)}; if(!e || e.disabled) return false; e.click(); return true; })()`), label);
    const field = (label: string) => `[...document.querySelectorAll('main label.field')].find(e => e.firstElementChild.textContent === ${JSON.stringify(label)})?.querySelector('input, textarea, select')`;
    const set = (label: string, value: string, type = 'input') => js(`(() => { const e = ${field(label)}; e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event(${JSON.stringify(type)}, {bubbles:true})); })()`);
    const value = (label: string) => js(`(${field(label)})?.value`);
    await click('새 캐릭터');
    await eventually(() => value('전체 이미지 프롬프트'), '전체 프롬프트가 생성 전 보임');
    assert.equal(await js(`(${button('시안 생성')}).disabled`), true);
    assert.equal(await js(`(${field('생성 도구와 기기')}).options.length`), 2, '설치만 된 agy 미노출');
    await set('이름', '하루'); await set('역할', 'engineer'); await set('외모', '청록색 머리');
    await js(`document.querySelector('.character-advanced').open = true`);
    await set('종족 / 캐릭터 유형', 'elf'); await set('색상 팔레트', '{"hair":"#024"}');
    await set('기타 프로필 필드 (JSON)', '{"custom":{"works":true}}');
    await set('파일 확장 필드 (JSON)', '{"extra":[1,null]}');
    await set('추가 이미지 프롬프트', '구름 배경\n창가 빛');
    const full = await value('전체 이미지 프롬프트');
    assert.match(full, /하루, an engineer/); assert.match(full, /#024/); assert.match(full, /구름 배경\n창가 빛$/);
    await click('전체 프롬프트 복사');
    await eventually(async () => await js('window.fixtureClipboard') === full, '클립보드에 전달한 텍스트');
    await set('생성 도구와 기기', `${device.id} codex`, 'change');
    await click('시안 생성');
    await eventually(() => device.specs[0], '첫 시안 요청');
    const first = device.specs[0];
    assert.equal(first.prompt, full);
    assert.equal(store.all('SELECT * FROM characters').length, 0, '시안은 캐릭터를 저장하지 않음');
    await eventually(() => js(`document.querySelector('.drafts .running')?.textContent`), '생성 중 상태');
    device.finish(first, '격리된 실패 원인');
    await eventually(() => js(`document.querySelector('.drafts .failed')?.textContent === '격리된 실패 원인'`), '실패 원인');
    await click('다시 시도');
    const second = await eventually(() => device.specs[1], '두 번째 시안 요청');
    assert.equal(second.prompt, full);
    device.finish(second);
    await click('이 시안 선택');
    await eventually(() => js(`document.querySelector('img[alt="저장할 사진 미리보기"]')?.naturalWidth`), '선택한 시안 미리보기');
    await click('만들기');
    const cid = await eventually(() => store.one<{ id: string }>('SELECT id FROM characters')?.id, '캐릭터 생성');
    await eventually(() => js(`location.pathname === '/characters/${cid}' && document.querySelector('.character-top h1')?.textContent === '하루'`), '편집 화면').catch(async (e) => {
      throw new Error(`${e.message}: ${await js('[location.pathname, document.body.innerText].join(" ")')}\n${errors.join('\n')}`);
    });
    const original = store.character(cid)!.avatar;
    assert.ok(original);
    assert.equal(await value('추가 이미지 프롬프트'), '구름 배경\n창가 빛');
    await set('이름', '새벽'); await set('외모', '둥근 안경');
    assert.match(await value('전체 이미지 프롬프트'), /새벽[^]*둥근 안경[^]*구름 배경\n창가 빛$/);
    await click('저장');
    await eventually(() => store.character(cid)?.name === '새벽', '변경 저장');
    await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 800, deviceScaleFactor: 1, mobile: true });
    await send('Page.reload');
    await eventually(() => js(`document.querySelector('main h1')?.textContent === '새벽'`), '모바일 재로드');
    assert.equal(await value('외모'), '둥근 안경');
    assert.equal(await value('추가 이미지 프롬프트'), '구름 배경\n창가 빛');
    assert.equal(await value('기타 프로필 필드 (JSON)').then(JSON.parse).then((v) => v.custom.works), true);
    const layout = await js(`(() => {const e=document.querySelector('main'); return [e.clientWidth, e.scrollWidth, getComputedStyle(document.querySelector('.character-columns')).gridTemplateColumns.split(' ').length]})()`);
    assert.ok(layout[1] <= layout[0] + 1, `가로 스크롤: ${layout}`); assert.equal(layout[2], 1);
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '.portrait-editor input[type=file]' });
    await send('DOM.setFileInputFiles', { nodeId, files: [portraitFile] });
    await eventually(() => js(`document.querySelector('img[alt="올린 사진 미리보기"]')?.naturalWidth`), '업로드 미리보기');
    assert.equal(store.character(cid)!.avatar, original, '적용 전 원래 사진 유지');
    await click('이 사진 적용');
    await eventually(() => store.character(cid)!.avatar !== original, '사진 적용');
    assert.deepEqual(errors, []);
  });
});
