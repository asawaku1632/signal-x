import { recordDeliverySummary } from "@/app/lib/push/deliverySummary";
import { alertBarLabel } from "@/app/lib/intradayEvidence";
import { NextResponse } from "next/server";
import { requireCronAuth } from "@/app/lib/cronAuth";
import {
  PRIME_SIGNAL_SCORE,
  claimPrimeSignal,
  markPrimeSignalNotified,
  rearmPrimeSignals,
  releasePrimeSignalClaim,
} from "@/app/lib/primeSignalState";
import { pushWebToAll } from "@/app/lib/push/userPush";
import { getTseCashSessionStatus } from "@/app/lib/technicalObservation/tseMarketCalendar";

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
  const scanRes = await fetch(`${baseUrl}/api/scan?limit=1200`, { cache: "no-store" });
  if (!scanRes.ok) {
    await recordDeliverySummary("prime-signal", startedAt, 0, [], 0, true);
    return NextResponse.json({ success: false, error: "scan api failed" }, { status: 500 });
  }

  const scanJson = await scanRes.json();
  const stocks: Stock[] = Array.isArray(scanJson?.stocks) ? scanJson.stocks : [];
  const verified = stocks.filter((stock) =>
    alertBarLabel(stock, scanJson) && Number.isFinite(stock.price) && Number(stock.price) > 0 &&
    Number.isFinite(stock.score ?? stock.aiPower));
  const hotStocks = verified
    .filter((stock) => Number(stock.score ?? stock.aiPower) >= PRIME_SIGNAL_SCORE)
    .sort((a, b) => Number(b.score ?? b.aiPower ?? 0) - Number(a.score ?? a.aiPower ?? 0));

  // Missing/stale symbols are unknown, not evidence that a HOT signal cooled.
  const cooled = verified.filter((s) => Number(s.score ?? s.aiPower) < PRIME_SIGNAL_SCORE);
  if (cooled.length) await rearmPrimeSignals(cooled.map((s) => String(s.code)));

  const notifications = [];

  for (const stock of hotStocks) {
    const score = Number(stock.score ?? stock.aiPower ?? 0);
    const price = Number(stock.price ?? 0);
    const quoteTime = alertBarLabel(stock, scanJson);
    if (!quoteTime) continue;
    const claimed = await claimPrimeSignal(stock.code, score);

    if (!claimed) {
      notifications.push({ code: stock.code, state: "ALREADY_HOT" });
      continue;
    }

    const title = "👑 SIGNALX 大本命シグナル";
    const body = `${stock.code} ${stock.name ?? ""}｜AI ${score}｜${quoteTime}の足（遅延あり） ${Math.round(price).toLocaleString()}円`;
    const push = await pushWebToAll({
      title,
      body,
      url: `/analysis/${stock.code}?source=prime&sourceTitle=${encodeURIComponent("SIGNALX 大本命シグナル")}&sourceDetail=${encodeURIComponent(body)}`,
      tag: `signalx-prime-${stock.code}`,
    }, "prime").catch(() => ({ ok: false, sent: 0, failed: 0, reason: "PUSH_UNAVAILABLE" }));

    if (push.ok) {
      await markPrimeSignalNotified(stock.code, score);
      notifications.push({ code: stock.code, state: "NOTIFIED", push });
    } else {
      await releasePrimeSignalClaim(stock.code);
      notifications.push({ code: stock.code, state: "RETRY", push });
    }
  }

  await recordDeliverySummary("prime-signal", startedAt, hotStocks.length,
    notifications.flatMap(n => n.push ? [n.push] : []), 0);
  return NextResponse.json({
    success: true,
    threshold: PRIME_SIGNAL_SCORE,
    hotCount: hotStocks.length,
    notifications,
  });
}
