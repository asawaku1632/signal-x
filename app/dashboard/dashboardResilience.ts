export type TodayMarketAvailability = {
  status?: string;
  topStock?: unknown | null;
};

function hasIdentity(value: unknown): value is { code: string; name: string } {
  return !!value && typeof value === "object" &&
    "code" in value && typeof value.code === "string" && value.code.trim() !== "" &&
    "name" in value && typeof value.name === "string" && value.name.trim() !== "";
}

export function isTodayMarketReady(
  httpStatus: number,
  data: TodayMarketAvailability | null,
) {
  return httpStatus === 200 && data?.status !== "loading" && hasIdentity(data?.topStock);
}

type Stock = {
  code: string;
  name: string;
  score: number;
  rawAiPower?: number;
  changePercent?: number;
  volumeRatio?: number;
  patternSignal?: string;
};

export type DashboardScan = {
  status: "loading" | "preparing" | "error" | "empty" | "fresh" | "saved";
  stocks: Stock[];
};

function isStock(value: unknown): value is Stock {
  if (!hasIdentity(value)) return false;
  const row: Partial<Stock> = value;
  return Number.isFinite(row.score) &&
    [row.rawAiPower, row.changePercent, row.volumeRatio]
      .every(number => number == null || Number.isFinite(number));
}

export function dashboardScan(httpStatus: number, payload: unknown): DashboardScan {
  const failed: DashboardScan = { status: "error", stocks: [] };
  if (httpStatus === 202) return { status: "preparing", stocks: [] };
  if (httpStatus !== 200 || !payload || typeof payload !== "object") return failed;
  const data = payload as Record<string, unknown>;
  if (data.success === false) return failed;
  if (data.status === "loading") return { status: "preparing", stocks: [] };
  if (data.status != null && data.status !== "fresh" && data.status !== "stale") return failed;
  if (!Array.isArray(data.stocks) || !data.stocks.every(isStock)) return failed;
  if (!data.stocks.length) return { status: "empty", stocks: [] };

  // Keep the ranking order used by /ranking. Never promote yesterday's
  // saved results to today's signals just because the HTTP request worked.
  const stocks = [...data.stocks].sort((a, b) =>
    (b.rawAiPower ?? b.score) - (a.rawAiPower ?? a.score) ||
    (b.changePercent ?? 0) - (a.changePercent ?? 0) ||
    (b.volumeRatio ?? 0) - (a.volumeRatio ?? 0) ||
    a.code.localeCompare(b.code, "ja", { numeric: true }),
  ).slice(0, 100);
  const fresh = data.status === "fresh" && data.marketClosed === false &&
    typeof data.marketDateJst === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.marketDateJst) &&
    data.oldestQuoteDateJst === data.marketDateJst &&
    data.latestQuoteDateJst === data.marketDateJst &&
    data.quoteTimestampCount === data.stocks.length;
  return { status: fresh ? "fresh" : "saved", stocks };
}

export type LearningSummary = { total: number; win: number; lose: number; hold: number };

export function dashboardLearning(httpStatus: number, payload: unknown): LearningSummary | null {
  if (httpStatus !== 200 || !payload || typeof payload !== "object") return null;
  const data = payload as Record<string, unknown>;
  const fields = [data.total, data.win, data.lose, data.hold];
  if (data.success !== true ||
      !fields.every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
    return null;
  }
  const counts = payload as LearningSummary;
  return counts.win + counts.lose + counts.hold <= counts.total ? counts : null;
}
