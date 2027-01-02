import { accounts } from '/accounts.js';
import { duration, html, LABEL, Link, money, useBus, useData, useEffect, useLayoutEffect, useRef, useState } from '/lib.js';
import { BAD, SAFE, stats, urgent, WARN, worst } from '/machine-stats.js';

const tone = (v) => (v >= 90 ? 'bad' : v >= 75 ? 'warn' : '');
const Mini = ({ label, value }) => html`<span class=${'mini ' + tone(value)}>${label}<i aria-hidden="true"><b style=${{ width: `${Math.min(100, value)}%` }} /></i>${value}%</span>`;
const gb = (n) => (n / 2 ** 30).toFixed(n < 100 * 2 ** 30 ? 1 : 0);

const WORD = { [WARN]: '주의', [BAD]: '위험' };
/** 상단 바의 지표 하나. 주의와 위험은 색과 함께 글자로도 알린다. */
const Stat = ({ s }) => (s.percent === null ? html`<small>${s.label} 값 없음</small>` : html`<span class=${`mini ${{ [WARN]: 'warn', [BAD]: 'bad' }[s.level] ?? ''}`}>${s.label}${s.volume && html` <span class="volume">${s.volume}</span>`}<i aria-hidden="true"><b style=${{ width: `${s.percent}%` }} /></i> ${s.percent}%${s.free && html` <span>${s.free} 남음${s.tight && ` (바로 ${s.now})`}</span>`}${WORD[s.level] && html` <em>${WORD[s.level]}</em>`}</span>`);
export const line = (s, l) => `${s.label === 'RAM' ? '메모리' : s.label}${s.full ? ` ${s.full}` : ''} ${s.percent === null ? '값 없음' : s.label === 'RAM' ? `${s.percent}%, ${gb(l.used)} / ${gb(l.total)}GB` : `${s.percent}%${s.free ? `, ${s.free} 남음` : ''}${s.now ? `, 바로 쓸 수 있는 공간 ${s.now}` : ''}`}${WORD[s.level] ? ` (${WORD[s.level]})` : ''}`;

/** 지표가 없는 까닭. undefined는 아직 재지 않은 것, null은 재지 못한 것이다. */
export const unmeasured = (d, l) => (!d.online ? '꺼져 있습니다' : l === undefined ? '재는 중입니다' : '값이 없습니다. 이 기기의 데몬이 옛 버전이면 새로 받으세요');

let measured = {};
/** 기기마다 마지막으로 받은 load. 나중에 그린 화면도 다음 알림을 기다리지 않고 바로 보인다. */
export function useLoads() {
  const [loads, set] = useState(measured);
  useBus((e) => { if (e.type === 'load') set(measured = e.loads ?? {}); });
  return loads;
}

/** 기기에서 진행 중인 작업 수. 꺼진 기기의 수는 지금도 도는지 알 수 없어 세지 않는다. 위험도와는 상관없다. */
const running = (d) => (d.online && Number.isInteger(d.runningTasks) && d.runningTasks > 0 ? d.runningTasks : 0);
const Running = ({ n }) => html`<span class="project-count running" role="img" aria-label=${`진행 중인 작업 ${n}개`}><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4l13 8-13 8z" /></svg>${n}</span>`;

/** 상단 바. 연결한 컴퓨터마다 진행 중인 작업 수와 CPU, 메모리, 디스크. 급한 기기와 지표가 왼쪽에 오고 여유 있는 지표는 숨긴다. 허브가 화면이 열려 있는 동안 5초마다 알린다. */
export function Machines({ state }) {
  const loads = useLoads(), run = useRef(null);
  const say = (d, l, list) => (d.online && list ? list.map((s) => line(s, l)).join('\n') : unmeasured(d, l));
  const rows = urgent(state.devices.map((d) => { const l = d.online ? loads[d.id] : null, list = stats(l, d.platform); return { d, l, list, level: worst(list) }; }));
  // moveBefore가 없는 브라우저는 자리가 바뀌며 옮겨진 링크의 초점을 놓는다. 키보드로 보던 자리를 돌려준다.
  const held = run.current?.contains(document.activeElement) ? document.activeElement : null;
  useLayoutEffect(() => { if (held?.isConnected && document.activeElement !== held) held.focus({ preventScroll: true }); });
  return html`<header class="strip machines"><${Link} to="/settings" class="brand" title=${`Agent Office Zeta ${state.version}`}><b>Agent Office Zeta</b> <small>${state.version}</small><//><div class="run" ref=${run}>${rows.map(({ d, l, list }) => { const old = d.online && d.version !== state.version, n = running(d); return html`<${Link} key=${d.id} to="/devices" title=${`${d.name} ${d.version ?? ''}\n${n ? `진행 중인 작업 ${n}개\n` : ''}${say(d, l, list)}${old ? `\n허브(${state.version})와 버전이 다릅니다. 눌러서 업데이트 방법을 보세요` : ''}`}>
    <i class=${'dot ' + (d.online ? 'done' : 'queued')} /><b>${d.name}</b>${n > 0 && html`<${Running} n=${n} />`}${old && html`<small class="warn-text">${d.version}</small>`}${list ? urgent(list.filter((s) => s.level > SAFE || s.percent === null)).map((s) => html`<${Stat} key=${s.key} s=${s} />`) : html`<small>${!d.online ? '꺼짐' : l === undefined ? '재는 중' : '값 없음'}</small>`}<//>`; })}</div></header>`;
}

/** 모델별 한도는 급할 때만 보인다. 모델 묶음마다 한도가 있는 구독은 가장 많이 쓴 묶음을 고른다. */
export function main(windows) {
  const plain = windows.filter((w) => !w.name.includes(' '));
  if (plain.length) return [...plain.slice(0, 2), ...windows.filter((w) => w.name.includes(' ') && w.usedPercent >= 75)];
  const top = windows.reduce((a, w) => (w.usedPercent > (a?.usedPercent ?? -1) ? w : a), null), group = top?.name.replace(/^\S+/, '');
  return windows.filter((w) => w.name.endsWith(group)).sort((a, b) => b.name.startsWith('5') - a.name.startsWith('5')).slice(0, 2);
}

/** 하단 바. 구독 한도와 API로 쓴 돈 */
export function Quota({ state }) {
  const { data, reload } = useData('/limits');
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) reload(); }, 60_000); return () => clearInterval(t); }, [reload]);
  const order = Object.keys(LABEL), list = accounts(data, state.devices).sort((a, b) => order.indexOf(a.backend) - order.indexOf(b.backend));
  const twins = (l) => list.filter((x) => x.backend === l.backend).length > 1;
  const tip = (l) => [LABEL[l.backend], [...new Set(l.on)].join(', '), ...l.windows.map((w) => `${w.name} ${w.usedPercent}%${w.resetsAt > Date.now() ? `, ${duration(w.resetsAt - Date.now())} 뒤 초기화` : ''}`), l.spent && `이번 달 ${money(l.spent.month)}`, l.error].filter(Boolean).join('\n');
  return html`<footer class="strip quota"><${Link} to="/usage" class="run" aria-label="사용량 보기">${!data ? html`<small>사용량을 읽는 중</small>` : list.length === 0 ? html`<small>사용량 정보가 없습니다</small>`
    : list.map((l) => html`<span key=${l.device + l.backend} title=${tip(l)}><b>${LABEL[l.backend].replace(/ (Code|API)$/, '')}${twins(l) ? ` ${l.on[0]}` : ''}</b>${(l.spent ? l.windows.filter((w) => w.usedPercent >= 75) : main(l.windows)).map((w) => html`<${Mini} label=${w.name} value=${w.usedPercent} />`)}${l.spent && html`<span>오늘 ${money(l.spent.day)}</span>`}${l.error && !l.windows.length && html`<small>확인 필요</small>`}</span>`)}<//></footer>`;
}
