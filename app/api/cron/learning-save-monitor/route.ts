import { NextResponse } from "next/server";

import { saveCronRunLog } from "@/app/lib/cronRunLog";
import { notifyLearningFailure } from "@/app/lib/learning/learningAlert";
import { getLearningSaveStatus } from "@/app/lib/learning/learningSaveStatus";
import { monitorRecovery } from "@/app/lib/learning/monitoredRecovery";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

const ROUTE = "/api/cron/learning-save-monitor";

function isAuthorized(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization") ?? "";
  return Boolean(cronSecret && authorization === `Bearer ${cronSecret}`);
}

export async function GET(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  try {
    const before = await getLearningSaveStatus();
    // Recover before suppressing duplicate alerts. A successful failure
    // notification is not evidence that the five related writes committed.
    const status = await monitorRecovery(before);
    if (!status.isBusinessDay || status.health === "ok" || status.health === "running") {
      await saveCronRunLog({
        route: ROUTE,
        status: status.health === "running" ? "SKIPPED" : "COMPLETED",
        message:
          status.health === "running"
            ? "AI learning daily save is still running; notification suppressed"
            : status.isBusinessDay
              ? "AI learning daily save is healthy"
              : "AI learning save monitor skipped a non-business day",
        details: {
          today: status.today,
          health: status.health,
          classification: status.classification,
          stage: status.stage,
          recoveryState: status.recovery.state,
        },
      });
      return NextResponse.json({ success: true, notified: false, status });
    }

    const alert = await notifyLearningFailure(status.today, "monitor");
    await saveCronRunLog({
      route: ROUTE,
      status: alert.duplicate ? "SKIPPED" : alert.notified ? "COMPLETED" : "ERROR",
      message: alert.duplicate ? "Learning alert already reserved" :
        alert.notified ? "Learning alert accepted" : "Learning alert not confirmed",
      details: {
        today: status.today, classification: status.classification, stage: status.stage,
        recoveryState: status.recovery.state, alert,
      },
    });
    const success = alert.duplicate || alert.notified;
    return NextResponse.json({ success, ...alert, status }, { status: success ? 200 : 502 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await saveCronRunLog({
      route: ROUTE,
      status: "ERROR",
      message: "AI learning save monitor failed",
      details: { error: message },
    });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
