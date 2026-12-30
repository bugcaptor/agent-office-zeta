import { api, attempt, duration, EFFORTS, Field, holdLimit, html, Icon, LABEL, Link, RECEIVER, useBusy, useData, useNow, useState, when } from '/lib.js';
import { backendName, defaultModelName, separateEffort } from '/model-label.js';

const MODES = {
  ask: ['매번 확인', '작업마다 바꿀지 묻습니다. 허용하기 전에는 원래 AI의 회복을 기다립니다.'],
  once: ['프로젝트마다 한 번 확인', '작업 화면에서 "항상 허용"한 AI는 그 프로젝트가 기억하고 다음부터 묻지 않습니다. 허용하지 않은 AI는 묻습니다.'],
  auto: ['자동 전환', '고른 AI로는 묻지 않고 바꿉니다. 고르지 않은 AI는 묻습니다.'],
  never: ['전환 금지', '다른 AI로 바꾸지 않고 회복만 기다립니다.'],
};
const names = (list) => list.map((b) => LABEL[b]).join(', ');
export const brainName = (b) => {
  const effort = separateEffort(b.backend, b.model, b.effort);
  return `${backendName(b.backend)} ${b.model ?? `(${defaultModelName(b.backend)})`}${effort ? ` · ${effort}` : ''}`;
};

/** 바깥 폼 안에서도 쓰므로 Enter가 바깥 폼을 보내지 않게 한다. */
const Pin = ({ value, onInput, onEnter, label = '승인 암호', hint, auto = 'current-password' }) => html`<${Field} label=${label} hint=${hint}><input type="password" autocomplete=${auto} value=${value} onInput=${(e) => onInput(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); onEnter?.(); } }} /><//>`;

/** 사람이 허락했는지 가리는 암호 */
function PinForm({ has, onDone }) {
  const [open, setOpen] = useState(false), [old, setOld] = useState(''), [pin, setPin] = useState(''), [again, setAgain] = useState(''), [busy, run] = useBusy();
  const save = () => run(async () => {
    if (pin !== again) throw new Error('새 암호 두 개가 서로 다릅니다');
    await api('PUT', '/fallback/pin', { old, pin });
    setOpen(false); setOld(''); setPin(''); setAgain('');
    await onDone();
  }, '승인 암호를 저장했습니다');
  return html`<div class="stack pin"><p>${has ? html`<i class="dot done" />승인 암호를 정해 두었습니다.` : html`<i class="dot queued" />승인 암호가 없어 아직 다른 AI로 바꿀 수 없습니다.`}</p>
    <p class="dim">이 컴퓨터에서 도는 작업도 웹 요청을 보낼 수 있습니다. 작업이 스스로 허용하지 못하도록, 허용할 때마다 나만 아는 암호를 넣습니다. 대화나 폴더에 적어 두지 마세요.</p>
    ${!open ? html`<div class="buttons"><button type="button" onClick=${() => setOpen(true)}>${has ? '암호 바꾸기' : '승인 암호 정하기'}</button></div>` : html`<div class="stack">
      ${has && html`<${Pin} label="지금 암호" value=${old} onInput=${setOld} />`}<${Pin} label="새 암호" hint="6자 이상" auto="new-password" value=${pin} onInput=${setPin} /><${Pin} label="새 암호 다시" auto="new-password" value=${again} onInput=${setAgain} onEnter=${save} />
      <div class="buttons"><button type="button" class="primary" disabled=${busy || !pin} onClick=${save}>암호 저장</button><button type="button" class="quiet" onClick=${() => setOpen(false)}>취소</button></div></div>`}</div>`;
}

function Service({ b, s, index, last, auto, state, set, move }) {
  const { data: lists } = useData(`/fallback/models/${b}`, (e) => e.type === 'devices'), id = `fallback-${b}`;
  const all = [...new Set(Object.values(lists ?? {}).flat())], has = (l) => l.includes(s.model) || (b === 'claude' && l.some((n) => s.model.split('-').includes(n)));
  const missing = s.model ? Object.entries(lists ?? {}).filter(([, l]) => l.length && !has(l)).map(([d]) => state.devices.find((x) => x.id === d)?.name ?? d) : [];
  return html`<li class="service"><div class="row"><b>${s.target ? `${index + 1}. ` : ''}${LABEL[b]}</b>${s.target && html`<span class="buttons"><button type="button" class="ghost" aria-label=${`${LABEL[b]} 먼저`} disabled=${index === 0} onClick=${() => move(-1)}><${Icon} name="up" /></button><button type="button" class="ghost down" aria-label=${`${LABEL[b]} 나중에`} disabled=${last} onClick=${() => move(1)}><${Icon} name="up" /></button></span>`}</div>
    ${s.target ? html`<label class="check"><input type="checkbox" checked=${s.use} onChange=${(e) => set({ use: e.target.checked, ...(e.target.checked ? {} : { auto: false }) })} /><span>대체 후보로 쓰기<small>맡기면 내용이 ${RECEIVER[b]}(으)로 전달됩니다.${b === 'openrouter' ? ' 구독이 아니라 쓴 만큼 돈이 듭니다.' : ''}</small></span></label>
        ${auto && html`<label class="check"><input type="checkbox" checked=${s.auto} disabled=${!s.use} onChange=${(e) => set({ auto: e.target.checked })} />묻지 않고 이 AI로 바꾸기</label>`}`
      : html`<p class="dim">로그인과 남은 한도를 확인할 수 없어 대체 AI로는 쓰지 않습니다.</p>`}
    <div class="two"><${Field} label="작업의 기본 모델"><input list=${id} aria-label=${`${LABEL[b]} 기본 모델`} placeholder=${b === 'openrouter' ? '모델을 고르세요' : 'CLI 기본 모델'} value=${s.model ?? ''} onInput=${(e) => set({ model: e.target.value })} /><datalist id=${id}>${all.map((m) => html`<option value=${m} />`)}</datalist><//>
      <${Field} label="생각 깊이"><select value=${s.effort ?? ''} onChange=${(e) => set({ effort: e.target.value })}><option value="">기본</option>${EFFORTS[b].map((x) => html`<option>${x}</option>`)}</select><//></div>
    ${missing.length > 0 && html`<small class="bad-text">${missing.join(', ')}에서는 이 모델을 쓸 수 없어 CLI의 기본 모델로 시작하고, 대체 후보에서도 빠집니다.</small>`}</li>`;
}

/** 설정 화면. 서비스별 기본 모델과 대체 정책 */
export function FallbackSettings({ state }) {
  const { data: v, error, reload } = useData('/fallback'), [edit, setEdit] = useState(null), [pin, setPin] = useState(''), [busy, run] = useBusy();
  if (!v) return html`<p class=${error ? 'bad-text' : 'dim'}>${error ?? '불러오는 중'}</p>`;
  const form = edit ?? v, change = (o) => setEdit({ ...form, ...o });
  const move = (i, by) => { const order = [...form.order]; [order[i], order[i + by]] = [order[i + by], order[i]]; change({ order }); };
  const save = () => run(async () => {
    const services = Object.fromEntries(Object.entries(form.services).map(([b, s]) => [b, Object.fromEntries(['use', 'auto', 'model', 'effort'].filter((k) => (s[k] || null) !== (v.services[b][k] || null)).map((k) => [k, s[k]]))]).filter(([, s]) => Object.keys(s).length));
    await api('PUT', '/fallback', { ...(form.mode !== v.mode ? { mode: form.mode } : {}), ...(form.order.join() !== v.order.join() ? { order: form.order } : {}), services, pin });
    await reload(); setEdit(null); setPin('');
  }, '설정을 저장했습니다');
  return html`<div class="stack fallback"><p class="dim">구독 사용량이 모자라 작업이 기다리게 되면, 같은 기기에서 쓸 수 있는 다른 AI로 바꿔 시작할 수 있습니다. 아직 시작하지 않은 작업만 바꾸고, 대화와 도는 작업은 바꾸지 않습니다. AI를 짚어 시킨 작업과 이어서 하는 작업은 어떤 설정에서도 저절로 바꾸지 않습니다.</p>
    <${PinForm} has=${v.pin} onDone=${reload} />
    <${Field} label="모자랄 때" hint=${MODES[form.mode][1]}><select value=${form.mode} onChange=${(e) => change({ mode: e.target.value })}>${Object.entries(MODES).map(([k, [label]]) => html`<option value=${k}>${label}</option>`)}</select><//>
    <h3>서비스별 기본 모델과 우선순위</h3><p class="dim">기본 모델은 프로젝트나 작업에서 모델을 정하지 않았을 때 작업에 씁니다. 위에 있는 AI부터 대신 맡깁니다.</p>
    <ol class="services">${[...form.order, ...Object.keys(form.services).filter((b) => !form.order.includes(b))].map((b, i) => html`<${Service} key=${b} b=${b} s=${form.services[b]} index=${i} last=${i === form.order.length - 1} auto=${form.mode === 'auto'} state=${state} move=${(by) => move(i, by)} set=${(o) => change({ services: { ...form.services, [b]: { ...form.services[b], ...o } } })} />`)}</ol>
    ${edit && html`<div class="stack changes">${v.pin && html`<${Pin} hint="허용 범위를 넓히거나 허용한 AI의 모델을 바꿀 때만 필요합니다." value=${pin} onInput=${setPin} onEnter=${save} />`}
      <div class="buttons"><button type="button" class="primary" disabled=${busy} onClick=${save}>저장</button><button type="button" class="quiet" onClick=${() => { setEdit(null); setPin(''); }}>되돌리기</button></div></div>`}</div>`;
}

/** 프로젝트 설정 안의 대체 정책. 허락을 여기서 거둔다. */
export function ProjectFallback({ pid }) {
  const { data: v, error, reload } = useData(`/projects/${pid}/fallback`, (e) => e.type === 'project' && e.id === pid), [edit, setEdit] = useState(null), [pin, setPin] = useState(''), [busy, run] = useBusy();
  const wrap = (body) => html`<fieldset><legend>구독이 모자랄 때</legend>${body}</fieldset>`;
  if (!v) return wrap(html`<p class=${error ? 'bad-text' : 'dim'}>${error ?? '불러오는 중'}</p>`);
  const form = edit ?? v, change = (o) => setEdit({ mode: form.mode, services: form.services, ...o }), mode = form.mode === 'inherit' ? v.global.mode : form.mode;
  const save = (body, done) => run(async () => { await api('PUT', `/projects/${pid}/fallback`, body); await reload(); setEdit(null); setPin(''); }, done);
  const put = () => save({ mode: form.mode, services: form.services, pin }, '설정을 저장했습니다');
  return wrap(html`<${Field} label="다른 AI로 바꾸기" hint=${MODES[mode][1]}><select value=${form.mode} onChange=${(e) => change({ mode: e.target.value })}><option value="inherit">전역 설정 따르기 (${MODES[v.global.mode][0]})</option>${['auto', 'once', 'ask', 'never'].map((k) => html`<option value=${k}>${MODES[k][0]}</option>`)}</select><//>
    ${form.mode === 'auto' && html`<div role="group" aria-label="묻지 않고 바꿀 AI">${v.candidates.map((b) => html`<label class="check" key=${b}><input type="checkbox" checked=${form.services.includes(b)} onChange=${(e) => change({ services: e.target.checked ? [...form.services, b] : form.services.filter((x) => x !== b) })} /><span>묻지 않고 ${LABEL[b]}(으)로 바꾸기<small>내용이 ${RECEIVER[b]}(으)로 전달됩니다.</small></span></label>`)}</div>`}
    ${form.mode === 'inherit' && mode === 'auto' && html`<p class="dim">${v.global.auto.length ? `전역 설정에서 ${names(v.global.auto)}(으)로 묻지 않고 바꾸게 했습니다.` : '전역 설정에서 묻지 않고 바꿀 AI를 고르지 않았습니다.'}</p>`}
    ${form.mode !== 'auto' && v.services.length > 0 && html`<div class="stack granted"><p>이 프로젝트에서 항상 허용한 AI${mode === 'ask' || mode === 'never' ? ' (지금 정책에서는 쓰지 않음)' : ''}</p><ul>${v.services.map((b) => html`<li key=${b} class="row"><span>${LABEL[b]} <small>${RECEIVER[b]}</small></span><button type="button" disabled=${busy} onClick=${() => save({ services: v.services.filter((x) => x !== b) }, '허용을 거뒀습니다')}>허용 거두기</button></li>`)}</ul></div>`}
    <p class="dim">이미 바꿔 시작한 작업은 바꾼 AI에서 이어집니다.</p>
    ${edit && html`<div class="stack changes">${v.pin && html`<${Pin} hint="허용 범위를 넓힐 때만 필요합니다." value=${pin} onInput=${setPin} onEnter=${put} />`}<div class="buttons"><button type="button" class="primary" disabled=${busy} onClick=${put}>정책 저장</button><button type="button" class="quiet" onClick=${() => { setEdit(null); setPin(''); }}>되돌리기</button></div></div>`}`);
}

/** 기다리는 작업에서 다른 AI로 바꿀지 고른다. */
export function SwitchCard({ task: t }) {
  const now = useNow(30_000), c = t.choices, ready = c.options.filter((o) => o.ok), [pick, setPick] = useState(null), [edit, setEdit] = useState(null), [typed, setTyped] = useState(null), [busy, run] = useBusy();
  const to = ready.find((o) => o.backend === pick) ?? ready[0], sent = edit && edit.of === c.handoff ? edit.text : c.handoff;
  // 암호는 보고 있던 서비스와 지시에만 통한다. 그사이 바뀌면 비워서, 보지 않은 것을 허용하지 않게 한다.
  const pin = typed && typed.of === to?.token ? typed.text : '', setPin = (text) => setTyped({ of: to.token, text });
  const act = (body, done) => run(() => api('POST', `/tasks/${t.id}/switch`, { ...body, revision: t.hold.revision ?? 0 }), done);
  const approve = async (scope) => { if (await act({ action: 'approve', scope, to: to.backend, token: to.token, pin, ...(c.resumed ? { handoff: sent } : {}) })) setTyped(null); };
  if (c.mode === 'never') return html`<p class="dim">${c.source === 'project' ? '이 프로젝트' : '전역 설정'}에서 다른 AI로 바꾸지 않게 정해 두었습니다.</p>`;
  if (c.waiting) return html`<div class="buttons"><span class="dim">다른 AI로 바꾸지 않고 회복을 기다립니다.</span><button type="button" disabled=${busy} onClick=${() => act({ action: 'ask' })}>다시 고르기</button></div>`;
  if (c.checking) return html`<p class="dim">대신 쓸 수 있는 AI를 확인하는 중입니다.</p>`;
  const out = c.options.filter((o) => !o.ok);
  return html`<div class="stack switch"><b>${to ? '다른 AI로 바꿔 시작할 수 있습니다' : '지금 대신 쓸 수 있는 AI가 없습니다'}</b>
    ${ready.length > 0 && html`<div role="radiogroup" aria-label="대신 맡길 AI">${ready.map((o) => html`<label class="check" key=${o.backend}><input type="radio" name=${`switch-${t.id}`} checked=${o === to} onChange=${() => setPick(o.backend)} /><span>${brainName(o)}<small>${o.windows.map((w) => holdLimit(w, now)).join(', ') || '구독이 아니라 쓴 만큼 돈이 듭니다'} · ${when(o.read)}에 확인</small></span></label>`)}</div>`}
    ${out.length > 0 && html`<ul class="unfit">${out.map((o) => html`<li key=${o.backend}><small>${LABEL[o.backend]}: ${o.why}${o.windows.length ? ` (${o.windows.map((w) => holdLimit(w, now)).join(', ')})` : ''}</small></li>`)}</ul>`}
    ${c.options.length === 0 && html`<p class="dim">대체 후보로 정한 AI가 없습니다. <${Link} to="/settings">설정<//>에서 고르세요.</p>`}
    ${to && html`<p>지금: ${brainName(t)} → 바꾸면: ${brainName(to)}</p>
      <p class="outside">허용하면 이 작업의 제목과 지시, 작업하면서 읽는 폴더의 내용이 <b>${RECEIVER[to.backend]}</b>(으)로 전달됩니다. 폴더 권한은 그대로입니다.</p>
      ${c.pinned && html`<p class="dim">AI를 짚어 시켰거나 직접 고른 작업이라 저절로 바꾸지 않습니다.</p>`}
      ${c.resumed && html`<${Field} label="새 AI에 넘길 글" hint="앞서 하던 대화와 기록은 넘기지 않습니다. 작업 제목과 여기 적힌 글만 보내니, 필요한 맥락은 더하고 보내면 안 되는 것은 지우세요."><textarea rows="6" value=${sent} onInput=${(e) => setEdit({ of: c.handoff, text: e.target.value })} /><//>${edit && edit.of !== c.handoff && html`<p class="bad-text">그사이 지시가 바뀌어 넘길 글을 새로 채웠습니다. 고친 것이 있으면 다시 고치세요.</p>`}`}
      ${c.pin ? html`<${Pin} value=${pin} onInput=${setPin} />
        <div class="buttons"><button type="button" class="primary" disabled=${busy || !pin} onClick=${() => approve('task')}>이 작업만 허용</button>${!c.resumed && !c.pinned && html`<button type="button" disabled=${busy || !pin} onClick=${() => approve('project')}>이 프로젝트에서 ${LABEL[to.backend]} 항상 허용</button>`}</div>`
      : html`<p><${Link} to="/settings">설정<//>에서 승인 암호를 먼저 정하세요.</p>`}`}
    <div class="buttons"><button type="button" class="quiet" disabled=${busy} onClick=${() => act({ action: 'wait' })}>바꾸지 않고 회복 대기</button><button type="button" class="quiet" disabled=${busy} onClick=${() => act({ action: 'check' })}>다시 확인</button><button type="button" class="quiet" disabled=${busy} onClick=${() => attempt(() => api('POST', `/tasks/${t.id}/stop`))}>작업 취소</button></div></div>`;
}

const BY = { task: '이 작업만 허용', project: '프로젝트에서 항상 허용', global: '전역 설정의 자동 전환' };
/** 작업 기록에 남은 전환 한 번 */
export function SwitchLog({ body }) {
  const s = JSON.parse(body), left = (l) => l.map((w) => `${w.name} ${w.left}% 남음${w.resetsAt > s.at ? `, ${duration(w.resetsAt - s.at)} 뒤 초기화` : ''}`).join(' · ');
  return html`<p><b>AI를 바꿨습니다: ${brainName(s.from)} → ${brainName(s.to)}</b></p><p>${s.kind === 'exhausted' ? '구독 한도를 다 씀' : '구독 사용량이 모자랄 것 같음'} (${left(s.windows)}). ${BY[s.by]}.${s.room.length ? ` 바꿀 때 ${LABEL[s.to.backend]}: ${left(s.room)}.` : ''} ${s.handoff ? '앞 대화는 넘기지 않고 아래 글만 보냈습니다.' : ''}</p>`;
}
