import type { Pool, PoolClient } from "pg";
import { PATTERN_PRICE_EVIDENCE_SQL, SINGLE_PATTERN_PER_DAY_SQL } from "./patternPriceEvidence.ts";
import { isSafeDailyCheckPair, PRICE_REVIEW_AT } from "./dailyCheckMarketGuard.ts";
import {
  isTseTargetDateReady,
  isTseTradingDate,
} from "../technicalObservation/tseMarketCalendar.ts";

export type PatternJudgeMode = "preview" | "execute";
export type PatternJudgeResult = "WIN" | "LOSE" | "HOLD" | "UNKNOWN";
export type PatternJudgeStatus = "PENDING" | "JUDGED" | "ERROR";

export const PATTERN_JUDGE_BATCH_SIZE = 200;
export const DAILY_PATTERN_CAPACITY = 6 * PATTERN_JUDGE_BATCH_SIZE;
export type DailyLearningTransaction = {
  client: PoolClient;
  useDailyCapacity: boolean;
};

const JUDGE_VERSION = "PATTERN_NEXT_SESSION_SAVED_V2";

export type PatternJudgeTarget = {
  id: number;
  code: string;
  name?: string;
  patternKey: string;
  currentResult?: string;
  aiPower?: number;
  entryPrice: number;
  tradeDate: string;
  sourceTradeDate: string;
  sourceRowId: string;
  sourcePrice: number;
  replayedDecimal: boolean;
  createdAt?: string;
  judgeStatus?: string;
};

export type PatternJudgeDecision = {
  id: number;
  code: string;
  name?: string;
  patternKey: string;
  entryPrice: number;
  judgedPrice?: number;
  tradeDate: string;
  sourceTradeDate: string;
  sourceRowId: string;
  currentResult?: string;
  suggestedResult: PatternJudgeResult;
  judgeStatus: PatternJudgeStatus;
  judgementReason: string;
  judgeVersion: string;
  updated: boolean;
};

export type PatternJudgeReport = {
  checkedAt: string;
  mode: PatternJudgeMode;
  limit: number;
  targetCount: number;
  processedCount: number;
  updatedCount: number;
  winCount: number;
  loseCount: number;
  holdCount: number;
  unknownCount: number;
  errorCount: number;
  decisions: PatternJudgeDecision[];
};

function toNumber(value: unknown, fallback = 0): number {
  const num = Number(value ?? fallback);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeMode(value: string | null): PatternJudgeMode {
  return value === "execute" ? "execute" : "preview";
}

function safeLimit(value: number) {
  if (!Number.isFinite(value)) return 20;
  if (value < 1) return 20;
  if (value > PATTERN_JUDGE_BATCH_SIZE) return PATTERN_JUDGE_BATCH_SIZE;
  return Math.floor(value);
}

function judgePatternResult(entryPrice: number, judgedPrice: number | null): {
  result: PatternJudgeResult;
  status: PatternJudgeStatus;
  reason: string;
} {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    return {
      result: "UNKNOWN",
      status: "ERROR",
      reason: "entry_priceが不正なため判定できません。",
    };
  }

  if (!judgedPrice || !Number.isFinite(judgedPrice) || judgedPrice <= 0) {
    return {
      result: "UNKNOWN",
      status: "ERROR",
      reason: "判定価格を取得できませんでした。",
    };
  }

  const changeRate = ((judgedPrice - entryPrice) / entryPrice) * 100;
  const roundedRate = Math.round(changeRate * 100) / 100;

  if (changeRate >= 3) {
    return {
      result: "WIN",
      status: "JUDGED",
      reason: `entry_priceから${roundedRate}%上昇したためWIN判定。`,
    };
  }

  if (changeRate <= -2) {
    return {
      result: "LOSE",
      status: "JUDGED",
      reason: `entry_priceから${roundedRate}%下落したためLOSE判定。`,
    };
  }

  return {
    result: "HOLD",
    status: "JUDGED",
    reason: `entry_priceから${roundedRate}%の変動。閾値内のためHOLD判定。`,
  };
}

// Apply the limit only after verifying the evidence. A missing observation,
// an old ERROR or a holiday must not crowd out later, verifiable outcomes.
async function getTargets(
  client: PoolClient,
  limit: number,
  execute: boolean,
  now: Date,
): Promise<PatternJudgeTarget[]> {
  // A displayed float rounded to 15 significant digits can cross a threshold.
  await client.query("SET LOCAL extra_float_digits = 3");
  const { rows: dates } = await client.query<{
    date: string;
    saved: number;
    priced: number;
  }>(`
    SELECT date, COUNT(*)::int AS saved,
      COUNT(*) FILTER (WHERE price > 0 AND price < ${PRICE_REVIEW_AT})::int AS priced
    FROM daily_stock_results
    WHERE date IS NOT NULL
    GROUP BY date ORDER BY date
  `);
  const sessions = dates.filter(({ date }) => {
    try {
      return /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        new Date(date + "T00:00:00Z").toISOString().slice(0, 10) === date &&
        isTseTradingDate(date);
    } catch {
      return false; // malformed date or outside explicit calendar coverage
    }
  });
  const values: (string | number)[] = [limit];
  const pairs: string[] = [];
  for (let i = 1; i < sessions.length; i++) {
    const target = sessions[i - 1];
    const source = sessions[i];
    if (!isSafeDailyCheckPair({
      targetDate: target.date,
      priceDate: source.date,
      targetCount: target.saved,
      futurePriceCount: source.priced,
    }) || !isTseTargetDateReady(source.date, now)) continue;

    const end = values.push(target.date, source.date);
    pairs.push(`($${end - 1}::text, $${end}::text)`);
  }
  if (!pairs.length) return [];

  // The daily label has a different WIN threshold. Reuse only its verified
  // price and provenance, then apply the original pattern thresholds below.
  const { rows } = await client.query(
    `
    WITH pairs (target_day, source_day) AS (VALUES ${pairs.join(",")})
    SELECT p.id, p.code, p.name, p.pattern_key, p.result, p.entry_price,
           pairs.target_day, pairs.source_day, v.source_row_id, v.source_price,
           (d.next_price <> v.source_price) AS replayed_decimal
    FROM pairs
    JOIN public.daily_result_price_provenance v
      ON v.trade_date = pairs.target_day::date
     AND v.source_trade_date = pairs.source_day::date
     AND v.source_table = 'daily_stock_results'
    JOIN daily_stock_results d
      ON d.id = v.daily_result_id AND d.code = v.code AND d.date = pairs.target_day
     AND d.id = d.date || '-' || d.code
    JOIN daily_stock_results s
      ON s.id = v.source_row_id AND s.code = v.code AND s.date = pairs.source_day
     AND s.id = s.date || '-' || s.code
    JOIN pattern_learning_logs p
      ON p.trade_date = v.trade_date AND p.code = v.code AND p.entry_price = d.price
    WHERE (p.judge_status IS NULL OR p.judge_status = 'PENDING')
      AND (p.result IS NULL OR p.result = 'UNKNOWN')
      AND p.judged_at IS NULL AND p.judged_price IS NULL
      AND ${PATTERN_PRICE_EVIDENCE_SQL}
      AND ${SINGLE_PATTERN_PER_DAY_SQL}
    ORDER BY p.trade_date, p.created_at ASC NULLS LAST, p.id
    LIMIT $1
    ${execute ? "FOR UPDATE OF p SKIP LOCKED" : ""}
    `,
    values,
  );

  return rows.map((row) => ({
    id: toNumber(row.id),
    code: String(row.code),
    name: row.name ? String(row.name) : undefined,
    patternKey: String(row.pattern_key),
    currentResult: row.result ? String(row.result) : undefined,
    entryPrice: toNumber(row.entry_price),
    tradeDate: row.target_day,
    sourceTradeDate: row.source_day,
    sourceRowId: row.source_row_id,
    sourcePrice: toNumber(row.source_price),
    replayedDecimal: Boolean(row.replayed_decimal),
  }));
}

async function saveJudgements(client: PoolClient, decisions: PatternJudgeDecision[]) {
  if (!decisions.length) return;
  const values: (string | number)[] = [JUDGE_VERSION];
  const tuples = decisions.map((decision) => {
    if (decision.judgeStatus !== "JUDGED" || !decision.judgedPrice ||
        !Number.isSafeInteger(decision.id) || decision.id < 1) {
      throw new Error("Invalid pattern judgement, refusing to write batch");
    }
    const end = values.push(
      decision.id, decision.suggestedResult, decision.judgedPrice, decision.judgementReason,
    );
    return `($${end - 3}::bigint, $${end - 2}::text, $${end - 1}::float8, $${end}::text)`;
  });
  const result = await client.query(`
    WITH batch (id, outcome, price, reason) AS (VALUES ${tuples.join(",")})
    UPDATE pattern_learning_logs AS p
    SET result = batch.outcome, judged_price = batch.price, judged_at = CURRENT_TIMESTAMP,
        judgement_reason = batch.reason, judge_status = 'JUDGED', judge_version = $1
    FROM batch
    WHERE p.id = batch.id
      AND (p.judge_status IS NULL OR p.judge_status = 'PENDING')
      AND (p.result IS NULL OR p.result = 'UNKNOWN')
      AND p.judged_at IS NULL AND p.judged_price IS NULL
  `, values);
  if (result.rowCount !== decisions.length) {
    throw new Error("Pattern judgement batch changed; refusing partial update");
  }
}

async function judgeWithinTransaction(
  client: PoolClient, mode: PatternJudgeMode, limit: number,
): Promise<PatternJudgeReport> {
  const execute = mode === "execute";
  const decisions: PatternJudgeDecision[] = [];
  const targets = await getTargets(client, limit, execute, new Date());
  for (const target of targets) {
    const judgement = judgePatternResult(target.entryPrice, target.sourcePrice);
    decisions.push({
      id: target.id,
      code: target.code,
      name: target.name,
      patternKey: target.patternKey,
      entryPrice: target.entryPrice,
      judgedPrice: target.sourcePrice,
      tradeDate: target.tradeDate,
      sourceTradeDate: target.sourceTradeDate,
      sourceRowId: target.sourceRowId,
      currentResult: target.currentResult,
      suggestedResult: judgement.result,
      judgeStatus: judgement.status,
      judgementReason: `${target.tradeDate} → ${target.sourceRowId}（翌営業日保存値${target.replayedDecimal ? "・数値変換照合済" : ""}） ${judgement.reason}`,
      judgeVersion: JUDGE_VERSION,
      updated: false,
    });
  }
  if (execute) {
    for (let offset = 0; offset < decisions.length; offset += PATTERN_JUDGE_BATCH_SIZE) {
      await saveJudgements(client, decisions.slice(offset, offset + PATTERN_JUDGE_BATCH_SIZE));
    }
    for (const decision of decisions) decision.updated = true;
  }

  return {
    checkedAt: new Date().toISOString(),
    mode,
    limit,
    targetCount: decisions.length,
    processedCount: decisions.length,
    updatedCount: decisions.filter((decision) => decision.updated).length,
    winCount: decisions.filter((decision) => decision.suggestedResult === "WIN").length,
    loseCount: decisions.filter((decision) => decision.suggestedResult === "LOSE").length,
    holdCount: decisions.filter((decision) => decision.suggestedResult === "HOLD").length,
    unknownCount: decisions.filter((decision) => decision.suggestedResult === "UNKNOWN").length,
    errorCount: decisions.filter((decision) => decision.judgeStatus === "ERROR").length,
    decisions,
  };
}

// Only the daily cron supplies this transaction. The caller must commit the
// outcomes, training and success log together before returning any report.
export function runScheduledPatternJudge(transaction: DailyLearningTransaction, limit: number) {
  return judgeWithinTransaction(
    transaction.client,
    "execute",
    transaction.useDailyCapacity ? DAILY_PATTERN_CAPACITY : safeLimit(limit),
  );
}

export async function runPatternJudge(options?: {
  mode?: string | null;
  limit?: number;
}, database?: Pick<Pool, "connect">): Promise<PatternJudgeReport> {
  const mode = normalizeMode(options?.mode ?? "preview");
  const limit = safeLimit(options?.limit ?? 20);
  const execute = mode === "execute";
  const pool = database ?? (await import("@/app/lib/postgres")).default;
  const client = await pool.connect();
  try {
    // Check coverage and price lineage in the same snapshot. Only pending
    // pattern rows require a lock; the provenance table stays read-only.
    await client.query(execute
      ? "BEGIN ISOLATION LEVEL REPEATABLE READ"
      : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const report = await judgeWithinTransaction(client, mode, limit);
    await client.query("COMMIT");
    return report;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
