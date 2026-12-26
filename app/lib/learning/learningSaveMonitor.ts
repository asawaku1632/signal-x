export const SAVE_SCHEDULE_LABEL = "15:35 JST";
export const SAVE_DELAY_THRESHOLD_SECONDS = 30 * 60;
export const RUNNING_GRACE_SECONDS = 5 * 60;

export type SaveMonitorClassification =
  | "NORMAL"
  | "CRON_NOT_STARTED"
  | "RUNNING"
  | "SCHEDULER_DELAY"
  | "SCAN_FAILED"
  | "DB_SAVE_FAILED"
  | "POST_SAVE_FAILED"
  | "CRON_STALLED";

export type MonitorLog = {
  status: string;
  createdAt: string | null;
  details: Record<string, unknown> | null;
};

function detailString(log: MonitorLog | null, key: string) {
  const value = log?.details?.[key];
  return typeof value === "string" ? value : null;
}

function detailNumber(log: MonitorLog | null, key: string) {
  const value = Number(log?.details?.[key]);
  return Number.isFinite(value) ? value : 0;
}

function runId(log: MonitorLog | null) {
  return detailString(log, "runId");
}

function isDuplicateRun(log: MonitorLog) {
  if (log.status === "COMPLETED" && log.details?.alreadySaved === true) return true;
  const reason = detailString(log, "reason");
  return log.status === "SKIPPED" &&
    (reason === "ALREADY_RUNNING" || reason === "SNAPSHOT_ALREADY_SAVED");
}

export function classifyLearningSave(input: {
  savedCount: number;
  logs: MonitorLog[];
  nowMs: number;
}) {
  const skippedRunIds = new Set(
    input.logs.filter(isDuplicateRun).map((log) => runId(log)).filter(Boolean),
  );
  const executionStart = input.logs.find(
    (log) => log.status === "STARTED" && Boolean(runId(log)) && !skippedRunIds.has(runId(log)),
  ) ?? null;
  const fallbackReceived = input.logs.find(
    (log) => log.status === "RECEIVED" && Boolean(runId(log)) && !skippedRunIds.has(runId(log)),
  ) ?? null;
  const received = executionStart ?? fallbackReceived;
  const executionRunId = runId(received);
  const latestRunLogs = executionRunId
    ? input.logs.filter((log) => runId(log) === executionRunId)
    : [];
  const latest = latestRunLogs[0] ?? received ?? input.logs[0] ?? null;
  const completed = latestRunLogs.find((log) => log.status === "COMPLETED") ?? null;
  // Older logs can report a generic save without identifying the stage.
  const snapshotSaved = latestRunLogs.some((log) =>
    log.status === "SAVE_SUCCESS" && detailString(log, "stage") === "SNAPSHOT_SAVED",
  );
  const error = latestRunLogs.find((log) => log.status === "ERROR") ?? null;
  const latestRunTerminal = latestRunLogs.some((log) =>
    ["COMPLETED", "ERROR", "SKIPPED"].includes(log.status),
  );
  const stage = detailString(error, "stage");
  const delaySeconds = detailNumber(received, "delaySeconds");
  const latestAgeSeconds = latest?.createdAt
    ? Math.max(0, Math.floor((input.nowMs - new Date(latest.createdAt).getTime()) / 1000))
    : Number.POSITIVE_INFINITY;

  let classification: SaveMonitorClassification;
  if (error && stage === "related-learning-save" && input.savedCount > 0) {
    classification = "POST_SAVE_FAILED";
  } else if (error && (stage === "scan" || stage === "scan-response")) {
    classification = "SCAN_FAILED";
  } else if (error && stage === "daily-stock-save") {
    classification = "DB_SAVE_FAILED";
  } else if (input.savedCount > 0 && completed &&
      (completed.details?.relatedCommitted === false ||
       (completed.details?.savedCount !== undefined && completed.details.savedCount !== input.savedCount))) {
    classification = "POST_SAVE_FAILED";
  } else if (input.savedCount > 0 && completed) {
    classification =
      delaySeconds >= SAVE_DELAY_THRESHOLD_SECONDS ? "SCHEDULER_DELAY" : "NORMAL";
  } else if (
    input.savedCount > 0 &&
    snapshotSaved &&
    latestAgeSeconds > RUNNING_GRACE_SECONDS
  ) {
    // A completed stock snapshot must not be reported as a failed DB save.
    // Post-save tasks can time out without producing an ERROR or COMPLETED log.
    classification = "POST_SAVE_FAILED";
  } else if (!received) {
    classification = "CRON_NOT_STARTED";
  } else if (!latestRunTerminal && latestAgeSeconds <= RUNNING_GRACE_SECONDS) {
    classification = "RUNNING";
  } else {
    classification = "CRON_STALLED";
  }

  return {
    classification,
    latest,
    received,
    completed,
    error,
    stage,
    delaySeconds,
    latestAgeSeconds,
  };
}

// A captured journal is only a candidate. The transaction rechecks the
// original digest and all daily rows before committing any dependent writes.
export function describeRecovery(
  logs: MonitorLog[], savedCount: number, monitor: ReturnType<typeof classifyLearningSave>,
) {
  const receipts = logs.filter(log =>
    log.status === "SAVE_SUCCESS" && detailString(log, "stage") === "SNAPSHOT_SAVED");
  const original = receipts.length === 1 ? receipts[0] : null;
  const journal = original?.details?.recovery as Record<string, unknown> | undefined;
  const captured = (journal?.state === "CAPTURED" || journal?.state === "QUARANTINED") &&
    typeof journal.hash === "string" &&
    /^[a-f0-9]{64}$/.test(journal.hash) && Boolean(runId(original)) &&
    original?.details?.conflictCount === 0 && original.details.fetchedCount === savedCount &&
    original.details.savedCount === savedCount;
  const completed = monitor.completed?.details;
  const attempted = logs.some(log => log.status === "STARTED" && log.details?.automaticRecovery === true);
  const partial = logs.find(log => log.status === "ERROR" &&
    log.details?.failureReason === "PARTIAL_CHANGE_QUARANTINE" && log.details?.relatedCommitted === true);
  const complete = completed?.stage === "COMPLETED" && completed.relatedCommitted === true &&
    completed.savedCount === savedCount && !monitor.error;
  const blocked = logs.some(log => log.status === "COMPLETED" || log.details?.relatedCommitted === true);
  function state() {
    if (!savedCount) return "NO_DAILY" as const;
    if (partial) return "PARTIAL" as const;
    if (complete) return completed?.recoveredFromOriginal === true ? "RESTORED" as const : "COMPLETE" as const;
    if (monitor.classification === "RUNNING") return "RUNNING" as const;
    if (attempted) return "RETRY_UNCONFIRMED" as const;
    if (captured && journal?.state === "CAPTURED" && !blocked && monitor.classification === "POST_SAVE_FAILED") {
      return "CHECK_ORIGINAL" as const;
    }
    return "UNVERIFIED" as const;
  }
  return {
    state: state(), originalRunId: runId(original), captured: Boolean(captured), attempted,
    excluded: partial ? Math.max(0, savedCount - detailNumber(partial, "processedCount")) : 0,
  };
}
