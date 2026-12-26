import { resolveTargetTradeDate } from "./technicalObservation/tseMarketCalendar.ts";

type Quote = { latestBarTimestamp?: unknown; dataSource?: unknown };
type Source = { status?: unknown; marketClosed?: unknown; marketDateJst?: unknown; updatedAt?: unknown };

// Card-level labels come from the selected symbol, never the newest quote
// of another symbol in the snapshot. All displayed bar timestamps are JST.
export function quoteLabel(stock: Quote, source: Source) {
  const epoch = stock.latestBarTimestamp;
  const saved = typeof source.updatedAt === "string" ? Date.parse(source.updatedAt) : NaN;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) ||
      epoch <= 0 || !Number.isFinite(saved) || epoch * 1000 > saved) {
    return { text: "株価の日時を確認できません", historical: true };
  }
  const iso = new Date(epoch * 1000 + 9 * 60 * 60_000).toISOString();
  const date = iso.slice(0, 10);
  const label = date.slice(5).replace("-", "/");
  if (stock.dataSource === "daily_fallback") return { text: label + " の日足（代替データ）", historical: true };
  if (stock.dataSource !== "intraday") return { text: "株価の取得元を確認できません", historical: true };
  const stamp = label + " " + iso.slice(11, 16);
  const historical = source.status !== "fresh" || source.marketClosed !== false ||
    date !== source.marketDateJst || saved - epoch * 1000 > 25 * 60_000;
  return { text: historical ? "保存データ ・ " + stamp + " の足" : stamp + " の足（遅延あり）", historical };
}

export function isPreviousSession(marketDate: string | null, oldest: string | null, latest: string | null) {
  if (!marketDate || !oldest || oldest !== latest || oldest >= marketDate) return false;
  try {
    return resolveTargetTradeDate(new Date(marketDate + "T09:00:00+09:00")).targetTradeDate === oldest;
  } catch {
    return false;
  }
}
