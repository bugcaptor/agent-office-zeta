/** 위험도. SAFE는 상단 바에서 숨긴다. */
export const SAFE = 0, NORMAL = 1, WARN = 2, BAD = 3;
const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const level = (percent) => (percent >= 90 ? BAD : percent >= 75 ? WARN : percent >= 50 ? NORMAL : SAFE);
/** 표시와 판정이 어긋나지 않게 내림한다. 89.9%는 89%이고 주의다. */
const ratio = (used, total) => (num(used) && num(total) && total > 0 ? Math.min(100, Math.floor((100 * used) / total)) : null);

/** 남은 공간도 내림한다. 10GB에 못 미치면 9.9GB로 보인다. k는 단위 사이의 배수로, Finder는 1000, Windows 탐색기는 1024다. */
export function size(bytes, k = 1024) {
  const [n, unit] = bytes >= k ** 4 ? [bytes / k ** 4, 'TB'] : bytes >= k ** 3 ? [bytes / k ** 3, 'GB'] : [bytes / k ** 2, 'MB'];
  return (unit === 'TB' || (unit === 'GB' && n < 10) ? (Math.floor(n * 10) / 10).toFixed(1) : Math.floor(n)) + unit;
}
const short = (label) => label.replace(/(?<=.)[\\/]+$/, '').split(/[\\/]/).pop() || label;

/** macOS가 지워서 마련할 공간은 급히 쓸 때 늦을 수 있다. 그래서 남은 공간의 위험은 바로 쓸 수 있는 공간(free)으로 판정한다. */
function disk(d, i, k) {
  if (!d || !num(d.total) || !num(d.available) || d.total === 0 || d.available > d.total) return null;
  const percent = ratio(d.total - d.available, d.total), name = typeof d.label === 'string' ? d.label.trim() : '';
  const now = num(d.free) && d.free < d.available ? d.free : null, left = now ?? d.available, room = left < 3 * k ** 3 ? BAD : left < 10 * k ** 3 ? WARN : SAFE;
  return { key: `disk:${i}:${name}`, label: '디스크', volume: short(name), full: name, percent, free: size(d.available, k), now: now === null ? null : size(now, k), tight: now !== null && room > SAFE, level: Math.max(level(percent), room) };
}

/** `load` 하나를 늘 같은 차례(CPU, RAM, 받은 순서의 디스크)의 지표로 바꾼다. 잴 수 없었던 CPU와 RAM은 percent가 null이다. 쓸 값이 없으면 null. platform은 그 기기의 운영체제. */
export function stats(load, platform) {
  if (!load || typeof load !== 'object') return null;
  const basic = [['CPU', ratio(load.cpu, 100)], ['RAM', ratio(load.used, load.total)]].map(([label, percent]) => ({ key: label, label, percent, level: percent === null ? SAFE : level(percent) }));
  const list = [...basic, ...(Array.isArray(load.disks) ? load.disks.map((d, i) => disk(d, i, platform === 'darwin' ? 1000 : 1024)).filter(Boolean) : [])];
  return list.some((s) => s.percent !== null) ? list : null;
}

/** 위험도만 견준다. 같은 위험도 안에서는 값이 오르내려도 원래 차례를 지켜 자리가 자주 바뀌지 않는다. */
export const urgent = (list, of = (x) => x.level) => [...list].sort((a, b) => of(b) - of(a));
export const worst = (list) => Math.max(SAFE, ...(list ?? []).map((s) => s.level));
