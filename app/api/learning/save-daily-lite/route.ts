import { NextResponse } from "next/server";
import { marketScanGuard } from "@/app/lib/marketScanGuard";
import { GET as saveDaily } from "@/app/api/learning/save-daily/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 180;

// Keep the legacy URL but share authorization, JST day lock, the original
// scan and all five dependent writes. Never take an independent snapshot.
export async function GET(request: Request) {
  const market = marketScanGuard();
  if (!market.refreshAllowed) {
    return NextResponse.json({
      success: true, skipped: true, reason: "TSE_MARKET_CLOSED",
      marketDateJst: market.dateJst, route: "save-daily-lite",
    });
  }
  return saveDaily(request);
}
