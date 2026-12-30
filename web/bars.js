import { accounts } from '/accounts.js';
import { duration, html, LABEL, Link, money, useBus, useData, useEffect, useState } from '/lib.js';

const tone = (v) => (v >= 90 ? 'bad' : v >= 75 ? 'warn' : '');
const Mini = ({ label, value }) => html`<span class=${'mini ' + tone(value)}>${label}<i aria-hidden="true"><b style=${{ width: `${Math.min(100, value)}%` }} /></i>${value}%</span>`;
const gb = (n) => (n / 2 ** 30).toFixed(n < 100 * 2 ** 30 ? 1 : 0);

/** 상단 바. 연결한 컴퓨터마다 CPU와 메모리. 허브가 화면이 열려 있는 동안 5초마다 알린다. */
export function Machines({ state }) {
  const [loads, set] = useState({});
  useBus((e) => { if (e.type === 'load') set(e.loads); });
  const say = (d, l) => (!d.online ? '꺼져 있습니다' : l ? `CPU ${l.cpu}%\n메모리 ${gb(l.used)} / ${gb(l.total)}GB` : l === null ? '값이 없습니다. 이 기기의 데몬이 옛 버전이면 새로 받으세요' : '재는 중입니다');
  return html`<header class="strip machines"><${Link} to="/settings" class="brand" title=${`Agent Office Zeta ${state.version}`}><b>Agent Office Zeta</b> <small>${state.version}</small><//><div class="run">${state.devices.map((d) => { const l = d.online ? loads[d.id] : null; const old = d.online && d.version !== state.version; return html`<${Link} key=${d.id} to="/devices" title=${`${d.name} ${d.version ?? ''}\n${say(d, l)}${old ? `\n허브(${state.version})와 버전이 다릅니다. 눌러서 업데이트 방법을 보세요` : ''}`}>
    <i class=${'dot ' + (d.online ? 'done' : 'queued')} /><b>${d.name}</b>${old && html`<small class="warn-text">${d.version}</small>`}${l ? html`<${Mini} label="CPU" value=${l.cpu} /><${Mini} label="RAM" value=${Math.round((l.used / l.total) * 100)} />` : html`<small>${d.online ? (l === null ? '값 없음' : '재는 중') : '꺼짐'}</small>`}<//>`; })}</div></header>`;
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
