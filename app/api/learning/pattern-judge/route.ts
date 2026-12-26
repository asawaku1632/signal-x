import {
  privateLearningResponse,
  requireManualPatternAccess,
} from "@/app/lib/learning/manualPatternAccess";
import { runPatternJudge } from "@/app/lib/learning/patternJudgeEngine";

export const dynamic = "force-dynamic";

const DEBUG_VERSION = "V21_4_PATTERN_JUDGE_ENGINE_0706";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mode = searchParams.get("mode") === "execute" ? "execute" : "preview";
    const denied = await requireManualPatternAccess(request, mode);
    if (denied) return denied;

    const limit = Number(searchParams.get("limit") || 20);

    const report = await runPatternJudge({
      mode,
      limit,
    });

    return privateLearningResponse({
      success: true,
      debugVersion: DEBUG_VERSION,
      ...report,
    });
  } catch {
    return privateLearningResponse(
      { success: false, error: "PATTERN_JUDGE_FAILED" },
      500,
    );
  }
}
