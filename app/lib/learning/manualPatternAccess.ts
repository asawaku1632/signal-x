import { NextResponse } from "next/server";
import { getLearningOwnerSession } from "@/app/lib/learningOwner";
import { isCronAuthorized } from "@/app/lib/learning/checkDailyRunner";
import type { PatternJudgeMode } from "@/app/lib/learning/patternJudgeEngine";

export function privateLearningResponse(data: unknown, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Authorization, Cookie" },
  });
}

// The owner's browser session can read the comparison. A GET triggered by
// navigation or prefetch must never write results on the strength of cookies.
export async function requireManualPatternAccess(request: Request, mode: PatternJudgeMode) {
  if (mode === "execute" && request.method !== "GET") {
    return privateLearningResponse({ success: false, error: "Method not allowed" }, 405);
  }
  if (isCronAuthorized(request)) return null;
  if (mode === "preview" && (await getLearningOwnerSession()).isOwner) return null;
  return privateLearningResponse({ success: false, error: "Unauthorized" }, 401);
}
