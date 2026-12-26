import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { morning, replayFile, replayFixture, shapePage } from "./shapeUiFixture.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const evidence = readFileSync(join(root, "app/lib/research/doubleBottomEvidence.ts"), "utf8");
const audit = readFileSync(join(root, "app/admin/shape-precision-audit/page.tsx"), "utf8");
const replay = readFileSync(join(root, "app/admin/shape-precision-audit/replay/page.tsx"), "utf8");

test("4 evidence classes are mutually ordered and missing reasons stay unknown", () => {
  for (const part of [
    '"BREAKOUT_RECORDED"', '"NEAR_NECKLINE"', '"REBOUND_ONLY"', '"INSUFFICIENT"',
    'reasons.includes("ネックラインを上抜け")',
    'reasons.includes("ネックライン付近まで回復")',
    'reasons.includes("近い価格帯で2回下げ止まり")',
    'if (!reasons?.length) return "INSUFFICIENT";'
  ]) assert.ok(evidence.includes(part), part);
  const breakoutIndex = evidence.indexOf('if (reasons.includes("ネックラインを上抜け"))');
  const nearIndex = evidence.indexOf('if (reasons.includes("ネックライン付近まで回復"))');
  const reboundIndex = evidence.indexOf('if (reasons.includes("近い価格帯で2回下げ止まり"))');
  assert.ok(breakoutIndex < nearIndex && nearIndex < reboundIndex);
});

test("audit can filter 4 classes without mutating stored scan or AI results", () => {
  assert.match(audit, /const selectedStage: DoubleBottomStage \| null/);
  assert.match(audit, /DOUBLE_BOTTOM_STAGES\.map/);
  assert.match(audit, /\?pattern=\$\{doubleBottomId\}&stage=\$\{item\.value\}/);
  assert.match(audit, /allMatches\.filter\(\(match\) => match\.stage === selectedStage\)/);
  assert.doesNotMatch(audit, /\b(?:INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM|runScan\s*\()/i);
});

test("replay rejects non-owners and invalid links before any data access", async () => {
  const io = [];
  const denied = shapePage(replayFile, { owner: false, query: () => io.push("query"), fetch: () => io.push("fetch") });
  await assert.rejects(denied({ searchParams: Promise.resolve({ code: "1234", at: morning }) }), /notFound/);
  assert.deepEqual(io, []);
  const fixture = replayFixture();
  for (const args of [{ code: "1234,5678" }, { at: "yesterday" }, { pattern: "unknown" }]) {
    await assert.rejects(fixture.open(args), /notFound/);
  }
  assert.equal(fixture.queries.length, 0);
  assert.equal(fixture.requests.length, 0);
  assert.match(await fixture.open({ at: "2024-01-31T00:19:59.999Z" }), /保存スキャンが更新されています/);
  assert.equal(fixture.queries.length, 1);
  assert.equal(fixture.requests.length, 0);
});

test("one validated stock and pattern per click; query stays scoped and read-only", async () => {
  for (const [args, id, range] of [[{}, "pattern002", "3mo"], [{ pattern: "pattern020" }, "pattern020", "1y"]]) {
    const fixture = replayFixture();
    const html = await fixture.open(args);
    assert.equal(fixture.queries.length, 1);
    const [{ sql, params }] = fixture.queries;
    assert.deepEqual(params, ["fixture", "1234", id]);
    assert.match(sql, /FROM display_snapshots/);
    assert.match(sql, /WHERE d\.snapshot_key = \$1 AND x\.value->>'code' = \$2/);
    assert.match(sql, /WHERE p\.value->>'id'=\$3/);
    assert.match(sql, /LIMIT 1/);
    assert.equal(fixture.requests.length, 1);
    assert.equal(fixture.requests[0].url, "https://query1.finance.yahoo.com/v8/finance/chart/1234.T?range=" + range + "&interval=1d");
    assert.equal(fixture.requests[0].options.cache, "no-store");
    assert.match(html, /2024-01-30までの完成済み参考日足 ／ 計30本/);
    assert.match(html, /検出当時の完全再現ではありません/);
    assert.match(html, /午後の値動きを含むおそれ/);
  }
  assert.doesNotMatch(replay, /\b(?:INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM|TRUNCATE\s+|runScan\s*\(|saveDisplaySnapshot\s*\()/i);
});

test("evening snapshots may include the detection day only with a closing bar", async () => {
  const at = "2024-01-31T07:00:00.000Z";
  const lateSave = await replayFixture({ at }).open();
  const closed = await replayFixture({ at, bar: "2024-01-31T06:30:00Z" }).open();
  assert.match(lateSave, /2024-01-30までの完成済み参考日足 ／ 計30本/);
  assert.match(closed, /2024-01-31までの完成済み参考日足 ／ 計31本/);
  assert.match(closed, /検出当時の完全再現ではありません/);
});

test("sample cards link to the restricted replay and to regular chart", () => {
  assert.match(audit, /\/admin\/shape-precision-audit\/replay\?code=/);
  assert.match(audit, /<Link prefetch=\{false\} href=\{\`\/admin\/shape-precision-audit\/replay/);
  assert.match(audit, /&at=\$\{encodeURIComponent\(snapshot\.updatedAt \?\? ""\)\}/);
  assert.match(audit, /\/chart\/\$\{stock\.code\}/);
  assert.match(audit, /Math\.min\(patternId === doubleBottomId/);
});


test("a request crossing 16:00 JST does not treat earlier data as a completed daily bar", async () => {
  const before = await replayFixture({ requestedAt: "2024-01-31T06:59:59Z" }).open();
  const after = await replayFixture({ requestedAt: "2024-01-31T07:00:00Z" }).open();
  assert.match(before, /最新の対象日 2024-01-30/);
  assert.match(after, /最新の対象日 2024-01-31/);
  for (const html of [before, after]) assert.match(html, /2024-01-30までの完成済み参考日足/);
});
