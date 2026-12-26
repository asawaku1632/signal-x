import { randomUUID } from "node:crypto";
import { saveCronRunLog } from "@/app/lib/cronRunLog";
import { restoreLearningDay } from "@/app/lib/relatedLearning";
import { getLearningSaveStatus } from "@/app/lib/learning/learningSaveStatus";
import { getFallbackTotalStockList } from "@/app/lib/learning/scanEngine";
import { validateDailyScanCoverage } from "@/app/lib/learning/dailyScanGuard";
import { tryAcquireDailySaveLock, releaseDailySaveLock } from "@/app/lib/learning/dailySaveLock";

const route = "/api/learning/save-daily";
type Status = Awaited<ReturnType<typeof getLearningSaveStatus>>;

// Called only by the authenticated monitor. No HTTP call to save-daily:
// if the snapshot disappears, recovery must never start a fresh scan.
export async function monitorRecovery(previous: Status) {
  const targetDate = previous.today;
  const runId = randomUUID();
  if (!previous.isBusinessDay || previous.recovery.state !== "CHECK_ORIGINAL") return previous;
  if (!await tryAcquireDailySaveLock(targetDate, runId)) return getLearningSaveStatus();
  try {
    const current = await getLearningSaveStatus();
    const { originalRunId, state } = current.recovery;
    if (current.today !== targetDate || !current.isBusinessDay || state !== "CHECK_ORIGINAL" ||
        !originalRunId || originalRunId !== previous.recovery.originalRunId ||
        current.savedCount !== previous.savedCount ||
        !validateDailyScanCoverage(current.savedCount, getFallbackTotalStockList()).valid) return current;
    const startedAt = Date.now();
    const details = {
      targetDate, runId, sourceRunId: originalRunId, automaticRecovery: true,
      savedCount: current.savedCount, stage: "related-learning-save", dailyRowsAdded: 0,
      delaySeconds: current.delaySeconds, scheduledFor: current.scheduledFor, receivedAt: current.receivedAt,
    };
    const receipt = await saveCronRunLog({
      route, status: "STARTED", details, message: "保存時の入力を使った当日再試行を開始しました",
    });
    if (!receipt?.id) return current;
    let failureReason = "ORIGINAL_LEARNING_INPUT_UNVERIFIED";
    let recovered = false;
    try {
      recovered = Boolean(await restoreLearningDay({
        targetDate, runId, existingCount: current.savedCount, originalRunId, startedAt,
      }));
    } catch {
      failureReason = "RELATED_RETRY_FAILED";
    }
    if (!recovered) {
      await saveCronRunLog({
        route, status: "ERROR", httpStatus: 409, message: "当日再試行の完了を確認できません",
        details: { ...details, relatedCommitted: false, failureReason, durationMs: Date.now() - startedAt },
      });
    }
    return await getLearningSaveStatus();
  } finally {
    await releaseDailySaveLock(targetDate, runId);
  }
}
