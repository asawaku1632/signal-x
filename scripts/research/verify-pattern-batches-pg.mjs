// Run in a disposable local PostgreSQL cluster with Node 24 and the repo dependencies.
// PGHOST=127.0.0.1 PGPORT=55437 and explicit PGUSER/PGPASSWORD are required.
// node scripts/research/verify-pattern-batches-pg.mjs
// Only CREATE DATABASE is issued on postgres. The new synthetic database is left
// in that disposable cluster. Never use DATABASE_URL or a deployed application.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { NextRequest } from "next/server.js";
import { Client, Pool } from "pg";

const { PGHOST, PGPORT, PGUSER, PGPASSWORD } = process.env;
if (PGHOST !== "127.0.0.1" || PGPORT !== "55437" || !PGUSER || !PGPASSWORD || process.env.DATABASE_URL) {
  throw new Error("Disposable local cluster required on 127.0.0.1:55437. Unset DATABASE_URL.");
}
const config = {
  host: PGHOST, port: Number(PGPORT), user: PGUSER, password: PGPASSWORD,
  ssl: false, connectionTimeoutMillis: 4000, statement_timeout: 15000,
  options: "-c timezone=UTC -c search_path=public",
};
const database = "sx_batch_" + randomUUID().replaceAll("-", "");
const setup = new Client({ ...config, database: "postgres" });
await setup.connect();
try {
  await setup.query("CREATE DATABASE " + database + " TEMPLATE template0");
} finally {
  await setup.end();
}

const pool = new Pool({ ...config, database, max: 4 });
const observer = new Client({ ...config, database });
const one = async sql => (await observer.query(sql)).rows[0];
const postCommit = { logs: 0, summaries: 0 };
const originalSecret = process.env.CRON_SECRET;
const fixedNow = Date.parse("2026-12-25T16:35:00+09:00");

async function loadRoutes() {
  // Run both handlers, auth, calendar, evidence, batching, training, transaction
  // and cron log repository unchanged. Stop at the two post-commit side effects.
  globalThis.__patternPg = { pool, postCommit };
  const standIns = new Map([
    ["@/app/lib/postgres", "export default globalThis.__patternPg.pool"],
    ["@/app/lib/learning/evolutionLogger",
      "export const runEvolutionLogger = async () => ({savedLog:{id:++globalThis.__patternPg.postCommit.logs}})"],
    ["@/app/lib/evolution/evolutionSummaryRepository",
      "export const createEvolutionSummaryFromLog = async () => ({id:++globalThis.__patternPg.postCommit.summaries})"],
  ]);
  const hook = registerHooks({
    resolve(id, context, next) {
      if (standIns.has(id)) return {
        url: "data:text/javascript," + encodeURIComponent(standIns.get(id)), shortCircuit: true,
      };
      if (id.startsWith("@/")) return {
        url: new URL("../../" + id.slice(2) + ".ts", import.meta.url).href, shortCircuit: true,
      };
      return next(id === "next/server" ? "next/server.js" : id, context);
    },
  });
  try {
    const { GET: daily } = await import("../../app/api/cron/daily-learning/route.ts");
    const { GET: retry } = await import("../../app/api/cron/daily-learning-retry/route.ts");
    const { getRecentCronLearningLogs } = await import("../../app/lib/learning/cronLearningLogRepository.ts");
    await getRecentCronLearningLogs(1); // Bootstrap the app's own cron log schema.
    return { daily, retry };
  } finally {
    hook.deregister();
  }
}

async function invoke(handler, auth = true) {
  const request = new NextRequest("https://fixture.invalid/api/cron/daily-learning", {
    headers: auth ? { authorization: "Bearer " + process.env.CRON_SECRET } : {},
  });
  const response = await handler(request);
  return { status: response.status, body: await response.json() };
}

async function seed() {
  await observer.query(`
    ALTER TABLE cron_learning_logs ALTER COLUMN created_at SET DEFAULT '2026-12-25 07:35:00+00';
    CREATE TABLE daily_stock_results(
      id text PRIMARY KEY, date text, code text, price float8, next_price float8,
      change_percent float8, result text, created_at timestamp, checked_at timestamp);
    CREATE TABLE daily_result_price_provenance(
      daily_result_id text PRIMARY KEY REFERENCES daily_stock_results(id),
      source_row_id text REFERENCES daily_stock_results(id), trade_date date, code text,
      source_trade_date date, source_table text, source_price float8, source_snapshot_created_at timestamp,
      judged_result text, recorded_at timestamptz);
    CREATE TABLE pattern_learning_logs(
      id bigint PRIMARY KEY, trade_date date, code text, name text, pattern_key text, entry_price float8,
      result text, judge_status text, judged_at timestamptz, judged_price float8, created_at timestamp,
      judgement_reason text, judge_version text);
    CREATE TABLE ai_power_weight_rules(
      rule_type text, rule_key text, bonus int, win_rate int, sample_count int, win_count int,
      lose_count int, confidence int, is_active boolean, updated_at timestamptz, created_at timestamptz,
      PRIMARY KEY(rule_type,rule_key));
    INSERT INTO ai_power_weight_rules(rule_type,rule_key,bonus,sample_count)
      VALUES ('pattern','fixture',-3,7);

    -- 1,205 valid pending rows plus an earlier row whose provenance is absent.
    -- At +2%, daily = WIN but pattern = HOLD. Test both exact pattern thresholds.
    CREATE TABLE fixtures AS SELECT i, 'T' || i AS code,
      CASE i%3 WHEN 1 THEN 103 WHEN 2 THEN 98 ELSE 102 END AS next_price
      FROM generate_series(1,1206) AS i;
    INSERT INTO daily_stock_results
      SELECT '2026-12-24-' || code, '2026-12-24', code, 100, next_price,
        next_price-100, CASE WHEN next_price=98 THEN 'LOSE' ELSE 'WIN' END,
        '2026-12-24 06:35', '2026-12-25 06:50' FROM fixtures;
    INSERT INTO daily_stock_results
      SELECT '2026-12-25-' || code, '2026-12-25', code, next_price, NULL, NULL, 'UNKNOWN',
        '2026-12-25 06:35', NULL FROM fixtures;
    INSERT INTO daily_result_price_provenance
      SELECT '2026-12-24-' || code, '2026-12-25-' || code, '2026-12-24',
        code, '2026-12-25', 'daily_stock_results', next_price, '2026-12-25 06:35',
        CASE WHEN next_price=98 THEN 'LOSE' ELSE 'WIN' END, '2026-12-25 06:50+00'
        FROM fixtures WHERE i<=1205;
    INSERT INTO pattern_learning_logs(id,trade_date,code,name,pattern_key,entry_price,result,judge_status,created_at)
      SELECT i,'2026-12-24',code,'Synthetic','fixture',100,'UNKNOWN','PENDING',
        timestamp '2026-12-24 06:35' - (i=1206)::int * interval '1 minute' FROM fixtures;

    -- Earliest two candidates have coherent but implausible evidence on
    -- opposite sides of the pair. Neither may consume a slot or be retried.
    CREATE TEMP TABLE review AS
      SELECT * FROM (VALUES
        (1207, 'R1', 100000000, 100, -100.0, 'LOSE'),
        (1208, 'R2', 100, 100000000, 99999900.0, 'WIN')
      ) AS r(i, code, start_px, end_px, pct, outcome);
    INSERT INTO daily_stock_results
      SELECT '2026-12-24-' || code,'2026-12-24',code,start_px,end_px,pct,outcome,
        '2026-12-24 06:35','2026-12-25 06:50' FROM review;
    INSERT INTO daily_stock_results
      SELECT '2026-12-25-' || code,'2026-12-25',code,end_px,NULL,NULL,'UNKNOWN',
        '2026-12-25 06:35',NULL FROM review;
    INSERT INTO daily_result_price_provenance
      SELECT '2026-12-24-' || code,'2026-12-25-' || code,'2026-12-24',
        code,'2026-12-25','daily_stock_results',end_px,'2026-12-25 06:35',
        outcome,'2026-12-25 06:50+00' FROM review;
    INSERT INTO pattern_learning_logs(id,trade_date,code,name,pattern_key,entry_price,result,judge_status,created_at)
      SELECT i,'2026-12-24',code,'Synthetic','fixture',start_px,'UNKNOWN','PENDING',
        '2026-12-24 06:33' FROM review;
    CREATE TABLE scenario(mode text);
    INSERT INTO scenario VALUES ('sixth');
    CREATE TABLE batches(n int, lo bigint, hi bigint, size int, tx bigint);
    CREATE FUNCTION observe_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE batch_no int; fault text;
    BEGIN
      SELECT count(*)+1 INTO batch_no FROM batches;
      INSERT INTO batches SELECT batch_no, min(id), max(id), count(*), txid_current() FROM changed;
      IF (SELECT size<>200 OR lo<>(batch_no-1)*200+1 OR hi<>batch_no*200 FROM batches WHERE n=batch_no) THEN
        RAISE EXCEPTION 'unexpected batch shape';
      END IF;
      IF batch_no=6 THEN
        IF (SELECT count(*) FROM pattern_learning_logs WHERE judge_status='JUDGED')<>1200 THEN
          RAISE EXCEPTION 'missing updates before fault';
        END IF;
        SELECT mode INTO fault FROM scenario;
        IF fault='sixth' THEN RAISE EXCEPTION 'fixture: sixth batch completed before rollback'; END IF;
        IF fault='overlap' THEN PERFORM pg_advisory_xact_lock(91633, 72); END IF;
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER observe_batch AFTER UPDATE ON pattern_learning_logs
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION observe_batch();

    CREATE FUNCTION block_success_log() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status='SUCCESS' AND (SELECT mode FROM scenario)='receipt' THEN
        IF (SELECT count(*) FROM batches)<>6 OR NOT EXISTS (
          SELECT FROM ai_power_weight_rules WHERE rule_key='fixture' AND sample_count=800
        ) THEN RAISE EXCEPTION 'missing training before fault'; END IF;
        RAISE EXCEPTION 'fixture: success log refused after training';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER block_success_log BEFORE INSERT ON cron_learning_logs
      FOR EACH ROW EXECUTE FUNCTION block_success_log();
  `);
}

async function state() {
  return one(`
    SELECT (SELECT count(*)::int FROM pattern_learning_logs WHERE judge_status='JUDGED') AS judged,
      (SELECT count(*)::int FROM pattern_learning_logs WHERE judge_status='PENDING'
        AND result='UNKNOWN' AND judged_at IS NULL AND judged_price IS NULL
        AND judgement_reason IS NULL AND judge_version IS NULL) AS clean,
      (SELECT count(*)::int FROM batches) AS batches,
      (SELECT sample_count FROM ai_power_weight_rules WHERE rule_key='fixture') AS samples,
      (SELECT count(*)::int FROM cron_learning_logs WHERE status='SUCCESS') AS successes,
      (SELECT count(*)::int FROM cron_learning_logs WHERE status='ERROR') AS errors`);
}

async function concurrentRun(daily, retry) {
  // Pause the owner inside PostgreSQL after its sixth UPDATE. Confirm the
  // barrier via pg_locks before starting the second invocation, without timing races.
  await observer.query("UPDATE scenario SET mode='overlap'");
  await observer.query("SELECT pg_advisory_lock(91633,72)");
  const owner = invoke(daily);
  try {
    const deadline = performance.now() + 6000;
    for (;;) {
      const waiting = await one(`
        SELECT pid FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND classid=91633 AND objid=72 AND objsubid=2
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
      if (waiting) break;
      assert.ok(performance.now() < deadline, "owner never reached PostgreSQL barrier");
      await pause(20);
    }
    assert.equal((await state()).judged, 0, "observer saw uncommitted decisions");
    const contender = await invoke(retry);
    assert.equal(contender.status, 200);
    assert.equal(contender.body.reason, "DAILY_LEARNING_ALREADY_RUNNING");
    assert.equal(contender.body.skipped, true);
    assert.deepEqual(postCommit, { logs: 0, summaries: 0 });
  } finally {
    await observer.query("SELECT pg_advisory_unlock(91633,72)");
    await owner;
  }
  return owner;
}

try {
  await observer.connect();
  const { version, db } = await one("SELECT current_setting('server_version') AS version,current_database() AS db");
  assert.equal(db, database);
  process.env.CRON_SECRET = randomUUID();
  mock.timers.enable({ apis: ["Date"], now: fixedNow });
  const { daily, retry } = await loadRoutes();
  await seed();
  assert.equal((await invoke(daily, false)).status, 401);
  const baseline = { judged: 0, clean: 1208, batches: 0, samples: 7, successes: 0, errors: 0 };
  assert.deepEqual(await state(), baseline);

  const sixth = await invoke(daily);
  assert.equal(sixth.status, 500);
  assert.equal(sixth.body.error, "fixture: sixth batch completed before rollback");
  assert.deepEqual(await state(), { ...baseline, errors: 1 });
  await observer.query("UPDATE scenario SET mode='receipt'");
  const receipt = await invoke(retry);
  assert.equal(receipt.status, 500);
  assert.equal(receipt.body.error, "fixture: success log refused after training");
  assert.deepEqual(await state(), { ...baseline, errors: 2 });
  assert.deepEqual(postCommit, { logs: 0, summaries: 0 });

  const owner = await concurrentRun(daily, retry);
  assert.equal(owner.status, 200, owner.body.error);
  assert.deepEqual(owner.body.summary, {
    processedCount: 1200, updatedCount: 1200, winCount: 400, loseCount: 400,
    holdCount: 400, unknownCount: 0, errorCount: 0, weightRuleUpsertedCount: 1,
  });
  const committed = { judged: 1200, clean: 8, batches: 6, samples: 800, successes: 1, errors: 2 };
  assert.equal((await one(`SELECT count(*)::int AS n FROM pattern_learning_logs
    WHERE id IN (1207,1208) AND judge_status='PENDING' AND judged_at IS NULL`)).n, 2);
  assert.deepEqual(await state(), committed);
  assert.deepEqual(await one(`
    SELECT count(DISTINCT tx)::int AS transactions, sum(size)::int AS rows FROM batches`),
  { transactions: 1, rows: 1200 });
  assert.equal((await one(`
    SELECT count(*)::int AS n FROM pattern_learning_logs p JOIN fixtures f ON f.i=p.id
    WHERE p.id<=1200 AND p.judged_price=f.next_price AND p.judged_at IS NOT NULL
      AND p.result = CASE f.next_price WHEN 103 THEN 'WIN' WHEN 98 THEN 'LOSE' ELSE 'HOLD' END`)).n, 1200);
  assert.deepEqual(await one(`
    SELECT judge_limit, updated_count, weight_rule_upserted_count,
      jsonb_array_length(raw_report->'dailyLearning'->'patternJudge'->'decisions') AS saved_decisions
    FROM cron_learning_logs WHERE status='SUCCESS'`),
  { judge_limit: 1200, updated_count: 1200, weight_rule_upserted_count: 1, saved_decisions: 1200 });
  const again = await invoke(retry);
  assert.equal(again.status, 200);
  assert.equal(again.body.reason, "DAILY_LEARNING_ALREADY_COMPLETED");
  assert.deepEqual(await state(), committed);
  assert.deepEqual(postCommit, { logs: 1, summaries: 1 });
  console.log(JSON.stringify({
    result: "PASS", version, database, synthetic: true, sixthBatchRolledBack: 1200,
    trainingAndReceiptRolledBack: true, concurrentSkip: true, repeatedSkip: true,
    ...committed, validOverflow: 5, missingEvidence: 1, priceReview: 2, postCommitStubs: postCommit,
  }));
} finally {
  mock.timers.reset();
  delete globalThis.__patternPg;
  if (originalSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalSecret;
  await observer.end();
  await pool.end();
}
