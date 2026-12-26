import { sendLine } from "@/app/lib/line/sendLine";
import { requireCronAuth } from "@/app/lib/cronAuth";
import { NextResponse } from "next/server";

import { getPublicBaseUrl } from "@/app/lib/publicBaseUrl";

type FavoriteAlert = {
  code: string;
  name: string;
  judge: string;
  score: number;
  rank: number;
  totalRank: number;
  price?: number;
};

function yen(value?: number) {
  if (value === undefined || value === null) return "-";
  return `${Math.round(value).toLocaleString()}円`;
}

export async function GET(request: Request) {
  const unauthorized = requireCronAuth(request);
  if (unauthorized) return unauthorized;
  try {
    const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;

    if (!token) {
      return NextResponse.json(
        { success: false, error: "LINE token is missing" },
        { status: 500 }
      );
    }

    const baseUrl = getPublicBaseUrl();

    const favoritesRes = await fetch(
      `${baseUrl}/api/favorites-alerts`,
      {
        cache: "no-store",
      }
    );

    const favoritesJson = (await favoritesRes.json()) as {
      alerts?: FavoriteAlert[];
    };
    const alerts =
      (favoritesJson.alerts || [])
    .filter((stock) => stock.score >= 70)
    .sort(
      (a, b) =>
        b.score - a.score
    );

    if (alerts.length === 0) {
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: "お気に入り通知対象なし",
      });
    }

    const message =
      `━━━━━━━━━━━━━━\n` +
      `⭐ お気に入り監視\n` +
      `━━━━━━━━━━━━━━\n\n` +
      alerts
        .map((stock) => {
          return (
            `${stock.code} ${stock.name}\n` +
            `${stock.judge} 信頼度${stock.score}%\n` +
            `🏆 ${stock.rank}位 / ${stock.totalRank}銘柄中\n` +
            `現在値 ${yen(stock.price)}\n` +
            `👇 個別AI解析\n` +
            `${baseUrl}/analysis/${stock.code}`
          );
        })
        .join("\n\n━━━━━━━━━━━━━━\n\n");

    const lineRes = await sendLine(message);
    const text = lineRes.text;

    return NextResponse.json({
      success: lineRes.ok,
      status: lineRes.status,
      count: alerts.length,
      message,
      response: text,
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: "favorite line send failed",
        message: String(error),
      },
      { status: 500 }
    );
  }
}
