import { home } from './helpers.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveConfig } from '../src/config.ts';
import { Device } from '../src/device/device.ts';
import { HubLink } from '../src/device/link.ts';
import { Devices } from '../src/hub/devices.ts';
import { Engine } from '../src/hub/engine.ts';
import { Store } from '../src/hub/store.ts';
import { HttpHub } from '../src/server/http.ts';
import { DaemonUpdates, isGitRequest, type GitRequest, type UpdateView } from '../src/update/daemon.ts';
import { VERSION } from '../src/util.ts';
import { chromeSession, eventually } from './chat-chrome.ts';

const chrome = process.env.AOZ_TEST_CHROME;
const original = 'a'.repeat(40), candidate = { sha: 'b'.repeat(40), version: VERSION }, code = 'A'.repeat(22);
const source = '/fixture/checkout with spaces', remote = 'ssh://git@fixture.invalid/project.git';

// Render the real page and exercise its real HTTP handlers without fetching a remote or invoking the updater.
class FixtureUpdates extends DaemonUpdates {
  override readonly managed = true;
  override view: UpdateView = {
    managed: true, current: VERSION, latest: null, policy: 'manual', phase: 'unchecked', checkedAt: null, scheduled: null, detail: null,
    git: { source: null, remote: null, branch: null, tracking: null, mode: 'manual', intervalMinutes: 30, currentSha: original,
      latest: null, checkedAt: null, phase: 'unchecked', detail: null, scheduled: null, approvalRequired: false, lastResult: null },
  };
  readonly seen: GitRequest[] = [];
  constructor() { super({ blocker: () => null, pause: () => {}, close: () => {}, activate: async () => {} }); }
  override async request(input: unknown): Promise<UpdateView> {
    assert.ok(isGitRequest(input));
    this.seen.push(input);
    const g = this.view.git!;
    if (input.action === 'git-check') Object.assign(g, { latest: candidate, tracking: g.branch || 'release', checkedAt: Date.now(), approvalRequired: true, phase: 'approval' });
    if (input.action === 'git-config') Object.assign(g, { source: input.source, branch: input.branch, mode: input.mode, intervalMinutes: input.intervalMinutes, remote });
    if (input.action === 'git-apply') Object.assign(g, { scheduled: candidate, phase: 'waiting', detail: '실행 중인 작업이 끝나기를 기다립니다.' });
    if (input.action === 'git-cancel') Object.assign(g, { scheduled: null, phase: 'approval', detail: null });
    this.onChange();
    return this.view;
  }
}

class FixtureLink extends HubLink {
  linked = false;
  override status() { return this.linked ? { url: 'http://127.0.0.1:12299', lan: false, state: 'connecting' as const, error: null } : super.status(); }
}

test('Chrome: Git 공급원 승인, 기본 브랜치 확인, 동일 버전 SHA 예약·취소, 로컬 전용 제어', { skip: !chrome, timeout: 50_000 }, async (t) => {
  saveConfig({ setup: true });
  const store = new Store(), device = new Device(), devices = new Devices(store, device), link = new FixtureLink(device);
  const updates = device.updates = new FixtureUpdates(), engine = new Engine(store, devices);
  const hub = new HttpHub({ store, device, devices, engine, link }, 0);
  updates.onChange = () => hub.broadcast({ type: 'devices' });
  t.after(() => { hub.close(); store.close(); });
  await hub.listen(true);
  const port = (hub['servers'].get('127.0.0.1')!.server.address() as { port: number }).port;
  const paired = devices.newCode();
  const info = device.info();
  devices.pair(paired.code, { ...info, id: 'dev_remote', name: '원격 기기', update: { ...updates.view, git: { ...updates.view.git!, source: '/secret/local-path', remote: 'ssh://secret.invalid/project', latest: candidate } } });

  await chromeSession(chrome!, join(home, 'chrome-git-update'), async ({ send, js, errors }) => {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/devices` });
    const local = '.device:not(.off) .update', paired = '.device.off .update';
    const button = (label: string, area = local) => `[...document.querySelectorAll(${JSON.stringify(`${area} button`)})].find(e => e.textContent.trim() === ${JSON.stringify(label)})`;
    const click = (label: string, area = local) => eventually(() => js(`(() => { const e = ${button(label, area)}; if (!e || e.disabled) return false; e.click(); return true; })()`), label);
    const field = (label: string, area = local) => `[...document.querySelectorAll(${JSON.stringify(`${area} label.field`)})].find(e => e.firstElementChild.textContent === ${JSON.stringify(label)})?.querySelector('input, select')`;
    const set = (label: string, val: string, area = local, event = 'input') => js(`(() => {const e = ${field(label, area)}; e.value = ${JSON.stringify(val)}; e.dispatchEvent(new Event(${JSON.stringify(event)}, {bubbles:true}));})()`);
    const contents = (area: string) => js(`document.querySelector(${JSON.stringify(area)})?.textContent`);
    const dialog = async () => eventually(() => contents('dialog[open]'), '업데이트 승인 창');
    const approve = async () => { await dialog(); await set('일회용 승인 코드', code, 'dialog[open]'); await click('승인', 'dialog[open]'); };
    const seen = (i: number) => eventually(() => updates.seen[i], `Git 요청 ${i + 1}`);

    await eventually(() => contents(`${local} summary`), '이 기기 업데이트 요약');
    await js(`document.querySelector('${local} summary').click(); document.querySelector('${paired} summary').click()`);
    assert.equal(await js(`(${field('Git 확인 주기 (분)')}).value`), '30');
    assert.equal(await js(`(${button('Git 연결 및 최신 확인')}).disabled`), true);
    assert.match(await contents(paired), /Git 확인·설정·적용은 이 기기의 localhost/);
    assert.doesNotMatch(await contents(paired), /\/secret\/local-path|secret\.invalid/);
    assert.equal(await js(`document.querySelectorAll('${paired} button, ${paired} input').length`), 0);

    await set('Git 저장소 URL 또는 로컬 경로', source);
    await set('Git 업데이트 정책', 'notify', local, 'change');
    await set('Git 확인 주기 (분)', '0');
    assert.equal(await js(`(${button('Git 설정 저장')}).disabled`), true);
    await set('Git 확인 주기 (분)', '15');
    await click('Git 설정 저장');
    assert.match(await dialog(), /aoz update code <관리형 경로> git-config <공급원> <브랜치 또는 -> <정책> <확인 주기\(분\)>/);
    assert.equal(await js(`document.querySelector('dialog[open] pre').textContent.includes(${JSON.stringify(source)})`), false, '명령에 입력 값을 자동 삽입하지 않는다');
    assert.match(await dialog(), /\/fixture\/checkout with spaces.*브랜치-.*정책notify.*확인 주기\(분\)15/s);
    assert.deepEqual(updates.seen, [], '승인 전 설정을 보내지 않는다');
    await approve();
    assert.deepEqual(await seen(0), { action: 'git-config', source, branch: '', mode: 'notify', intervalMinutes: 15, code });
    await eventually(async () => (await contents(local))?.includes(remote), '저장된 원격');

    await click('Git 연결 및 최신 확인');
    assert.deepEqual(await seen(1), { action: 'git-check' });
    await eventually(async () => (await contents(local))?.includes(candidate.sha), '같은 버전 후보 SHA');
    const state = await contents(local);
    assert.match(state, /추적 브랜치\s*release/);
    assert.match(state, /별도 승인/);
    assert.match(state, new RegExp(original));
    assert.match(state, /알림만 \(주기적 확인\) · 15분/);
    assert.doesNotMatch(state, /마지막 확인아직 확인하지 않음/);
    await click('Git 커밋 유휴 시 적용 예약');
    assert.match(await dialog(), /aoz update code <관리형 경로> git-apply <전체 SHA>/);
    assert.match(await dialog(), new RegExp(candidate.sha));
    await approve();
    assert.deepEqual(await seen(2), { action: 'git-apply', sha: candidate.sha, code });
    await eventually(async () => (await contents(local))?.includes('실행 중인 작업이 끝나기를 기다립니다.'), '유휴 대기 사유');
    await click('Git 예약 취소');
    await approve();
    assert.deepEqual(await seen(3), { action: 'git-cancel', code });

    link.linked = true;
    updates.onChange();
    await eventually(async () => (await contents(local))?.includes('원격 작업 보호'), '연결된 로컬 기기 안내');
    assert.equal(await js(`Boolean(${button('Git 커밋 유휴 시 적용 예약')})`), false);
    assert.equal(await js(`(${button('Git 연결 및 최신 확인')}).disabled`), false);
    assert.ok(await js(`(${field('Git 저장소 URL 또는 로컬 경로')}).value`) === source);
    assert.deepEqual(errors, []);
  });
});
