/** 한도는 계정에 붙는다. 계정이 같은 기기들은 가장 최근에 읽은 값 하나로 보이고, 계정을 모르면 기기마다 따로 보인다. */
export function accounts(limits, devices) {
  const list = [];
  for (const l of limits ?? []) {
    if (!l.windows.length && !l.error && !l.spent) continue;
    const name = devices.find((d) => d.id === l.device)?.name ?? l.device, twin = list.find((x) => x.backend === l.backend && same(x, l));
    if (!twin) { list.push({ ...l, on: [name] }); continue; }
    const on = [...twin.on, name], newer = !!twin.error !== !!l.error ? !!twin.error : (l.read ?? l.at) > (twin.read ?? twin.at);
    if (newer) Object.assign(twin, { error: undefined, note: undefined, spent: undefined }, l);
    twin.on = on;
  }
  return list;
}
/** 두 기기에서 읽은 것이 같은 한도인지 */
export function same(a, b) {
  if (a.account || b.account) return a.account === b.account;
  // agy는 계정을 알려 주지 않는다. 5시간과 주간 한도는 처음 쓴 때부터 세므로, 서버가 준 초기화 시각이 초까지 같으면 같은 한도다.
  return a.backend === 'agy' && a.windows.some((w) => w.resetsAt && b.windows.some((x) => x.name === w.name && x.resetsAt === w.resetsAt));
}
