export const PURCHASE_REASONS = {
  featured: "注目株", top5: "今日のAI TOP5", ranking: "ランキング", prime: "大本命通知",
  buy_signal: "買い条件通知", surge: "爆益前兆通知", rapid_rise: "急上昇通知",
  swing: "スイング候補", scan: "銘柄スキャン", rating: "レーティング情報",
  analysis: "個別AI解析", favorites: "お気に入り", technical: "チャート・テクニカル判断", own: "自分自身の判断", other: "その他",
} as const;
export type Reason = keyof typeof PURCHASE_REASONS;
export const REVIEW_LABELS = {
  good: "購入判断は正しかった", early: "購入が早すぎた", late: "購入が遅すぎた",
  selection: "銘柄選定が悪かった", pending: "判断保留",
} as const;
export type Review = { judgment: keyof typeof REVIEW_LABELS; memo: string; reviewedAt: string };
export type PurchaseContext = {
  reasons: Reason[]; memo: string; source: Reason | null; sourceRank: number | null;
  sourceTitle: string | null; sourceDetail: string | null;
  scanUpdatedAt: string | null; barTimestamp: number | null;
  rsi: number | null; volumeRatio: number | null; changePercent: number | null;
};
export function isReason(v: unknown): v is Reason {
  return typeof v === "string" && Object.hasOwn(PURCHASE_REASONS, v);
}
const str = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
const rank = (v: unknown) => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : num(v);
  return n !== null && Number.isSafeInteger(n) && n > 0 && n <= 10000 ? n : null;
};
export function normalizePurchase(value: unknown): PurchaseContext | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const source = isReason(v.source) ? v.source : null;
  const updated = str(v.scanUpdatedAt, 50);
  return {
    reasons: Array.isArray(v.reasons) ? [...new Set(v.reasons.filter(isReason))] : [],
    memo: str(v.memo, 1000), source, sourceRank: source ? rank(v.sourceRank) : null,
    sourceTitle: source ? str(v.sourceTitle, 200) || null : null,
    sourceDetail: source ? str(v.sourceDetail, 1000) || null : null,
    scanUpdatedAt: updated && Number.isFinite(Date.parse(updated)) ? new Date(updated).toISOString() : null,
    barTimestamp: typeof v.barTimestamp === "number" && Number.isFinite(v.barTimestamp) && v.barTimestamp > 0 && v.barTimestamp < 4102444800 ? v.barTimestamp : null, rsi: num(v.rsi), volumeRatio: num(v.volumeRatio), changePercent: num(v.changePercent),
  };
}
export function normalizeReview(value: unknown, now = new Date()): Review | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.judgment !== "string" || !Object.hasOwn(REVIEW_LABELS, v.judgment)) return null;
  return { judgment: v.judgment as Review["judgment"], memo: str(v.memo, 1000), reviewedAt: now.toISOString() };
}
export function sourceParams(source: Reason, sourceRank?: number, title?: string, detail?: string) {
  const q = new URLSearchParams({ source });
  if (rank(sourceRank)) q.set("sourceRank", String(sourceRank));
  if (title) q.set("sourceTitle", str(title, 200));
  if (detail) q.set("sourceDetail", str(detail, 1000));
  return q.toString();
}
export function purchaseHref(code: string, params: Pick<URLSearchParams, "get">, fallback: Reason) {
  const raw = params.get("source");
  const source = isReason(raw) ? raw : fallback;
  const q = new URLSearchParams({ code, source });
  if (isReason(raw)) for (const key of ["sourceRank", "sourceTitle", "sourceDetail"]) {
    const value = params.get(key);
    if (value) q.set(key, value.slice(0, 1000));
  }
  return "/simulation?" + q.toString();
}
export function reasonStats(trades: {purchaseContext?: PurchaseContext | null; entryPrice: number; exitPrice: number | null; quantity: number; status: string}[]) {
  const closed = trades.filter(t => t.status === "CLOSED" && t.exitPrice !== null && Number.isFinite(t.exitPrice));
  return [...Object.keys(PURCHASE_REASONS), "unrecorded"].map(key => {
    const matching = closed.filter(t => key === "unrecorded" ? !t.purchaseContext?.reasons.length : t.purchaseContext?.reasons.includes(key as Reason));
    const pnls = matching.map(t => (t.exitPrice! - t.entryPrice) * t.quantity);
    const wins = pnls.filter(p => p > 0), losses = pnls.filter(p => p < 0);
    const sum = pnls.reduce((a,b) => a+b,0);
    return {key, count: pnls.length, wins: wins.length, winRate: pnls.length ? wins.length / pnls.length * 100 : 0, total: sum,
      avg: pnls.length ? sum/pnls.length : 0, avgWin: wins.length ? wins.reduce((a,b)=>a+b,0)/wins.length : null,
      avgLoss: losses.length ? losses.reduce((a,b)=>a+b,0)/losses.length : null, worst: losses.length ? Math.min(...losses) : null};
  }).filter(row => row.count > 0);
}
