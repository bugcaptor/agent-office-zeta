import { ACCESS, device, Dialog, Field, html, Icon, useBusy, useEffect, useRef, useState } from '/lib.js';

const same = (s) => s.normalize('NFC').toLowerCase();
const fine = () => matchMedia('(pointer: fine)').matches;
/** 이름은 기기 이름이나 다른 연결에 따라 바뀌므로 연결은 기기와 폴더로 찾는다. 같은 폴더를 여러 별칭으로 이은 것(alias)은 이름까지 맞아야 한다. */
export function findLink(links, l) {
  const own = links.filter((x) => x.device_id === l.device_id && x.folder_id === l.folder_id);
  return own.find((x) => x.label === l.label) ?? (own.length === 1 && !l.alias ? own[0] : undefined);
}
const HINT = { full: '폴더 밖도 바꿀 수 있습니다. Claude는 기본적으로 자동 판단을 사용합니다.', read: '파일을 고치지 못합니다.', work: '폴더 안을 고칩니다. 위험한 명령은 각 CLI가 막지만 Pi에는 막는 장치가 없습니다.' };
export const CLAUDE_UPDATE = 'Claude full 작업을 하려면 실행 기기의 AOZ를 업데이트하세요.';

export function ClaudePermissionSelect({ value, onChange, disabled, label }) {
  return html`<select aria-label=${label} value=${value} disabled=${disabled} onChange=${(e) => onChange(e.target.value)}>
    <option value="auto">auto (기본, 자동 판단)</option>
    <option value="bypassPermissions">bypassPermissions (권한 확인 건너뛰기)</option>
  </select>`;
}

/** 경로를 치면 그 자리의 하위 폴더를 보여 주고, 고르면 한 단계 들어간다. */
export function FolderDialog({ d, onClose }) {
  const win = d.platform === 'win32', sep = win ? '\\' : '/';
  const [text, setText] = useState(''), [sel, setSel] = useState(-1), [access, setAccess] = useState('work'), [busy, run] = useBusy();
  const [lists, setLists] = useState({}), [start, setStart] = useState(null), [claudePermissionMode, setClaudePermissionMode] = useState('auto');
  const canSetClaudeMode = access === 'full' && d.claudeFolderPermissions === true;
  const box = useRef(null), chosen = useRef(null);
  const cut = Math.max(text.lastIndexOf('/'), win ? text.lastIndexOf('\\') : -1) + 1, base = text.slice(0, cut), part = same(text.slice(cut));
  const at = lists[base], dirs = at?.dirs ?? [];
  const shown = part ? [...dirs.filter((n) => same(n).startsWith(part)), ...(part.startsWith('.') ? [] : dirs.filter((n) => !n.startsWith('.') && same(n).indexOf(part) > 0))] : dirs.filter((n) => !n.startsWith('.'));
  const type = (v) => { setText(v); setSel(-1); };
  const slash = (p) => (p.endsWith(sep) ? p : p + sep);
  const into = (path) => { type(slash(path)); if (fine()) box.current?.focus(); };

  useEffect(() => { (async () => {
    const own = [...d.folders].reverse().map((f) => f.path);
    try {
      let r = await device(d.id, 'dirs.list', { start: true });
      const recent = r.recent ?? own; // 0.1.0은 최근 목록을 모르고 홈을 준다
      if (!r.recent && own[0]) r = await device(d.id, 'dirs.list', { path: own[0].replace(/[\\/][^\\/]+[\\/]?$/, sep) }).catch(() => r);
      setLists((l) => ({ ...l, [slash(r.path)]: r })); setStart({ recent, roots: r.roots ?? [] });
      setText((t) => t || slash(r.path));
    } catch (e) { setLists((l) => ({ ...l, '': { error: e.message } })); setStart({ recent: own, roots: [] }); }
    if (fine()) box.current?.focus();
  })(); }, []);
  useEffect(() => {
    if (!start || at) return;
    let on = true;
    const t = setTimeout(async () => {
      const r = base ? await device(d.id, 'dirs.list', { path: base, hidden: true }).catch((e) => ({ error: e.message })) : { error: `${win ? 'C:\\' : '/ 또는 ~/'}로 시작하는 경로를 입력하세요.` };
      if (on) setLists((l) => ({ ...l, [base]: r }));
    }, 150);
    return () => { on = false; clearTimeout(t); };
  }, [base, start, at]);
  useEffect(() => { chosen.current?.scrollIntoView({ block: 'nearest' }); }, [sel, base]);

  const exact = part && dirs.find((n) => same(n) === part), path = !at || at.error ? null : !part ? at.path : exact ? slash(at.path) + exact : null;
  const had = path && d.folders.some((f) => f.path === path), name = path?.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  const key = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const pick = shown[Math.max(sel, 0)];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = shown.length; if (n) setSel((s) => (e.key === 'ArrowDown' ? (s + 1) % n : (s <= 0 ? n : s) - 1)); }
    else if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey && (part || sel >= 0))) { if (e.key === 'Enter' || pick) e.preventDefault(); if (pick && (part || sel >= 0)) into(base + pick); }
  };
  const crumbs = [];
  if (at?.path) { const root = win ? /^(?:\\\\[^\\]+\\[^\\]+\\?|[a-z]:\\)/i.exec(at.path)?.[0] ?? '' : '/'; let p = root; crumbs.push([root, root]); for (const n of at.path.slice(root.length).split(sep).filter(Boolean)) { p = slash(p) + n; crumbs.push([n, p]); } }
  const drives = start?.roots.length > 1 ? start.roots : null;

  return html`<${Dialog} title=${`${d.name}의 폴더 등록`} onClose=${onClose}>
    ${start?.recent.length > 0 && html`<div class="recent"><h3>최근 등록한 폴더</h3><ul>${start.recent.slice(0, 5).map((r) => html`<li key=${r}><button onMouseDown=${(e) => e.preventDefault()} onClick=${() => into(r)}><${Icon} name="folder" /><span>${r}</span>${d.folders.some((f) => f.path === r) && html`<small>등록됨</small>`}</button></li>`)}</ul></div>`}
    <${Field} label="경로" hint=${fine() ? '이어서 치면 아래 목록이 좁혀지고, Tab이나 Enter로 들어갑니다.' : '이어서 치면 아래 목록이 좁혀집니다.'}><input ref=${box} role="combobox" aria-expanded="true" aria-controls="dirs" aria-autocomplete="list" aria-activedescendant=${sel >= 0 ? `dir-${sel}` : undefined}
      autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" value=${text} onInput=${(e) => type(e.target.value)} onKeyDown=${key} /><//>
    <div class="browser">
      <nav class="crumbs" aria-label="지금 위치">${crumbs.map(([n, p], i) => (i === 0 && drives ? html`<select aria-label="드라이브" value=${drives.find((r) => same(r) === same(p)) ?? ''} onChange=${(e) => into(e.target.value)}>${!drives.some((r) => same(r) === same(p)) && html`<option value="">${n}</option>`}${drives.map((r) => html`<option value=${r}>${r}</option>`)}</select>`
        : html`<button key=${p} class="quiet small" aria-current=${i === crumbs.length - 1 ? 'true' : undefined} onMouseDown=${(e) => e.preventDefault()} onClick=${() => into(p)}>${n}</button>`))}</nav>
      <ul id="dirs" role="listbox" aria-label="하위 폴더">${shown.map((n, i) => html`<li key=${n} id=${`dir-${i}`} ref=${i === sel ? chosen : undefined} role="option" aria-selected=${i === sel} onMouseDown=${(e) => e.preventDefault()} onClick=${() => into(base + n)}><${Icon} name="folder" />${n}</li>`)}</ul>
      ${!at ? html`<p class="dim">불러오는 중</p>` : at.error ? html`<p class="bad-text">${at.error}</p>` : shown.length === 0 && html`<p class="dim">${part ? '맞는 폴더가 없습니다' : '하위 폴더가 없습니다'}</p>`}</div>
    <${Field} label="권한" hint=${HINT[access]}><select value=${access} onChange=${(e) => { setAccess(e.target.value); setClaudePermissionMode('auto'); }}>${Object.entries(ACCESS).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
    ${canSetClaudeMode ? html`<${Field} label="Claude 권한 모드" hint="Claude 작업에만 적용합니다. 권한 확인을 건너뛰려면 직접 선택하세요."><${ClaudePermissionSelect} value=${claudePermissionMode} onChange=${setClaudePermissionMode} /><//>`
      : access === 'full' && html`<p class="dim">${CLAUDE_UPDATE}</p>`}
    <div class="buttons"><button class="primary" disabled=${!path || had || busy} onClick=${async () => { if (await run(() => device(d.id, 'folders.add', { path, access, ...(canSetClaudeMode ? { claudePermissionMode } : {}) }), '폴더를 등록했습니다')) onClose(); }}>${had ? '이미 등록한 폴더' : path ? `${name} 등록` : '폴더를 고르세요'}</button></div><//>`;
}
