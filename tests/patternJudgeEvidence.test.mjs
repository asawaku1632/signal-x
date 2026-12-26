import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runPatternJudge } from "../app/lib/learning/patternJudgeEngine.ts";

// Exercise the actual joins, ordering, limits, update and rollback locally.
// Only adapt PostgreSQL casts and locking syntax. Real row-lock behaviour
// needs a separate multi-connection PostgreSQL test.
function fixture(t, start = "2026-01-09", end = "2026-01-13", size = 750) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE daily_stock_results(id TEXT PRIMARY KEY, date TEXT, code TEXT,
      price REAL, next_price REAL, result TEXT, created_at TEXT);
    CREATE TABLE daily_result_price_provenance(daily_result_id TEXT PRIMARY KEY,
      source_row_id TEXT, code TEXT, trade_date TEXT, source_trade_date TEXT,
      source_table TEXT, source_price REAL, source_snapshot_created_at TEXT, judged_result TEXT);
    CREATE TABLE pattern_learning_logs(id INTEGER PRIMARY KEY, code TEXT, name TEXT,
      pattern_key TEXT, trade_date TEXT, entry_price REAL, result TEXT, judge_status TEXT,
      judged_at TEXT, judged_price REAL, judgement_reason TEXT, judge_version TEXT, created_at TEXT);
  `);
  const day = db.prepare("INSERT INTO daily_stock_results VALUES(?,?,?,?,?,?,?)");
  const trace = db.prepare("INSERT INTO daily_result_price_provenance VALUES(?,?,?,?,?,?,?,?,?)");
  const pattern = db.prepare(`INSERT INTO pattern_learning_logs(id, code, trade_date, entry_price, result, judge_status)
                              VALUES(?,?,?,100,'UNKNOWN','PENDING')`);
  for (let i = 1; i <= size; i++) {
    const code = String(1000 + i);
    const from = start + "-" + code;
    const to = end + "-" + code;
    const price = [102,103,98][i % 3];
    const label = price >= 102 ? "WIN" : "LOSE";
    day.run(from, start, code, 100, price, label, start);
    day.run(to, end, code, price, null, "UNKNOWN", end);
    trace.run(from, to, code, start, end, "daily_stock_results", price, end, label);
    pattern.run(i, code, start);
  }
  db.exec(`
    ALTER TABLE daily_stock_results ADD COLUMN change_percent REAL;
    ALTER TABLE daily_stock_results ADD COLUMN checked_at TEXT;
    ALTER TABLE daily_result_price_provenance ADD COLUMN recorded_at TEXT;
    UPDATE daily_stock_results SET change_percent=next_price-price, checked_at='${end}' WHERE next_price IS NOT NULL;
    UPDATE daily_result_price_provenance SET recorded_at='${end}';
    CREATE INDEX pattern_date_code ON pattern_learning_logs(trade_date, code);
  `);
  // Model PostgreSQL's float8-to-numeric conversion explicitly in SQLite.
  db.function("as_decimal", v => v === null ? null : Number(v.toPrecision(15)));
  const calls = [];
  const client = {
    release() { calls.push("release"); },
    async query(sql, values = []) {
      calls.push(sql);
      if (sql === "SET LOCAL extra_float_digits = 3") return { rows: [] };
      const stmt = db.prepare(sql
        .replace(/BEGIN ISOLATION LEVEL REPEATABLE READ( READ ONLY)?/, "BEGIN")
        .replace("public.daily_result_price_provenance", "daily_result_price_provenance")
        .replace("FOR UPDATE OF p SKIP LOCKED", "")
        .replaceAll("v.source_price::numeric::float8", "as_decimal(v.source_price)")
        .replaceAll("v.recorded_at AT TIME ZONE 'UTC'", "v.recorded_at")
        .replaceAll("'Infinity'::float8", "1e999")
        .replace(/::(text|int|bigint|float8|date)\b/g, ""));
      const args = Object.fromEntries(values.map((v, i) => ["$" + (i + 1), v]));
      if (stmt.columns().length) return { rows: stmt.all(args) };
      return { rowCount: stmt.run(args).changes };
    },
  };
  return { db, calls, pool: { connect: async () => client } };
}

test("preview is read-only and a holiday weekend uses the exact saved session, never a later quote", async t => {
  const { pool, calls, db } = fixture(t);
  const report = await runPatternJudge({ limit: 3 }, pool);
  assert.deepEqual(report.decisions.map(d => d.suggestedResult), ["WIN", "LOSE", "HOLD"]);
  assert.deepEqual(report.decisions.map(d => d.judgedPrice), [103, 98, 102]);
  assert.equal(report.decisions[0].sourceRowId, "2026-01-13-1001");
  assert.equal(report.updatedCount, 0);
  assert.match(calls[0], /READ ONLY$/);
  assert.ok(!calls.some(sql => /UPDATE|FOR SHARE/.test(sql)));
  assert.equal(db.prepare("SELECT count(*) AS n FROM pattern_learning_logs WHERE judged_at IS NOT NULL").get().n, 0);
});

test("review prices with matching evidence stay pending in the audit, preview and execute modes", async t => {
  const { db, pool } = fixture(t);
  // Keep the source, daily copy, provenance, starting price and label consistent.
  for (const [code, entry, source] of [["1001", 100000000, 90000000],
    ["1002", 90000000, 100000000], ["1003", 100000001, 100000001], ["1004", 99999999, 99999999]]) {
    const change = Math.round(((source - entry) / entry) * 10000) / 100;
    const result = change >= 2 ? "WIN" : change <= -2 ? "LOSE" : "HOLD";
    db.prepare("UPDATE daily_stock_results SET price=?, next_price=?, change_percent=?, result=? WHERE id=?")
      .run(entry, source, change, result, "2026-01-09-" + code);
    db.prepare("UPDATE daily_stock_results SET price=? WHERE id=?").run(source, "2026-01-13-" + code);
    db.prepare("UPDATE daily_result_price_provenance SET source_price=?, judged_result=? WHERE code=?")
      .run(source, result, code);
    db.prepare("UPDATE pattern_learning_logs SET entry_price=? WHERE code=?").run(entry, code);
  }
  db.exec("UPDATE pattern_learning_logs SET result='WIN', judge_status='JUDGED', judged_at='prior' WHERE id=5");
  const history = () => [
    db.prepare("SELECT * FROM pattern_learning_logs WHERE id IN (1,2,3,5) ORDER BY id").all(),
    db.prepare("SELECT * FROM daily_stock_results WHERE code<='1005' ORDER BY id").all(),
    db.prepare("SELECT * FROM daily_result_price_provenance WHERE code<='1005' ORDER BY code").all(),
  ];
  const before = history();

  // Evaluate the generated aggregate query with the fixture's single, ready TSE pair.
  const sql = execFileSync(process.execPath, ["--no-warnings",
    fileURLToPath(new URL("../scripts/research/pattern-recovery-audit.mjs", import.meta.url))],
    { encoding: "utf8" });
  assert.doesNotMatch(sql, /\b(UPDATE|INSERT|DELETE|ALTER|CREATE|DROP)\b/i);
  const { rows } = await (await pool.connect()).query(sql
    .replace(/WITH sessions AS \([\s\S]*?\),\s*coverage AS/,
      "WITH sessions AS (SELECT '2026-01-09' AS target_day, '2026-01-13' AS source_day), coverage AS")
    .replace(/pairs.source_day \+ TIME '15:40' >\s*\(CURRENT_TIMESTAMP AT TIME ZONE 'Asia\/Tokyo'\)/, "false"));
  assert.deepEqual(rows.map(r => [r.queue, r.reason, r.n]),
    [["PENDING", "PRICE_REVIEW", 3], ["PENDING", "READY_EXACT", 746]]);
  for (const mode of ["preview", "execute"]) {
    const report = await runPatternJudge({ mode, limit: 2 }, pool);
    assert.deepEqual(report.decisions.map(d => d.id), [4, 6]);
    assert.equal(report.updatedCount, mode === "preview" ? 0 : 2);
    assert.deepEqual(history(), before);
  }
});

test("a reviewed source price cannot bring the pattern date up to 80% coverage", async t => {
  const { db, pool } = fixture(t);
  db.exec("UPDATE daily_stock_results SET price=100000000 WHERE date='2026-01-13' AND code>'1599'");
  assert.equal((await runPatternJudge({ mode: "execute" }, pool)).targetCount, 0);
});

test("132 errors and inconsistent evidence cannot consume the limit; committed rows are not revisited", async t => {
  const { db, calls, pool } = fixture(t);
  db.exec(`
    UPDATE pattern_learning_logs SET judge_status='ERROR' WHERE id<=132;
    UPDATE pattern_learning_logs SET judge_status='JUDGED' WHERE id=133;
    UPDATE pattern_learning_logs SET result='HOLD' WHERE id=134;
    UPDATE pattern_learning_logs SET entry_price=99 WHERE id=135;
    UPDATE daily_result_price_provenance SET source_row_id='2026-01-13-1139' WHERE code='1136';
    UPDATE daily_stock_results SET next_price=0 WHERE code='1137';
    UPDATE daily_result_price_provenance SET source_snapshot_created_at='other' WHERE code='1138';
    DELETE FROM daily_result_price_provenance WHERE code='1139';
    UPDATE pattern_learning_logs SET judged_at='old' WHERE id=140;
  `);
  const report = await runPatternJudge({ mode: "execute", limit: 500 }, pool);
  assert.equal(report.limit, 200);
  assert.equal(report.updatedCount, 200);
  assert.equal(report.decisions[0].id, 141);
  assert.ok(calls.some(s => s.includes("FOR UPDATE OF p SKIP LOCKED")));
  assert.equal(db.prepare("SELECT count(*) AS n FROM pattern_learning_logs WHERE judge_status='ERROR'").get().n, 132);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pattern_learning_logs WHERE judge_version IS NOT NULL").get().n, 200);
  const next = await runPatternJudge({ mode: "execute", limit: 1 }, pool);
  assert.equal(next.decisions[0].id, 341);
});

test("gaps, insufficient coverage and unknown calendar leave the queue pending", async t => {
  for (const args of [["2026-01-09","2026-01-14"], ["2026-01-09","2026-01-13",749], ["2025-12-29","2025-12-30"]]) {
    const { pool, calls } = fixture(t, ...args);
    const result = await runPatternJudge({ mode: "execute" }, pool);
    assert.equal(result.targetCount, 0);
    assert.ok(!calls.some(s => s.includes("UPDATE")));
  }
});

test("a partial write rolls back the whole batch and releases the client", async t => {
  const { db, pool, calls } = fixture(t);
  db.exec("CREATE TRIGGER ignore_one BEFORE UPDATE ON pattern_learning_logs WHEN OLD.id=2 BEGIN SELECT RAISE(IGNORE); END;");
  await assert.rejects(runPatternJudge({ mode: "execute", limit: 3 }, pool), /partial update/);
  assert.deepEqual(calls.slice(-2), ["ROLLBACK", "release"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pattern_learning_logs WHERE judge_status='JUDGED'").get().n, 0);
});

test("the JPX cutoff and future quote coverage must both pass", async t => {
  const { db, pool } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-13T15:39:59+09:00") });
  assert.equal((await runPatternJudge({}, pool)).targetCount, 0);
  t.mock.timers.tick(1000);
  assert.equal((await runPatternJudge({}, pool)).targetCount, 20);
  db.exec("UPDATE daily_stock_results SET price=NULL WHERE date='2026-01-13' AND code>'1599'");
  assert.equal((await runPatternJudge({}, pool)).targetCount, 0);
});

test("daily capacity is reserved for verified cron and uses one atomic transaction", async t => {
  const { registerHooks } = await import("node:module");
  const originalSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "test-secret";
  t.after(() => {
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
    delete globalThis.__testPatternPool;
  });
  t.mock.method(console, "log", () => {});
  const mocks = new Map([
    ["next/server", "export const NextResponse=Response, NextRequest=Request;"],
    ["@/app/lib/postgres", "export default globalThis.__testPatternPool;"],
    ["@/app/lib/learning/learningSaveStatus", "export const getJstDateString=()=> '2026-01-13';"],
    ["@/app/lib/learning/evolutionLogger", "export const runEvolutionLogger=async()=>({savedLog:{id:1}});"],
    ["@/app/lib/evolution/evolutionSummaryRepository", "export const createEvolutionSummaryFromLog=async()=>({id:1});"],
  ]);
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (mocks.has(id)) return {
        url: "data:text/javascript," + encodeURIComponent(mocks.get(id)), shortCircuit: true,
      };
      if (id.startsWith("@/")) return {
        url: new URL("../" + id.slice(2) + ".ts", import.meta.url).href, shortCircuit: true,
      };
      return next(id, context);
    },
  });
  t.after(() => hooks.deregister());
  const { pool, db, calls } = fixture(t, "2026-01-09", "2026-01-13", 1205);
  const client = await pool.connect();
  const query = client.query.bind(client);
  let available = true;
  let completed = false;
  let trained = 0;
  let logged = 0;
  let failLog = false;
  globalThis.__testPatternPool = {
    connect: async () => client,
    // Only failure logging is allowed outside the transaction.
    async query(sql, args) {
      if (sql.includes("CREATE TABLE")) return { rows: [] };
      assert.equal(args[0], "ERROR");
      return { rows: [] };
    },
  };
  client.query = async (sql, args) => {
    if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ acquired: available }] };
    if (sql.includes("AS completed")) return { rows: [{ completed }] };
    if (sql.includes("AS win_count")) {
      trained++;
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO cron_learning_logs")) {
      if (args[0] === "SUCCESS") {
        logged++;
        if (failLog) throw new Error("blocked success log");
      }
      return { rows: [{ id: 1, status: args[0] }] };
    }
    return query(sql.replace("BEGIN ISOLATION LEVEL READ COMMITTED", "BEGIN"), args);
  };
  const { GET } = await import("../app/api/cron/daily-learning/route.ts");
  const { GET: retry } = await import("../app/api/cron/daily-learning-retry/route.ts");
  const req = (search = "", bearer = true) => ({
    nextUrl: new URL("https://example.invalid/" + search),
    headers: new Headers(bearer ? { authorization: "Bearer test-secret" } : { "user-agent": "vercel-cron" }),
  });
  assert.equal((await GET(req("", false))).status, 401);
  available = false;
  assert.equal((await (await retry(req())).json()).reason, "DAILY_LEARNING_ALREADY_RUNNING");
  available = true;
  completed = true;
  assert.equal((await (await GET(req())).json()).reason, "DAILY_LEARNING_ALREADY_COMPLETED");
  completed = false;
  db.exec("UPDATE pattern_learning_logs SET judge_status='ERROR'");
  assert.equal((await (await GET(req())).json()).reason, "NO_ELIGIBLE_PATTERN_EVIDENCE");
  assert.equal(trained, 0);
  assert.equal(logged, 0);
  db.exec("UPDATE pattern_learning_logs SET judge_status='PENDING'");

  // Failure during the last batch must undo the first five and skip training.
  db.exec("CREATE TRIGGER fail_sixth BEFORE UPDATE ON pattern_learning_logs WHEN OLD.id=1101 BEGIN SELECT RAISE(IGNORE); END;");
  assert.equal((await GET(req())).status, 500);
  const count = () => db.prepare("SELECT count(*) AS n FROM pattern_learning_logs WHERE judge_status='JUDGED'").get().n;
  assert.equal(count(), 0);
  assert.equal(trained, 0);
  db.exec("DROP TRIGGER fail_sixth");
  failLog = true;
  assert.equal((await retry(req())).status, 500);
  assert.equal(count(), 0);
  failLog = false;
  calls.length = 0;
  trained = logged = 0;
  const report = await (await retry(req())).json();
  assert.equal(report.summary.updatedCount, 1200);
  assert.equal(report.autoLearning.judgeLimit, 1200);
  assert.equal(count(), 1200);
  assert.equal(calls.filter(q => q.includes("UPDATE pattern_learning_logs")).length, 6);
  assert.equal(calls.filter(q => q === "COMMIT").length, 1);
  assert.equal(trained, 1);
  assert.equal(logged, 1);
  const manual = await (await GET(req("?limit=2"))).json();
  assert.equal(manual.summary.updatedCount, 2);
  const legacy = await (await GET(req("?secret=test-secret", false))).json();
  assert.equal(legacy.autoLearning.judgeLimit, 200);
  assert.equal(legacy.summary.updatedCount, 3);
});

test("only the daily copy may differ by an exact decimal replay; the source remains authoritative", async t => {
  const { db, pool, calls } = fixture(t);
  const sourcePrice = 103.12345678901234;
  const copy = Number(sourcePrice.toPrecision(15));
  assert.notEqual(sourcePrice, copy);
  for (let i = 1001; i <= 1008; i++) {
    const code = String(i);
    db.prepare("UPDATE daily_stock_results SET next_price=?, change_percent=3.12, result='WIN' WHERE id=?")
      .run(copy, "2026-01-09-" + code);
    db.prepare("UPDATE daily_stock_results SET price=? WHERE id=?").run(sourcePrice, "2026-01-13-" + code);
    db.prepare("UPDATE daily_result_price_provenance SET source_price=?,judged_result='WIN' WHERE code=?")
      .run(sourcePrice, code);
  }
  db.exec(`
    UPDATE daily_stock_results SET next_price=next_price+0.000000000001 WHERE code='1002';
    UPDATE daily_stock_results SET checked_at='2026-01-14' WHERE code='1003';
    UPDATE daily_stock_results SET change_percent=3.13 WHERE code='1004';
    UPDATE daily_stock_results SET price=price+0.00000000000001 WHERE id='2026-01-13-1005';
    UPDATE daily_stock_results SET result='HOLD' WHERE id='2026-01-09-1006';
    UPDATE daily_result_price_provenance SET judged_result='HOLD' WHERE code='1006';
    UPDATE daily_stock_results SET created_at='2026-01-15' WHERE id='2026-01-09-1007';
    UPDATE daily_result_price_provenance SET recorded_at=NULL WHERE code='1008';
  `);
  const result = await runPatternJudge({ mode: "execute", limit: 2 }, pool);
  assert.deepEqual(result.decisions.map(d => d.id), [1, 9]);
  assert.equal(result.decisions[0].judgedPrice, sourcePrice);
  assert.match(result.decisions[0].judgementReason, /数値変換照合済/);
  assert.equal(db.prepare("SELECT next_price FROM daily_stock_results WHERE id='2026-01-09-1001'").get().next_price, copy);
  assert.ok(calls.includes("SET LOCAL extra_float_digits = 3"));
});

test("decimal replay may not move an observation across either pattern threshold", async t => {
  const { db, pool } = fixture(t);
  for (const [code, source, copy] of [["1001",102.99999999999999,103], ["1002",98.00000000000001,98]]) {
    assert.equal(Number(source.toPrecision(15)), copy);
    db.prepare("UPDATE daily_stock_results SET price=? WHERE id=?").run(source, "2026-01-13-" + code);
    db.prepare("UPDATE daily_result_price_provenance SET source_price=? WHERE code=?").run(source, code);
  }
  const result = await runPatternJudge({ limit: 1 }, pool);
  assert.equal(result.decisions[0].id, 3);
});

test("a second row for a code and date blocks the entire key even if already judged", async t => {
  const { db, pool } = fixture(t);
  db.exec(`INSERT INTO pattern_learning_logs (id, trade_date, code, pattern_key, judge_status)
    VALUES (800,'2026-01-09','1001','other','JUDGED'), (801,'2026-01-09','1002','other','ERROR')`);
  const result = await runPatternJudge({ mode: "execute", limit: 1 }, pool);
  assert.equal(result.decisions[0].id, 3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pattern_learning_logs WHERE id<=2 AND judge_status='PENDING'").get().n, 2);
});
