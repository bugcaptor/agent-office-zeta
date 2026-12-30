import { api, duration, go, hitRate, html, Icon, LABEL, Limits, Link, money, tokens, useData, useState, when } from '/lib.js';
import { accounts } from '/accounts.js';

const KIND = { chat: '대화', event: '결과 정리', compact: '요약', task: '작업', image: '그림' };
const cost = (u) => (u.unpriced === u.runs && u.runs ? '알 수 없음' : `${money(u.cost)}${u.unpriced ? ' 이상' : ''}`);

export function Usage({ state }) {
  const [days, setDays] = useState(7), { data: u, error } = useData(`/usage?days=${days}`), limits = useData('/limits');
  return html`<main class="page"><header class="top"><button class="ghost only-small" aria-label="프로젝트 목록" onClick=${() => go('/')}><${Icon} name="back" /></button><h1>사용량</h1>
      <div class="segment" role="group" aria-label="기간">${[[1, '하루'], [7, '7일'], [30, '30일']].map(([d, label]) => html`<button aria-pressed=${days === d} onClick=${() => setDays(d)}>${label}</button>`)}</div></header>
    <div class="scroll"><div class="wide stack">
      <section><h2>구독 한도</h2><div class="backends">${accounts(limits.data, state.devices).map((l) => html`<div key=${l.device + l.backend}><div class="row"><b>${LABEL[l.backend]}</b><small>${state.devices.length > 1 ? [...new Set(l.on)].join(', ') : l.note ?? ''}</small></div>
        <${Limits} list=${l.windows} />${l.spent && html`<small>실제 청구: 오늘 ${money(l.spent.day)}, 이번 달 ${money(l.spent.month)}</small>`}${l.error && html`<small class="bad-text">${l.error}</small>`}</div>`)}${!limits.data && html`<p class="dim">${limits.error ?? '각 CLI에서 읽는 중'}</p>`}</div></section>
      ${error && html`<p class="bad-text">${error}</p>`}
      ${u && html`<section><h2>토큰과 비용</h2>
        <dl class="totals"><div><dt>추정 비용</dt><dd>${cost(u.total)}</dd></div><div><dt>캐시에서 읽은 입력</dt><dd>${hitRate(u.total)}%</dd></div><div><dt>입력</dt><dd>${tokens(u.total.input + u.total.cache_read + u.total.cache_write)}</dd></div><div><dt>출력</dt><dd>${tokens(u.total.output)}</dd></div></dl>
        <p class="dim">구독으로 쓴 것도 공개 API 요금으로 계산한 값입니다. 실제 청구액이 아닙니다.${u.total.unpriced ? ` 모델이나 요금을 알 수 없는 ${u.total.unpriced}건은 비용에 넣지 않았습니다.` : ''}</p>
        ${days > 1 && html`<${Daily} rows=${u.daily} days=${days} />`}</section>
        <section><h2>모델별</h2><${Table} head=${['모델', '비용', '캐시', '새 입력', '캐시 읽기', '캐시 쓰기', '출력', '실행']} rows=${u.models.map((m) => [html`${m.model ?? '기본 모델'}<small>${LABEL[m.backend]}</small>`, cost(m), hitRate(m) + '%', tokens(m.input), tokens(m.cache_read), tokens(m.cache_write), tokens(m.output), m.runs])} /></section>
        <section><h2>프로젝트와 대화별</h2><${Table} head=${['이름', '비용', '캐시', '입력', '출력', '실행']} rows=${u.projects.map((p) => [state.projects.some((x) => x.id === p.id) ? html`<${Link} to=${`/p/${p.id}`}>${p.name}<//>` : p.name, cost(p), hitRate(p) + '%', tokens(p.input + p.cache_read + p.cache_write), tokens(p.output), p.runs])} /></section>
        <section><h2>최근 실행</h2><${Table} head=${['시각', '종류', '모델', '캐시', '입력', '출력', '비용', '대화']} rows=${u.recent.map((r) => [when(r.started_at), r.status === 'failed' ? html`${KIND[r.kind]} <span class="bad-text">실패</span>` : KIND[r.kind], r.model ?? LABEL[r.backend], hitRate(r) + '%', tokens(r.input + r.cache_read + r.cache_write), tokens(r.output), money(r.cost_usd), r.reason ? `${r.reason}${r.idle_ms > 60000 ? ` (${duration(r.idle_ms)} 만에)` : ''}` : ''])} /></section>`}
    </div></div></main>`;
}

const Table = ({ head, rows }) => (rows.length ? html`<div class="tablebox"><table><thead><tr>${head.map((x) => html`<th>${x}</th>`)}</tr></thead><tbody>${rows.map((r) => html`<tr>${r.map((c) => html`<td>${c}</td>`)}</tr>`)}</tbody></table></div>` : html`<p class="dim">아직 기록이 없습니다.</p>`);

function Daily({ rows, days }) {
  const [at, setAt] = useState(null), by = Object.fromEntries(rows.map((r) => [r.day, r])), pad = (n) => String(n).padStart(2, '0');
  const list = Array.from({ length: days }, (_, i) => { const d = new Date(); d.setDate(d.getDate() - (days - 1 - i)); const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; return { key, label: `${d.getMonth() + 1}/${d.getDate()}`, u: by[key] }; });
  const max = Math.max(...list.map((d) => d.u?.cost ?? 0), 0.01), every = days > 7 ? 5 : 1;
  return html`<figure class="daily"><figcaption>날짜별 추정 비용, 가장 큰 날 ${money(max)}</figcaption>
    <div class="bars" onMouseLeave=${() => setAt(null)}>${list.map((d, i) => html`<div key=${d.key} tabindex="0" aria-label=${`${d.label} ${money(d.u?.cost ?? 0)}`} onMouseEnter=${() => setAt(i)} onFocus=${() => setAt(i)} onBlur=${() => setAt(null)}>
      <i style=${{ height: `${((d.u?.cost ?? 0) / max) * 100}%` }} />${at === i && html`<div class=${'tip' + (i > days / 2 ? ' left' : '')}><b>${money(d.u?.cost ?? 0)}</b><span>${d.label}, ${d.u?.runs ?? 0}번 실행</span><span>캐시 ${d.u ? hitRate(d.u) : 0}%</span></div>`}</div>`)}</div>
    <div class="axis">${list.map((d, i) => html`<span>${(days - 1 - i) % every === 0 ? d.label : ''}</span>`)}</div></figure>`;
}
