// Map a window string ("15m", "1h", "24h", "7d") to a Postgres interval string
// ("15 minutes", ...). The result is passed as a bind parameter ($n::interval),
// never interpolated, so this also serves as the allow-list/validation.
const PATTERN = /^(\d{1,4})(m|h|d)$/;
const UNITS: Record<string, string> = { m: 'minutes', h: 'hours', d: 'days' };

export function windowToInterval(window: string): string | null {
  const match = PATTERN.exec(window);
  if (!match) return null;
  const count = Number(match[1]);
  const unit = match[2] ? UNITS[match[2]] : undefined;
  if (!Number.isInteger(count) || count <= 0 || !unit) return null;
  return `${count} ${unit}`;
}
