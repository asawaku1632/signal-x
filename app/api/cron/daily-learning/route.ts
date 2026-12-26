import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { isCronAuthorized } from "@/app/lib/learning/checkDailyRunner";
import { DAILY_PATTERN_CAPACITY, PATTERN_JUDGE_BATCH_SIZE } from "@/app/lib/learning/patternJudgeEngine";
import { runAutoLearning } from "@/app/lib/learning/autoLearningRunner";
import { createCronLearningLog } from "@/app/lib/learning/cronLearningLogRepository";
import { runEvolutionLogger } from "@/app/lib/learning/evolutionLogger";
import { createEvolutionSummaryFromLog } from "@/app/lib/evolution/evolutionSummaryRepository";
import pool from "@/app/lib/postgres";
import { getJstDateString } from "@/app/lib/learning/learningSaveStatus";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DEBUG_VERSION = "DAILY_LEARNING_VERIFIED_BATCH_V1";

function toSafeNumber(value: string | null, fallback: number): number {
  const num = Number(value ?? fallback);
  return Number.isFinite(num) ? num : fallback;
}

type CronLogDetails = {
  durationMs?: number;
  evolutionLogId?: number | null;
  summaryId?: number | null;
  errorName?: string;
  errorMessage?: string;
};

function getJstDateTime(): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date());
}

function logCronStage(
  runId: string,
  stage: string,
  details: CronLogDetails = {}
) {
  console.log(
    JSON.stringify({
      service: "daily-learning-cron",
      runId,
      stage,
      jstDateTime: getJstDateTime(),
      ...details,
    })
  );
}

async function runLearningDay(
  runId: string, targetDate: string, limit: number, minSampleCount: number,
  useDailyCapacity: boolean,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    // A transaction lock survives pooler transaction mode. READ COMMITTED
    // gives the subsequent success check a new snapshot after lock acquisition.
    const lock = await client.query(
      "SELECT pg_try_advisory_xact_lock(hashtext('signalx.daily-learning'), $1::int) AS acquired",
      [Number(targetDate.replaceAll("-", ""))],
    );
    if (lock.rows[0]?.acquired !== true) {
      await client.query("ROLLBACK");
      return {
        skipped: true as const,
        response: NextResponse.json({
          success: true, skipped: true, reason: "DAILY_LEARNING_ALREADY_RUNNING", targetDate,
        }),
      };
    }

    const outcome = await processLearningDay(
      client, runId, targetDate, limit, minSampleCount, useDailyCapacity,
    );
    await client.query("COMMIT");
    return outcome;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function processLearningDay(
  client: PoolClient, runId: string, targetDate: string, limit: number,
  minSampleCount: number, useDailyCapacity: boolean,
) {
  const cronStartedAt = Date.now();
  const snapshotResult = await client.query(
    "SELECT COUNT(*)::int AS count FROM daily_stock_results WHERE date = $1",
    [targetDate],
  );
  const snapshotCount = Number(snapshotResult.rows[0]?.count ?? 0);
  const skip = async (
    reason: "DAILY_SNAPSHOT_NOT_READY" | "DAILY_LEARNING_ALREADY_COMPLETED" | "NO_ELIGIBLE_PATTERN_EVIDENCE",
  ) => {
    const savedLog = await createCronLearningLog({
      status: "SKIPPED",
      debugVersion: DEBUG_VERSION,
      mode: "execute",
      judgeLimit: limit,
      minSampleCount,
      processedCount: 0,
      updatedCount: 0,
      winCount: 0,
      loseCount: 0,
      holdCount: 0,
      unknownCount: 0,
      errorCount: 0,
      weightRuleUpsertedCount: 0,
      errorMessage: null,
      rawReport: { reason, targetDate, snapshotCount },
    }, client);
    logCronStage(runId, "cron skipped", {
      durationMs: Date.now() - cronStartedAt,
      errorMessage: reason,
    });
    return {
      skipped: true as const,
      response: NextResponse.json({
        success: true, skipped: true, reason, targetDate, snapshotCount, savedLog,
      }),
    };
  };
  if (snapshotCount === 0) return skip("DAILY_SNAPSHOT_NOT_READY");

  const completedTodayResult = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM cron_learning_logs
       WHERE status = 'SUCCESS'
         AND (created_at AT TIME ZONE 'Asia/Tokyo')::date = $1::date
     ) AS completed`,
    [targetDate],
  );
  if (completedTodayResult.rows[0]?.completed === true) {
    return skip("DAILY_LEARNING_ALREADY_COMPLETED");
  }

  const dailyLearningStartedAt = Date.now();
  logCronStage(runId, "daily learning started");
  const report = await runAutoLearning({
    mode: "execute",
    judgeLimit: limit,
    minSampleCount,
  }, { client, useDailyCapacity });
  if (report.summary.updatedCount === 0) return skip("NO_ELIGIBLE_PATTERN_EVIDENCE");
  logCronStage(runId, "daily learning completed", {
    durationMs: Date.now() - dailyLearningStartedAt,
  });

  const cronLearningLogStartedAt = Date.now();
  const savedLog = await createCronLearningLog({
    status: "SUCCESS",
    debugVersion: DEBUG_VERSION,
    mode: "execute",
    judgeLimit: report.judgeLimit,
    minSampleCount: report.minSampleCount,
    processedCount: report.summary.processedCount,
    updatedCount: report.summary.updatedCount,
    winCount: report.summary.winCount,
    loseCount: report.summary.loseCount,
    holdCount: report.summary.holdCount,
    unknownCount: report.summary.unknownCount,
    errorCount: report.summary.errorCount,
    weightRuleUpsertedCount: report.summary.weightRuleUpsertedCount,
    rawReport: report,
  }, client);
  if (!savedLog) throw new Error("Daily learning success log was not saved");
  logCronStage(runId, "cron learning log saved", {
    durationMs: Date.now() - cronLearningLogStartedAt,
  });

  return { skipped: false as const, report, savedLog };
}

export async function runDailyLearningCron(request: NextRequest) {
  const runId = randomUUID();
  const cronStartedAt = Date.now();
  let evolutionLogId: number | null = null;
  let summaryId: number | null = null;
  const bearer = isCronAuthorized(request);
  const rawLimit = request.nextUrl.searchParams.get("limit");
  const useDailyCapacity = bearer && rawLimit === null;
  const requested = toSafeNumber(rawLimit, PATTERN_JUDGE_BATCH_SIZE);
  const limit = useDailyCapacity
    ? DAILY_PATTERN_CAPACITY
    : Math.min(PATTERN_JUDGE_BATCH_SIZE, Math.max(1, Math.floor(requested)));
  const minSampleCount = toSafeNumber(
    request.nextUrl.searchParams.get("minSampleCount"),
    3
  );

  try {
    // Legacy secret-based manual calls retain the normal batch limit.
    // A User-Agent header alone is not a credential.
    const secret = process.env.CRON_SECRET;
    if (!bearer && (!secret || request.nextUrl.searchParams.get("secret") !== secret)) {
      return NextResponse.json(
        {
          success: false,
          debugVersion: DEBUG_VERSION,
          checkedAt: new Date().toISOString(),
          error: "Unauthorized cron request",
        },
        { status: 401 }
      );
    }

    logCronStage(runId, "cron started");

    const targetDate = getJstDateString();
    const outcome = await runLearningDay(runId, targetDate, limit, minSampleCount, useDailyCapacity);
    if (outcome.skipped) return outcome.response;
    const { report, savedLog } = outcome;

    const evolutionLoggerStartedAt = Date.now();
    logCronStage(runId, "evolution logger started");
    const evolutionLog = await runEvolutionLogger({
      mode: "execute",
      minJudgedCount: 5,
      weightLimit: 100,
      minSampleCount,
    });
    evolutionLogId = evolutionLog.savedLog?.id ?? null;
    logCronStage(runId, "evolution logger completed", {
      durationMs: Date.now() - evolutionLoggerStartedAt,
      evolutionLogId,
    });

    if (!evolutionLog.savedLog) {
      throw new Error("Evolution logger completed without a saved log");
    }

    const evolutionSummaryStartedAt = Date.now();
    logCronStage(runId, "evolution summary started", { evolutionLogId });
    const evolutionSummary = await createEvolutionSummaryFromLog(
      evolutionLog.savedLog
    );
    summaryId = evolutionSummary?.id ?? null;
    logCronStage(runId, "evolution summary completed", {
      durationMs: Date.now() - evolutionSummaryStartedAt,
      evolutionLogId,
      summaryId,
    });

    if (!evolutionSummary) {
      throw new Error("Evolution summary was not saved");
    }

    logCronStage(runId, "cron completed", {
      durationMs: Date.now() - cronStartedAt,
      evolutionLogId,
      summaryId,
    });

    return NextResponse.json({
      success: true,
      debugVersion: DEBUG_VERSION,
      checkedAt: new Date().toISOString(),
      schedule: "Weekdays 15:40 JST / 06:40 UTC",
      autoLearning: report,
      summary: report.summary,
      savedLog,
      evolutionLog,
      evolutionSummary,
      nextAction:
        "Daily Learning → Cron Log → Evolution Log → Evolution Summary 完了。",
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "daily learning cron failed";

    logCronStage(runId, "cron failed", {
      durationMs: Date.now() - cronStartedAt,
      evolutionLogId,
      summaryId,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorMessage: message,
    });

    let savedLog = null;

    try {
      savedLog = await createCronLearningLog({
        status: "ERROR",
        debugVersion: DEBUG_VERSION,
        mode: "execute",
        judgeLimit: limit,
        minSampleCount: Number.isFinite(minSampleCount) ? minSampleCount : 3,
        processedCount: 0,
        updatedCount: 0,
        winCount: 0,
        loseCount: 0,
        holdCount: 0,
        unknownCount: 0,
        errorCount: 1,
        weightRuleUpsertedCount: 0,
        errorMessage: message,
        rawReport: { error: message },
      });
    } catch {
      savedLog = null;
    }

    return NextResponse.json(
      {
        success: false,
        debugVersion: DEBUG_VERSION,
        checkedAt: new Date().toISOString(),
        error: message,
        savedLog,
      },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  return runDailyLearningCron(request);
}
