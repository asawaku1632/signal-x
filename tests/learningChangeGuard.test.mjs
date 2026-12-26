import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { partitionLearningChanges } from "../app/lib/learning/learningChangeGuard.ts";
import { classifyLearningSave } from "../app/lib/learning/learningSaveMonitor.ts";

test("change eligibility is independent of averaging order and dilution", () => {
  for (const changes of [
    [3_999_999.68, 0.1, 0.1, 0.1], [0.1, 0.1, 0.1, 3_999_999.68],
    [1_500_000, 0], [0, 999_999.995], [Number.MAX_VALUE, 1],
  ]) {
    const original = changes.map(changePercent => Object.freeze({ changePercent }));
    const { eligible, audit } = partitionLearningChanges(original);
    assert.equal(audit.quarantined, 1);
    assert.equal(audit.aboveMaximum, 1);
    assert.deepEqual(eligible, original.filter(row => row.changePercent <= 999_999.99));
  }
});

test("zero and missing stay distinct; the audit contains only counts", () => {
  const input = [-100, 999_999.99, 0, null, undefined, -101, NaN, Infinity, "1"].map(
    changePercent => ({ code: "sensitive", changePercent, dataSource: "daily_fallback" }),
  );
  const { eligible, audit } = partitionLearningChanges(input);
  assert.deepEqual(eligible, input.slice(0, 5));
  assert.equal(audit.zero, 1);
  assert.equal(audit.missing, 2);
  assert.equal(audit.belowMinimum, 1);
  assert.equal(audit.invalid, 3);
  assert.equal(audit.rejectedSources.dailyFallback, 4);
  assert.doesNotMatch(JSON.stringify(audit), /sensitive|999999/);
});

// Exercise the real route, market/sector math and transaction with in-memory
// substitutes for network and database boundaries. No Next server is needed.
const mocks = {
  "next/server": "export const NextResponse = Response;",
  "@/app/lib/admin": "export const getAdminSession = async () => ({ isAdmin: db.isAdmin !== false });",
  "@/app/lib/learning/learningSaveStatus": "export const isJstBusinessDay = () => true;",
  "@/app/lib/learning/scanEngine": "export const getFallbackTotalStockList = () => 5;",
  "@/app/lib/experienceLearning": 'export const createExperienceKey = () => "fixture";',
  "@/app/lib/learning/learningAlert": "export const notifyLearningFailure = async () => ({ ok: true });",
  "@/app/lib/postgres": "export default { connect: async () => db.snapshotDone ? db.client : db.dailyClient, query: (...args) => db.query(...args) };",
  "@/app/lib/learning/dailySaveLock": "export const tryAcquireDailySaveLock = async () => true, releaseDailySaveLock = async () => db.released = true;",
  "@/app/lib/cronRunLog": "export const saveCronRunLog = async (log, client) => (client === db.client ? db.stagedLogs : db.logs).push(log);",
  "@/app/lib/dailyLearning": "export const saveDailyStocks = async (_, rows) => { db.snapshot = rows; return { added: rows.length - db.skipped, skipped: db.skipped, conflictCount: db.conflicts }; };",
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(mocks, specifier)) {
      const source = "const db = globalThis.__changeTestDb; " + mocks[specifier];
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    }
    if (specifier.startsWith("@/app/")) {
      return { url: new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const db = {};
globalThis.__changeTestDb = db;
const { GET } = await import("../app/api/learning/save-daily/route.ts");
const { POST: rebuild } = await import("../app/api/admin/related-learning/rebuild/route.ts");
const { withNewLearningDay } = await import("../app/lib/relatedLearning.ts");
hooks.deregister();
delete globalThis.__changeTestDb;

async function run(t, changes, {
  occupied = false, previous, failForward = false, failBatch, shortWrite,
  skipped = 0, conflicts = 0, matchCount = 1, commitCommand = "COMMIT", malformed = false,
} = {}) {
  const stocks = changes.map((changePercent, i) => ({
    code: "fixture-" + i, name: "test", aiPower: 50, price: 100, changePercent,
    patternKey: "A", patternLearning: {}, dataSource: "intraday",
    patternObservations: Array.from({ length: matchCount }, (_, n) => ({
      id: "test-" + n, name: "Test pattern", direction: "BUY", confidence: 1, score: 2,
    })),
  }));
  if (malformed) stocks[0].patternObservations[0].direction = "UNKNOWN";
  let batch = 0;
  const staged = [];
  Object.assign(db, {
    logs: [], stagedLogs: [], writes: [], snapshot: [], observations: [], released: false,
    connectionsReleased: 0, skipped, conflicts, isAdmin: true,
    snapshotDone: Boolean(previous), dailyQueries: [],
    dailyClient: {
      query(sql) {
        db.dailyQueries.push(sql);
        return { command: sql.split(" ")[0] };
      },
      release() { db.snapshotDone = true; },
    },
    query(sql) {
      if (sql.includes("daily_stock_results")) return { rows: [{ count: previous ? 5 : 0 }] };
      if (sql.includes("cron_run_logs")) return { rows: [previous] };
      throw new Error("Unexpected query");
    },
    client: {
      query(sql, values) {
        db.writes.push({ sql, values });
        if (sql === "COMMIT") {
          if (commitCommand === "COMMIT") {
            db.observations = staged;
            db.logs.push(...db.stagedLogs);
          }
          return { command: commitCommand };
        }
        const table = sql.match(/INSERT INTO (\w+)/)?.[1];
        const width = { pattern_learning_logs: 11, experience_learning_logs: 14,
          sector_learning_logs: 13, market_learning_logs: 17, pattern_forward_observations: 8 }[table];
        if (!width) return { rows: [{ occupied }] };
        const rowCount = values.length / width;
        if (table === "pattern_forward_observations") {
          batch++;
          if (failForward || failBatch === batch) throw new Error("observation write failed");
          for (let j = 0; j < values.length; j += width) {
            staged.push(db.snapshot.find(row => row.code === values[j + 1]));
          }
        }
        return { rowCount: shortWrite === table ? rowCount - 1 : rowCount };
      },
      release() { db.connectionsReleased++; },
    },
  });
  t.mock.method(console, "info", () => {});
  t.mock.method(globalThis, "fetch", async () => Response.json({ stocks, status: "fresh", updatedAt: new Date().toISOString() }));
  const response = await GET(new Request("https://test.invalid/api/learning/save-daily"));
  assert.equal(db.released, true);
  return { status: response.status, body: await response.json() };
}

test("the snapshot is preserved; all dependent calculations use the same safe cohort", async t => {
  const { status, body } = await run(t, [1_500_000, 0.3, 0, null, 0]);
  assert.equal(status, 409);
  assert.equal(body.success, false);
  assert.equal(body.partial, true);
  assert.equal(body.changeAudit.quarantined, 1);
  assert.equal(body.changeAudit.rejectedSources.intraday, 1);
  assert.equal(body.processedCount, 4);
  assert.equal(body.experienceAdded, 4);
  assert.equal(body.patternAdded, 4);
  assert.equal(db.snapshot.length, 5);
  assert.deepEqual(db.observations, db.snapshot.slice(1));
  const sector = db.writes.find(row => row.sql.includes("INSERT INTO sector_learning_logs"));
  const market = db.writes.find(row => row.sql.includes("INSERT INTO market_learning_logs"));
  assert.doesNotMatch(sector.sql, /ON CONFLICT/);
  assert.doesNotMatch(market.sql, /ON CONFLICT/);
  assert.equal(sector.values[12], 0.1);
  assert.equal(market.values[6], 56);
  assert.equal(db.writes.at(-1).sql, "COMMIT");
  assert.ok(!db.writes.some(row => row.sql.includes("DELETE FROM")));
  assert.equal(db.logs.at(-1).status, "ERROR");
  assert.ok(!db.logs.some(log => log.status === "COMPLETED"));
});

test("insufficient eligible coverage leaves learning untouched", async t => {
  const { body } = await run(t, [1_500_000, 1_500_000, 0, 1, 2]);
  assert.equal(body.success, false);
  assert.equal(db.snapshot.length, 5);
  assert.equal(db.writes.length, 0);
  assert.equal(db.observations.length, 0);
});

test("a partial batch cannot replace previous learning or observations", async t => {
  const { body } = await run(t, [1_000_000, 1, 2, 3, 4], { occupied: true });
  assert.equal(body.success, false);
  assert.equal(db.writes.at(-1).sql, "ROLLBACK");
  assert.ok(!db.writes.some(row => /DELETE FROM|INSERT INTO/.test(row.sql)));
  assert.equal(db.observations.length, 0);
});

test("the transaction itself rejects unsafe input before any write", async t => {
  await run(t, [1_500_000, 1_500_000, 1, 1, 1]);
  await assert.rejects(withNewLearningDay("2026-12-25", async ({ saveRelatedLearning }) =>
    saveRelatedLearning("2026-12-25", [{ code: "A", changePercent: -999 }])), /Unsafe learning changes/);
  assert.ok(!db.writes.some(row => /DELETE FROM|INSERT INTO/.test(row.sql)));
  assert.equal(db.writes.at(-1).sql, "ROLLBACK");
});

test("a clean day commits all five inserts once without replacing any prior rows", async t => {
  const { body } = await run(t, [0, 1, 2, 3, 4]);
  assert.equal(body.success, true);
  assert.equal(db.logs.at(-1).status, "COMPLETED");
  assert.equal(db.logs.at(-1).details.relatedCommitted, true);
  assert.equal(db.observations.length, 5);
  assert.equal(db.dailyQueries[0], "BEGIN");
  assert.equal(db.dailyQueries.at(-1), "COMMIT");
  assert.equal(db.writes[0].sql, "BEGIN");
  assert.match(db.writes[1].sql, /pg_advisory_xact_lock/);
  assert.equal(db.writes.filter(row => /INSERT INTO/.test(row.sql)).length, 5);
  assert.ok(!db.writes.some(row => /ON CONFLICT|DELETE FROM|UPDATE /.test(row.sql)));
  assert.match(db.writes.at(-2).sql, /INSERT INTO pattern_forward_observations/);
  assert.equal(db.writes.at(-1).sql, "COMMIT");
  assert.equal(db.connectionsReleased, 1);
});

test("failed forward write rolls back all four related tables but keeps daily rows", async t => {
  const { body } = await run(t, [0, 1, 2, 3, 4], { failForward: true });
  assert.equal(body.success, false);
  assert.equal(body.relatedCommitted, false);
  assert.equal(db.logs.find(log => log.status === "ERROR").details.relatedCommitted, false);
  assert.equal(db.snapshot.length, 5);
  assert.equal(db.writes.at(-1).sql, "ROLLBACK");
  assert.ok(!db.writes.some(row => row.sql === "COMMIT"));
  assert.equal(db.connectionsReleased, 1);
});

test("a snapshot retry cannot supersede a failed related run", async t => {
  const previous = { status: "ERROR", stage: "related-learning-save" };
  const { body, status } = await run(t, [], { previous });
  assert.equal(status, 409);
  assert.equal(body.success, false);
  assert.equal(body.skipped, true);
  assert.equal(db.logs.at(-1).status, "SKIPPED");
  assert.equal(db.writes.length, 0);
  const { classification } = classifyLearningSave({
    savedCount: 5, nowMs: Date.now(),
    logs: [...db.logs.reverse(),
      { status: "ERROR", details: { runId: "prior", stage: previous.stage } },
      { status: "STARTED", details: { runId: "prior" } }],
  });
  assert.equal(classification, "POST_SAVE_FAILED");
});

test("a verified snapshot retry skips rewrites", async t => {
  const { body, status } = await run(t, [], { previous: { status: "COMPLETED", stage: "COMPLETED", committed: "true", saved_count: "5" } });
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.skipped, true);
  assert.equal(db.writes.length, 0);
});

test("a clean batch refuses any day with existing related data", async t => {
  const { body } = await run(t, [1, 2, 3, 4, 5], { occupied: true });
  assert.equal(body.success, false);
  assert.equal(db.writes.at(-1).sql, "ROLLBACK");
  assert.ok(!db.writes.some(row => /DELETE FROM|INSERT INTO/.test(row.sql)));
  assert.equal(db.observations.length, 0);
});

for (const table of ["pattern_learning_logs", "sector_learning_logs", "market_learning_logs",
  "experience_learning_logs", "pattern_forward_observations"]) {
  test("short write rolls back the whole batch: " + table, async t => {
    const { body } = await run(t, [0, 1, 2, 3, 4], { shortWrite: table });
    assert.equal(body.success, false);
    assert.equal(body.relatedCommitted, false);
    assert.equal(db.writes.at(-1).sql, "ROLLBACK");
    assert.equal(db.observations.length, 0);
    assert.ok(!db.logs.some(log => log.status === "COMPLETED"));
  });
}

test("a later observation batch failure cancels earlier batches", async t => {
  const { body } = await run(t, [0, 1, 2, 3, 4], { matchCount: 410, failBatch: 2 });
  assert.equal(body.success, false);
  assert.equal(db.writes.filter(row => /INSERT INTO pattern_forward_observations/.test(row.sql)).length, 2);
  assert.equal(db.writes.at(-1).sql, "ROLLBACK");
  assert.equal(db.observations.length, 0);
});

test("no detected patterns is a valid empty observation set", async t => {
  const { body } = await run(t, [0, 1, 2, 3, 4], { matchCount: 0 });
  assert.equal(body.success, true);
  assert.equal(body.patternForwardSaved, 0);
  assert.equal(db.writes.at(-1).sql, "COMMIT");
});

test("daily ID conflicts do not generate mixed-version learning results", async t => {
  const { body } = await run(t, [0, 1, 2, 3, 4], { skipped: 1, conflicts: 1 });
  assert.equal(body.success, false);
  assert.equal(db.writes.length, 0);
});

test("an implicit rollback on commit is not treated as a success", async t => {
  const { body } = await run(t, [0, 1, 2, 3, 4], { commitCommand: "ROLLBACK" });
  assert.equal(body.success, false);
  assert.equal(body.relatedCommitted, false);
  assert.ok(!db.logs.some(log => log.status === "COMPLETED"));
});

test("old completion without transaction evidence cannot certify recovery", async t => {
  const previous = { status: "COMPLETED", stage: "COMPLETED" };
  const { body, status } = await run(t, [], { previous });
  assert.equal(status, 409);
  assert.equal(body.success, false);
  assert.equal(db.writes.length, 0);
});

test("admin rebuild cannot replace missing data from a different scan", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("forbidden"); });
  const queries = [];
  db.isAdmin = false;
  db.query = sql => {
    queries.push(sql);
    return { rows: [{ daily: 5, sectors: 1 }] };
  };
  assert.equal((await rebuild()).status, 403);
  assert.equal(queries.length, 0);
  db.isAdmin = true;
  const response = await rebuild(new Request("https://test.invalid/?date=2026-12-23", { method: "POST" }));
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.error, "ORIGINAL_SCAN_REQUIRED");
  assert.equal(body.targetDate, "2026-12-23");
  assert.match(queries[0], /date = \$1::text\)/);
  assert.equal(queries[0].match(/trade_date = \$1::text::date/g).length, 5);
  assert.equal(body.relatedLearningChanged, false);
  assert.equal(body.dailyStockResultsChanged, false);
  assert.equal(body.counts.daily, 5);
  assert.equal(queries.length, 1);
  assert.doesNotMatch(queries[0], /DELETE|UPDATE|INSERT/);
  assert.equal(fetch.mock.callCount(), 0);
});


test("an invalid observation must not disappear in a nominally successful batch", async t => {
  const { body } = await run(t, [0, 1, 2, 3, 4], { malformed: true });
  assert.equal(body.success, false);
  assert.equal(db.writes.at(-1).sql, "ROLLBACK");
  assert.equal(db.observations.length, 0);
});

test("completion from a differently sized snapshot cannot certify the retry", async t => {
  const previous = { status: "COMPLETED", stage: "COMPLETED", committed: "true", saved_count: "6" };
  const { body, status } = await run(t, [], { previous });
  assert.equal(status, 409);
  assert.equal(body.success, false);
  assert.equal(db.writes.length, 0);
});

test("admin diagnostic validates calendar dates before querying", async () => {
  db.isAdmin = true;
  db.query = () => { throw new Error("no query expected"); };
  for (const date of ["2026-02-29", "not-a-date", "20261223", ""]) {
    const req = new Request("https://test.invalid/?date=" + date, { method: "POST" });
    assert.equal((await rebuild(req)).status, 400);
  }
});

test("a writer cannot switch the locked date or commit only part of a day", async t => {
  await run(t, [1_500_000, 1_500_000, 1, 1, 1]);
  await assert.rejects(withNewLearningDay("2026-12-25", async ({ saveRelatedLearning }) =>
    saveRelatedLearning("2026-12-24", [{ code: "A", changePercent: 0 }])), /Unexpected learning day/);
  await assert.rejects(withNewLearningDay("2026-12-25", async () => null), /Incomplete learning/);
  assert.equal(db.writes.filter(row => row.sql === "ROLLBACK").length, 2);
  assert.ok(!db.writes.some(row => /INSERT|COMMIT/.test(row.sql)));
});
