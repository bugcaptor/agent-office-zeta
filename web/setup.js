import { api, attempt, Field, go, html, Icon, Portrait, useBusy, useData, useState } from '/lib.js';
import { FolderList, KeyDialog, PairSteps } from '/devices.js';
import { FolderDialog } from '/folders.js';
import { Lan } from '/lan.js';
import { LinkForm, Tailnet } from '/settings.js';

const PATHS = { hub: [['folders', '폴더'], ['devices', '다른 기기'], ['project', '첫 프로젝트']], device: [['link', '허브 연결'], ['folders', '폴더']] };

/** 처음 한 번 거치는 안내. 주소에 단계가 있어 새로 고쳐도 이어진다. */
export function Setup({ state, kind, step }) {
  const steps = PATHS[kind], at = steps?.findIndex(([k]) => k === step) ?? -1, self = state.devices.find((d) => d.self);
  const finish = () => attempt(async () => { await api('POST', '/setup', { done: true }); go('/'); });
  const next = () => (at + 1 < steps.length ? go(`/setup/${kind}/${steps[at + 1][0]}`) : finish());
  const page = at < 0 ? null : steps[at][0];
  return html`<main class="setup"><div class="setupbox">
    ${at < 0 ? html`<${Welcome} self=${self} onSkip=${finish} setup=${state.setup} />` : html`
      <ol class="steps">${steps.map(([k, label], i) => html`<li key=${k} aria-current=${i === at ? 'step' : undefined} class=${i < at ? 'past' : ''}>${label}</li>`)}</ol>
      ${page === 'folders' ? html`<${Folders} self=${self} device=${kind === 'device'} />` : page === 'devices' ? html`<${Others} state=${state} />`
        : page === 'link' ? html`<${Hub} state=${state} />` : html`<${First} self=${self} devices=${state.devices} />`}
      <footer class="buttons"><button class="quiet" onClick=${() => go(at ? `/setup/${kind}/${steps[at - 1][0]}` : '/setup')}>이전</button>
        ${page !== 'project' && html`<button class=${done(page, state, self) ? 'primary' : ''} onClick=${next}>${at + 1 === steps.length ? '마치기' : done(page, state, self) ? '다음' : '나중에 하고 다음'}</button>`}
        ${page === 'project' && html`<button class="quiet" onClick=${finish}>나중에 만들기</button>`}</footer>`}
  </div></main>`;
}
const done = (page, state, self) => (page === 'folders' ? self.folders.length > 0 : page === 'link' ? !!state.link.url : state.urls.length > 1);

function Welcome({ self, onSkip, setup }) {
  const limits = useData('/limits'), [key, setKey] = useState(null), [busy, run] = useBusy(), ready = self.backends.filter((b) => b.ready);
  const say = (b) => {
    if (!b.ready) return b.kind === 'api' ? '키를 넣으면 쓸 수 있습니다' : '설치되어 있지 않습니다';
    const l = limits.data?.find((x) => x.device === self.id && x.backend === b.id);
    return !l ? '로그인을 확인하는 중' : l.error ? `확인 필요: ${l.error}` : l.windows.length ? '연결됨' : '설치됨';
  };
  return html`<header class="hello"><${Portrait} size="large" /><div><h1>Agent Office Zeta에 오신 것을 환영합니다</h1>
      <p>프로젝트마다 긴 대화 하나를 이어 가며, 이 컴퓨터의 AI 도구에 일을 맡깁니다.</p></div></header>
    <section><div class="row"><h2>${ready.length ? `AI 도구 ${ready.length}개를 찾아 연결했습니다` : 'AI 도구를 찾지 못했습니다'}</h2>
        <button class="quiet" disabled=${busy} onClick=${() => run(async () => { await api('POST', `/devices/${self.id}/call`, { method: 'device.refresh' }); await limits.reload(); })}><${Icon} name="refresh" />다시 찾기</button></div>
      ${ready.length === 0 && html`<p class="dim">Claude Code, Codex, Pi, Antigravity 가운데 하나를 설치하고 로그인하거나, OpenRouter 키를 넣으세요.</p>`}
      <ul class="found">${self.backends.map((b) => html`<li key=${b.id} class=${b.ready ? '' : 'off'}><i class=${'dot ' + (b.ready ? 'done' : 'queued')} /><b>${b.label}</b><small>${say(b)}</small>${b.kind === 'api' && !b.ready && html`<button class="quiet small" onClick=${() => setKey(b)}>키 넣기</button>`}</li>`)}</ul></section>
    <section><h2>이 컴퓨터를 어떻게 쓸까요?</h2><div class="choices">
      <button onClick=${() => go('/setup/hub/folders')}><b>여기에서 시작하기</b><span>프로젝트와 대화를 이 컴퓨터에 둡니다. 다른 컴퓨터를 연결해 함께 쓸 수도 있습니다.</span></button>
      <button onClick=${() => go('/setup/device/link')}><b>이미 쓰는 허브에 연결하기</b><span>다른 컴퓨터의 Zeta 화면에서 이 컴퓨터에 일을 맡깁니다.</span></button></div>
      <button class="quiet" onClick=${onSkip}>${setup ? '닫기' : '건너뛰기'}</button></section>
    ${key && html`<${KeyDialog} d=${self} backend=${key} onClose=${() => setKey(null)} />`}`;
}

function Folders({ self, device }) {
  const [adding, setAdding] = useState(false);
  return html`<section><h1>어느 폴더에서 일할까요?</h1><p class="dim">여기에 등록한 폴더에서만 작업을 실행합니다.${device ? ' 나중에 허브 화면에서 등록해도 됩니다.' : ''}</p>
    <${FolderList} d=${self} /><button class=${self.folders.length ? '' : 'primary'} onClick=${() => setAdding(true)}><${Icon} name="plus" />폴더 등록</button>
    ${adding && html`<${FolderDialog} d=${self} onClose=${() => setAdding(false)} />`}</section>`;
}

function Others({ state }) {
  const [pairing, setPairing] = useState(false), others = state.devices.filter((d) => !d.self);
  return html`<section><h1>다른 기기에서도 쓸까요?</h1><p class="dim">휴대폰이나 다른 컴퓨터에서 이 화면을 열고, 다른 컴퓨터에 일을 맡길 수 있습니다. 이 컴퓨터에서만 쓴다면 넘어가세요.</p><${Tailnet} state=${state} />
      <details open=${state.urls.some((u) => /^https:\/\/\d/.test(u))}><summary>Tailscale 없이 같은 LAN에서 쓰기</summary><${Lan} state=${state} /></details></section>
    ${state.urls.length > 1 && html`<section><h2>다른 컴퓨터 연결</h2>
      ${others.length > 0 && html`<ul class="found">${others.map((d) => html`<li key=${d.id}><i class=${'dot ' + (d.online ? 'done' : 'queued')} /><b>${d.name}</b><small>${d.online ? '연결됨' : '꺼짐'}</small></li>`)}</ul>`}
      ${pairing ? html`<${PairSteps} state=${state} onAdded=${() => setPairing(false)} />` : html`<button onClick=${() => setPairing(true)}><${Icon} name="plus" />컴퓨터 연결하기</button>`}</section>`}`;
}

function Hub({ state }) {
  return html`<section><h1>허브에 연결합니다</h1>${state.link.url ? html`<p><i class=${'dot ' + (state.link.state === 'online' ? 'done' : 'running')} />${state.link.url}${state.link.state === 'online' ? '에 연결되었습니다. 이제 그 화면에서 이 컴퓨터를 쓸 수 있습니다.' : '에 연결하는 중입니다.'}</p>${state.link.error && html`<p class="bad-text">${state.link.error}</p>`}`
    : html`<p class="dim">허브로 쓰는 컴퓨터의 화면에서 기기, 기기 추가를 차례로 눌러 주소와 코드를 받으세요. 허브는 이 컴퓨터의 폴더 등록과 작업 실행을 모두 할 수 있으므로 자기 컴퓨터에만 연결하세요.</p><${LinkForm} />`}</section>`;
}

function First({ self, devices }) {
  return html`<section><h1>첫 프로젝트를 만들어 보세요</h1><p class="dim">프로젝트 하나에 긴 대화 하나가 이어집니다.</p><${ProjectForm} self=${self} devices=${devices} onDone=${() => api('POST', '/setup', { done: true })} /></section>`;
}

/** 새 프로젝트. 등록한 폴더를 바로 연결한다. */
export function ProjectForm({ self, devices, state, onDone }) {
  const cast = state?.characters ?? [], free = cast.find((c) => !state.projects.some((p) => !p.solo && p.character_id === c.id)) ?? cast[0];
  const groups = devices.filter((d) => d.folders.length), ready = self.backends.filter((b) => b.ready);
  const key = (d, f) => `${d.id} ${f.id}`;
  const [picked, pick] = useState(() => groups.length === 1 && groups[0].folders.length === 1 ? [key(groups[0], groups[0].folders[0])] : []);
  const [name, setName] = useState(''), [backend, setBackend] = useState(ready[0]?.id ?? 'claude'), [lead, setLead] = useState(free?.id ?? ''), [busy, run] = useBusy();
  const submit = (e) => { e.preventDefault(); run(async () => {
    const folders = groups.flatMap((d) => d.folders.filter((f) => picked.includes(key(d, f))).map((f) => ({ device_id: d.id, folder_id: f.id })));
    const { id } = await api('POST', '/projects', { name, backend, character_id: lead || null, folders });
    await onDone?.();
    go(`/p/${id}`);
  }); };
  return html`<form class="stack" onSubmit=${submit}><${Field} label="프로젝트 이름"><input required autofocus value=${name} onInput=${(e) => setName(e.target.value)} /><//>
    <${Field} label="대화와 작업을 맡을 AI" hint="나중에 따로 바꿀 수 있습니다."><select value=${backend} onChange=${(e) => setBackend(e.target.value)}>${self.backends.map((b) => html`<option value=${b.id} disabled=${!b.ready}>${b.label}${b.ready ? '' : ' (쓸 수 없음)'}</option>`)}</select><//>
    ${cast.length > 0 && html`<${Field} label="총괄 캐릭터"><select value=${lead} onChange=${(e) => setLead(e.target.value)}>${cast.map((c) => html`<option value=${c.id}>${c.name}</option>`)}<option value="">없음</option></select><//>`}
    ${groups.length > 0 && html`<div class="field" role="group" aria-label="폴더"><span>폴더</span>
      ${groups.map((d) => html`<fieldset class="project-folders" key=${d.id}>
        <legend><${Icon} name="device" />${d.name}${d.online ? '' : ' (꺼짐)'}</legend>
        ${d.folders.map((f) => {
          const id = key(d, f);
          return html`<label class="check" key=${f.id}><input type="checkbox" checked=${picked.includes(id)} onChange=${(e) => pick(e.target.checked ? [...picked, id] : picked.filter((x) => x !== id))} /><span>${f.name}<small>${f.path}</small></span></label>`;
        })}
      </fieldset>`)}
    </div>`}
    <div class="buttons"><button class="primary" disabled=${busy || !name.trim()}>만들기</button></div></form>`;
}
