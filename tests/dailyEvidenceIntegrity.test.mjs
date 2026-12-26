import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const io = {};
globalThis.__dailyEvidenceFixture = io;
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === "@/app/lib/postgres") return {
      url: "data:text/javascript,export default globalThis.__dailyEvidenceFixture",
      shortCircuit: true,
    };
    if (id.startsWith("@/app/")) return {
      url: new URL("../" + id.slice(2) + ".ts", import.meta.url).href,
      shortCircuit: true,
    };
    return next(id, context);
  },
});
const { runDailyCheck } = await import("../app/lib/learning/checkDailyRunner.ts");
hooks.deregister();
delete globalThis.__dailyEvidenceFixture;

const day = "2026-01-09";
const next = "2026-01-13";
const sourcePrice = 102.12345678901235;

// Run the actual selection, update, provenance, checks and rollback in memory.
// PostgreSQL-only casts, row locks and advisory locking are simulated.
function fixture(t) {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE daily_stock_results(
      id TEXT PRIMARY KEY, date TEXT, code TEXT, price REAL, next_price REAL,
      change_percent REAL, result TEXT DEFAULT 'UNKNOWN', checked_at TEXT, created_at TEXT, score INTEGER
    );
    CREATE TABLE daily_result_price_provenance(
      daily_result_id TEXT PRIMARY KEY, source_row_id TEXT, trade_date TEXT, code TEXT,
      source_trade_date TEXT, source_table TEXT, source_price REAL, source_snapshot_created_at TEXT,
      judged_result TEXT
    );
    CREATE TABLE experience_learning_logs(trade_date TEXT, code TEXT, result TEXT);
  `);
  const add = db.prepare("INSERT INTO daily_stock_results(id,date,code,price,created_at,score) VALUES(?,?,?,?,?,?)");
  const log = db.prepare("INSERT INTO experience_learning_logs VALUES(?,?,'UNKNOWN')");
  for (let code = 1000; code < 1750; code++) {
    add.run(day + "-" + code, day, String(code), 100, day, -code);
    add.run(next + "-" + code, next, String(code), code === 1005 ? 98 : sourcePrice, next, -code);
    log.run(day, String(code));
  }
  async function query(sql, values = []) {
    if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ acquired: true }] };
    if (sql.startsWith("SET LOCAL")) return { rows: [] };
    const stmt = db.prepare(sql
      .replaceAll("public.daily_result_price_provenance", "daily_result_price_provenance")
      .replaceAll("BOOL_OR(", "MAX(").replaceAll("NOW()", "CURRENT_TIMESTAMP")
      .replaceAll("'Infinity'::float8", "1e999")
      .replace(/::(double precision|date|text|int)\b/g, "")
      .replace("FOR UPDATE OF target SKIP LOCKED FOR SHARE OF next_prices SKIP LOCKED", ""));
    const args = Object.fromEntries(values.map((v, i) => ["$" + (i + 1), v]));
    if (stmt.columns().length) {
      const rows = stmt.all(args);
      // Model a client-side loss of price precision without changing the side
      // of a threshold. The DB copy must preserve the original price exactly.
      for (const row of rows) if (row.next_price) row.next_price = Math.round(row.next_price * 100) / 100;
      return { rows };
    }
    return { rowCount: stmt.run(args).changes };
  }
  // Each run reserves its own advisory lock client until its final release.
  let lockHeld = false;
  io.query = query;
  io.connect = async () => {
    const lock = !lockHeld;
    lockHeld = true;
    return {
      release() { if (lock) lockHeld = false; },
      query: (sql, args) => lock && ["BEGIN", "ROLLBACK"].includes(sql)
        ? Promise.resolve({ rows: [] }) : query(sql, args),
    };
  };
  return db;
}

test("invalid source rows stay pending without displacing valid rows; copies preserve float precision", async t => {
  const db = fixture(t);
  db.exec(`
    UPDATE daily_stock_results SET created_at=NULL WHERE id='${next}-1000';
    UPDATE daily_stock_results SET id='mismatched-id' WHERE id='${next}-1001';
    UPDATE daily_stock_results SET code='other' WHERE id='${next}-1002';
    UPDATE daily_stock_results SET date='2026-01-14' WHERE id='${next}-1003';
    UPDATE daily_stock_results SET result='HOLD' WHERE id='${day}-1006';
  `);
  const report = await runDailyCheck({ targetDate: day, batchSize: 3 });
  assert.equal(report.updatedCount, 3);
  assert.equal(report.missingPriceCount, 4);
  const rows = db.prepare("SELECT * FROM daily_result_price_provenance ORDER BY code").all();
  assert.deepEqual(rows.map(r => r.code), ["1004", "1005", "1007"]);
  assert.deepEqual(rows.map(r => r.judged_result), ["WIN", "LOSE", "WIN"]);
  assert.equal(rows[0].source_price, sourcePrice);
  assert.equal(db.prepare("SELECT next_price AS price FROM daily_stock_results WHERE id=?").get(day + "-1004").price, sourcePrice);
  assert.equal(db.prepare("SELECT result FROM daily_stock_results WHERE id=?").get(day + "-1006").result, "HOLD");
});

test("review prices on either day stay pending without touching prior results or consuming slots", async t => {
  const db = fixture(t);
  db.exec(`
    UPDATE daily_stock_results SET price=100000000 WHERE id='${day}-1000';
    UPDATE daily_stock_results SET price=100000001 WHERE id='${next}-1001';
    UPDATE daily_stock_results SET price=99999999 WHERE code='1002';
    UPDATE daily_stock_results SET price=100000000, result='WIN', checked_at='prior', next_price=110000000
      WHERE id='${day}-1003';
  `);
  const original = () => db.prepare("SELECT * FROM daily_stock_results WHERE code IN ('1000','1001','1003') ORDER BY id").all();
  const before = original();
  const first = await runDailyCheck({ targetDate: day, batchSize: 2 });
  assert.equal(first.updatedCount, 2);
  assert.equal(first.missingPriceCount, 2);
  assert.deepEqual(db.prepare("SELECT code FROM daily_result_price_provenance ORDER BY code").all().map(r => r.code),
    ["1002", "1004"]);
  await runDailyCheck({ targetDate: day, maxBatches: 5 });
  const retry = await runDailyCheck({ targetDate: day, maxBatches: 5 });
  assert.equal(retry.updatedCount, 0);
  assert.deepEqual(original(), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily_result_price_provenance WHERE code IN ('1000','1001','1003')").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM experience_learning_logs WHERE result='UNKNOWN'").get().n, 3);
});

test("review prices do not fill the 80% source coverage requirement", async t => {
  const db = fixture(t);
  db.exec(`UPDATE daily_stock_results SET price=100000000 WHERE date='${next}' AND code>='1599'`);
  assert.equal((await runDailyCheck({ targetDate: day })).updatedCount, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily_result_price_provenance").get().n, 0);
});

test("mismatched daily price rolls back the pending batch before saving experience", async t => {
  const db = fixture(t);
  db.exec(`CREATE TRIGGER rounded AFTER UPDATE OF next_price ON daily_stock_results
    BEGIN UPDATE daily_stock_results SET next_price=ROUND(NEW.next_price, 2) WHERE id=NEW.id; END;`);
  await assert.rejects(runDailyCheck({ targetDate: day }), /provenance incomplete/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM daily_stock_results WHERE checked_at IS NOT NULL").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM experience_learning_logs WHERE result<>'UNKNOWN'").get().n, 0);
});

test("post-insert mismatches in any saved evidence field cancel the entire transaction", async t => {
  for (const change of ["source_price=0", "source_snapshot_created_at=NULL", "source_row_id='other'",
    "source_trade_date='2026-01-14'", "code='other'", "judged_result='HOLD'"]) {
    const db = fixture(t);
    db.exec(`CREATE TRIGGER corrupt AFTER INSERT ON daily_result_price_provenance
      WHEN NEW.code='1000' BEGIN UPDATE daily_result_price_provenance SET ${change} WHERE code='1000'; END;`);
    await assert.rejects(runDailyCheck({ targetDate: day, batchSize: 2 }), /evidence mismatch/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM daily_result_price_provenance").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM daily_stock_results WHERE result<>'UNKNOWN'").get().n, 0);
  }
});
