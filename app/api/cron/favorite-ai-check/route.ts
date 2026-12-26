import { recordDeliverySummary } from "@/app/lib/push/deliverySummary";
import { alertBarLabel, canRetryActivation } from "@/app/lib/intradayEvidence";
import { NextResponse } from "next/server";
import { requireCronAuth } from "@/app/lib/cronAuth";
import {
  FAVORITE_BUY_SCORE,
  type FavoriteAiMonitor,
  claimFavoriteActivationNotification,
  claimFavoriteResultNotification,
  getActiveFavoriteAiMonitors,
  getPendingFavoriteResultNotifications,
  markFavoriteActivationNotified,
  markFavoriteResultNotified,
  recordFavoriteAiOutcome,
  releaseFavoriteActivationNotification,
  releaseFavoriteResultNotification,
} from "@/app/lib/favoriteAiMonitor";
import { favoriteBuyMessage, favoriteResultMessage } from "@/app/lib/line/favoriteAlerts";
import { getLineUserIdByEmail, pushLineToUser } from "@/app/lib/line/userPush";
import { pushWebToUser } from "@/app/lib/push/userPush";
import { checkUserPriceTargets } from "@/app/lib/push/priceTargetWatcher";
import { getTseCashSessionStatus } from "@/app/lib/technicalObservation/tseMarketCalendar";

type Stock = {
  dataSource?: string;
  latestBarTimestamp?: number;
  code: string;
  price?: number;
  score?: number;
  aiPower?: number;
};
const lineDeliveryEnabled = process.env.FAVORITE_LINE_ALERTS_ENABLED === "true";

function resultAlertUrl(monitor: {
  id: string;
  code: string;
  name: string;
  entryPrice: number;
  takeProfit: number;
  stopLoss: number;
  resultPrice: number | null;
  status: string;
  triggeredAt: string;
  completedAt: string | null;
}) {
  const params = new URLSearchParams({
    result: monitor.status === "WIN" ? "WIN" : "LOSE",
    name: monitor.name,
    entry: String(monitor.entryPrice),
    takeProfit: String(monitor.takeProfit),
    stopLoss: String(monitor.stopLoss),
    resultPrice: String(monitor.resultPrice ?? ""),
    triggeredAt: monitor.triggeredAt,
    completedAt: monitor.completedAt ?? "",
  });
  return `/alerts/result/${encodeURIComponent(monitor.code)}?${params.toString()}`;
}

async function sendResultLine(
  monitor: FavoriteAiMonitor, baseUrl: string, resultPrice: number, result: "WIN" | "LOSE",
) {
  if (!lineDeliveryEnabled) return { lineSent: false, lineLinked: false };
  const lineUserId = await getLineUserIdByEmail(monitor.userEmail);
  if (!lineUserId) return { lineSent: false, lineLinked: false };
  const line = await pushLineToUser(
    lineUserId,
    favoriteResultMessage(monitor, resultPrice, result, baseUrl),
  ).catch(() => null);
  return { lineSent: line?.ok === true, lineLinked: true };
}

export async function GET(req: Request) {
  const unauthorized = requireCronAuth(req);
  if (unauthorized) return unauthorized;

  const session = getTseCashSessionStatus(new Date());
  if (!session.open) {
    return NextResponse.json({
      success: true,
      skipped: true,
      reason: session.reason,
      date: session.date,
      jstTime: session.jstTime,
    });
  }

  const startedAt = new Date().toISOString();
  const baseUrl = new URL(req.url).origin;
  const [monitors, scanRes] = await Promise.all([
    getActiveFavoriteAiMonitors(),
    fetch(`${baseUrl}/api/scan?limit=1000`, { cache: "no-store" }),
  ]);

  if (!scanRes.ok) {
    await recordDeliverySummary("favorite-ai-check", startedAt, 0, [], 0, true);
    return NextResponse.json({ success: false, error: "scan api failed" }, { status: 500 });
  }

  const scanJson = await scanRes.json();
  const stocks: Stock[] = Array.isArray(scanJson?.stocks) ? scanJson.stocks : [];
  const completed = [];
  const active = [];

  for (const monitor of monitors) {
    const stock = stocks.find((item) => String(item.code) === monitor.code);
    const currentPrice = Number(stock?.price ?? 0);

    if (!stock || !Number.isFinite(currentPrice) || currentPrice <= 0) {
      active.push({ ...monitor, currentPrice: 0, state: "PRICE_MISSING" });
      continue;
    }
    const quoteTime = alertBarLabel(stock, scanJson);
    if (!quoteTime) {
      active.push({ ...monitor, currentPrice: 0, state: "UNVERIFIED_QUOTE" });
      continue;
    }

    const outcome =
      currentPrice >= monitor.takeProfit ? "WIN" :
      currentPrice <= monitor.stopLoss ? "LOSE" : null;

    if (outcome) {
      const result = await recordFavoriteAiOutcome(monitor.id, outcome, currentPrice);
      if (result) completed.push({ ...result, currentPrice, lineSent: false });
      continue;
    }

    // A completed, cancelled or expired activation must never be re-announced.
    // claimFavoriteActivationNotification rechecks ACTIVE atomically in SQL.
    const score = Number(stock.score ?? stock.aiPower);
    if (lineDeliveryEnabled && !monitor.activationNotifiedAt &&
        Number.isFinite(score) && score >= FAVORITE_BUY_SCORE &&
        canRetryActivation(monitor.triggeredAt)) {
      // Optional LINE re-delivery cannot interrupt pending results or price targets.
      try {
        const lineUserId = await getLineUserIdByEmail(monitor.userEmail);
        if (lineUserId && alertBarLabel(stock, scanJson) &&
            canRetryActivation(monitor.triggeredAt) &&
            await claimFavoriteActivationNotification(monitor.id)) {
          const line = await pushLineToUser(
            lineUserId, favoriteBuyMessage(monitor, baseUrl, currentPrice, quoteTime, true),
          ).catch(() => null);
          if (line?.ok) await markFavoriteActivationNotified(monitor.id);
          else await releaseFavoriteActivationNotification(monitor.id);
        }
      } catch {
        console.error("Favorite LINE activation retry unavailable");
      }
    }
    active.push({ ...monitor, currentPrice, state: "ACTIVE" });
  }

  const pending = await getPendingFavoriteResultNotifications();
  const notifications = [];

  for (const monitor of pending) {
    const currentPrice = monitor.resultPrice;
    if (currentPrice == null) continue;

    const claimed = await claimFavoriteResultNotification(monitor.id);
    if (!claimed) {
      notifications.push({ id: monitor.id, code: monitor.code, state: "NOTIFICATION_IN_PROGRESS" });
      continue;
    }

    const result = monitor.status === "WIN" ? "WIN" : "LOSE";
    // A rejection from one provider must not lose the other's successful receipt.
    const [webPush, line] = await Promise.all([
      pushWebToUser(monitor.userEmail, {
        title: result === "WIN" ? "🟢 SIGNALX 利確ライン到達" : "🔴 SIGNALX 損切りライン到達",
        body: `${monitor.code} ${monitor.name}｜基準 ${Math.round(monitor.entryPrice).toLocaleString()}円 → 判定時 ${Math.round(currentPrice).toLocaleString()}円｜${result === "WIN" ? "利確" : "損切"}ライン到達`,
        url: resultAlertUrl(monitor),
        tag: `signalx-result-${monitor.id}`,
      }, result === "WIN" ? "take_profit" : "stop_loss")
        .catch(() => ({ ok: false, sent: 0, failed: 0, reason: "PUSH_UNAVAILABLE" })),
      sendResultLine(monitor, baseUrl, currentPrice, result)
        .catch(() => ({ lineSent: false, lineLinked: null })),
    ]);

    const delivered = webPush.ok || line.lineSent;
    if (delivered) await markFavoriteResultNotified(monitor.id);
    else await releaseFavoriteResultNotification(monitor.id);
    notifications.push({
      id: monitor.id, code: monitor.code, state: delivered ? "NOTIFIED" : "NOTIFICATION_RETRY",
      webPush, ...line,
    });
  }

  // Isolated optional feature: price target failures never interrupt LINE or existing alerts.
  let priceTargets: unknown = { skipped: "UNAVAILABLE" };
  try {
    const verified = stocks.filter((stock) => alertBarLabel(stock, scanJson));
    priceTargets = await checkUserPriceTargets(verified, {
      status: scanJson.status,
      updatedAt: scanJson.updatedAt,
      marketClosed: scanJson.marketClosed,
    });
  } catch (error) {
    console.error("Price target notification check failed", error);
  }

  await recordDeliverySummary("favorite-ai-check", startedAt, pending.length,
    notifications.flatMap(n => "webPush" in n ? [n.webPush] : []),
    notifications.filter(n => "lineSent" in n && n.lineSent).length);
  return NextResponse.json({
    success: true,
    priceTargets,
    checkedCount: monitors.length,
    completedCount: completed.length,
    activeCount: active.length,
    pendingNotificationCount: pending.length,
    completed,
    active,
    notifications,
    lineDeliveryEnabled,
  });
}
