import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import {
  alertBarLabel, intradayBarLabel, canRetryActivation, inOpeningWindow,
} from "../app/lib/intradayEvidence.ts";

const day = "2026-12-25";
const time = (hhmmss) => Date.parse(day + "T" + hhmmss + "+09:00");
const now = time("09:17:40");
const bar = {
  dataSource: "intraday", latestBarTimestamp: time("09:00:00") / 1000,
  code: "1001", name: "fixture", price: 100, score: 89,
};
const meta = { status: "fresh", marketClosed: false, updatedAt: new Date(now - 1000).toISOString() };

test("opening cohort uses exact boundaries and no evidence after 09:20:00 JST", () => {
  assert.equal(inOpeningWindow(day, time("09:14:59")), false);
  assert.equal(inOpeningWindow(day, time("09:15:00")), true);
  assert.equal(inOpeningWindow(day, time("09:20:00")), true);
  assert.equal(inOpeningWindow(day, time("09:20:00") + 1), false);
});

test("fresh scan cannot launder stale, missing, future or daily inputs", () => {
  assert.equal(alertBarLabel(bar, meta, now), "09:00");
  for (const value of [undefined, null, NaN, Infinity, "invalid", now, now / 1000,
    time("08:59:59") / 1000, time("09:00:00") / 1000 - 86400]) {
    assert.equal(alertBarLabel({ ...bar, latestBarTimestamp: value }, meta, now), null);
  }
  for (const dataSource of ["daily_fallback", null, undefined]) {
    assert.equal(alertBarLabel({ ...bar, dataSource }, meta, now), null);
  }
  for (const changes of [{ marketClosed: true }, { status: "stale" }, { updatedAt: "invalid" },
    { updatedAt: new Date(now + 1).toISOString() }]) {
    assert.equal(alertBarLabel(bar, { ...meta, ...changes }, now), null);
  }
  assert.equal(alertBarLabel(bar, meta, now + 60000), null);
  assert.equal(intradayBarLabel(bar, new Date(time("09:25:01")).toISOString(), time("09:25:01")), null);
  const lunch = { ...bar, latestBarTimestamp: time("12:25:00") / 1000 };
  assert.equal(intradayBarLabel(lunch, new Date(time("12:32:00")).toISOString(), time("12:32:00")), null);
});

test("activation expiry is enforced independently of price freshness", () => {
  assert.equal(canRetryActivation(new Date(now - 599999).toISOString(), now), true);
  for (const at of ["", "invalid", new Date(now + 1).toISOString(), new Date(now - 600000).toISOString()]) {
    assert.equal(canRetryActivation(at, now), false);
  }
});

test("opening monitor and prime checks move to 09:17 and 09:18 with no extra calls", () => {
  const config = JSON.parse(readFileSync("signalx-notification-runner/vercel.json", "utf8"));
  const runner = readFileSync("signalx-notification-runner/api/run.js", "utf8");
  const jobs = config.crons.filter(c => c.path.includes("favorite-ai-monitor"));
  assert.deepEqual(jobs.map(c => c.schedule).sort(), [
    "2,12,22,32,42,52 1-6 * * 1-5", "2,17,22,32,42,52 0 * * 1-5",
  ]);
  const primeJobs = config.crons.filter(c => c.path.includes("prime-signal"));
  assert.deepEqual(primeJobs.map(c => c.schedule).sort(), [
    "0,10,18,30,40,50 0 * * 1-5", "0,10,20,30,40,50 1-6 * * 1-5",
  ]);
  for (const job of primeJobs) {
    assert.ok(runner.includes('"' + job.path.split("=")[1] + '": "/api/cron/prime-signal"'));
  }
  for (const job of jobs) {
    assert.ok(runner.includes('"' + job.path.split("=")[1] + '": "/api/cron/favorite-ai-monitor"'));
  }
});

// Run actual handlers with all I/O replaced. No credentials or market data.
const io = {};
const stubs = {
  "next/server": "export const NextResponse = Response",
  "@/app/lib/postgres": "export default { query: (...args) => io.query(...args) }",
  "@/app/lib/cronAuth": "export const requireCronAuth = () => null",
  "@/app/lib/scanSnapshot": "export const getLatestScanSnapshot = async () => io.snapshot",
  "@/app/lib/line/userPush": `export const getLineUserIdByEmail = async () => 'fixture',
    pushLineToUser = async (_, msg) => { io.sent.push(msg); return {ok: true}; }`,
  "@/app/lib/push/userPush": `export const pushWebToUser = async (_, msg) => { io.sent.push(msg.body); return {ok:true}; },
    pushWebToAll = async msg => { io.sent.push(msg.body); return {ok:true}; }`,
  "@/app/lib/push/priceTargetWatcher": "export const checkUserPriceTargets = rows => {io.targets = rows.length}",
  "@/app/lib/research/fixedCohortJudgmentStore": "export const saveFixedStabilityObservation = () => ++io.shadows",
  "@/app/lib/research/broadCohortShadowStore": "export const saveBroadCohortShadow = () => ++io.shadows",
  "@/app/lib/favoriteAiMonitor": `
    export const FAVORITE_BUY_SCORE = 85, getActiveFavoriteAiMonitors = () => [io.monitor],
      claimFavoriteActivationNotification = async () => { io.claims++; return !io.cancelled; },
      markFavoriteActivationNotified = () => {}, releaseFavoriteActivationNotification = () => {},
      recordFavoriteAiOutcome = async (_, status) => { io.outcome = status; return {status}; },
      getPendingFavoriteResultNotifications = () => [], claimFavoriteResultNotification = () => {},
      markFavoriteResultNotified = () => {}, releaseFavoriteResultNotification = () => {},
      getAllFavorites = () => [{code:"1001"}], getFavoriteAiWatchState = () => "ARMED",
      setFavoriteAiWatchState = () => {}, startFavoriteAiMonitor = data => {io.started++;return {...io.monitor,...data};}`,
};
globalThis.__intradayTestIO = io;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (Object.hasOwn(stubs, name)) {
      const source = "const io=globalThis.__intradayTestIO; " + stubs[name];
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    }
    if (name.startsWith("@/app/")) {
      return { url: new URL("../" + name.slice(2) + ".ts", import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
const prev = process.env.FAVORITE_LINE_ALERTS_ENABLED;
process.env.FAVORITE_LINE_ALERTS_ENABLED = "true";
const { GET: check } = await import("../app/api/cron/favorite-ai-check/route.ts");
const { GET: monitor } = await import("../app/api/cron/favorite-ai-monitor/route.ts");
const { GET: prime } = await import("../app/api/cron/prime-signal/route.ts");
const { GET: capture } = await import("../app/api/cron/golden-zone/route.ts");
hooks.deregister();
delete globalThis.__intradayTestIO;
if (prev === undefined) delete process.env.FAVORITE_LINE_ALERTS_ENABLED;
else process.env.FAVORITE_LINE_ALERTS_ENABLED = prev;

function setup(t, at = now) {
  t.mock.timers.enable({ apis: ["Date"], now: at });
  t.mock.method(console, "info", () => {});
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...meta, stocks: io.stocks }));
  Object.assign(io, {
    stocks: [bar], sent: [], queries: [], started: 0, claims: 0, cancelled: false, outcome: null, shadows: 0,
    monitor: { code: "1001", name: "fixture", status: "ACTIVE", entryPrice: 100, takeProfit: 103, stopLoss: 98,
      triggeredAt: new Date(at - 120000).toISOString(), aiPower: 89 },
    query(sql, args) { io.queries.push([sql, args]); return { rows: [{ id: "fixture" }], rowCount: 30 }; },
  });
  return new Request("https://test.invalid/?slot=0915");
}

test("no stale monitor start, rearm, result or price-target signal", async t => {
  const req = setup(t);
  io.stocks = [{ ...bar, price: 104, score: 98, dataSource: "daily_fallback" }];
  await monitor(req); await check(req); await prime(req);
  assert.equal(io.started + io.claims + io.queries.length + io.sent.length + io.targets, 0);
  assert.equal(io.outcome, null);
});

test("profit and stop decisions precede activation resend", async t => {
  const req = setup(t);
  for (const [price, result] of [[103, "WIN"], [98, "LOSE"]]) {
    io.stocks = [{...bar, price}];
    await check(req);
    assert.equal(io.outcome, result);
  }
  assert.equal(io.claims, 0);
  assert.deepEqual(io.sent, []);
});

test("retry uses this quote, distinct copy, score, expiry, and ACTIVE claim", async t => {
  const req = setup(t);
  io.stocks = [{...bar, price: 102}];
  await check(req);
  assert.equal(io.sent.length, 1);
  assert.match(io.sent[0], /再送.*新規の合図ではありません/);
  assert.match(io.sent[0], /09:00.*102円/);
  assert.match(io.sent[0], /追いかけ買い注意/);
  io.cancelled = true;
  await check(req);
  io.cancelled = false;
  io.stocks = [{...bar, score: 50}];
  await check(req);
  io.monitor.triggeredAt = new Date(now - 600000).toISOString();
  io.stocks = [bar];
  await check(req);
  assert.equal(io.claims, 2);
  assert.equal(io.sent.length, 1);
});

test("verified monitor can start and both channels show delayed bar time", async t => {
  await monitor(setup(t));
  assert.equal(io.started, 1);
  assert.equal(io.sent.length, 2);
  for (const msg of io.sent) assert.match(msg, /09:00の足（遅延あり）/);
});

test("prime only rearms verified cooled codes and suppresses stale HOT", async t => {
  const req = setup(t);
  io.stocks = [bar, {...bar, code:"1002", score:96}, {...bar, code:"1003", dataSource:"daily_fallback", score:99}];
  await prime(req);
  assert.match(io.queries[0][0], /AND code = ANY/);
  assert.deepEqual(io.queries[0][1], [["1001"]]);
  assert.equal(io.sent.length, 1);
  assert.match(io.sent[0], /1002.*09:00/);
});

test("invalid top-30 is not replaced by rank 31; independent shadows survive", async t => {
  const req = setup(t, time("09:19:45"));
  const stocks = Array.from({length:800}, (_,i) => ({...bar,code:String(1001+i)}));
  io.snapshot = { itemCount: 1000, payload: { stocks }, updatedAt: meta.updatedAt };
  stocks[3].latestBarTimestamp = 0;
  const result = await (await capture(req)).json();
  assert.equal(result.skipped, "UNVERIFIED_OPENING_COHORT");
  assert.equal(io.queries.length, 0);
  assert.equal(io.shadows, 2);
  stocks[3].latestBarTimestamp = bar.latestBarTimestamp;
  assert.equal((await (await capture(req)).json()).added, 30);
  assert.equal(io.queries[0][1].length, 240);
  t.mock.timers.tick(15001);
  assert.equal((await (await capture(req)).json()).skipped, "OUTSIDE_OPENING_EVIDENCE_WINDOW");
  assert.equal(io.queries.length, 1);
});

test("mobile cards distinguish delayed intraday bars, history, missing data and fallback dates", async () => {
  const { quoteLabel, isPreviousSession } = await import("../app/lib/scanQuoteLabel.ts");
  const source = { ...meta, marketDateJst: day };
  assert.deepEqual(quoteLabel(bar, source), { text: "12/25 09:00 の足（遅延あり）", historical: false });
  const old = quoteLabel({ ...bar, latestBarTimestamp: bar.latestBarTimestamp - 86400 }, source);
  assert.equal(old.historical, true);
  assert.match(old.text, /12\/24/);
  assert.match(quoteLabel({ ...bar, dataSource: "daily_fallback" }, source).text, /日足/);
  assert.equal(quoteLabel(bar, {...source, status: "stale"}).historical, true);
  assert.equal(quoteLabel({}, source).historical, true);
  assert.equal(isPreviousSession("2026-12-28", day, day), true);
  assert.equal(isPreviousSession("2026-12-28", "2026-12-24", day), false);
  assert.equal(isPreviousSession("2026-12-28", "2026-12-24", "2026-12-24"), false);
});
