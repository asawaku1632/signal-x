import { saveCronRunLog } from "@/app/lib/cronRunLog";

type Attempt = { ok: boolean; reason?: string; failed?: number };
type Job = "prime-signal" | "favorite-ai-monitor" | "favorite-ai-check";

// Never persist stock names, notification bodies, addresses or subscription IDs.
// Counts refer to signal-level attempts. Acceptance does not imply device receipt.
export async function recordDeliverySummary(job: Job, startedAt: string, candidates: number,
  pushes: Attempt[], lineAccepted: number, scanFailed = false) {
  try {
    await saveCronRunLog({
      route: "/api/cron/" + job, status: scanFailed ? "ERROR" : "COMPLETED",
      message: scanFailed ? "Scan unavailable" : "Notification checks finished",
      details: { event: "NOTIFICATION_CHECK", startedAt, candidates, checked: pushes.length,
        pushAccepted: pushes.filter(p => p.ok).length,
        partial: pushes.filter(p => p.ok && (p.failed ?? 0) > 0).length,
        noSubscription: pushes.filter(p => p.reason === "NO_SUBSCRIPTION").length,
        disabled: pushes.filter(p => p.reason === "PREFERENCE_DISABLED").length,
        primePriority: pushes.filter(p => p.reason === "PRIME_SIGNAL_PRIORITY").length,
        pushFailed: pushes.filter(p => !p.ok && !["NO_SUBSCRIPTION", "PREFERENCE_DISABLED",
          "PRIME_SIGNAL_PRIORITY", "NOT_VALIDATED"].includes(p.reason ?? "")).length,
        lineAccepted,
      },
    });
  } catch {
    // Recording the check must never alter already-settled delivery claims.
    console.error("Notification check summary unavailable");
  }
}
