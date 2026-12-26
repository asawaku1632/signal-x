import {
  privateLearningResponse,
  requireManualPatternAccess,
} from "@/app/lib/learning/manualPatternAccess";
import { runDailyLearning } from "@/app/lib/learning/learningScheduler";

export const dynamic = "force-dynamic";

const DEBUG_VERSION = "V21_5_DAILY_LEARNING_SCHEDULER_0706";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mode = searchParams.get("mode") === "execute" ? "execute" : "preview";
    const denied = await requireManualPatternAccess(request, mode);
    if (denied) return denied;

    const judgeLimit = Number(searchParams.get("limit") || 20);
    const minSampleCount = Number(searchParams.get("minSampleCount") || 3);

    const report = await runDailyLearning({
      mode,
      judgeLimit,
      minSampleCount,
    });

    return privateLearningResponse({
      success: true,
      debugVersion: DEBUG_VERSION,
      ...report,
    });
  } catch {
    return privateLearningResponse(
      { success: false, error: "RUN_DAILY_LEARNING_FAILED" },
      500,
    );
  }
}
