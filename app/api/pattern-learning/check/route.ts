import {
  PATTERN_JUDGE_BATCH_SIZE,
  runPatternJudge,
} from "@/app/lib/learning/patternJudgeEngine";
import {
  privateLearningResponse,
  requireManualPatternAccess,
} from "@/app/lib/learning/manualPatternAccess";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const WIN_PERCENT = 2;
const LOSE_PERCENT = -2;

// The old route used a different threshold and wrote only the result column.
// Compare those thresholds on the same verified, pending rows as the main
// engine. Never accept an execution mode here or request current quotes.
export async function GET(request: Request) {
  const startedAt = Date.now();
  try {
    const denied = await requireManualPatternAccess(request, "preview");
    if (denied) return denied;

    const limit = Number(new URL(request.url).searchParams.get("limit") || PATTERN_JUDGE_BATCH_SIZE);
    const report = await runPatternJudge({ mode: "preview", limit });
    const uniqueCodes = new Set<string>();
    const pricedCodes = new Set<string>();
    const counts = { win: 0, lose: 0, hold: 0, skipped: 0 };

    for (const row of report.decisions) {
      uniqueCodes.add(row.code);
      const { entryPrice, judgedPrice } = row;
      if (row.judgeStatus !== "JUDGED" || !Number.isFinite(entryPrice) || entryPrice <= 0 ||
          typeof judgedPrice !== "number" || !Number.isFinite(judgedPrice) || judgedPrice <= 0) {
        counts.skipped++;
        continue;
      }
      pricedCodes.add(row.code);
      const change = ((judgedPrice - entryPrice) / entryPrice) * 100;
      if (change >= WIN_PERCENT) counts.win++;
      else if (change <= LOSE_PERCENT) counts.lose++;
      else counts.hold++;
    }

    return privateLearningResponse({
      success: true,
      mode: "preview",
      readOnly: true,
      limit: report.limit,
      checked: report.processedCount,
      uniqueCodes: uniqueCodes.size,
      priceFound: pricedCodes.size,
      ...counts,
      updated: 0,
      mainRule: { win: report.winCount, lose: report.loseCount, hold: report.holdCount },
      message: "翌営業日の保存値による旧基準（+2%・-2%）と通常基準の比較です。判定結果は更新していません。",
      apiTimeMs: Date.now() - startedAt,
    });
  } catch {
    return privateLearningResponse({ success: false, error: "PATTERN_LEARNING_CHECK_FAILED" }, 500);
  }
}
