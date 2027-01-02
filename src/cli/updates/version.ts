const SEMVER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export const isVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 100 && SEMVER.test(v);
/** 시험판이 아닌 것. 최신 버전으로는 이것만 받는다. */
export const isStable = (v: unknown): v is string => isVersion(v) && !SEMVER.exec(v)![4];

/** SemVer 순서. a가 새것이면 양수다. 둘 다 isVersion이어야 한다. */
export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  if (!x || !y) throw new Error('버전 형식이 아닙니다');
  for (const i of [1, 2, 3]) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  if (!x[4] || !y[4]) return Number(!x[4]) - Number(!y[4]);
  const p = x[4].split('.'), q = y[4].split('.');
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const l = p[i], r = q[i];
    if (l === r) continue;
    if (l === undefined || r === undefined) return l === undefined ? -1 : 1;
    const ln = /^\d+$/.test(l), rn = /^\d+$/.test(r);
    if (ln && rn) return Number(l) - Number(r);
    return ln !== rn ? (ln ? -1 : 1) : l < r ? -1 : 1;
  }
  return 0;
}
