import { NextResponse } from "next/server";

import { getAdminSession } from "@/app/lib/admin";
import pool from "@/app/lib/postgres";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function getJstDateString(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export async function POST(request: Request) {
  const { isAdmin } = await getAdminSession();

  if (!isAdmin) {
    return NextResponse.json(
      { success: false, error: "Administrator access required" },
      { status: 403 },
    );
  }

  const targetDate = new URL(request.url).searchParams.get("date") ?? getJstDateString();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
      !Number.isFinite(Date.parse(targetDate)) ||
      new Date(targetDate).toISOString().slice(0, 10) !== targetDate) {
    return NextResponse.json({ success: false, error: "INVALID_DATE" }, { status: 400 });
  }

  try {
    // Daily results retain prices but not the original pattern observations,
    // scan order or input version. A new scan cannot safely fill those gaps.
    const { rows } = await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM daily_stock_results WHERE date = $1::text) AS daily,
              (SELECT COUNT(*)::int FROM pattern_learning_logs WHERE trade_date = $1::text::date) AS patterns,
              (SELECT COUNT(*)::int FROM sector_learning_logs WHERE trade_date = $1::text::date) AS sectors,
              (SELECT COUNT(*)::int FROM market_learning_logs WHERE trade_date = $1::text::date) AS market,
              (SELECT COUNT(*)::int FROM experience_learning_logs WHERE trade_date = $1::text::date) AS experience,
              (SELECT COUNT(*)::int FROM pattern_forward_observations WHERE trade_date = $1::text::date) AS observations`,
      [targetDate],
    );
    return NextResponse.json(
      {
        success: false,
        targetDate,
        dailyStockResultsChanged: false,
        relatedLearningChanged: false,
        counts: rows[0],
        error: "ORIGINAL_SCAN_REQUIRED",
        message: "当初のスキャン入力を確認できないため、再取得と上書きを行いません。",
      },
      { status: 409 },
    );
  } catch (error) {
    console.error("related learning status check failed:", error);
    return NextResponse.json(
      { success: false, targetDate, error: "LEARNING_STATUS_UNAVAILABLE" },
      { status: 500 },
    );
  }
}
