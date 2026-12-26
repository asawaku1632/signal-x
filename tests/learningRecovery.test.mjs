import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { recordLearningInput } from "../app/lib/learning/learningRecovery.ts";

const io = {};
globalThis.__journal = io;
const mocks = {
  "next/server": "export const NextResponse = Response;",
  "@/app/lib/postgres": "export default io;",
  "@/app/lib/admin": "export const getAdminSession = async () => ({ isAdmin: true });",
  "@/app/lib/learning/learningSaveStatus": "export const isJstBusinessDay = () => true;",
  "@/app/lib/learning/scanEngine": "export const getFallbackTotalStockList = () => io.size;",
  "@/app/lib/learning/dailySaveLock": "export const tryAcquireDailySaveLock = async () => true, releaseDailySaveLock = async () => {};",
  "@/app/lib/cronRunLog": "export const saveCronRunLog = async log => io.log(log);",
  "@/app/lib/learning/learningAlert": "export const notifyLearningFailure = async () => ({ ok: true });",
};
const hooks = registerHooks({
  resolve(id, ctx, next) {
    if (Object.hasOwn(mocks, id)) return {
      url: "data:text/javascript," + encodeURIComponent("const io=globalThis.__journal;" + mocks[id]),
      shortCircuit: true,
    };
    if (id.startsWith("@/")) return { url: new URL("../" + id.slice(2) + ".ts", import.meta.url).href, shortCircuit: true };
    return next(id, ctx);
  },
});
const { GET } = await import("../app/api/learning/save-daily/route.ts");
const { GET: lite } = await import("../app/api/learning/save-daily-lite/route.ts");
hooks.deregister();
delete globalThis.__journal;

const date = "2026-12-25";
const sourceAt = date + "T06:35:34.524Z";
function sample(n) {
  return Array.from({ length: n }, (_, i) => ({
    code: String(1000 + i), name: "fixture-" + i, score: 55, aiPower: 56, price: 100 + i,
    changePercent: 1.25, dataSource: "intraday", patternKey: "test-key", patternLearning: { rsiBand: "MID" },
    patternObservations: [{ id: "test", name: "fixture", direction: "BUY", confidence: 0.9, score: 1 }],
    unrelated: "MUST_NOT_BE_RETAINED",
  }));
}

// Exercise the real route, five writers, journal and rollback locally. Row
// locks, PostgreSQL type casts, auth, network and notification I/O are mocked.
function fixture(t, size = 5) {
  const secret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "fixture";
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    if (secret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = secret;
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(date + "T06:36:00Z") });
  t.mock.method(console, "info", () => {});
  db.exec(`
    CREATE TABLE daily_stock_results(id TEXT PRIMARY KEY, date, code, name, score, price, result, created_at, checked_at, next_price, change_percent);
    CREATE TABLE daily_result_price_provenance(daily_result_id TEXT PRIMARY KEY);
    CREATE TABLE learning_recovery_inputs(trade_date TEXT PRIMARY KEY, run_id, source_at, digest, input_text);
    CREATE TABLE cron_run_logs(id INTEGER PRIMARY KEY, route, status, details);
    CREATE TABLE pattern_learning_logs(trade_date,code,name,pattern_key,rsi_band,macd_key,vwap_key,ema20_key,trend_key,ai_power,entry_price);
    CREATE TABLE sector_learning_logs(trade_date,sector_key,sector_name,total_count,win_count,lose_count,hold_count,judged_count,win_rate,ai_bonus,confidence,average_ai_power,average_change);
    CREATE TABLE market_learning_logs(trade_date,nikkei,topix,usd_jpy,vix,market_trend,market_score,market_comment,market_pattern,total_count,win_count,lose_count,hold_count,judged_count,win_rate,ai_bonus,confidence);
    CREATE TABLE experience_learning_logs(experience_key,trade_date,code,pattern_key,sector_key,market_pattern,result,ai_power,trade_year,trade_month,trade_day,weekday,month_phase,season_key);
    CREATE TABLE pattern_forward_observations(trade_date,code,pattern_id,pattern_name,direction,entry_price,confidence,pattern_score);
    CREATE TRIGGER fail_forward BEFORE INSERT ON pattern_forward_observations BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;
  `);
  db.function("NOW", () => "2026-12-25 06:36:00.123456");
  io.size = size;
  io.log = ({ route, status, details }) =>
    db.prepare("INSERT INTO cron_run_logs(route,status,details) VALUES (?,?,?)").run(route, status, JSON.stringify(details));
  io.connect = async () => io;
  io.release = () => {};
  io.query = async (sql, args = []) => {
    if (sql.includes("pg_advisory_xact_lock") || sql.startsWith("SET LOCAL")) return { rows: [] };
    // SQLite JSON arrows return booleans/numbers, while PostgreSQL ->> always returns text.
    const stmt = db.prepare(sql.replaceAll("public.", "").replaceAll("signalx_learning_recovery.", "")
      .replace("l.details->>'conflictCount' = '0'", "CAST(l.details->>'conflictCount' AS TEXT) = '0'")
      .replace("details->>'relatedCommitted' AS committed",
        "CASE WHEN details->>'relatedCommitted' = 1 THEN 'true' ELSE 'false' END AS committed")
      .replace(/::(int|date|uuid|text|timestamptz)\b/g, "").replace("FOR SHARE OF d", ""));
    const params = Object.fromEntries(args.map((v, i) => ["$" + (i + 1), v]));
    if (stmt.columns().length) {
      const rows = stmt.all(params);
      if (rows[0]?.occupied !== undefined) rows[0].occupied = Boolean(rows[0].occupied);
      return { rows, rowCount: rows.length };
    }
    return { command: sql.trim().split(" ")[0], rowCount: stmt.run(params).changes };
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ status: "fresh", updatedAt: sourceAt, stocks: sample(size) }));
  const run = async (bearer = true, handler = GET) => {
    const req = new Request("https://test.invalid/api/learning/save-daily", {
      headers: bearer ? { authorization: "Bearer fixture" } : {},
    });
    const res = await handler(req);
    return { status: res.status, body: await res.json() };
  };
  const count = table => db.prepare("SELECT count(*) n FROM " + table).get().n;
  return { db, run, count, fetch };
}

for (const [reason, meta] of Object.entries({
  stale: { status: "stale", updatedAt: sourceAt },
  unmarked: { updatedAt: sourceAt },
  invalid: { status: "fresh", updatedAt: "invalid" },
  missing: { status: "fresh" },
  expired: { status: "fresh", updatedAt: date + "T06:35:00Z" },
  future: { status: "fresh", updatedAt: date + "T06:36:01Z" },
  yesterday: { status: "fresh", updatedAt: "2026-12-24T14:59:59Z" },
})) {
  test("complete but unverified scan does not reserve a daily save: " + reason, async t => {
    const { run, count, fetch } = fixture(t);
    if (reason === "yesterday") t.mock.timers.setTime(Date.parse("2026-12-24T15:00:01Z"));
    fetch.mock.mockImplementation(async () => Response.json({ stocks: sample(5), ...meta }));
    const response = await run();
    assert.equal(response.status, 502);
    assert.match(response.body.failureReason, /not fresh/);
    for (const table of ["daily_stock_results", "learning_recovery_inputs", "pattern_learning_logs"]) {
      assert.equal(count(table), 0);
    }
  });
}

test("failed final write leaves 952 daily inputs, verified retry writes five tables exactly once without a rescan", async t => {
  const { db, run, count, fetch } = fixture(t, 952);
  const first = await run();
  assert.equal(first.status, 500);
  assert.match(first.body.failureReason, /simulated failure/);
  assert.equal(count("daily_stock_results"), 952);
  assert.equal(count("pattern_learning_logs"), 0);
  assert.equal(count("learning_recovery_inputs"), 1);
  const journal = db.prepare("SELECT input_text FROM learning_recovery_inputs").get().input_text;
  assert.ok(!journal.includes("MUST_NOT_BE_RETAINED"));
  assert.equal((await run(false)).status, 409);
  assert.equal(count("market_learning_logs"), 0);
  db.exec("DROP TRIGGER fail_forward");
  const retry = await run();
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.sourceRunId, first.body.runId);
  assert.equal(retry.body.recoveredFromOriginal, true);
  assert.equal(retry.body.dailyRowsAdded, 0);
  assert.equal(count("market_learning_logs"), 1);
  assert.ok(count("sector_learning_logs") > 0);
  assert.equal(count("experience_learning_logs"), 952);
  assert.equal(count("pattern_forward_observations"), 952);
  const again = await run();
  assert.equal(again.status, 200);
  assert.equal(again.body.skipped, true);
  assert.equal(count("pattern_learning_logs"), 952);
  assert.equal(count("daily_stock_results"), 952);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const [condition, mutation] of [
  ["altered input", "UPDATE learning_recovery_inputs SET input_text=input_text||' '"],
  ["missing receipt", "DELETE FROM cron_run_logs WHERE status='SAVE_SUCCESS'"],
  ["altered timestamp", "UPDATE daily_stock_results SET created_at='other' WHERE code='1002'"],
  ["different price", "UPDATE daily_stock_results SET price=price+1 WHERE code='1001'"],
  ["same count, different symbol", "UPDATE daily_stock_results SET code='unknown' WHERE code='1004'"],
  ["daily outcome exists", "UPDATE daily_stock_results SET result='HOLD' WHERE code='1000'"],
  ["conflicting observation", "INSERT INTO pattern_forward_observations(trade_date) VALUES ('2026-12-25')"],
  ["preexisting evidence", "INSERT INTO daily_result_price_provenance VALUES ('2026-12-25-1000')"],
]) {
  test("retry refuses " + condition, async t => {
    const { db, run, count, fetch } = fixture(t);
    assert.equal((await run()).status, 500);
    db.exec("DROP TRIGGER fail_forward; " + mutation);
    assert.equal((await run()).status, 409);
    assert.equal(count("pattern_learning_logs"), 0);
    assert.equal(count("market_learning_logs"), 0);
    assert.equal(count("daily_stock_results"), 5);
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test("an absent optional journal never prevents ordinary daily and related writes", async t => {
  const { db, run, count } = fixture(t);
  db.exec("DROP TRIGGER fail_forward; DROP TABLE learning_recovery_inputs");
  const result = await run();
  assert.equal(result.status, 200);
  assert.equal(result.body.recoveryInput, "UNAVAILABLE");
  assert.equal(count("daily_stock_results"), 5);
  assert.equal(count("experience_learning_logs"), 5);
});

test("reject wrong-day source, absent metadata and duplicate symbols before staging", async () => {
  const input = { date, runId: "first", sourceAt, savedAt: "same-day", stocks: sample(2) };
  const stub = { query() { throw new Error("unexpected IO"); } };
  for (const change of [{ sourceAt: "2026-12-24T12:00:00.000Z" }, { savedAt: undefined },
    { stocks: [...sample(1), ...sample(1)] }, { stocks: [{ ...sample(1)[0], patternLearning: null }] }]) {
    assert.equal((await recordLearningInput(stub, { ...input, ...change })).state, "INCOMPLETE_INPUT");
  }
});

test("journal migration grants no public read, replacement or retroactive import", () => {
  const sql = readFileSync("supabase/migrations/20261226000000_learning_recovery_inputs.sql", "utf8");
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON signalx_learning_recovery.learning_recovery_inputs FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /trade_date date PRIMARY KEY/);
  assert.doesNotMatch(sql, /INSERT INTO|GRANT.*(?:DELETE|UPDATE|ALL)/i);
});

test("a receipt outage preserves daily prices without orphaning the retry journal", async t => {
  const { db, run, count } = fixture(t);
  db.exec(`DROP TRIGGER fail_forward;
    CREATE TRIGGER proof_error BEFORE INSERT ON cron_run_logs WHEN NEW.status='SAVE_SUCCESS'
    BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;`);
  const result = await run();
  assert.equal(result.body.recoveryInput, "RECEIPT_UNAVAILABLE");
  assert.equal(count("daily_stock_results"), 5);
  assert.equal(count("learning_recovery_inputs"), 0);
  assert.equal(count("market_learning_logs"), 1);
});

test("lost completion aborts all five tables until the stamped original can be replayed", async t => {
  const { db, run, count, fetch } = fixture(t);
  db.exec(`DROP TRIGGER fail_forward;
    CREATE TRIGGER receipt_error BEFORE INSERT ON cron_run_logs WHEN NEW.status='COMPLETED'
    BEGIN SELECT RAISE(ABORT, 'completion unavailable'); END;`);
  for (let i = 0; i < 2; i++) {
    const failed = await run();
    assert.equal(failed.status, 500);
    assert.equal(failed.body.stage, "related-learning-save");
    assert.equal(failed.body.relatedCommitted, false);
    for (const table of ["sector_learning_logs", "market_learning_logs", "experience_learning_logs",
      "pattern_learning_logs", "pattern_forward_observations"]) assert.equal(count(table), 0);
    assert.equal(count("daily_stock_results"), 5);
    assert.equal(count("learning_recovery_inputs"), 1);
  }
  db.exec("DROP TRIGGER receipt_error");
  assert.equal((await run()).body.recoveredFromOriginal, true);
  assert.equal(fetch.mock.callCount(), 1);
});

test("the legacy URL shares the primary snapshot, receipt and duplicate prevention", async t => {
  const { db, run, count, fetch } = fixture(t);
  db.exec("DROP TRIGGER fail_forward");
  assert.equal((await run(true, lite)).status, 200);
  assert.equal((await run()).body.skipped, true);
  assert.equal(count("pattern_forward_observations"), 5);
  assert.equal(count("learning_recovery_inputs"), 1);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const field of ["patternLearning", "patternKey", "patternObservations"]) {
  test("missing " + field + " cannot produce a false completion", async t => {
    const { db, run, count, fetch } = fixture(t);
    db.exec("DROP TRIGGER fail_forward");
    const stocks = sample(5);
    delete stocks[0][field];
    fetch.mock.mockImplementation(async () => Response.json({ stocks, status: "fresh", updatedAt: sourceAt }));
    const result = await run();
    assert.equal(result.status, 500);
    assert.equal(result.body.relatedCommitted, false);
    assert.equal(count("daily_stock_results"), 5);
    assert.equal(count("pattern_learning_logs"), 0);
    assert.equal((await run()).status, 409);
    assert.equal(fetch.mock.callCount(), 1);
  });
}
