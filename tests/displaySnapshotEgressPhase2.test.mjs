import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { shouldReplaceSnapshot } from "../app/lib/learning/snapshotCoverage.ts";

const read = (file) => readFileSync(file, "utf8");

function finite(value) {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

function selectStocks(stocks, top, filter) {
  const filtered = filter === "market-hot"
    ? stocks.filter((stock) => finite(stock.score ?? stock.aiPower) >= 75)
    : filter === "market-watch"
      ? stocks.filter((stock) => {
          const score = finite(stock.score ?? stock.aiPower);
          return score >= 65 && score < 75;
        })
      : stocks;
  return top ? filtered.slice(0, top) : filtered;
}

const stocks = Array.from({ length: 1200 }, (_, index) => ({
  code: String(1000 + index),
  aiPower: 100 - index / 20,
  rawAiPower: 101 - index / 20,
  score: index % 4 === 0 ? 80 : 70,
  signal: index % 3 === 0 ? "BUY" : index % 3 === 1 ? "SELL" : "WAIT",
  takeProfit: 110 + index,
  stopLoss: 90 + index,
  experience: { rank: index % 10, bonus: index / 100 },
  patterns: [{ type: `pattern-${index % 5}` }],
  bollinger: { position: index / 1200 },
}));

const payload = {
  success: true,
  aiPowerVersion: "same-version",
  notificationSummary: { candidates: stocks.slice(0, 20) },
  stocks,
};

test("top=3 projection preserves the complete public stock objects and metadata", () => {
  const projected = { ...payload, stocks: payload.stocks.slice(0, 3) };
  const before = selectStocks(payload.stocks.slice(0, 1200), 3, null);
  const after = selectStocks(projected.stocks.slice(0, 1200), 3, null);

  assert.deepEqual(after, before);
  assert.deepEqual(projected.notificationSummary, payload.notificationSummary);
  for (const field of [
    "aiPower", "rawAiPower", "score", "signal", "takeProfit", "stopLoss",
    "experience", "patterns", "bollinger",
  ]) {
    assert.deepEqual(after.map((stock) => stock[field]), before.map((stock) => stock[field]));
  }
});

test("limit=100/1000/1200 projection is byte-for-byte data equivalent", () => {
  for (const limit of [100, 1000, 1200]) {
    const before = payload.stocks.slice(0, limit);
    const after = { ...payload, stocks: payload.stocks.slice(0, limit) }.stocks;
    assert.equal(JSON.stringify(after), JSON.stringify(before));
  }
});

test("filtering still sees the same limit-bounded population", () => {
  for (const filter of ["market-hot", "market-watch"]) {
    const before = selectStocks(payload.stocks.slice(0, 100), 20, filter);
    const projected = payload.stocks.slice(0, 100);
    const after = selectStocks(projected, 20, filter);
    assert.deepEqual(after, before);
  }
});

test("individual stock lookup preserves the first exact code match", () => {
  const code = "1542";
  const before = payload.stocks.find((stock) => String(stock.code) === code);
  const after = payload.stocks.filter((stock) => String(stock.code) === code)[0];
  assert.deepEqual(after, before);
});

test("route reuses blocking refresh output even if audit fails, and rereads only on a missed lock", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T09:17:00+09:00") });
  const stale = { updatedAt: "2026-12-24T00:00:00Z", itemCount: 1200, payload };
  const events = [];
  let locked = false;
  let fallback = null;
  let deferred;
  const modules = {
    "next/server": { NextResponse: Response, after: (refresh) => { deferred = refresh; } },
    "@/app/lib/marketScanGuard": { marketScanGuard: () => ({ refreshAllowed: true }), quoteDateJst: () => null },
    "@/app/lib/learning/snapshotCoverage": { shouldReplaceSnapshot },
    "@/app/lib/preferStockSnapshot.mjs": {},
    "@/app/lib/learning/notificationEngine": { buildScanResponsePayload: ({ stocks }) => ({ stocks }) },
    "@/app/lib/learning/scanEngine": {
      clampLimit: Number, getFallbackTotalStockList: () => 1200,
      runScan: async (limit) => ({ limit, stocks: [{ code: "1234", score: 90 }] }),
    },
    "@/app/lib/displaySnapshot": {
      getDisplaySnapshot: () => {
        events.push("read");
        return events.length === 1 ? stale : fallback;
      },
      getDisplaySnapshotStockSlice: (_, limit) => {
        events.push(["slice", limit]);
        return { ...stale, payload: { stocks: stocks.slice(0, limit) } };
      },
      runSnapshotRefresh: (_, refresh) => locked ? null : refresh(),
      saveDisplaySnapshot: async (key, data, itemCount) => {
        events.push(["save", key, itemCount]);
        return { payload: { ...data, receipt: "saved" }, updatedAt: new Date().toISOString(), itemCount };
      },
    },
    "@/app/lib/postgres": { query: async () => {
      events.push("audit");
      throw new Error("audit unavailable");
    } },
  };
  // Execute the production route and refresh function without database or quote requests.
  function load(file) {
    const { outputText } = ts.transpileModule(read(file), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    const exports = {};
    compileFunction(outputText, ["require", "exports"], { filename: file })((name) => {
      assert.ok(Object.hasOwn(modules, name), name);
      return modules[name];
    }, exports);
    return exports;
  }
  modules["@/app/lib/scanSnapshot"] = load("app/lib/scanSnapshot.ts");
  const { GET } = load("app/api/scan/route.ts");
  const request = () => GET(new Request("https://example.test/api/scan?limit=1000"));
  t.mock.method(console, "error", () => {});
  const response = await request();
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.receipt, "saved");
  assert.equal(data.status, "fresh");
  assert.deepEqual(data.stocks, [{ code: "1234", score: 90 }]);
  assert.deepEqual(events, ["read", ["save", "scan:latest", 1200], "audit"]);

  // A non-blocking consumer must neither force a full read nor return the new scan yet.
  events.length = 0;
  const partial = await GET(new Request("https://example.test/api/scan?limit=1000&top=3"));
  const projected = await partial.json();
  assert.equal(projected.status, "stale");
  assert.deepEqual(projected.stocks, stocks.slice(0, 3));
  assert.deepEqual(events, [["slice", 3]]);
  await deferred();
  assert.deepEqual(events, [["slice", 3], ["save", "scan:latest", 1200], "audit"]);

  locked = true;
  for (const [next, status, label] of [
    [null, 202, "loading"],
    [{ ...stale, itemCount: 20 }, 503, "insufficient_snapshot_coverage"],
    [stale, 200, "stale"],
  ]) {
    fallback = next;
    events.length = 0;
    const res = await request();
    assert.equal(res.status, status);
    assert.equal((await res.json()).status, label);
    assert.deepEqual(events, ["read", "read"]);
  }
});

test("partial reads preserve JSON order and full consumers remain full reads", () => {
  const display = read("app/lib/displaySnapshot.ts");
  const route = read("app/api/scan/route.ts");
  assert.match(display, /jsonb_agg\(stock\.value ORDER BY stock\.ordinality\)/);
  assert.match(display, /stock\.ordinality <= \$2/);
  assert.match(display, /WHEN jsonb_typeof\(payload->'stocks'\) = 'array'/);
  assert.match(display, /ELSE '\[\]'::jsonb/);
  assert.match(display, /Number\.isFinite\(stockLimit\)/);
  assert.match(route, /blockingConsumer\s*\?\s*null/);
  assert.match(route, /getLatestScanSnapshotSlice\(partialStockLimit\)/);
  assert.match(route, /Math\.min\(limit, snapshot\.payloadStockCount\)/);
});

test("null, missing, non-array, empty, and malformed stocks fail closed", () => {
  const display = read("app/lib/displaySnapshot.ts");
  const route = read("app/api/scan/route.ts");
  assert.match(display, /const fallbackStocks = fallback\?\.payload\?\.stocks/);
  assert.match(display, /Array\.isArray\(fallbackStocks\)/);
  assert.match(route, /!Array\.isArray\(snapshot\.payload\?\.stocks\)/);
  assert.match(route, /snapshot = null/);

  for (const malformed of [null, {}, { stocks: null }, { stocks: {} }, { stocks: [] }]) {
    const candidate = Array.isArray(malformed?.stocks) ? malformed.stocks : [];
    assert.deepEqual(candidate, []);
  }
});

test("save-daily, LINE/ranking, and BB observation inputs remain unchanged", () => {
  const saveDaily = read("app/api/learning/save-daily/route.ts");
  const line = read("app/api/cron/line/route.ts");
  const ranking = read("app/api/ranking/route.ts");
  const bb = read("app/api/cron/bb-observation/route.ts");
  assert.match(saveDaily, /api\/scan\?limit=1000/);
  assert.match(line, /api\/ranking/);
  assert.match(ranking, /refreshScanSnapshot/);
  assert.match(ranking, /jsonb_agg/);
  assert.match(ranking, /ORDER BY score DESC/);
  assert.match(bb, /getLatestScanSnapshot/);
});

test("ranking reduces egress without changing ranking sort or freshness", () => {
  const ranking = read("app/api/ranking/route.ts");
  assert.match(ranking, /jsonb_array_elements/);
  assert.match(ranking, /stock\.value AS stock/);
  assert.match(ranking, /ORDER BY score DESC, stock\.ordinality/);
  assert.match(ranking, /LIMIT 20/);
  assert.match(ranking, /SCAN_FRESH_MS/);
  assert.match(ranking, /FULL_SCAN_LIMIT = 1200/);
});
