import test from "node:test";
import { shapePage, morning } from "./shapeUiFixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("non-owners and malformed stock codes get only the main detail with no research query", async () => {
  const file = "app/analysis/[code]/layout.tsx";
  assert.match(read(file), /getLearningOwnerSession/);
  assert.match(read(file), /\^\[0-9A-Za-z\]\{4,5\}\$/);
  const queries = [];
  for (const [owner, code] of [[false, "1234"], [true, "123"], [true, "123456"], [true, "12!4"]]) {
    const render = shapePage(file, { owner, query: (...args) => queries.push(args) });
    assert.equal(await render({ children: "main-detail", params: Promise.resolve({ code }) }), "main-detail");
  }
  assert.equal(queries.length, 0);
});

test("owners see main detail first, then the private widget and code-specific links", async () => {
  const queries = [];
  const render = shapePage("app/analysis/[code]/layout.tsx", {
    query(sql, params) {
      queries.push({ sql, params: [...params] });
      return { rows: [{ updated_at: morning, patterns: [{ id: "pattern002" }, { id: "unknown" }] }] };
    },
  });
  const html = await render({ children: "main-detail", params: Promise.resolve({ code: "1234a" }) });
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].params, ["fixture", "1234a"]);
  assert.match(queries[0].sql, /WHERE d\.snapshot_key=\$1 AND stock->>'code'=\$2/);
  assert.match(html, /^main-detail[\s\S]*owner-card-1234A[\s\S]*href="\/admin\/new-buy-events\?code=1234a" data-prefetch="false"/);
  assert.match(html, /replay\?code=1234a&amp;at=[^"]+&amp;pattern=pattern002" data-prefetch="false"/);
  assert.doesNotMatch(html, /pattern=unknown/);
});

test("owner-only accordion automatically resolves header verdict once on detail mount", () => {
  const component = read("app/components/analysis/OwnerCandleNineSummary.tsx");
  assert.match(component,/^"use client"/);
  assert.match(component,/<details/);
  assert.match(component,/useEffect\(\(\) => \{/);
  assert.match(component,/void load\(\)/);
  assert.match(component,/getShadowNineQuickVerdict\(report\?\.summary/);
  assert.match(component,/role="status" aria-live="polite"/);
  assert.match(component,/quick\.icon\} \{quick\.label\}/);
  assert.doesNotMatch(component,/onToggle=\{event =>/);
  assert.match(component,/onClick=\{\(\) => void load\(\)\}/);
  assert.match(component,/inFlight\.current \|\| report/);
  assert.match(component,/method: "POST"/);
  assert.match(component,/cache: "no-store"/);
  assert.match(component,/<ShadowNineOverview/);
  assert.match(component,/prefetch=\{false\}/);
  assert.match(component,/\buseEffect\s*\(/);
  assert.doesNotMatch(component,/\b(?:sendLine|saveDisplaySnapshot|runScan|placeOrder)\s*\(/);
});

test("research endpoint checks owner and origin before 1 Yahoo fetch and never stores or modifies production", () => {
  const source=read("app/api/admin/shadow-candle-nine-overview/route.ts");
  const auth=source.indexOf("await getLearningOwnerSession()");
  const ownerReject=source.indexOf("if (!isOwner)");
  const origin=source.indexOf('request.headers.get("origin")');
  const jsonParse=source.indexOf("await request.json()");
  const input=source.indexOf('if (!/^[0-9A-Z]{4,5}$/.test(code))');
  const yahoo=source.indexOf("await fetchCohort([code])");
  const db=source.indexOf("await pool.query<ArchivedShadowRun>");
  assert.ok(auth >= 0 && ownerReject > auth && origin > ownerReject && jsonParse > origin && input > jsonParse);
  assert.ok(yahoo > input && db > yahoo);
  assert.match(source,/getLearningOwnerSession/);
  assert.match(source,/SHADOW_CANDLE_DETECTOR_VERSION/);
  assert.match(source,/evaluateShadowBuyCaution/);
  assert.match(source,/summarizeShadowNine/);
  assert.match(source,/Cache-Control": "private, no-store/);
  assert.doesNotMatch(source,/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|sendLine|runScan|placeOrder)\s*\(/i);
  assert.doesNotMatch(source,/fetchCohort\(\w+Codes\)/);
});

test("reuses research-only overview, not a new trading accuracy score", () => {
  const src = read("app/api/admin/shadow-candle-nine-overview/route.ts");
  assert.match(src,/studyShadowCandlePatterns\(candles\)/);
  assert.match(src,/combineArchivedShadowRuns\(archive\.rows\)/);
  assert.match(src,/summarizeShadowNine\(studies, candles, caution\)/);
  assert.match(src,/archiveAvailable: archiveRows !== null/);
  const component=read("app/components/analysis/OwnerCandleNineSummary.tsx");
  assert.match(component,/研究結果は買い推奨や購入禁止を意味しません/);
  assert.match(component,/本人限定・研究用/);
  assert.match(component,/折りたたみ前に研究判定を表示します/);
});
