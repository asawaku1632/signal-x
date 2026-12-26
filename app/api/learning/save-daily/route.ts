import { NextResponse } from "next/server";

import pool from "@/app/lib/postgres";
import { partitionLearningChanges } from "@/app/lib/learning/learningChangeGuard";
import { commitSnapshot, recordLearningInput } from "@/app/lib/learning/learningRecovery";
import { saveDailyStocks } from "@/app/lib/dailyLearning";
import { buildDailySavePriceSourceAudit } from "@/app/lib/learning/dailySavePriceSourceAudit";
import { getAdminSession } from "@/app/lib/admin";
import { saveCronRunLog } from "@/app/lib/cronRunLog";
import { sendLine } from "@/app/lib/line/sendLine";
import { isJstBusinessDay } from "@/app/lib/learning/learningSaveStatus";
import { getFallbackTotalStockList } from "@/app/lib/learning/scanEngine";
import { validateDailyScanCoverage } from "@/app/lib/learning/dailyScanGuard";
import { restoreLearningDay, withNewLearningDay } from "@/app/lib/relatedLearning";
import type { PatternForwardObservationInput } from "@/app/lib/learning/patternForwardLearning";
import {
  releaseDailySaveLock,
  tryAcquireDailySaveLock,
} from "@/app/lib/learning/dailySaveLock";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 180;

const SCAN_TIMEOUT_MS = 125_000;
const DEBUG_VERSION = "SAVE_DAILY_V2_JST_DIAGNOSTICS";
const SAVE_SCHEDULE_HOUR_JST = 15;
const SAVE_SCHEDULE_MINUTE_JST = 35;

type PatternLearning = {
  rsiBand?: string;
  trendKey?: string;
  ema20Key?: string;
  vwapKey?: string;
  macdKey?: string;
  patternKey?: string;
};

type Stock = {
  code: string;
  name: string;
  score?: number;
  aiPower?: number;
  price?: number;
  dataSource?: string;
  latestBarTimestamp?: number | null;
  changePercent?: number;
  result?: string;
  patternLearning?: PatternLearning;
  patternObservations?: PatternForwardObservationInput[];
  patternKey?: string;
};

type SaveStage =
  | "authorization"
  | "existing-snapshot-check"
  | "scan"
  | "scan-response"
  | "scan-coverage-check"
  | "daily-stock-save"
  | "related-learning-save"
  | "completed"
  | "DAILY_SAVE_STARTED"
  | "SNAPSHOT_SAVED"
  | "RELATED_LEARNING_STARTED"
  | "RELATED_LEARNING_COMPLETED"
  | "BEFORE_COMPLETED"
  | "COMPLETED";

type ScanResponseDiagnostics = {
  status: number;
  statusText: string;
  contentType: string;
  finalUrl: string;
  redirected: boolean;
  bodyPreview: string;
  responseKind: string;
};

type AnalysisDiagnostics = {
  targetStockCount: number;
  analyzedSuccessCount: number;
  analyzedFailureCount: number;
  failedStockCodes: string[];
  errorTypes: Record<string, number>;
};

function classifyScanResponse(contentType: string, body: string) {
  const normalized = body.trimStart().toLowerCase();

  if (!body.trim()) return "empty-body";
  if (!normalized.startsWith("<!doctype") && !normalized.startsWith("<html")) {
    return contentType.includes("json") ? "invalid-json" : "non-json";
  }
  if (normalized.includes("deployment_not_found")) return "deployment-not-found";
  if (normalized.includes("application error")) return "application-error";
  if (normalized.includes("vercel authentication") || normalized.includes("_vercel_sso_nonce")) {
    return "vercel-authentication";
  }
  if (normalized.includes("nextauth") || normalized.includes("sign in")) {
    return "authentication-page";
  }
  if (normalized.includes("too many requests") || normalized.includes("rate limit")) {
    return "rate-limit-page";
  }
  if (normalized.includes("gateway timeout") || normalized.includes("timed out")) {
    return "timeout-page";
  }
  if (normalized.includes("404") || normalized.includes("not found")) {
    return "not-found-page";
  }
  if (normalized.includes("500") || normalized.includes("internal server error")) {
    return "server-error-page";
  }
  return "html-page";
}

function diagnosticPreview(body: string) {
  return body
    .slice(0, 500)
    .replace(/((?:token|secret|nonce|code)["'=:\s]+)[^&"'<>\s]+/gi, "$1[masked]");
}

function diagnosticUrl(value: string) {
  try {
    const url = new URL(value);
    for (const key of url.searchParams.keys()) {
      if (/token|secret|nonce|code/i.test(key)) {
        url.searchParams.set(key, "[masked]");
      }
    }
    return url.toString();
  } catch {
    return value;
  }
}

function getJstDateString(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function getScheduledFor(targetDate: string) {
  return `${targetDate}T${String(SAVE_SCHEDULE_HOUR_JST).padStart(2, "0")}:${String(
    SAVE_SCHEDULE_MINUTE_JST,
  ).padStart(2, "0")}:00+09:00`;
}

function getRequestMetadata(request: Request) {
  const url = new URL(request.url);
  return {
    host: request.headers.get("host") ?? url.host,
    deploymentUrl: process.env.VERCEL_URL ?? null,
    deploymentId: process.env.VERCEL_DEPLOYMENT_ID ?? null,
    vercelEnvironment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? null,
    vercelId: request.headers.get("x-vercel-id"),
    userAgent: request.headers.get("user-agent"),
    hasVercelCronHeader: request.headers.has("x-vercel-cron"),
  };
}

async function isAuthorized(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization") ?? "";

  if (cronSecret && authorization === `Bearer ${cronSecret}`) {
    return true;
  }

  const { isAdmin } = await getAdminSession();
  return isAdmin;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function logSaveDaily(
  runId: string,
  stage: SaveStage,
  details: Record<string, unknown> = {},
) {
  console.info(
    JSON.stringify({
      service: "save-daily-learning",
      debugVersion: DEBUG_VERSION,
      runId,
      stage,
      loggedAt: new Date().toISOString(),
      ...details,
    }),
  );
}

async function notifySaveFailure(input: {
  runId: string;
  targetDate: string;
  stage: SaveStage;
  fetchedCount: number;
  savedCount: number;
  reason: string;
}) {
  const message = [
    "⚠ AI学習保存失敗",
    `対象日: ${input.targetDate}`,
    `停止箇所: ${input.stage}`,
    `scan取得: ${input.fetchedCount}件`,
    `日次保存: ${input.savedCount}件`,
    `理由: ${input.reason}`,
    `実行ID: ${input.runId}`,
  ].join("\n");

  try {
    const line = await sendLine(message);
    await saveCronRunLog({
      route: "/api/learning/save-daily",
      status: line.ok ? "LINE_SUCCESS" : "LINE_FAILED",
      message: line.ok
        ? "AI学習保存失敗をLINE通知しました"
        : "AI学習保存失敗のLINE通知に失敗しました",
      httpStatus: line.status,
      details: {
        runId: input.runId,
        targetDate: input.targetDate,
        stage: input.stage,
        lineError: line.ok ? null : line.text.slice(0, 500),
      },
    });
  } catch (lineError) {
    await saveCronRunLog({
      route: "/api/learning/save-daily",
      status: "LINE_FAILED",
      message: "AI学習保存失敗のLINE通知で例外が発生しました",
      details: {
        runId: input.runId,
        targetDate: input.targetDate,
        stage: input.stage,
        lineError: errorMessage(lineError),
      },
    });
  }
}

export async function GET(req: Request) {
  const startedAt = Date.now();
  const receivedAt = new Date(startedAt).toISOString();
  const runId = crypto.randomUUID();
  const targetDate = getJstDateString();
  const scheduledFor = getScheduledFor(targetDate);
  const delaySeconds = Math.max(
    0,
    Math.floor((startedAt - new Date(scheduledFor).getTime()) / 1000),
  );
  const requestMetadata = getRequestMetadata(req);
  let stage: SaveStage = "authorization";
  let fetchedCount = 0;
  let savedCount = 0;
  let conflictCount = 0;
  let analysisDiagnostics: AnalysisDiagnostics | null = null;
  let scanDiagnostics: ScanResponseDiagnostics | null = null;
  let lockAcquired = false;
  let changeAudit: ReturnType<typeof partitionLearningChanges>["audit"] | null = null;
  let relatedCommitted = false;

  await saveCronRunLog({
    route: "/api/learning/save-daily",
    status: "RECEIVED",
    message: "AI learning daily save request received",
    details: {
      runId,
      targetDate,
      scheduledFor,
      receivedAt,
      delaySeconds,
      stage,
      targetStockCount: 0,
      analyzedSuccessCount: 0,
      analyzedFailureCount: 0,
      savedCount: 0,
      conflictCount: 0,
      ...requestMetadata,
    },
  });

  try {
    if (!(await isAuthorized(req))) {
      logSaveDaily(runId, stage, { targetDate, success: false });
      return NextResponse.json(
        {
          success: false,
          debugVersion: DEBUG_VERSION,
          runId,
          stage,
          targetDate,
          fetchedCount,
          savedCount: 0,
          failureReason: "Unauthorized cron request",
          scheduledFor,
          receivedAt,
          delaySeconds,
        },
        { status: 401 },
      );
    }

    if (!isJstBusinessDay()) {
      return NextResponse.json(
        {
          success: false,
          debugVersion: DEBUG_VERSION,
          runId,
          stage,
          targetDate,
          fetchedCount,
          savedCount,
          failureReason: "Non-business day",
          scheduledFor,
          receivedAt,
          delaySeconds,
        },
        { status: 409 },
      );
    }

    const lock = await tryAcquireDailySaveLock(targetDate, runId);
    if (!lock) {
      await saveCronRunLog({
        route: "/api/learning/save-daily",
        status: "SKIPPED",
        message: "AI learning daily save is already running",
        httpStatus: 200,
        details: {
          runId,
          targetDate,
          scheduledFor,
          receivedAt,
          delaySeconds,
          stage,
          reason: "ALREADY_RUNNING",
          durationMs: Date.now() - startedAt,
          ...requestMetadata,
        },
      });
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: "ALREADY_RUNNING",
        runId,
        targetDate,
        scheduledFor,
        receivedAt,
        delaySeconds,
        durationMs: Date.now() - startedAt,
      });
    }
    lockAcquired = true;

    stage = "DAILY_SAVE_STARTED";
    const dailySaveStartedAt = Date.now();
    logSaveDaily(runId, stage, { targetDate, durationMs: 0, processedCount: 0 });
    await saveCronRunLog({
      route: "/api/learning/save-daily",
      status: "STARTED",
      message: "AI学習の日次保存を開始しました",
      details: {
        runId,
        targetDate,
        scheduledFor,
        receivedAt,
        delaySeconds,
        stage,
        timestamp: new Date().toISOString(),
        durationMs: 0,
        processedCount: 0,
        targetStockCount: 0,
        analyzedSuccessCount: 0,
        analyzedFailureCount: 0,
        savedCount: 0,
        conflictCount: 0,
        ...requestMetadata,
      },
    });

    const existingResult = await pool.query(
      `SELECT COUNT(*)::int AS count FROM daily_stock_results WHERE date = $1`,
      [targetDate],
    );
    const existingCount = Number(existingResult.rows[0]?.count ?? 0);

    if (existingCount > 0) {
      stage = "existing-snapshot-check";
      const coverage = validateDailyScanCoverage(
        existingCount,
        getFallbackTotalStockList(),
      );
      if (!coverage.valid) {
        throw new Error(
          `existing daily snapshot coverage is insufficient: ${existingCount}/${coverage.expectedCount} (minimum ${coverage.minimumCount})`,
        );
      }
      // A duplicate request alone cannot certify the earlier related transaction.
      const prior = await pool.query(
        `SELECT status, details->>'stage' AS stage,
                details->>'relatedCommitted' AS committed,
                details->>'savedCount' AS saved_count
         FROM cron_run_logs
         WHERE route = '/api/learning/save-daily' AND details->>'targetDate' = $1
           AND status IN ('SAVE_SUCCESS', 'COMPLETED', 'ERROR')
           AND COALESCE(details->>'alreadySaved', 'false') <> 'true'
         ORDER BY id DESC LIMIT 1`,
        [targetDate],
      );
      const verified = prior.rows[0]?.status === "COMPLETED" &&
        prior.rows[0].stage === "COMPLETED" &&
        prior.rows[0].committed === "true" &&
        Number(prior.rows[0].saved_count) === existingCount;
      // The retry must use the original committed snapshot, never a new scan.
      // Browser navigation (even with an admin cookie) cannot trigger replay.
      const bearer = process.env.CRON_SECRET;
      if (!verified && bearer && req.headers.get("authorization") === "Bearer " + bearer &&
          prior.rows[0] && ["SAVE_SUCCESS", "ERROR"].includes(prior.rows[0].status)) {
        stage = "related-learning-save";
        savedCount = existingCount;
        const restored = await restoreLearningDay({ targetDate, runId, existingCount, startedAt });
        if (restored) {
          relatedCommitted = true;
          return NextResponse.json({ success: true, ...restored });
        }
      }
      const reason = "SNAPSHOT_ALREADY_SAVED";
      const httpStatus = verified ? 200 : 409;
      await saveCronRunLog({
        route: "/api/learning/save-daily",
        status: "SKIPPED",
        message: "本日の銘柄スナップショットは保存済みです",
        httpStatus,
        details: {
          runId, targetDate, stage, reason, savedCount: existingCount,
          alreadySaved: true, priorCompletionVerified: verified,
          scheduledFor, receivedAt, delaySeconds, durationMs: Date.now() - startedAt,
        },
      });

      return NextResponse.json({
        success: verified,
        skipped: true,
        reason,
        debugVersion: DEBUG_VERSION,
        runId,
        stage,
        targetDate,
        date: targetDate,
        fetchedCount: 0,
        stockCount: existingCount,
        savedCount: 0,
        skippedCount: existingCount,
        existingCount,
        alreadySaved: true,
        failureReason: verified ? null : "RELATED_COMPLETION_UNVERIFIED",
        durationMs: Date.now() - startedAt,
      }, { status: httpStatus });
    }

    const scanUrl = new URL("/api/scan?limit=1000", req.url);
    stage = "scan";
    logSaveDaily(runId, stage, {
      targetDate,
      scanUrl: scanUrl.toString(),
      requestOrigin: new URL(req.url).origin,
    });

    const requestCookie = req.headers.get("cookie");

    const scanRes = await fetch(scanUrl, {
      cache: "no-store",
      headers: requestCookie ? { cookie: requestCookie } : undefined,
      signal: AbortSignal.timeout(SCAN_TIMEOUT_MS),
    });

    stage = "scan-response";
    const responseText = await scanRes.text();
    const contentType = scanRes.headers.get("content-type") ?? "";
    const isJsonContentType = /(^|\s|;)application\/(?:[^;]+\+)?json(?:\s|;|$)/i.test(
      contentType,
    );
    scanDiagnostics = {
      status: scanRes.status,
      statusText: scanRes.statusText,
      contentType,
      finalUrl: diagnosticUrl(scanRes.url),
      redirected: scanRes.redirected,
      bodyPreview: diagnosticPreview(responseText),
      responseKind: classifyScanResponse(contentType, responseText),
    };

    if (!scanRes.ok) {
      throw new Error(
        `scan api failed: ${scanRes.status} ${scanRes.statusText} (${scanDiagnostics.responseKind})`,
      );
    }
    if (!responseText.trim()) {
      throw new Error("scan api returned an empty response body");
    }
    if (!isJsonContentType) {
      throw new Error(
        `scan api returned non-JSON content: ${contentType || "missing content-type"} (${scanDiagnostics.responseKind})`,
      );
    }

    let scanJson: {
      stocks?: Stock[];
      scanDiagnostics?: AnalysisDiagnostics;
      cached?: boolean;
      status?: string;
      cacheAge?: number;
      updatedAt?: string | null;
    };
    try {
      scanJson = JSON.parse(responseText) as typeof scanJson;
    } catch (parseError) {
      scanDiagnostics.responseKind = "invalid-json";
      throw new Error(`scan api returned invalid JSON: ${errorMessage(parseError)}`);
    }

    let stocks: Stock[] = Array.isArray(scanJson?.stocks)
      ? scanJson.stocks
      : [];
    fetchedCount = stocks.length;
    // Passive evidence only: never used for pricing, trading, notification or scan gating.
    const priceSourceAudit = buildDailySavePriceSourceAudit({
      targetDate,
      receivedAt: new Date().toISOString(),
      scanMeta: scanJson,
      stocks,
    });
    const diagnostics = scanJson.scanDiagnostics;
    analysisDiagnostics = diagnostics ? {
      targetStockCount: diagnostics.targetStockCount,
      analyzedSuccessCount: diagnostics.analyzedSuccessCount,
      analyzedFailureCount: diagnostics.analyzedFailureCount,
      failedStockCodes: diagnostics.failedStockCodes,
      errorTypes: diagnostics.errorTypes,
    } : {
      targetStockCount: fetchedCount,
      analyzedSuccessCount: fetchedCount,
      analyzedFailureCount: 0,
      failedStockCodes: [],
      errorTypes: {},
    };

    if (fetchedCount === 0) {
      throw new Error("scan api returned no stocks");
    }

    // A blocking scan can still return a full, older snapshot after a failed
    // refresh. Never reserve today's one daily save with that fallback.
    const snapshotMs = typeof scanJson.updatedAt === "string" ? Date.parse(scanJson.updatedAt) : NaN;
    const snapshotAgeMs = Date.now() - snapshotMs;
    if (scanJson.status !== "fresh" || !Number.isFinite(snapshotMs) ||
        snapshotAgeMs < 0 || snapshotAgeMs >= 60_000 ||
        getJstDateString(new Date(snapshotMs)) !== targetDate) {
      throw new Error("scan snapshot is not fresh for the target trading date");
    }

    stage = "scan-coverage-check";
    const coverage = validateDailyScanCoverage(
      fetchedCount,
      getFallbackTotalStockList(),
    );
    if (!coverage.valid) {
      throw new Error(
        `daily scan coverage is insufficient: ${fetchedCount}/${coverage.expectedCount} (minimum ${coverage.minimumCount})`,
      );
    }

    stage = "scan-coverage-check";
    await saveCronRunLog({
      route: "/api/learning/save-daily",
      status: "SCAN_FINISHED",
      message: "全銘柄scanの取得が完了しました",
      httpStatus: scanRes.status,
      details: {
        runId,
        targetDate,
        stage,
        fetchedCount,
        priceSourceAudit,
        ...analysisDiagnostics,
        scheduledFor,
        receivedAt,
        delaySeconds,
        scanResponse: scanDiagnostics,
      },
    });

    // 銘柄学習
    stage = "daily-stock-save";
    const { saved: result, recovery } = await commitSnapshot(
      pool,
      client => saveDailyStocks(targetDate, stocks, client),
      async (client, daily) => {
        const receipt = daily.added === fetchedCount && daily.conflictCount === 0
          ? await recordLearningInput(client, {
              date: targetDate, runId, sourceAt: priceSourceAudit.scanSnapshotUpdatedAt,
              savedAt: daily.savedAt, stocks,
            })
          : { state: "INCOMPLETE_DAILY_SAVE" };
        if (receipt.state === "UNAVAILABLE") {
          await client.query("ROLLBACK TO SAVEPOINT original_proof");
        }
        await saveCronRunLog({
          route: "/api/learning/save-daily", status: "SAVE_SUCCESS",
          message: "日次銘柄スナップショットを保存しました",
          details: {
            ...analysisDiagnostics, recovery: receipt, runId, targetDate, stage: "SNAPSHOT_SAVED",
            timestamp: new Date().toISOString(), durationMs: Date.now() - dailySaveStartedAt,
            processedCount: daily.added, fetchedCount, savedCount: daily.added,
            skippedCount: daily.skipped, conflictCount: daily.conflictCount,
            priceSourceAudit, scheduledFor, receivedAt, delaySeconds,
          },
        }, client);
        return receipt;
      },
    );
    savedCount = result.added;
    conflictCount = result.conflictCount;
    stage = "SNAPSHOT_SAVED";
    logSaveDaily(runId, stage, {
      targetDate, fetchedCount, savedCount, processedCount: savedCount,
      skippedCount: result.skipped, conflictCount, recoveryInput: recovery.state,
      durationMs: Date.now() - dailySaveStartedAt,
    });

    stage = "RELATED_LEARNING_STARTED";
    const relatedLearningStartedAt = Date.now();
    logSaveDaily(runId, stage, {
      targetDate,
      durationMs: Date.now() - dailySaveStartedAt,
      processedCount: fetchedCount,
    });
    await saveCronRunLog({
      route: "/api/learning/save-daily",
      status: "PROGRESS",
      message: "Related learning save started",
      details: {
        runId,
        targetDate,
        stage,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - dailySaveStartedAt,
        processedCount: fetchedCount,
      },
    });

    stage = "related-learning-save";
    // Keep the snapshot intact. Use one cohort across sectors, market,
    // experience, patterns and forward observations. Never clip a bad rate.
    const { eligible, audit } = partitionLearningChanges(stocks);
    changeAudit = audit;
    stocks = eligible;
    if (stocks.length < coverage.minimumCount) {
      throw new Error("Insufficient learning coverage after change quarantine");
    }
    // Reused IDs or invalid rows mean the new scan and daily snapshot differ.
    // Never create dependent results from a mixture of two versions.
    if (savedCount !== fetchedCount || conflictCount !== 0) {
      throw new Error("Daily snapshot did not accept the entire scan");
    }
    const outcome = await withNewLearningDay(
      targetDate,
      async ({ saveRelatedLearning, savePatternForwardObservations, recordResult }) => {
        const relatedResult = await saveRelatedLearning(targetDate, stocks);
        const patternForward = await savePatternForwardObservations(targetDate, stocks);
        const details = {
          ...analysisDiagnostics, runId, targetDate, fetchedCount, savedCount, conflictCount,
          changeAudit, relatedCommitted: true, processedCount: stocks.length,
          patternAdded: relatedResult.patternAdded,
          experienceAdded: relatedResult.experienceAdded,
          sectorAdded: relatedResult.sectorAdded,
          marketAdded: relatedResult.marketAdded,
          patternForwardSaved: patternForward.patternForwardSaved,
          patternForwardDetectedStocks: patternForward.patternForwardDetectedStocks,
          recoveryInput: recovery.state,
        };
        if (audit.quarantined) {
          const partial = {
            ...details, stage: "related-learning-save", durationMs: Date.now() - startedAt,
            failureReason: "PARTIAL_CHANGE_QUARANTINE",
          };
          await recordResult({
            route: "/api/learning/save-daily", status: "ERROR", httpStatus: 409,
            message: "異常な変化率を除外して関連学習を部分保存しました", details: partial,
          });
          return { partial };
        }
        stage = "RELATED_LEARNING_COMPLETED";
        await recordResult({
          route: "/api/learning/save-daily", status: "PROGRESS",
          message: "Related learning save completed",
          details: { ...details, stage, timestamp: new Date().toISOString(),
            durationMs: Date.now() - relatedLearningStartedAt },
        });
        stage = "BEFORE_COMPLETED";
        await recordResult({
          route: "/api/learning/save-daily", status: "PROGRESS",
          message: "Required daily save processing completed",
          details: { runId, targetDate, stage, timestamp: new Date().toISOString(),
            durationMs: Date.now() - startedAt, processedCount: fetchedCount, savedCount },
        });
        stage = "COMPLETED";
        await recordResult({
          route: "/api/learning/save-daily", status: "COMPLETED",
          message: "AI学習の日次保存が正常完了しました", httpStatus: 200,
          details: {
            ...details, stage, timestamp: new Date().toISOString(), skippedCount: result.skipped,
            priceSourceAudit, scheduledFor, receivedAt, delaySeconds, durationMs: Date.now() - startedAt,
          },
        });
        return { relatedResult, patternForward };
      },
    );
    relatedCommitted = true;
    if (outcome.partial) {
      return NextResponse.json({ success: false, partial: true, ...outcome.partial }, { status: 409 });
    }
    const { relatedResult, patternForward } = outcome;
    stage = "COMPLETED";
    logSaveDaily(runId, stage, { targetDate, savedCount, durationMs: Date.now() - startedAt });

    return NextResponse.json({
      success: true,
      debugVersion: DEBUG_VERSION,
      runId,
      stage,
      targetDate,
      date: targetDate,
      fetchedCount,
      stockCount: fetchedCount,
      savedCount,
      skippedCount: result.skipped,
      failureReason: null,
      durationMs: Date.now() - startedAt,

      ...result,
      recoveryInput: recovery.state,
      ...relatedResult,
      ...patternForward,
    });
  } catch (error: unknown) {
    // A failed progress/completion receipt rolls the five writes back.
    if (!relatedCommitted && savedCount > 0) stage = "related-learning-save";
    const message = errorMessage(error);
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");

    logSaveDaily(runId, stage, {
      targetDate,
      fetchedCount,
      savedCount,
      conflictCount,
      success: false,
      timedOut,
      failureReason: message,
      scanResponse: scanDiagnostics,
      durationMs: Date.now() - startedAt,
    });

    await saveCronRunLog({
      route: "/api/learning/save-daily",
      status: "ERROR",
      message: "AI学習の日次保存に失敗しました",
      httpStatus: timedOut ? 504 : stage.startsWith("scan") ? 502 : 500,
      details: {
        runId,
        targetDate,
        stage,
        fetchedCount,
        savedCount,
        conflictCount,
        ...analysisDiagnostics,
        scheduledFor,
        receivedAt,
        delaySeconds,
        timedOut,
        changeAudit,
        relatedCommitted,
        failureReason: message,
        scanResponse: scanDiagnostics,
        durationMs: Date.now() - startedAt,
      },
    });
    await notifySaveFailure({
      runId,
      targetDate,
      stage,
      fetchedCount,
      savedCount,
      reason: message,
    });

    return NextResponse.json(
      {
        success: false,
        debugVersion: DEBUG_VERSION,
        runId,
        stage,
        targetDate,
        fetchedCount,
        savedCount,
        timedOut,
        changeAudit,
        relatedCommitted,
        failureReason: message,
      },
      { status: timedOut ? 504 : stage.startsWith("scan") ? 502 : 500 },
    );
  } finally {
    if (lockAcquired) {
      try {
        await releaseDailySaveLock(targetDate, runId);
      } catch (unlockError) {
        console.error("Failed to release daily save lock:", unlockError);
      }
    }
  }
}
