import { recordDeliverySummary } from "@/app/lib/push/deliverySummary";
import { alertBarLabel } from "@/app/lib/intradayEvidence";
import { NextResponse } from "next/server";
import { requireCronAuth } from "@/app/lib/cronAuth";
import {
  FAVORITE_BUY_SCORE,
  type FavoriteAiMonitor,
  claimFavoriteActivationNotification,
  getAllFavorites,
  getFavoriteAiWatchState,
  markFavoriteActivationNotified,
  releaseFavoriteActivationNotification,
  setFavoriteAiWatchState,
  startFavoriteAiMonitor,
} from "@/app/lib/favoriteAiMonitor";
import { favoriteBuyMessage } from "@/app/lib/line/favoriteAlerts";
import { getLineUserIdByEmail, pushLineToUser } from "@/app/lib/line/userPush";
import { pushWebToUser } from "@/app/lib/push/userPush";
import { getTseCashSessionStatus } from "@/app/lib/technicalObservation/tseMarketCalendar";
import { PRIME_SIGNAL_SCORE } from "@/app/lib/primeSignalState";

type Stock = {
  dataSource?: string;
  latestBarTimestamp?: number;
  code: string;
  name?: string;
  price?: number;
  score?: number;
  aiPower?: number;
  takeProfit?: number;
  stopLoss?: number;
};

const lineDeliveryEnabled = process.env.FAVORITE_LINE_ALERTS_ENABLED === "true";

// This receipt tracks LINE only. Web Push is attempted once, on monitor creation.
async function sendActivationLine(monitor: FavoriteAiMonitor, baseUrl: string, price: number, quoteTime: string) {
  if (!lineDeliveryEnabled) return { lineSent: false, lineLinked: false };
  const lineUserId = await getLineUserIdByEmail(monitor.userEmail);
  if (!lineUserId) return { lineSent: false, lineLinked: false };
  if (!await claimFavoriteActivationNotification(monitor.id)) return { lineSent: false, lineLinked: true };
  const line = await pushLineToUser(
    lineUserId,
    favoriteBuyMessage(monitor, baseUrl, price, quoteTime),
  ).catch(() => null);
  if (line?.ok) await markFavoriteActivationNotified(monitor.id);
  else await releaseFavoriteActivationNotification(monitor.id);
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
  const [favorites, scanRes] = await Promise.all([
    getAllFavorites(),
    fetch(`${baseUrl}/api/scan?limit=1000`, { cache: "no-store" }),
  ]);

  if (!scanRes.ok) {
    await recordDeliverySummary("favorite-ai-monitor", startedAt, 0, [], 0, true);
    return NextResponse.json({ success: false, error: "scan api failed" }, { status: 500 });
  }

  const scanJson = await scanRes.json();
  const stocks: Stock[] = Array.isArray(scanJson?.stocks) ? scanJson.stocks : [];
  const started = [];
  const waiting = [];

  for (const favorite of favorites) {
    const stock = stocks.find((item) => String(item.code) === favorite.code);
    const score = Number(stock?.score ?? stock?.aiPower ?? 0);
    const price = Number(stock?.price ?? 0);

    if (!stock || !Number.isFinite(price) || price <= 0) {
      waiting.push({ code: favorite.code, score, reason: !stock ? "not_found" : "price_missing" });
      continue;
    }

    const quoteTime = alertBarLabel(stock, scanJson);
    if (!quoteTime || !Number.isFinite(score) || (stock.score ?? stock.aiPower) == null) {
      waiting.push({ code: favorite.code, reason: "unverified_intraday_input" });
      continue;
    }
    const watchState = await getFavoriteAiWatchState(favorite.userEmail, favorite.code);

    if (score < FAVORITE_BUY_SCORE) {
      if (watchState === "DISARMED") {
        await setFavoriteAiWatchState(favorite.userEmail, favorite.code, "ARMED");
      }
      waiting.push({ code: favorite.code, score, reason: "below_buy_score", watchState: "ARMED" });
      continue;
    }

    if (watchState === "DISARMED") {
      waiting.push({ code: favorite.code, score, reason: "waiting_for_rearm", watchState });
      continue;
    }

    const takeProfit = Number(stock.takeProfit ?? Math.round(price * 1.03));
    const stopLoss = Number(stock.stopLoss ?? Math.round(price * 0.98));
    const monitor = await startFavoriteAiMonitor({
      userEmail: favorite.userEmail,
      code: favorite.code,
      name: favorite.name || stock.name || favorite.code,
      entryPrice: price,
      aiPower: score,
      takeProfit,
      stopLoss,
    });
    if (monitor) {
      await setFavoriteAiWatchState(favorite.userEmail, favorite.code, "DISARMED");
      // Neither provider should block the other when credentials, lookup or delivery fail.
      const [webPush, line] = await Promise.all([
        score >= PRIME_SIGNAL_SCORE
          ? { ok: false, sent: 0, failed: 0, reason: "PRIME_SIGNAL_PRIORITY" as const }
          : pushWebToUser(monitor.userEmail, {
              title: "🔵 SIGNALX 買い条件成立",
              body: `${monitor.code} ${monitor.name}｜${quoteTime}の足（遅延あり）｜AI ${monitor.aiPower}｜基準 ${Math.round(monitor.entryPrice).toLocaleString()}円｜利確 ${Math.round(monitor.takeProfit).toLocaleString()}円｜損切 ${Math.round(monitor.stopLoss).toLocaleString()}円`,
              url: `/analysis/${monitor.code}`,
              tag: `signalx-buy-${monitor.id}`,
            }, "buy").catch(() => ({ ok: false, sent: 0, failed: 0, reason: "PUSH_UNAVAILABLE" })),
        sendActivationLine(monitor, baseUrl, price, quoteTime)
          .catch(() => ({ lineSent: false, lineLinked: null })),
      ]);
      started.push({ ...monitor, ...line, webPush });
    }
  }

  await recordDeliverySummary("favorite-ai-monitor", startedAt, started.length,
    started.map(n => n.webPush), started.filter(n => n.lineSent).length);
  return NextResponse.json({
    success: true,
    threshold: FAVORITE_BUY_SCORE,
    favoriteCount: favorites.length,
    startedCount: started.length,
    waitingCount: waiting.length,
    started,
    waiting,
    lineDeliveryEnabled,
  });
}
