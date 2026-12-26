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
  "@/app/lib/cronRunLog": "export const saveCronRunLog = async log => { io.audit.push(log); if (io.logError) throw Error('unavailable'); }",
  "@/app/lib/cronAuth": "export const requireCronAuth = () => null",
  "@/app/lib/scanSnapshot": "export const getLatestScanSnapshot = async () => io.snapshot",
  "@/app/lib/line/userPush": `export const getLineUserIdByEmail = async email => {
      io.lookups.push(email);
      if (io.line === 'lookup-error') throw Error("private lookup failure");
      return io.line === 'unlinked' ? null : 'fixture';
    }, pushLineToUser = async (_, msg) => {
      io.lineAttempts++;
      if (io.line === 'send-error') throw Error("private provider failure");
      if (io.line === 'quota') return { ok:false, status:429 };
      io.sent.push(msg);
      return {ok:true};
    }`,
  "@/app/lib/push/userPush": `export const pushWebToUser = async (email, msg, category) => {
      io.pushes.push([email, category, msg.tag]);
      if (io.web === "error") throw Error("private configuration error");
      if (io.web === "disabled") return {ok:false, reason:"PREFERENCE_DISABLED"};
      io.sent.push(msg.body);
      return {ok:true};
    },
    pushWebToAll = async msg => { if(io.web==="error") throw Error("private push configuration"); io.sent.push(msg.body); return {ok:true}; }`,
  "@/app/lib/push/priceTargetWatcher": "export const checkUserPriceTargets = rows => {io.targets = rows.length}",
  "@/app/lib/research/fixedCohortJudgmentStore": "export const saveFixedStabilityObservation = () => ++io.shadows",
  "@/app/lib/research/broadCohortShadowStore": "export const saveBroadCohortShadow = () => ++io.shadows",
  "@/app/lib/favoriteAiMonitor": `
    export const FAVORITE_BUY_SCORE = 85, getActiveFavoriteAiMonitors = () => [io.monitor],
      claimFavoriteActivationNotification = async () => { io.claims++; return !io.cancelled; },
      markFavoriteActivationNotified = () => io.activationMarks++, releaseFavoriteActivationNotification = () => io.releases++,
      recordFavoriteAiOutcome = async (_, status) => { io.outcome = status; return {status}; },
      getPendingFavoriteResultNotifications = () => io.pending ? [io.pending] : [],
      claimFavoriteResultNotification = async () => {
        if (!io.pending || io.claimed) return false;
        io.claimed = true;
        return true;
      },
      markFavoriteResultNotified = () => { io.pending = null; io.resultMarks++; },
      releaseFavoriteResultNotification = () => { io.claimed = false; io.resultReleases++; },
      getAllFavorites = () => [{code:"1001", userEmail:io.monitor.userEmail}], getFavoriteAiWatchState = () => "ARMED",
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
process.env.FAVORITE_LINE_ALERTS_ENABLED = "false";
const { GET: checkWebOnly } = await import("../app/api/cron/favorite-ai-check/route.ts?line-off");
const { GET: monitorWebOnly } = await import("../app/api/cron/favorite-ai-monitor/route.ts?line-off");
hooks.deregister();
delete globalThis.__intradayTestIO;
if (prev === undefined) delete process.env.FAVORITE_LINE_ALERTS_ENABLED;
else process.env.FAVORITE_LINE_ALERTS_ENABLED = prev;

function setup(t, at = now) {
  t.mock.timers.enable({ apis: ["Date"], now: at });
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...meta, stocks: io.stocks }));
  Object.assign(io, {
    stocks: [bar], sent: [], audit: [], logError: false, queries: [], started: 0, claims: 0, cancelled: false, outcome: null, shadows: 0,
    line: "ok", web: "ok", lookups: [], lineAttempts: 0, pushes: [], activationMarks: 0, releases: 0,
    pending: null, claimed: false, resultMarks: 0, resultReleases: 0,
    monitor: { id: "m1", userEmail: "fixture@example.invalid", code: "1001", name: "fixture", status: "ACTIVE", entryPrice: 100, takeProfit: 103, stopLoss: 98,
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

function pendingResult(status = "WIN") {
  io.pending = { ...io.monitor, id: "r1", status, resultPrice: status === "WIN" ? 104 : 97,
    completedAt: new Date(now - 60_000).toISOString() };
}

for (const failure of ["lookup-error", "send-error", "quota", "unlinked"]) {
  test("LINE " + failure + " leaves scoped Web Push and pending result receipts independent", async t => {
    const req = setup(t);
    io.line = failure;
    pendingResult();
    const start = await (await monitor(req)).json();
    const response = await (await check(req)).json();
    assert.equal(start.started[0].lineSent, false);
    assert.equal(start.started[0].webPush.ok, true);
    assert.equal(response.notifications[0].state, "NOTIFIED");
    assert.equal(response.notifications[0].lineSent, false);
    assert.equal(response.notifications[0].webPush.ok, true);
    assert.doesNotMatch(JSON.stringify([start, response]), /private/);
    assert.equal(io.targets, 1);
    assert.equal(io.activationMarks, 0);
    assert.equal(io.releases, ["quota", "send-error"].includes(failure) ? 2 : 0);
    assert.equal(io.resultMarks, 1);
    assert.equal(io.resultReleases, 0);
    await check(req);
    assert.deepEqual(io.pushes, [
      [io.monitor.userEmail, "buy", "signalx-buy-m1"],
      [io.monitor.userEmail, "take_profit", "signalx-result-r1"],
    ]);
  });
}

test("disabled LINE does no binding lookups and preserves the prime and preference guards", async t => {
  const req = setup(t);
  pendingResult("LOSE");
  await monitorWebOnly(req);
  await checkWebOnly(req);
  io.stocks = [{ ...bar, score: 95 }];
  const result = await (await monitorWebOnly(req)).json();
  assert.equal(result.started[0].webPush.reason, "PRIME_SIGNAL_PRIORITY");
  assert.deepEqual(io.lookups, []);
  assert.equal(io.lineAttempts + io.claims, 0);
  assert.deepEqual(io.pushes, [
    [io.monitor.userEmail, "buy", "signalx-buy-m1"],
    [io.monitor.userEmail, "stop_loss", "signalx-result-r1"],
  ]);
  io.stocks = [bar];
  io.web = "disabled";
  const start = await (await monitorWebOnly(req)).json();
  assert.equal(start.started[0].webPush.reason, "PREFERENCE_DISABLED");
  assert.equal(io.sent.length, 2);
});

test("a Web Push exception still allows LINE to confirm a unique result", async t => {
  const req = setup(t);
  io.web = "error";
  pendingResult("LOSE");
  const start = await (await monitor(req)).json();
  assert.equal(start.started[0].lineSent, true);
  assert.equal(start.started[0].webPush.ok, false);
  assert.equal(io.activationMarks, 1);
  io.monitor.activationNotifiedAt = new Date(now - 500).toISOString();
  const response = await (await check(req)).json();
  assert.equal(response.notifications[0].lineSent, true);
  assert.equal(response.notifications[0].state, "NOTIFIED");
  await check(req);
  assert.equal(io.resultMarks, 1);
  assert.equal(io.resultReleases, 0);
  assert.equal(io.lineAttempts, 2);
});

test("both transports fail, then only one concurrent worker can retry the result", async t => {
  const req = setup(t);
  pendingResult();
  io.monitor.activationNotifiedAt = new Date(now - 500).toISOString();
  io.line = "send-error";
  io.web = "error";
  const response = await (await check(req)).json();
  assert.equal(response.notifications[0].state, "NOTIFICATION_RETRY");
  assert.equal(io.resultMarks, 0);
  assert.equal(io.resultReleases, 1);
  io.web = "ok";
  await Promise.all([check(req), check(req)]);
  assert.equal(io.resultMarks, 1);
  assert.equal(io.resultReleases, 1);
  assert.equal(io.pushes.length, 2);
  assert.equal(io.sent.length, 1);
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

test("delivery summaries isolate acceptance counts from addresses and quote bodies", async t => {
  const req = setup(t);
  pendingResult();
  await monitor(req);
  await check(req);
  io.stocks = [{...bar, score: 96}];
  await prime(req);
  assert.deepEqual(io.audit.map(row => [row.route,row.details.pushAccepted,row.details.lineAccepted]), [
    ["/api/cron/favorite-ai-monitor",1,1], ["/api/cron/favorite-ai-check",1,1], ["/api/cron/prime-signal",1,0],
  ]);
  assert.doesNotMatch(JSON.stringify(io.audit), /fixture|1001|example.invalid|遅延あり/);
});

test("unavailable provider releases prime claim and audit error cannot prevent delivery", async t => {
  const req = setup(t);
  io.web = "error";
  io.stocks = [{...bar, score: 96}];
  const response = await (await prime(req)).json();
  assert.equal(response.notifications[0].state, "RETRY");
  assert.equal(io.audit[0].details.pushFailed,1);
  io.web = "ok";
  io.logError = true;
  assert.equal((await (await prime(req)).json()).notifications[0].state, "NOTIFIED");
});

test("another worker's in-progress claim is never counted as a delivery", async t => {
  const req = setup(t);
  pendingResult();
  io.claimed = true;
  const response = await (await checkWebOnly(req)).json();
  assert.equal(response.notifications[0].state, "NOTIFICATION_IN_PROGRESS");
  assert.equal(io.audit[0].details.candidates, 1);
  assert.equal(io.audit[0].details.checked, 0);
  assert.equal(io.audit[0].details.pushFailed, 0);
  assert.equal(io.audit[0].details.lineAccepted, 0);
});
