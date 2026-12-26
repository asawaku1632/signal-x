import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import {
  evaluateEntry0920Observation, selectEntry0920DayBars,
} from "../app/lib/research/entry0920Observation.mjs";
import { evaluateEntryTimes } from "../app/lib/research/entryTimeShadow.mjs";
import { evaluateExitTimeStudy } from "../app/lib/research/exitTimingStudy.mjs";
import { captureHoldingEntryAnchors } from "../app/lib/research/nightTimingHolding.mjs";

const tradeDate = "2026-12-25", priorDate = "2026-12-24";
const at = (hhmm, day = tradeDate) => Date.parse(day + "T" + hhmm + ":00+09:00") / 1000;
// Synthetic rules exercise both boundaries independently of deployed settings.
const policy = Object.freeze({ budgetYen: 420_000, targetProfitYen: 6_000, lossThresholdYen: 9_000 });
const candidate = { code: "1234", rank: 1, score: 91, referencePrice: 2000, name: "A" };
const freeze = (stock = candidate) => ({
  trade_date: tradeDate, prior_date: priorDate, policy_version: "FROZEN_NIGHT_0905_CHECK_V1",
  frozen_at: priorDate + "T18:15:00+09:00", cohort: [{ ...stock }],
});
const flat = (time, price) => ({ time, open: price, high: price, low: price, close: price });

function session(price = 2000, close = price) {
  const bars = [];
  for (const [start, end] of [["09:20", "11:25"], ["12:30", "15:25"]]) {
    for (let t = at(start); t <= at(end); t += 300) bars.push(flat(t, price));
  }
  bars.push(flat(at("15:30"), close));
  return bars;
}
function edit(bars, hhmm, patch) {
  Object.assign(bars.find(b => b.time === at(hhmm)), patch);
  return bars;
}
function observe(bars, changes = {}) {
  return evaluateEntry0920Observation({ tradeDate, priorDate, candidate, frozenRun: freeze(), bars, policy, ...changes });
}
function unknown(result, label) {
  assert.equal(result.status, "UNKNOWN", label);
  assert.ok(result.reason, label);
  assert.equal(result.pnl100, null, label);
  assert.equal(result.exitPrice, null, label);
}
function exited(result, time, reason, price, pnl) {
  assert.equal(result.status, "OBSERVED", result.reason);
  assert.equal(result.notificationVerified, false);
  assert.equal(result.fillVerified, false);
  assert.equal(result.entryTime, "09:20");
  assert.equal(result.shares, 100);
  assert.equal(result.exitTime, time);
  assert.equal(result.exitReason, reason);
  assert.equal(result.exitPrice, price);
  assert.equal(result.pnl100, pnl);
}

test("use the 09:20 JST open and 15:30 closing price, ignoring pre-entry fluctuations and lunch", () => {
  const today = edit(session(2000, 2012.5), "09:20", { high: 2059, low: 1911, close: 2030 });
  const candles = [
    flat(at("09:20", priorDate), 2300),
    { ...flat(at("09:15"), 2100), low: 1800 },
    ...today,
  ];
  const before = structuredClone(candles);
  const row = observe(selectEntry0920DayBars(tradeDate, candles));
  assert.equal(row.entryPrice, 2000);
  exited(row, "15:30", "CLOSE", 2012.5, 1250);
  assert.deepEqual(candles, before);
  exited(observe(session()), "15:30", "CLOSE", 2000, 0);
});

test("both reference and entry must fit the configured budget for 100 shares", () => {
  const limit = { ...candidate, referencePrice: 4200 };
  const above = { ...candidate, referencePrice: 4200.1 };
  const justAbove = { ...candidate, referencePrice: 4200.001 };
  exited(observe(session(4200), { candidate: limit, frozenRun: freeze(limit) }), "15:30", "CLOSE", 4200, 0);
  for (const row of [
    observe(session(4200.1)),
    observe(session(4200.001)),
    observe(session(), { candidate: justAbove, frozenRun: freeze(justAbove) }),
    observe(session(), { candidate: above, frozenRun: freeze(above) }),
  ]) {
    assert.equal(row.status, "OVER_BUDGET");
    assert.equal(row.pnl100, null);
    assert.deepEqual(row.checkpoints.map(p => p.status), Array(3).fill("OVER_BUDGET"));
    assert.ok(row.checkpoints.every(p => p.pnl100 === null && p.exitPrice === null));
  }
});

test("a missing or malformed policy cannot silently select defaults", () => {
  const invalid = [
    null, undefined, {}, [], JSON.stringify(policy), false,
    { ...policy, shares: 200 }, { ...policy, source: "untrusted" },
    { ...policy, targetProfitYen: policy.budgetYen + 1 },
    { ...policy, lossThresholdYen: policy.budgetYen + 1 },
    { ...policy, budgetYen: 2 ** 31 },
  ];
  for (const key of Object.keys(policy)) {
    for (const value of [undefined, null, 0, -1, 21.1, Number.NaN, Infinity, true, "6000", [1]]) {
      invalid.push({ ...policy, [key]: value });
    }
  }
  const bars = edit(session(), "09:20", { high: 2200 });
  for (const rules of invalid) {
    const result = observe(bars, { policy: rules });
    unknown(result);
    assert.equal(result.reason, "INVALID_POLICY");
    assert.equal(result.shares, 100);
    assert.ok(!Object.keys(policy).some(key => Object.hasOwn(result, key)));
    assert.equal(result.checkpoints.length, 3);
    for (const checkpoint of result.checkpoints) unknown(checkpoint);
  }
});

test("independent configurations change target, stop, and budget without mutating the next run", () => {
  const move = edit(session(), "09:30", { high: 2040, low: 1940 });
  exited(observe(move, { policy: { ...policy, targetProfitYen: 3600 } }),
    "09:30", "TAKE_PROFIT", 2036, 3600);
  exited(observe(move, { policy: { ...policy, lossThresholdYen: 5600 } }),
    "09:30", "STOP_LOSS", 1944, -5600);
  assert.equal(observe(move, { policy: { ...policy, budgetYen: 176000 } }).status, "OVER_BUDGET");
  exited(observe(move), "15:30", "CLOSE", 2000, 0);
});

test("inclusive price thresholds start on the entry bar and the earliest exit wins", () => {
  const target = edit(session(), "09:20", { high: 2060 });
  edit(target, "09:25", { low: 1880 });
  exited(observe(target), "09:20", "TAKE_PROFIT", 2060, 6000);
  const stop = edit(session(), "11:25", { low: 1910 });
  edit(stop, "12:30", { high: 2080 });
  exited(observe(stop), "11:25", "STOP_LOSS", 1910, -9000);
  exited(observe(edit(session(), "15:25", { low: 1810 })), "15:25", "STOP_LOSS", 1910, -9000);
});

test("decimal tick boundaries do not lose a stop to floating point subtraction", () => {
  const stock = { ...candidate, referencePrice: 512.3 };
  const run = low => observe(edit(session(512.3), "09:40", { low }), {
    candidate: stock, frozenRun: freeze(stock),
  });
  exited(run(422.3), "09:40", "STOP_LOSS", 422.3, -9000);
  exited(run(422.4), "15:30", "CLOSE", 512.3, 0);
  const feed = edit(session(Math.fround(512.3)), "09:40", { low: Math.fround(422.3) });
  exited(observe(feed), "09:40", "STOP_LOSS", 422.3, -9000);
});

test("unresolved intrabar ordering is missing evidence, even when the close is profitable", () => {
  for (const hhmm of ["09:20", "12:30", "15:25"]) {
    const row = observe(edit(session(2000, 2035), hhmm, { high: 2060, low: 1910 }));
    unknown(row, hhmm);
    assert.equal(row.reason, "AMBIGUOUS_BAR");
  }
});

test("afternoon and closing gaps retain adverse slippage but cap upside at the target", () => {
  for (const hhmm of ["12:30", "15:30"]) {
    const gap = price => observe(edit(session(), hhmm, flat(at(hhmm), price)));
    exited(gap(1865), hhmm, "STOP_LOSS", 1865, -13500);
    exited(gap(2100), hhmm, "TAKE_PROFIT", 2060, 6000);
  }
});

test("no new, reordered or changed candidates after the previous evening's freeze", () => {
  for (const difference of [
    { trade_date: priorDate }, { prior_date: tradeDate }, { policy_version: "OTHER" },
    { frozen_at: null }, { frozen_at: tradeDate + "T09:19:59+09:00" },
    { cohort: [] }, { cohort: [candidate, candidate] },
    ...[{ code: "9999" }, { rank: 2 }, { score: 91.01 }, { referencePrice: 1999.5 }]
      .map(change => ({ cohort: [{ ...candidate, ...change }] })),
  ]) {
    unknown(observe(session(), { frozenRun: { ...freeze(), ...difference } }), JSON.stringify(difference));
  }
  unknown(observe(session(), { frozenRun: null }));
});

test("only timezone-qualified saves within the actual evening freeze window are eligible", () => {
  const run = timestamp => observe(session(), { frozenRun: { ...freeze(), frozen_at: priorDate + "T" + timestamp } });
  for (const timestamp of ["18:10:00+09:00", "09:59:59.999Z"]) {
    exited(run(timestamp), "15:30", "CLOSE", 2000, 0);
  }
  for (const timestamp of ["18:09:59.999+09:00", "10:00:00Z", "18:15:00"]) {
    unknown(run(timestamp), timestamp);
  }
});

test("the freeze and the outcome must refer to consecutive JPX sessions, including holiday breaks", () => {
  function forDays(from, to) {
    const shift = at("09:20", to) - at("09:20");
    const bars = session().map(b => ({ ...b, time: b.time + shift }));
    const frozenRun = { ...freeze(), trade_date: to, prior_date: from, frozen_at: from + "T18:15:00+09:00" };
    return observe(bars, { priorDate: from, tradeDate: to, frozenRun });
  }
  exited(forDays("2026-12-30", "2027-01-04"), "15:30", "CLOSE", 2000, 0);
  unknown(forDays("2026-12-23", tradeDate));
  unknown(forDays("2026-12-31", "2027-01-04"));
  unknown(forDays(tradeDate, "2026-12-26"));
});

test("each five-minute bar through the exit must occur exactly once on the target date", () => {
  const bars = session();
  for (const [index, bar] of bars.entries()) {
    const label = String(bar.time);
    unknown(observe(bars.toSpliced(index, 1)), "missing " + label);
    unknown(observe(bars.toSpliced(index, 0, bar)), "duplicate " + label);
    unknown(observe(bars.toSpliced(index, 1, { ...bar, time: bar.time - 86400 })), "other day " + label);
  }
  const withPriorDay = [...bars.map(bar => ({ ...bar, time: bar.time - 86400 })), ...bars.slice(1)];
  unknown(observe(selectEntry0920DayBars(tradeDate, withPriorDay)), "no substitution from yesterday");
  unknown(observe(selectEntry0920DayBars(tradeDate, [bars[0], ...bars])), "no silent deduplication");
});

test("do not discard a known exit for missing later data, or infer one across an earlier hole", () => {
  const bars = edit(session().slice(0, 3), "09:30", { high: 2060 });
  exited(observe(bars), "09:30", "TAKE_PROFIT", 2060, 6000);
  unknown(observe(bars.toSpliced(1, 1)));
  unknown(observe(bars.toSpliced(2, 0, bars[2])));
});

function morningMoves() {
  const bars = session(2000, 2001);
  edit(bars, "09:25", { high: 2015, close: 2012.5 });
  edit(bars, "09:55", { low: 1920, close: 1930 });
  edit(bars, "11:25", { high: 2048, close: 2045 });
  return bars;
}

test("three independent checkpoints use the completed candle before each cutoff, never the next open", () => {
  const row = observe(morningMoves());
  exited(row, "15:30", "CLOSE", 2001, 100);
  assert.deepEqual(row.checkpoints.map(p => [
    p.time, p.status, p.exitTime, p.exitReason, p.exitPrice, p.pnl100,
  ]), [
    ["09:30", "OBSERVED", "09:30", "CHECKPOINT_CLOSE", 2012.5, 1250],
    ["10:00", "OBSERVED", "10:00", "CHECKPOINT_CLOSE", 1930, -7000],
    ["11:30", "OBSERVED", "11:30", "CHECKPOINT_CLOSE", 2045, 4500],
  ]);
});

test("a target or stop fixes only later checkpoints, even when no further quotes arrive", () => {
  const baseline = observe(morningMoves()).checkpoints;
  for (const [time, completed, patch, reason, price, pnl] of [
    ["09:25", 0, { high: 2060 }, "TAKE_PROFIT", 2060, 6000],
    ["09:30", 1, flat(at("09:30"), 1890), "STOP_LOSS", 1890, -11000],
    ["09:55", 1, { low: 1910 }, "STOP_LOSS", 1910, -9000],
    ["10:00", 2, { high: 2060 }, "TAKE_PROFIT", 2060, 6000],
    ["11:25", 2, { high: 2060 }, "TAKE_PROFIT", 2060, 6000],
    ["12:30", 3, { low: 1870 }, "STOP_LOSS", 1910, -9000],
  ]) {
    const row = observe(edit(morningMoves(), time, patch).filter(b => b.time <= at(time)));
    exited(row, time, reason, price, pnl);
    assert.deepEqual(row.checkpoints.map(p => p.time), ["09:30", "10:00", "11:30"]);
    assert.deepEqual(row.checkpoints.slice(0, completed), baseline.slice(0, completed));
    for (const p of row.checkpoints.slice(completed)) {
      assert.deepEqual([p.status, p.exitTime, p.exitReason, p.exitPrice, p.pnl100],
        ["OBSERVED", time, reason, price, pnl]);
    }
  }
});

test("missing, invalid or ambiguous evidence preserves only checkpoints completed before the problem", () => {
  const baseline = observe(morningMoves()).checkpoints;
  for (const [time, completed] of [
    ["09:20", 0], ["09:25", 0], ["09:30", 1], ["09:55", 1],
    ["10:00", 2], ["11:25", 2], ["12:30", 3], ["15:25", 3],
  ]) {
    for (const bars of [
      morningMoves().filter(b => b.time !== at(time)),
      edit(morningMoves(), time, { close: null }),
      edit(morningMoves(), time, { high: 2060, low: 1910 }),
    ]) {
      const row = observe(bars);
      unknown(row, time);
      assert.deepEqual(row.checkpoints.map(p => p.time), ["09:30", "10:00", "11:30"]);
      assert.deepEqual(row.checkpoints.slice(0, completed), baseline.slice(0, completed), time);
      for (const point of row.checkpoints.slice(completed)) unknown(point, time);
    }
  }
  const noAuction = observe(morningMoves().slice(0, -1));
  unknown(noAuction);
  assert.deepEqual(noAuction.checkpoints, baseline);
});

test("a later duplicate, reversed pair or invalid timestamp cannot rewrite a completed observation", () => {
  const bars = morningMoves();
  const baseline = observe(bars).checkpoints;
  for (const [time, completed] of [["09:30", 1], ["10:00", 2], ["13:15", 3]]) {
    const i = bars.findIndex(b => b.time === at(time));
    for (const changed of [
      bars.toSpliced(i, 0, bars[i]),
      bars.toSpliced(i, 2, bars[i + 1], bars[i]),
      bars.toSpliced(i, 1, { ...bars[i], time: NaN }),
    ]) {
      const row = observe(changed);
      unknown(row, time);
      assert.deepEqual(row.checkpoints.slice(0, completed), baseline.slice(0, completed), time);
      for (const point of row.checkpoints.slice(completed)) unknown(point, time);
    }
  }
});

test("an implausible quote is never a fill, even if the high would cross the target", () => {
  const baseline = observe(morningMoves()).checkpoints;
  for (const [time, complete] of [["09:20", 0], ["09:35", 1], ["10:45", 2], ["15:30", 3]]) {
    for (const price of [1e8, 1e8 + 1]) {
      const result = observe(edit(morningMoves(), time, flat(at(time), price)));
      unknown(result, time);
      assert.deepEqual(result.checkpoints.slice(0, complete), baseline.slice(0, complete));
      for (const point of result.checkpoints.slice(complete)) unknown(point, time);
    }
  }
  unknown(observe(edit(session(), "09:40", { high: 1e8 })));
  const settled = edit(session(), "09:20", { high: 2060 });
  exited(observe(edit(settled, "10:15", { high: 1e8 })), "09:20", "TAKE_PROFIT", 2060, 6000);
});

test("invalid or off-grid times cannot masquerade as 09:20 JST", () => {
  for (const time of [at("09:20") + 1, at("09:20") + 0.1, at("09:20") * 1000,
    at("09:21"), at("12:25"), null, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    unknown(observe(edit(session(), "09:20", { time })), String(time));
  }
  const swapped = session();
  [swapped[3], swapped[4]] = [swapped[4], swapped[3]];
  unknown(observe(swapped));
});

test("reject non-numeric and internally inconsistent OHLC values without throwing or inventing P&L", () => {
  for (const key of ["open", "high", "low", "close"]) {
    for (const value of [null, undefined, NaN, Infinity, 0, -10, "2000", true]) {
      unknown(observe(edit(session(), "09:20", { [key]: value })), key + " " + String(value));
    }
  }
  for (const patch of [{ low: 2001 }, { high: 1999 }, { open: 2001 }, { close: 1999 }]) {
    unknown(observe(edit(session(), "13:00", patch)), JSON.stringify(patch));
  }
  unknown(observe(edit(session(), "15:30", { close: null })));
  for (const bars of [null, [], [null], {}]) unknown(observe(bars));
});

// Use the actual scheduler, calendar, Yahoo parser and legacy calculations.
// The only data sources in this process are the in-memory SQL and HTTP fixtures.
const poolModule = "data:text/javascript,export default {query(){throw Error('unexpected query')}}";
const pool = (await import(poolModule)).default;
const aliases = {
  "server-only": "data:text/javascript,export {}",
  "@/app/lib/postgres": poolModule,
  "@/app/lib/technicalObservation/tseMarketCalendar":
    new URL("../app/lib/technicalObservation/tseMarketCalendar.ts", import.meta.url).href,
};
async function loadRunner() {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (Object.hasOwn(aliases, name)) return { url: aliases[name], shortCircuit: true };
      return next(name, context);
    },
  });
  try {
    return await import("../app/lib/research/entryTimeShadowRunner.ts");
  } finally {
    hooks.deregister();
  }
}
const { runEntryTimeShadowDaily } = await loadRunner();

function offlineArchive(t, { freezeUnavailable = false, alreadyClaimed = false, rules = policy } = {}) {
  const bars = [
    ...session(3500).map(b => ({ ...b, time: b.time - 86400 })),
    ...["09:00", "09:05", "09:10", "09:15"].map(time => flat(at(time), 2010)),
    ...session(2000, 2015),
  ];
  const io = { bars, urls: [], writes: [], saved: [], freezeLookups: [], unexpected: [] };
  t.mock.method(globalThis, "fetch", async url => {
    io.urls.push(String(url));
    const quote = Object.fromEntries(["open", "high", "low", "close"].map(k => [k, bars.map(b => b[k])]));
    return Response.json({ chart: { result: [
      { timestamp: bars.map(b => b.time), indicators: { quote: [quote] } },
    ] } });
  });
  t.mock.method(pool, "query", async (query, params) => {
    const sql = query.text ?? query;
    const values = query.values ?? params;
    if (sql.includes("FROM public.daily_stock_results")) {
      return { rows: [{ ...candidate, price: candidate.referencePrice }] };
    }
    if (sql.includes("FROM public.momentum_memory_observations")) return { rows: [{ code: candidate.code }] };
    if (sql.includes("FROM public.morning_final_check_runs")) {
      assert.match(sql, /created_at < .*trade_date .*09:00.*Asia\/Tokyo/);
      assert.match(sql, /configured_at < .*\$1::date .*09:00.*Asia\/Tokyo/);
      assert.match(sql, /FROM signalx_research_private\.entry_observation_policy /);
      for (const key of Object.keys(policy)) assert.ok(sql.includes("'" + key + "'"));
      io.freezeLookups.push(values);
      if (freezeUnavailable) throw Error("fixture freeze unavailable");
      return { rows: [{ ...freeze(), policy: rules }] };
    }
    if (sql.includes("INSERT INTO public.entry_time_shadow_runs")) {
      io.writes.push("claim");
      return { rows: alreadyClaimed ? [] : [{ trade_date: tradeDate }] };
    }
    if (sql.includes("UPDATE public.entry_time_shadow_runs SET results")) {
      io.writes.push("save");
      io.saved = JSON.parse(values[1]);
      return { rows: [] };
    }
    io.unexpected.push(sql);
    throw Error("unexpected query");
  });
  return io;
}

for (const freezeUnavailable of [false, true]) {
  test("16:45 archives unchanged original, holding, exit and momentum results with one shared fetch" +
    (freezeUnavailable ? " when the optional freeze lookup fails" : ""), async t => {
    const io = offlineArchive(t, { freezeUnavailable });
    if (freezeUnavailable) t.mock.method(console, "warn", () => {});
    const result = await runEntryTimeShadowDaily(new Date(at("16:45") * 1000));
    assert.equal(result.status, "COMPLETE");
    assert.equal(result.sampled, 1);
    assert.equal(io.urls.length, 1);
    assert.match(io.urls[0], /1234\.T\?range=5d&interval=5m/);
    assert.deepEqual(io.unexpected, []);
    assert.deepEqual(io.writes, ["claim", "save"]);
    assert.deepEqual(io.freezeLookups, [[tradeDate, priorDate, freeze().policy_version]]);
    assert.equal(io.saved.length, 1);
    const { entry0920Observation, momentum915, ...rest } = io.saved[0];
    assert.deepEqual(rest, {
      ...evaluateEntryTimes(tradeDate, candidate, io.bars),
      holdingAnchors: captureHoldingEntryAnchors(tradeDate, candidate.code, io.bars),
      exitTimeStudy: evaluateExitTimeStudy(tradeDate, candidate, io.bars),
    });
    assert.deepEqual(momentum915.anchors, [{ code: candidate.code, price: 2010, reason: null }]);
    if (freezeUnavailable) {
      unknown(entry0920Observation);
      for (const point of entry0920Observation.checkpoints) unknown(point);
    } else {
      exited(entry0920Observation, "15:30", "CLOSE", 2015, 1500);
      assert.deepEqual(entry0920Observation.checkpoints.map(p => [p.time, p.pnl100]),
        [["09:30", 0], ["10:00", 0], ["11:30", 0]]);
    }
  });
}

test("absent configuration leaves the earlier archive intact and the new study unknown", async t => {
  const io = offlineArchive(t, { rules: null });
  const result = await runEntryTimeShadowDaily(new Date(at("16:45") * 1000));
  assert.equal(result.status, "COMPLETE");
  assert.equal(io.urls.length, 1);
  assert.deepEqual(io.writes, ["claim", "save"]);
  const row = io.saved[0];
  assert.equal(row.complete, true);
  assert.equal(row.closePrice, 2015);
  unknown(row.entry0920Observation);
  assert.equal(row.entry0920Observation.reason, "INVALID_POLICY");
});

test("the scheduler forwards the private settings only to the observation", async t => {
  const rules = { ...policy, targetProfitYen: 1200 };
  const io = offlineArchive(t, { rules });
  const result = await runEntryTimeShadowDaily(new Date(at("16:45") * 1000));
  assert.equal(result.status, "COMPLETE");
  exited(io.saved[0].entry0920Observation, "15:30", "TAKE_PROFIT", 2012, 1200);
  assert.equal(io.saved[0].closePrice, 2015);
  for (const key of Object.keys(rules)) {
    assert.equal(JSON.stringify(result).includes(key), false);
  }
});

test("non-numeric quote values must not become a plausible stop or entry through Number coercion", async t => {
  const io = offlineArchive(t);
  for (const patch of [{ low: true }, { open: [2000] }, { high: "2060" }]) {
    edit(io.bars, "09:20", { ...flat(at("09:20"), 2000), ...patch });
    const result = await runEntryTimeShadowDaily(new Date(at("16:45") * 1000));
    assert.equal(result.status, "COMPLETE");
    unknown(io.saved[0].entry0920Observation, JSON.stringify(patch));
  }
});

test("skip an already claimed session without another quote request or archive write", async t => {
  const io = offlineArchive(t, { alreadyClaimed: true });
  const result = await runEntryTimeShadowDaily(new Date(at("16:45") * 1000));
  assert.equal(result.reason, "ALREADY_CLAIMED");
  assert.deepEqual(io.writes, ["claim"]);
  assert.deepEqual(io.freezeLookups, []);
  assert.deepEqual(io.unexpected, []);
  assert.deepEqual(io.urls, []);
});
