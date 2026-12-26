// A scan's save time does not prove when a particular price was observed.
// Yahoo intraday bars can be delayed. Always show their timestamp on alerts.
type Bar = { latestBarTimestamp?: unknown; dataSource?: unknown };
type Scan = { status?: unknown; marketClosed?: unknown; updatedAt?: unknown };

const MINUTE = 60_000;
const JST = 9 * 60 * MINUTE;
// Same upper bound as the fixed morning study. Never call this a live quote.
const MAX_BAR_AGE = 25 * MINUTE;

export function intradayBarLabel(
  stock: Bar, savedAt: unknown, now: number, maxSnapshotAge = MINUTE,
): string | null {
  if (stock.dataSource !== "intraday" || typeof savedAt !== "string") return null;
  const saved = Date.parse(savedAt);
  const seconds = stock.latestBarTimestamp;
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) ||
      !Number.isFinite(saved) || !Number.isFinite(now) ||
      saved > now || now - saved > maxSnapshotAge) return null;
  const bar = seconds * 1000;
  if (bar > saved || now - bar > MAX_BAR_AGE) return null;
  const dayStart = Math.floor((now + JST) / 86_400_000) * 86_400_000 - JST;
  const minute = (now - dayStart) / MINUTE;
  const open = minute >= 750 && minute < 931 ? 750 :
    minute >= 540 && minute < 691 ? 540 : null;
  if (open === null || bar < dayStart + open * MINUTE) return null;
  return new Date(bar + JST).toISOString().slice(11, 16);
}

export function alertBarLabel(stock: Bar, scan: Scan, now = Date.now()) {
  if (scan.status !== "fresh" || scan.marketClosed !== false) return null;
  return intradayBarLabel(stock, scan.updatedAt, now);
}

// Resends are for one missed delivery, never a new signal. The normal
// monitor/check cadence is 2 minutes apart, then another 10 minutes.
export function canRetryActivation(triggeredAt: string, now = Date.now()) {
  const age = now - Date.parse(triggeredAt);
  return age >= 0 && age < 10 * MINUTE;
}

export function inOpeningWindow(date: string, now = Date.now()) {
  const start = Date.parse(date + "T09:15:00+09:00");
  return now >= start && now <= start + 5 * MINUTE;
}
