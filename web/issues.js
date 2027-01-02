import { api, Dialog, Field, go, html, Icon, Link, Markdown, toast, useBusy, useData, useEffect, useLayoutEffect, useRef, useState, when } from '/lib.js';
import { ArtifactDetail } from '/artifacts.js';
import { LinkedFiles } from '/file-upload.js';
import { findLink } from '/folders.js';
import { MediaScope } from '/media.js';
import { Pane } from '/pane.js';
import { taskNumber } from '/task-number.js';
import { taskPhase } from '/worktree.js';

const TYPES = { bug: '버그', improvement: '개선', idea: '아이디어', feature: '기능' };
const PRIORITIES = { urgent: '긴급', high: '높음', normal: '보통', low: '낮음' };
const STATUSES = { open: '열림', in_progress: '진행 중', deferred: '보류', resolved: '해결됨', closed: '닫힘' };
const RANK = Object.keys(PRIORITIES), ENDED = ['resolved', 'closed'], ACTIVE = ['open', 'in_progress'];
/** 작업은 #89처럼 16진수로 적으므로 이슈는 기호 없이 이름과 10진수로 적어 섞이지 않게 한다. */
export const issueNumber = (id) => `이슈 ${id}`;
const options = (labels) => Object.entries(labels).map(([k, v]) => html`<option key=${k} value=${k}>${v}</option>`);

// 탭이나 이슈를 옮겨 다녀도 고른 조건과 쓰던 글은 이 창이 열린 동안 남는다.
const filters = new Map(), drafts = new Map();
const ALL = { q: '', type: '', priority: '', status: '' };
/** 방금 보던 이슈. 목록으로 돌아오면 그 줄에 초점을 돌려준다. */
let left = null;

function useKept(map, key, initial) {
  const [, draw] = useState(0);
  return [map.get(key) ?? initial, (v) => { if (v === null) map.delete(key); else map.set(key, v); draw((n) => n + 1); }];
}
/** 대화가 오가는 동안에는 다시 읽지 않는다. 연결된 작업의 상태를 보이는 상세만 작업 소식도 듣는다. */
const useIssue = (pid, path, tasks = false) => useData(path, (e) => (e.type === 'issue' || (tasks && e.type === 'task')) && e.projectId === pid, 400);
const unfocused = () => document.activeElement === document.body;

export function IssuesTab({ pid, sub, view }) {
  if (sub === undefined) return html`<${IssueList} key=${pid} pid=${pid} />`;
  if (sub === 'new') return html`<${NewIssue} key=${`${pid}/new`} pid=${pid} />`;
  if (!/^[1-9]\d*$/.test(sub)) return html`<div class="scroll issues"><div class="pad stack"><${Back} pid=${pid} /><p class="bad-text" role="alert">없는 이슈입니다</p></div></div>`;
  return html`<${IssueView} key=${`${pid}/${sub}`} pid=${pid} id=${sub} view=${view} />`;
}

const Back = ({ pid }) => html`<${Link} class="backlink" to=${`/p/${pid}/issues`}><${Icon} name="back" />모든 이슈<//>`;
const Tags = ({ issue: i }) => html`<span class="issue-tags"><span class=${`issue-tag status-${i.status}`}>${STATUSES[i.status] ?? i.status}</span><span class="issue-tag">${TYPES[i.type] ?? i.type}</span><span class=${`issue-tag priority-${i.priority}`}>우선순위 ${PRIORITIES[i.priority] ?? i.priority}</span></span>`;
const Failed = ({ error, reload }) => html`<div class="buttons" role="alert"><p class="bad-text">이슈를 읽지 못했습니다: ${error}</p><button type="button" onClick=${reload}>다시 읽기</button></div>`;

// ── 목록
// 낱말로 찾는 법과 차례는 허브의 src/hub/issues.ts(aoz issue list)와 같아야 한다.
const plain = (s) => String(s ?? '').normalize('NFC').toLowerCase();
function matches(i, f) {
  const words = plain(f.q).split(/\s+/).filter(Boolean), text = words.length ? plain(`${issueNumber(i.id)}\n${i.title}\n${i.body}`) : '';
  return (!f.type || i.type === f.type) && (!f.priority || i.priority === f.priority) && (!f.status || (f.status === 'active' ? ACTIVE.includes(i.status) : i.status === f.status)) && words.every((w) => text.includes(w));
}
const order = (a, b) => ENDED.includes(a.status) - ENDED.includes(b.status) || RANK.indexOf(a.priority) - RANK.indexOf(b.priority) || b.updatedAt - a.updatedAt || b.id - a.id;

function IssueList({ pid }) {
  const { data, error, reload } = useIssue(pid, `/projects/${pid}/issues`);
  const [f, setF] = useKept(filters, pid, { ...ALL, status: 'active' });
  const all = data?.issues, shown = all?.filter((i) => matches(i, f)).sort(order);
  useLayoutEffect(() => {
    if (!all || left === null) return;
    if (unfocused()) document.getElementById(`issue-${left}`)?.focus({ preventScroll: true });
    left = null;
  }, [all]);
  const pick = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const count = (status) => all.filter((i) => matches(i, { ...f, status })).length;
  return html`<${Pane} id=${`${pid}/issues`}><div class="issues">
    <div class="pad stack issue-head">
      <div class="row"><h2>이슈</h2><button type="button" onClick=${() => go(`/p/${pid}/issues/new`)}><${Icon} name="plus" />이슈 등록</button></div>
      ${error && html`<${Failed} error=${error} reload=${reload} />`}
      ${!all && !error && html`<p class="dim" role="status">불러오는 중</p>`}
      ${all?.length > 0 && html`<form class="issue-filters" role="search" aria-label="이슈 찾기" onSubmit=${(e) => e.preventDefault()}>
        <input type="search" aria-label="이슈 검색" placeholder="제목, 내용, 번호로 찾기" value=${f.q} onInput=${pick('q')} />
        <select aria-label="상태" value=${f.status} onChange=${pick('status')}><option value="active">처리할 이슈 (${count('active')})</option><option value="">모든 상태 (${count('')})</option>${Object.entries(STATUSES).map(([k, v]) => html`<option key=${k} value=${k}>${v} (${count(k)})</option>`)}</select>
        <select aria-label="분류" value=${f.type} onChange=${pick('type')}><option value="">모든 분류</option>${options(TYPES)}</select>
        <select aria-label="우선순위" value=${f.priority} onChange=${pick('priority')}><option value="">모든 우선순위</option>${options(PRIORITIES)}</select></form>
        <small role="status">${shown.length === all.length ? `이슈 ${all.length}개` : `이슈 ${all.length}개 가운데 ${shown.length}개`}</small>`}
      ${all?.length === 0 && html`<p class="dim">아직 이슈가 없습니다. 버그, 개선할 점, 아이디어를 적어 두세요. 등록만으로는 작업을 시작하지 않습니다.</p>`}
      ${all?.length > 0 && !shown.length && html`<div class="buttons"><p class="dim">조건에 맞는 이슈가 없습니다.</p><button type="button" onClick=${() => setF(ALL)}>조건 지우기</button></div>`}
    </div>
    ${shown?.length > 0 && html`<ul class="list issue-list">${shown.map((i) => html`<li key=${i.id} data-row=${i.id}><${Link} id=${`issue-${i.id}`} to=${`/p/${pid}/issues/${i.id}`}>
      <b><span class="issue-number">${issueNumber(i.id)}</span> ${i.title}</b><${Tags} issue=${i} />
      <small>${i.taskIds.length > 0 && `연결된 작업 ${i.taskIds.length}개 · `}${when(i.updatedAt)} 수정</small><//></li>`)}</ul>`}
  </div><//>`;
}

// ── 등록과 편집
function IssueForm({ form, set, busy, error, submit, onSubmit, onCancel, status }) {
  const bind = (k) => ({ value: form[k], onInput: (e) => set({ [k]: e.target.value }) }), pick = (k) => ({ value: form[k], onChange: (e) => set({ [k]: e.target.value }) });
  const first = useRef(null);
  useEffect(() => { first.current.focus({ preventScroll: true }); }, []);
  return html`<form class="stack" onSubmit=${(e) => { e.preventDefault(); if (!busy && form.title.trim()) onSubmit(); }}>
    <${Field} label="제목"><input ref=${first} required ...${bind('title')} /><//>
    <div class="two"><${Field} label="분류"><select ...${pick('type')}>${options(TYPES)}</select><//><${Field} label="우선순위"><select ...${pick('priority')}>${options(PRIORITIES)}</select><//></div>
    ${status && html`<${Field} label="상태"><select ...${pick('status')}>${options(STATUSES)}</select><//>`}
    <${Field} label="내용" hint="마크다운을 쓸 수 있습니다."><textarea rows="10" ...${bind('body')} /><//>
    ${error && html`<p class="bad-text" role="alert">${error}</p>`}
    <div class="buttons"><button class="primary" disabled=${busy || !form.title.trim()}>${submit}</button><button type="button" class="quiet" disabled=${busy} onClick=${onCancel}>취소</button></div></form>`;
}
/** 저장하는 동안 다른 화면으로 옮겼으면 끌어오지 않는다. */
function useSave() {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), here = useRef(true), going = useRef(false);
  useEffect(() => () => { here.current = false; }, []);
  return { busy, error, save: async (fn, done) => {
    if (going.current) return; // 다시 그리기 전에 또 누른 것
    going.current = true; setBusy(true); setError('');
    try { const v = await fn(); if (here.current) await done(v); } catch (e) { setError(e.message); }
    going.current = false; setBusy(false);
  } };
}

function NewIssue({ pid }) {
  const key = `${pid}/new`, [form, setForm] = useKept(drafts, key, { title: '', body: '', type: 'bug', priority: 'normal' }), { busy, error, save } = useSave();
  const create = () => save(async () => { const made = await api('POST', `/projects/${pid}/issues`, { ...form, title: form.title.trim() }); drafts.delete(key); return made; },
    (made) => { toast(`${issueNumber(made.id)}을(를) 등록했습니다`); go(`/p/${pid}/issues/${made.id}`); });
  return html`<div class="scroll issues"><div class="pad stack"><${Back} pid=${pid} /><h2>이슈 등록</h2><p class="dim">기록만 남깁니다. 작업은 등록한 이슈에서 <b>작업으로 전환</b>을 눌러야 시작합니다.</p>
    <${IssueForm} form=${form} set=${(o) => setForm({ ...form, ...o })} busy=${busy} error=${error} submit="등록" onSubmit=${create} onCancel=${() => { setForm(null); go(`/p/${pid}/issues`); }} /></div></div>`;
}

const FIELDS = ['title', 'body', 'type', 'priority', 'status'];
/** 고친 칸만 보내 다른 곳에서 바꾼 나머지를 덮지 않는다. */
function EditIssue({ issue, path, edits, setEdits, reload }) {
  const { busy, error, save } = useSave(), form = { ...Object.fromEntries(FIELDS.map((k) => [k, issue[k]])), ...edits };
  const store = () => save(async () => {
    const changed = Object.fromEntries(FIELDS.filter((k) => form[k] !== issue[k]).map((k) => [k, k === 'title' ? form.title.trim() : form[k]]));
    if (Object.keys(changed).length) await api('PATCH', path, changed);
  }, async () => { await reload(); setEdits(null); toast('이슈를 저장했습니다'); });
  return html`<h2>${issueNumber(issue.id)} 편집</h2><${IssueForm} form=${form} set=${(o) => setEdits({ ...edits, ...o })} busy=${busy} error=${error} submit="저장" status onSubmit=${store} onCancel=${() => setEdits(null)} />`;
}

// ── 상세
function IssueView({ pid, id, view }) {
  const key = `${pid}/${id}`, path = `/projects/${pid}/issues/${id}`, { data: issue, error, reload } = useIssue(pid, path, true);
  const [edits, setEdits] = useKept(drafts, key, null), [converting, convert] = useState(false), [busy, run] = useBusy();
  const heading = useRef(null), ready = !!issue;
  useEffect(() => { left = id; }, []);
  // 눌렀던 링크나 단추가 사라지면 키보드와 화면 낭독기가 자리를 잃으므로 제목으로 옮긴다.
  useLayoutEffect(() => { if (ready && !busy && !edits && unfocused()) heading.current?.focus({ preventScroll: true }); }, [ready, busy, !edits, issue?.status]);
  const pane = (body) => html`<${Pane} id=${`${pid}/issues/${id}`}><div class="issues pad stack"><${Back} pid=${pid} />${body}</div><//>`;
  if (!issue) return pane(error ? html`<${Failed} error=${error} reload=${reload} />` : html`<p class="dim" role="status">불러오는 중</p>`);
  if (edits) return pane(html`<${EditIssue} issue=${issue} path=${path} edits=${edits} setEdits=${setEdits} reload=${reload} />`);
  const act = (fn, done) => run(async () => { await fn(); await reload(); }, done);
  const turn = (status, label, done) => html`<button type="button" disabled=${busy} onClick=${() => act(() => api('PATCH', path, { status }), done)}>${label}</button>`;
  const ended = ENDED.includes(issue.status), link = (method, tid) => api(method, `${path}/tasks/${tid}`);
  const tasks = issue.tasks.map((t) => view.tasks.find((x) => x.id === t.id) ?? t); // 오래된 작업은 프로젝트 응답에 없다
  const unfinished = tasks.filter((t) => !['done', 'stopped'].includes(t.status));
  const blocked = view.project.archived ? '보관한 프로젝트에서는 작업을 시작할 수 없습니다.' : issue.status === 'deferred' ? '보류한 이슈입니다. 다시 열면 작업으로 전환할 수 있습니다.' : unfinished.length ? `끝맺지 않은 작업 ${unfinished.map((t) => taskNumber(t.id)).join(', ')}이(가) 있습니다. 그 작업에 이어서 지시하거나, 끝맺거나 중단하세요.` : !view.folders.length ? '설정에서 폴더를 연결하면 작업으로 전환할 수 있습니다.' : '';
  return pane(html`${error && html`<${Failed} error=${error} reload=${reload} />`}
    <div class="stack issue-title"><h2 ref=${heading} tabindex="-1"><span class="issue-number">${issueNumber(issue.id)}</span> ${issue.title}</h2><${Tags} issue=${issue} />
      <small>${when(issue.createdAt)} 등록 · ${when(issue.updatedAt)} 수정</small></div>
    <div class="buttons issue-actions"><button type="button" disabled=${busy} onClick=${() => setEdits({})}>편집</button>
      ${!ended && turn('resolved', '해결로 표시', '해결됨으로 바꿨습니다')}
      ${ACTIVE.includes(issue.status) ? turn('deferred', '보류', '보류했습니다') : turn('open', '다시 열기', '다시 열었습니다')}
      ${issue.status === 'resolved' && turn('closed', '이슈 닫기', '이슈를 닫았습니다')}</div>
    ${issue.body.trim() ? html`<${MediaScope} pid=${pid} className="issue-body" detail=${ArtifactDetail}><${Markdown} text=${issue.body} /><${LinkedFiles} text=${issue.body} pid=${pid} /><//>` : html`<p class="dim">적어 둔 내용이 없습니다.</p>`}
    <section class="stack issue-tasks" aria-label="연결된 작업"><h3>연결된 작업</h3>
      ${issue.taskIds.length ? html`<ul>${tasks.map((t) => { const tid = t.id; return html`<li key=${tid}><${Link} to=${`/p/${pid}/tasks/${tid}`}><b><span class="task-number">${taskNumber(tid)}</span> ${t.title}</b><small>${taskPhase(t) ?? t.status}</small><//>
        <button type="button" class="ghost" disabled=${busy} aria-label=${`작업 ${taskNumber(tid)} 연결 풀기`} title="연결 풀기" onClick=${() => act(() => link('DELETE', tid), '연결을 풀었습니다. 작업은 그대로입니다')}><${Icon} name="close" /></button></li>`; })}</ul>` : html`<p class="dim">연결된 작업이 없습니다.</p>`}
      ${!ended && html`<div class="buttons"><button type="button" class="primary" disabled=${busy || !!blocked} onClick=${() => convert(true)}><${Icon} name="run" />작업으로 전환</button>${blocked && html`<small>${blocked}</small>`}</div>`}
      <${LinkTask} tasks=${view.tasks.filter((t) => !issue.taskIds.includes(t.id))} busy=${busy} onLink=${(tid) => act(() => link('PUT', tid), '작업을 연결했습니다')} /></section>
    ${converting && html`<${Convert} issue=${issue} path=${path} view=${view} tasks=${tasks} onClose=${() => convert(false)} reload=${reload} />`}`);
}

function LinkTask({ tasks, busy, onLink }) {
  const [picked, pick] = useState(''), id = tasks.find((t) => t.id === Number(picked))?.id;
  if (!tasks.length) return null;
  return html`<form class="issue-link" onSubmit=${(e) => { e.preventDefault(); if (id && !busy) { onLink(id); pick(''); } }}><select aria-label="연결할 기존 작업" value=${id ?? ''} onChange=${(e) => pick(e.target.value)}><option value="">기존 작업 고르기</option>${tasks.map((t) => html`<option key=${t.id} value=${t.id}>${taskNumber(t.id)} ${t.title}</option>`)}</select><button disabled=${busy || !id}>연결</button></form>`;
}

/** 작업은 여기서 누를 때만 만든다. 등록과 연결은 허브가 한 번에 하며, 겹친 시작은 거절한다. */
function Convert({ issue, path, view, tasks, onClose, reload }) {
  const [title, setTitle] = useState(issue.title.slice(0, 120)), [text, setText] = useState(`${issueNumber(issue.id)}: ${issue.title}${issue.body.trim() ? `\n\n${issue.body.trim()}` : ''}`), [picked, setPicked] = useState(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), going = useRef(false);
  const done = tasks.filter((t) => t.status === 'done').map((t) => taskNumber(t.id));
  // 창을 연 사이 이름이 바뀌어도 고른 폴더에 맡기고, 연결이 풀렸으면 다른 폴더로 보내지 않는다.
  const folder = picked && findLink(view.folders, picked), lost = !!picked && !folder;
  const close = () => { if (!going.current) onClose(); };
  const start = async (e) => {
    e.preventDefault();
    if (going.current || lost || !title.trim() || !text.trim()) return;
    going.current = true; setBusy(true); setError('');
    try {
      // 끝낸 작업이 있다는 안내를 보고 누른 것만 다시 맡기겠다는 뜻이다.
      const { id } = await api('POST', `${path}/start`, { title: title.trim(), instructions: text, ...(folder && { folder: folder.label }), ...(done.length && { again: true }) });
      toast(`작업 ${taskNumber(id)}을(를) 등록하고 연결했습니다`);
    } catch (err) {
      await reload(); // 그사이 다른 곳에서 시작했거나 답만 받지 못했으면 연결된 작업이 보인다
      going.current = false; setBusy(false);
      setError(err.status ? err.message : `${err.message} 작업이 이미 등록되었을 수 있으니 연결된 작업을 확인한 뒤 다시 시도하세요.`);
      return;
    }
    await reload();
    onClose();
  };
  return html`<${Dialog} title="작업으로 전환" onClose=${close}><form class="stack issue-convert" onSubmit=${start}>
    <p>누르면 작업을 대기열에 등록하고 조건이 맞으면 바로 시작합니다. 이 이슈는 진행 중으로 바뀝니다.</p>
    ${done.length > 0 && html`<p class="outside">이 이슈로 끝낸 작업 ${done.join(', ')}이(가) 있습니다. 시작하면 새 작업을 하나 더 만듭니다.</p>`}
    <${Field} label="작업 제목"><input required maxlength="120" value=${title} onInput=${(e) => setTitle(e.target.value)} /><//>
    <${Field} label="폴더"><select value=${(folder ?? picked)?.label ?? ''} onChange=${(e) => setPicked(view.folders.find((l) => l.label === e.target.value) ?? null)}><option value="">우선순위에 따라 자동</option>${lost && html`<option value=${picked.label} disabled>${picked.label} (연결이 풀림)</option>`}${view.folders.map((l) => html`<option key=${l.label} value=${l.label}>${l.label}</option>`)}</select><//>
    <${Field} label="지시" hint="작업자는 이 지시와 폴더만 봅니다. 필요한 것을 모두 적으세요."><textarea required rows="9" value=${text} onInput=${(e) => setText(e.target.value)} /><//>
    ${error && html`<p class="bad-text" role="alert">${error}</p>`}
    <div class="buttons"><button class="primary" disabled=${busy || lost || !title.trim() || !text.trim()}>${busy ? '등록하는 중' : '작업 시작'}</button><button type="button" class="quiet" disabled=${busy} onClick=${close}>취소</button></div></form><//>`;
}
