import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Use the real routes, access guard, scheduler and bearer check. The judgment
// engine's SQL and date matching are exercised in patternJudgeEvidence.test.mjs.
const state = {};
const mocks = {
  "next/server": "export const NextResponse = Response;",
  "@/app/lib/postgres": "export default {};",
  "@/app/lib/learningOwner": "export const getLearningOwnerSession = async () => ({ isOwner: state.owner });",
  "@/app/lib/learning/patternJudgeEngine": `
    export const PATTERN_JUDGE_BATCH_SIZE = 200;
    export const runScheduledPatternJudge = () => { throw new Error("No cron transaction on manual routes"); };
    export const runPatternJudge = async ({ mode, limit }) => {
      state.calls.push({ mode, limit });
      if (state.fail) throw new Error("private failure details");
      return {
        mode, limit: Math.min(200, limit), processedCount: 4, updatedCount: 0,
        winCount: 1, loseCount: 1, holdCount: 2, unknownCount: 0, errorCount: 0,
        decisions: [102, 98, 103, 101.999].map((judgedPrice, i) => ({
          code: i < 2 ? "A" : "B", entryPrice: 100, judgedPrice, judgeStatus: "JUDGED",
        })),
      };
    }; `,
  "@/app/lib/learning/weightRuleTrainer":
    "export const trainPatternWeightRules = async () => { state.trained++; return { upsertedCount: 0 }; };",
};
globalThis.__manualPatternFixture = state;
const hooks = registerHooks({
  resolve(id, context, next) {
    if (Object.hasOwn(mocks, id)) {
      const source = "const state = globalThis.__manualPatternFixture; " + mocks[id];
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    }
    if (id.startsWith("@/app/")) {
      return { url: new URL("../" + id.slice(2) + ".ts", import.meta.url).href, shortCircuit: true };
    }
    return next(id, context);
  },
});
const { GET: compare } = await import("../app/api/pattern-learning/check/route.ts");
const { GET: judge } = await import("../app/api/learning/pattern-judge/route.ts");
const { GET: auto } = await import("../app/api/learning/auto-run/route.ts");
const { GET: daily } = await import("../app/api/learning/run-daily-learning/route.ts");
hooks.deregister();
delete globalThis.__manualPatternFixture;

const bearer = { authorization: "Bearer fixture-secret" };
const api = (query = "", headers = {}, method = "GET") =>
  new Request("https://test.invalid/?" + query, { method, headers });
test.beforeEach(t => {
  const previous = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "fixture-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previous;
  });
  Object.assign(state, { calls: [], owner: false, trained: 0, fail: false });
});

test("manual learning denies anonymous requests, URL credentials and user agents before reading data", async () => {
  for (const get of [compare, judge, auto, daily]) {
    assert.equal((await get(api())).status, 401);
    const response = await get(api("mode=execute&secret=fixture-secret", {
      "user-agent": "vercel-cron", authorization: "Bearer wrong",
    }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  delete process.env.CRON_SECRET;
  assert.equal((await judge(api("mode=execute", bearer))).status, 401);
  assert.equal(state.calls.length + state.trained, 0);
});

test("the owner may preview but cookies or HEAD alone cannot execute a manual batch", async () => {
  state.owner = true;
  for (const get of [judge, auto, daily]) {
    const response = await get(api());
    assert.equal(response.status, 200);
    assert.equal((await response.json()).mode, "preview");
    assert.equal((await get(api("mode=execute"))).status, 401);
    assert.equal((await get(api("mode=execute", bearer, "HEAD"))).status, 405);
  }
  assert.deepEqual(state.calls.map(c => c.mode), ["preview", "preview", "preview"]);
  assert.equal(state.trained, 0);
});

test("authenticated manual execution still reaches the correct runner with the requested small limit", async () => {
  for (const get of [judge, auto, daily]) {
    const response = await get(api("mode=execute&limit=5", bearer));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).mode, "execute");
  }
  assert.deepEqual(state.calls, Array(3).fill({ mode: "execute", limit: 5 }));
  assert.equal(state.trained, 2);
});

test("legacy comparison always previews the saved observations using +2/-2 and cannot update results", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("No market requests"));
  state.owner = true;
  const response = await compare(api("mode=execute", bearer));
  const body = await response.json();
  assert.equal(body.readOnly, true);
  assert.equal(body.mode, "preview");
  assert.deepEqual([body.checked, body.win, body.lose, body.hold, body.updated], [4, 2, 1, 1, 0]);
  assert.deepEqual(body.mainRule, { win: 1, lose: 1, hold: 2 });
  assert.equal(body.uniqueCodes, 2);
  assert.ok(!Object.hasOwn(body, "decisions"));
  assert.equal((await compare(api("limit=4"))).status, 200);
  assert.deepEqual(state.calls, [{ mode: "preview", limit: 200 }, { mode: "preview", limit: 4 }]);
  assert.equal(fetch.mock.callCount() + state.trained, 0);
});

test("failed reads return no database exception text", async () => {
  state.fail = true;
  for (const get of [compare, judge, auto, daily]) {
    const response = await get(api("", bearer));
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /private failure details/);
  }
});
