// 프로젝트 하나의 읽은 자리. m까지의 메시지와 m 뒤의 구간 r을 읽었고, t까지의 작업 결과와 s에 적은 결과를 확인했다.
// 최신 글만 보고 그 위의 글을 건너뛰어도 건너뛴 글이 읽은 것이 되지 않게 구간을 따로 둔다.
const whole = (v) => Number.isSafeInteger(v) && v >= 0;

/** 저장소의 값을 그대로 믿지 않는다. 알아볼 수 없으면 null */
export function valid(v) {
  if (!v || typeof v !== 'object' || !whole(v.m) || !whole(v.t)) return null;
  const r = Array.isArray(v.r) ? v.r.filter((x) => Array.isArray(x) && x.length === 2 && x.every(whole)) : [];
  const s = v.s && typeof v.s === 'object' ? Object.fromEntries(Object.entries(v.s).filter(([, n]) => whole(n))) : {};
  return { m: v.m, r, t: v.t, s };
}

/** 메시지 id를 읽었다. prev는 바로 앞의 셀 메시지, settled까지는 허브가 안 읽은 것이 없다고 답한 번호다. */
export function readMessage(at, { id, prev }, settled = 0) {
  let m = Math.max(at.m, settled), r = at.r;
  if (id > m && !r.some(([a, b]) => a <= id && id <= b)) {
    if (m >= id - 1 || (prev !== null && prev <= m)) m = id;
    else {
      const near = prev === null ? -1 : r.findIndex(([a, b]) => a <= prev && prev <= b);
      r = near < 0 ? [...r, [id, id]] : r.map((x, i) => (i === near ? [x[0], id] : x));
    }
  }
  r = r.filter(([, b]) => b > m);
  return { ...at, m, r };
}

export const readResult = (at, { task, result }) => (result <= Math.max(at.t, at.s[task] ?? 0) ? at : { ...at, s: { ...at.s, [task]: result } });

/** 허브의 기록이 백업으로 되돌아가면 끝 번호가 읽은 자리보다 작다. 그 뒤에 새로 온 것을 읽은 것으로 치지 않게 물린다. */
export function rewind(at, tip) {
  const back = at.m > tip.m || at.r.some(([, b]) => b > tip.m), undone = at.t > tip.t || Object.values(at.s).some((n) => n > tip.t);
  if (!back && !undone) return at;
  return { m: Math.min(at.m, tip.m), r: at.r.filter(([, b]) => b <= tip.m), t: Math.min(at.t, tip.t), s: Object.fromEntries(Object.entries(at.s).filter(([, n]) => n <= tip.t)) };
}
