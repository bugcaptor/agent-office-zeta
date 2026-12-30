export function localDay(now = Date.now()) {
  const start = new Date(now), next = new Date(now);
  start.setHours(0, 0, 0, 0);
  next.setDate(next.getDate() + 1);
  next.setHours(0, 0, 0, 0);
  return { since: +start, next: +next };
}

export function dailyCostText(data, error) {
  if (error || data?.costUsd === null || (data?.incomplete && data.costUsd === 0)) return '—';
  if (!data) return '…';
  const cost = data.costUsd;
  const usd = cost === 0 ? '$0' : cost < 0.0001 ? '<$0.0001' : `$${cost.toFixed(cost < 0.01 ? 4 : 2)}`;
  return usd + (data.incomplete ? '+' : '');
}
