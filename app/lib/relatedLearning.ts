import type { PoolClient } from "pg";
import { saveCronRunLog } from "@/app/lib/cronRunLog";
import { completeLearningRows, readLearningInput } from "./learning/learningRecovery.ts";
import pool from "@/app/lib/postgres";
import { insertPatternForwardObservations, type PatternForwardStockInput } from "@/app/lib/learning/patternForwardLearning";
import { assertLearningChanges } from "@/app/lib/learning/learningChangeGuard";
import { createExperienceKey } from "@/app/lib/experienceLearning";
import { summarizeMarketLearning } from "@/app/lib/marketLearning";
import { getSectorKey } from "@/app/lib/sectorMap";
import { summarizeSectors } from "@/app/lib/sectorLearning";

export type RelatedLearningStock = {
  code: string;
  name?: string;
  score?: number;
  aiPower?: number;
  price?: number;
  changePercent?: number;
  result?: string;
  patternKey?: string;
  patternLearning?: {
    rsiBand?: string;
    trendKey?: string;
    ema20Key?: string;
    vwapKey?: string;
    macdKey?: string;
  };
};

function assertTradeDate(tradeDate: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
    throw new Error(`Invalid trade date: ${tradeDate}`);
  }
}

function getSeasonInfo(tradeDate: string) {
  const date = new Date(`${tradeDate}T00:00:00`);
  const tradeDay = date.getDate();
  const monthPhase =
    tradeDay <= 10
      ? "EARLY_MONTH"
      : tradeDay >= 21
        ? "LATE_MONTH"
        : "MID_MONTH";

  return {
    tradeYear: date.getFullYear(),
    tradeMonth: date.getMonth() + 1,
    tradeDay,
    weekday: date.getDay(),
    monthPhase,
    seasonKey: `${date.getMonth() + 1}_${monthPhase}`,
  };
}

function learningWriters(client: PoolClient, lockedDate: string) {
  let cohort: RelatedLearningStock[] | null = null;
  let completed = false;
  return {
    writes: {
      loadOriginal: (count: number) => readLearningInput(client, lockedDate, count),
      async recordResult(input: Parameters<typeof saveCronRunLog>[0]) {
        if (!completed) throw new Error("Incomplete learning transaction");
        await saveCronRunLog(input, client);
      },
      async saveRelatedLearning(date: string, stocks: RelatedLearningStock[]) {
        if (date !== lockedDate || cohort) throw new Error("Unexpected learning day or repeated batch");
        const result = await insertRelatedLearning(client, date, stocks);
        cohort = stocks;
        return result;
      },
      async savePatternForwardObservations(date: string, stocks: PatternForwardStockInput[]) {
        if (date !== lockedDate || stocks !== cohort || completed) {
          throw new Error("Observation cohort differs from the learning batch");
        }
        const result = await insertPatternForwardObservations(client, date, stocks);
        completed = true;
        return result;
      },
    },
    isComplete: () => completed,
  };
}

// The snapshot has already committed. The five dependent writes must all
// succeed on the same connection, including observations from every batch.
export async function withNewLearningDay<T>(
  tradeDate: string,
  write: (writers: ReturnType<typeof learningWriters>["writes"]) => Promise<T>,
): Promise<T> {
  assertTradeDate(tradeDate);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [`signalx-related-learning:${tradeDate}`],
    );
    const { rows } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM pattern_learning_logs WHERE trade_date = $1)
           OR EXISTS (SELECT 1 FROM experience_learning_logs WHERE trade_date = $2)
           OR EXISTS (SELECT 1 FROM sector_learning_logs WHERE trade_date = $3)
           OR EXISTS (SELECT 1 FROM market_learning_logs WHERE trade_date = $4)
           OR EXISTS (SELECT 1 FROM pattern_forward_observations WHERE trade_date = $5)
         AS occupied`,
      [tradeDate, tradeDate, tradeDate, tradeDate, tradeDate],
    );
    if (rows[0]?.occupied !== false) {
      throw new Error("Existing learning data protected; reconcile this date before retry");
    }
    const day = learningWriters(client, tradeDate);
    const result = await write(day.writes);
    if (!day.isComplete()) throw new Error("Incomplete learning transaction");
    const commit = await client.query("COMMIT");
    if (commit.command !== "COMMIT") throw new Error("Learning transaction did not commit");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Callers authenticate the cron and hold the same daily save lease.
// This operation cannot create a daily row or request a replacement scan.
export async function restoreLearningDay({
  targetDate, runId, existingCount, startedAt, originalRunId,
}: {
  targetDate: string; runId: string; existingCount: number; startedAt: number; originalRunId?: string;
}) {
  const automaticRecovery = Boolean(originalRunId);
  const assertCurrentDay = () => {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    if (targetDate !== today) throw new Error("ORIGINAL_LEARNING_INPUT_UNVERIFIED");
  };
  try {
    assertCurrentDay();
    return await withNewLearningDay(targetDate, async writers => {
      const original = await writers.loadOriginal(existingCount);
      if (originalRunId && original.sourceRunId !== originalRunId) {
        throw new Error("ORIGINAL_LEARNING_INPUT_UNVERIFIED");
      }
      const related = await writers.saveRelatedLearning(targetDate, original.stocks);
      const forward = await writers.savePatternForwardObservations(targetDate, original.stocks);
      assertCurrentDay();
      const details = {
        sourceRunId: original.sourceRunId, automaticRecovery, patternAdded: related.patternAdded,
        experienceAdded: related.experienceAdded, sectorAdded: related.sectorAdded,
        marketAdded: related.marketAdded, patternForwardSaved: forward.patternForwardSaved,
        runId, targetDate, stage: "COMPLETED", relatedCommitted: true,
        recoveredFromOriginal: true, savedCount: existingCount, dailyRowsAdded: 0,
        durationMs: Date.now() - startedAt,
      };
      await writers.recordResult({
        route: "/api/learning/save-daily", status: "COMPLETED",
        message: "当初の保存入力を照合し、関連学習を復旧しました", details,
      });
      return details;
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const code = (error as { code?: string })?.code;
    if (code === "42P01" || code === "3F000" ||
        message === "ORIGINAL_LEARNING_INPUT_UNVERIFIED" ||
        message.startsWith("Existing learning data protected")) return null;
    throw error;
  }
}

async function insertRelatedLearning(
  client: PoolClient,
  tradeDate: string,
  stocks: RelatedLearningStock[],
) {
  assertLearningChanges(stocks);
  if (stocks.length === 0) throw new Error("Empty learning input");
  // A missing observations list is not a detection count of zero.
  if (!completeLearningRows(stocks)) {
    throw new Error("Incomplete related learning input");
  }
  const patternTargets = stocks;

  if (patternTargets.length > 0) {
    const values: unknown[] = [];
    const placeholders = patternTargets.map((stock, index) => {
      const base = index * 11;
      const pattern = stock.patternLearning!;
      values.push(
        tradeDate,
        stock.code,
        stock.name,
        stock.patternKey,
        pattern.rsiBand ?? null,
        pattern.macdKey ?? null,
        pattern.vwapKey ?? null,
        pattern.ema20Key ?? null,
        pattern.trendKey ?? null,
        stock.aiPower ?? stock.score,
        stock.price,
      );
      return `(${Array.from({ length: 11 }, (_, offset) => `$${base + offset + 1}`).join(", ")})`;
    });

    const patterns = await client.query(
      `INSERT INTO pattern_learning_logs (
        trade_date, code, name, pattern_key, rsi_band, macd_key,
        vwap_key, ema20_key, trend_key, ai_power, entry_price
      ) VALUES ${placeholders.join(", ")}`,
      values,
    );
    if (patterns.rowCount !== patternTargets.length) throw new Error("Incomplete patterns insert");
  }

  const sectorSummaries = summarizeSectors(stocks);
  for (const item of sectorSummaries) {
    const sector = await client.query(
      `INSERT INTO sector_learning_logs (
        trade_date, sector_key, sector_name, total_count, win_count,
        lose_count, hold_count, judged_count, win_rate, ai_bonus,
        confidence, average_ai_power, average_change
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        tradeDate,
        item.sectorKey,
        item.sectorName,
        item.totalCount,
        item.winCount,
        item.loseCount,
        item.holdCount,
        item.judgedCount,
        item.winRate,
        item.aiBonus,
        item.confidence,
        item.averageAiPower,
        item.averageChange,
      ],
    );
    if (sector.rowCount !== 1) throw new Error("Incomplete sector insert");
  }

  const market = summarizeMarketLearning({ tradeDate, stocks });
  const marketWrite = await client.query(
    `INSERT INTO market_learning_logs (
      trade_date, nikkei, topix, usd_jpy, vix, market_trend,
      market_score, market_comment, market_pattern, total_count,
      win_count, lose_count, hold_count, judged_count, win_rate,
      ai_bonus, confidence
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      market.tradeDate,
      market.nikkei,
      market.topix,
      market.usdJpy,
      market.vix,
      market.marketTrend,
      market.marketScore,
      market.marketComment,
      market.marketPattern,
      market.totalCount,
      market.winCount,
      market.loseCount,
      market.holdCount,
      market.judgedCount,
      market.winRate,
      market.aiBonus,
      market.confidence,
    ],
  );
  if (marketWrite.rowCount !== 1) throw new Error("Incomplete market insert");

  const experienceTargets = stocks;
  const season = getSeasonInfo(tradeDate);

  if (experienceTargets.length > 0) {
    const values: unknown[] = [];
    const placeholders = experienceTargets.map((stock, index) => {
      const base = index * 14;
      const sectorKey = getSectorKey(stock.code);
      values.push(
        createExperienceKey({
          patternKey: stock.patternKey,
          sectorKey,
          marketPattern: market.marketPattern,
        }),
        tradeDate,
        stock.code,
        stock.patternKey,
        sectorKey,
        market.marketPattern,
        stock.result ?? "UNKNOWN",
        stock.aiPower ?? stock.score ?? null,
        season.tradeYear,
        season.tradeMonth,
        season.tradeDay,
        season.weekday,
        season.monthPhase,
        season.seasonKey,
      );
      return `(${Array.from({ length: 14 }, (_, offset) => `$${base + offset + 1}`).join(", ")})`;
    });

    const experience = await client.query(
      `INSERT INTO experience_learning_logs (
        experience_key, trade_date, code, pattern_key, sector_key,
        market_pattern, result, ai_power, trade_year, trade_month,
        trade_day, weekday, month_phase, season_key
      ) VALUES ${placeholders.join(", ")}`,
      values,
    );
    if (experience.rowCount !== experienceTargets.length) throw new Error("Incomplete experience insert");
  }

  return {
    patternAdded: patternTargets.length,
    sectorAdded: sectorSummaries.length,
    marketAdded: 1,
    experienceAdded: experienceTargets.length,
    market,
    season,
  };
}
