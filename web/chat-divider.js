const MINUTE = 60_000;

const dateOf = (ms) => {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(+date) ? null : date;
};

/** Between adjacent visible rows only. A missing/invalid timestamp cannot establish a boundary. */
export function chatDivider(locale) {
  const dateLabel = new Intl.DateTimeFormat(locale, { calendar: 'gregory', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const language = new Intl.Locale(dateLabel.resolvedOptions().locale).language;
  const unit = (name) => new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: language === 'ko' ? 'short' : 'long' });
  const hours = unit('hour'), minutes = unit('minute'), list = new Intl.ListFormat(locale, { type: 'unit', style: 'narrow' });
  return (previous, current) => {
    const before = dateOf(previous), after = dateOf(current);
    if (!before || !after) return null;
    if (before.toDateString() !== after.toDateString()) return { label: dateLabel.format(after), dateTime: after.toISOString() };
    const elapsed = Math.floor((after - before) / MINUTE);
    if (elapsed < 60) return null;
    const parts = [hours.format(Math.floor(elapsed / 60))];
    if (elapsed % 60) parts.push(minutes.format(elapsed % 60));
    const duration = list.format(parts);
    return { label: language === 'ko' ? `${duration} 후` : language === 'en' ? `${duration} later` : `+${duration}` };
  };
}
