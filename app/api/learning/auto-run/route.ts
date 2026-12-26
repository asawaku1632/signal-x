import {
  privateLearningResponse,
  requireManualPatternAccess,
} from "@/app/lib/learning/manualPatternAccess";
import { runAutoLearning } from "@/app/lib/learning/autoLearningRunner";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function toNumber(value: string | null, fallback: number): number {
  const num = Number(value ?? fallback);
  return Number.isFinite(num) ? num : fallback;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);

    const mode = searchParams.get("mode") === "execute" ? "execute" : "preview";
    const denied = await requireManualPatternAccess(request, mode);
    if (denied) return denied;

    const judgeLimit = toNumber(searchParams.get("limit"), 100);
    const minSampleCount = toNumber(searchParams.get("minSampleCount"), 3);

    const report = await runAutoLearning({
      mode,
      judgeLimit,
      minSampleCount,
    });

    return privateLearningResponse(report);
  } catch {
    return privateLearningResponse(
      { success: false, error: "AUTO_RUN_FAILED" },
      500,
    );
  }
}
