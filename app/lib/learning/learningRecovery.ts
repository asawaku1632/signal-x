import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { RelatedLearningStock } from "../relatedLearning";
import type { PatternForwardStockInput } from "./patternForwardLearning";
import { partitionLearningChanges } from "./learningChangeGuard.ts";

type Input = RelatedLearningStock & PatternForwardStockInput & {
  name: string;
  dataSource?: string;
  latestBarTimestamp?: number | null;
};
type Snapshot = {
  date: string;
  runId: string;
  sourceAt: string | null;
  savedAt?: string;
  stocks: Input[];
};

const version = 1;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// Include only inputs used by the five writers, without cached responses,
// authentication, notification payloads or unrelated scanner internals.
function project(s: Input) {
  const p = s.patternLearning;
  return {
    code: s.code, name: s.name, score: s.score, aiPower: s.aiPower, price: s.price,
    changePercent: s.changePercent, dataSource: s.dataSource, result: s.result,
    latestBarTimestamp: s.latestBarTimestamp, patternKey: s.patternKey,
    patternLearning: p && {
      rsiBand: p.rsiBand, trendKey: p.trendKey, ema20Key: p.ema20Key,
      vwapKey: p.vwapKey, macdKey: p.macdKey,
    },
    patternObservations: s.patternObservations?.map(({ id, name, direction, confidence, score }) =>
      ({ id, name, direction, confidence, score })),
  };
}

export function completeLearningRows(rows: (RelatedLearningStock & PatternForwardStockInput)[]): rows is Input[] {
  return rows.length > 0 && new Set(rows.map(s => s.code)).size === rows.length &&
    rows.every(s => typeof s?.code === "string" && s.code.trim() &&
      typeof s.name === "string" && s.name.trim() && Number.isFinite(s.price) && (s.price ?? 0) > 0 &&
      Number.isFinite(s.score ?? s.aiPower) && Number.isFinite(s.aiPower ?? s.score) &&
      typeof s.patternKey === "string" && s.patternKey.trim() &&
      s.patternLearning && typeof s.patternLearning === "object" &&
      !Array.isArray(s.patternLearning) && Array.isArray(s.patternObservations));
}

// A disabled optional journal must not poison the enclosing transaction.
// The caller rolls back to a savepoint on UNAVAILABLE.
export async function recordLearningInput(db: Pick<Pool, "query">, input: Snapshot) {
  try {
    const { date, runId, sourceAt, savedAt, stocks } = input;
    if (!sourceAt || !savedAt || !completeLearningRows(stocks) ||
        stocks.some(s => s.changePercent != null && !Number.isFinite(s.changePercent)) ||
        new Date(Date.parse(sourceAt) + 9 * 3600000).toISOString().slice(0, 10) !== date) {
      return { state: "INCOMPLETE_INPUT" };
    }
    const body = JSON.stringify({ version, date, runId, sourceAt, savedAt, stocks: stocks.map(project) });
    const hash = digest(body);
    const result = await db.query(
      `INSERT INTO signalx_learning_recovery.learning_recovery_inputs
        (trade_date,run_id,source_at,digest,input_text)
       VALUES ($1::date,$2::uuid,$3::timestamptz,$4,$5)
       ON CONFLICT (trade_date) DO NOTHING`, [date, runId, sourceAt, hash, body]);
    if (result.rowCount !== 1) return { state: "CONFLICT" };
    // Retain the original for diagnosis, without enabling automatic replay.
    return { state: partitionLearningChanges(stocks).audit.quarantined ? "QUARANTINED" : "CAPTURED", hash };
  } catch {
    return { state: "UNAVAILABLE" };
  }
}

// Commit the daily rows, optional journal and its proof together.
// A failed optional insert aborts a PostgreSQL transaction until rolled back.
export async function commitSnapshot<T>(
  pool: Pick<Pool, "connect">,
  save: (client: PoolClient) => Promise<T>,
  attest: (client: PoolClient, saved: T) => Promise<{ state: string }>,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const saved = await save(client);
    await client.query("SAVEPOINT original_proof");
    let recovery;
    try {
      recovery = await attest(client, saved);
    } catch {
      // Keep the daily rows even during an audit outage. Do not leave an
      // orphaned journal or try to manufacture the missing proof afterwards.
      await client.query("ROLLBACK TO SAVEPOINT original_proof");
      recovery = { state: "RECEIPT_UNAVAILABLE" };
    }
    await client.query("RELEASE SAVEPOINT original_proof");
    const commit = await client.query("COMMIT");
    if (commit.command !== "COMMIT") throw new Error("Daily snapshot did not commit");
    return { saved, recovery };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Run under the same day lock and transaction as the five writers.
// Only the exact original SAVE_SUCCESS can attest to the archived text.
export async function readLearningInput(client: PoolClient, date: string, expectedCount: number) {
  const refusal = () => new Error("ORIGINAL_LEARNING_INPUT_UNVERIFIED");
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  const { rows } = await client.query(`
    SELECT a.input_text, a.digest, a.run_id::text, a.source_at
    FROM signalx_learning_recovery.learning_recovery_inputs a
    JOIN cron_run_logs l ON l.route = '/api/learning/save-daily' AND l.status = 'SAVE_SUCCESS'
      AND l.details->>'stage' = 'SNAPSHOT_SAVED'
      AND l.details->>'targetDate' = a.trade_date::text
      AND l.details->>'runId' = a.run_id::text
      AND l.details->'recovery'->>'state' = 'CAPTURED'
      AND l.details->'recovery'->>'hash' = a.digest
      AND l.details->>'savedCount' = $2::text
      AND l.details->>'fetchedCount' = $2::text
      AND l.details->>'conflictCount' = '0'
    WHERE a.trade_date = $1::date
    LIMIT 2`, [date, expectedCount]);
  const row = rows[0];
  if (rows.length !== 1 || digest(row.input_text) !== row.digest) throw refusal();
  const input = JSON.parse(row.input_text);
  if (input.version !== version || input.date !== date || input.runId !== row.run_id ||
      input.sourceAt !== new Date(row.source_at).toISOString() ||
      !Array.isArray(input.stocks) || input.stocks.length !== expectedCount ||
      !completeLearningRows(input.stocks)) throw refusal();
  const stocks: Input[] = input.stocks;
  // A quarantined cohort must remain partial. Never relabel it as a full retry.
  if (partitionLearningChanges(stocks).audit.quarantined) throw refusal();
  await client.query("SET LOCAL extra_float_digits = 3");
  const daily = await client.query(`
    SELECT id, code, name, score, price, created_at::text AS saved_at, result,
           checked_at, next_price, change_percent,
           EXISTS (SELECT 1 FROM public.daily_result_price_provenance v
                     WHERE v.daily_result_id=d.id) AS has_outcome
    FROM daily_stock_results d WHERE date = $1
    FOR SHARE OF d`, [date]);
  const byCode = new Map(daily.rows.map(r => [r.code, r]));
  if (daily.rows.length !== stocks.length || byCode.size !== stocks.length) throw refusal();
  for (const s of stocks) {
    const d = byCode.get(s.code);
    if (!d || d.has_outcome || d.id !== date + "-" + s.code || d.saved_at !== input.savedAt ||
        d.name !== s.name || d.price !== s.price || d.score == null ||
        Number(d.score) !== (s.score ?? s.aiPower) || d.result !== "UNKNOWN" ||
        d.checked_at !== null || d.next_price !== null || d.change_percent !== null) throw refusal();
  }
  return { sourceRunId: row.run_id as string, stocks };
}
