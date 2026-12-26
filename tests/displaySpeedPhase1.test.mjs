import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("個別チャートは1000銘柄スキャンに依存しない", async () => {
  const source = await read("app/chart/[code]/page.tsx");
  assert.doesNotMatch(source, /api\/scan\?limit=1000/);
  assert.match(source, /api\/scan\/stock\/\$\{code\}/);
  assert.doesNotMatch(source, /stockLoading \|\| \(chartLoading/);
});

test("3 APIは永続スナップショットと状態を使用する", async () => {
  const [scan, market, chart, migration] = await Promise.all([
    read("app/api/scan/route.ts"),
    read("app/api/today-market/route.ts"),
    read("app/api/chart/[symbol]/route.ts"),
    read("scripts/migrations/20260813_create_display_snapshots.sql"),
  ]);
  assert.match(scan, /getLatestScanSnapshot/);
  assert.match(scan, /status: "loading"/);
  assert.match(market, /hotCount: null/);
  assert.match(market, /status: "loading"/);
  assert.match(chart, /getDisplaySnapshot/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.display_snapshots/);
});

test("更新処理は共有DBロックで多重起動を防止する", async () => {
  const source = await read("app/lib/displaySnapshot.ts");
  assert.match(source, /cron_execution_locks/);
  assert.match(source, /ON CONFLICT \(lock_key\) DO UPDATE/);
  assert.match(source, /memoryRefreshes/);
});

test("今日の市場はISO日時をJST短縮表示し、タイトル領域を圧縮しない", async () => {
  const fileName = "app/today-market/page.tsx";
  const { outputText } = ts.transpileModule(await read(fileName), {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    },
  });
  // Render the loaded client state. The UTC timestamp crosses a date boundary in JST.
  const market = { status: "fresh", updatedAt: "2026-12-31T16:02:03Z",
    topStock: { code: "1234" }, top5: [], strategy: [], avoid: [] };
  const modules = {
    "react/jsx-runtime": jsxRuntime,
    react: { useState: () => [market], useEffect: () => {} },
    "next/link": "a",
    "@/app/components/BottomNav": () => null,
  };
  const exports = {};
  compileFunction(outputText, ["require", "exports"], { filename: fileName })((name) => {
    assert.ok(Object.hasOwn(modules, name), name);
    return modules[name];
  }, exports);
  const html = renderToStaticMarkup(jsxRuntime.jsx(exports.default, {}));
  const title = html.match(/<h1 class="([^"]+)">[^<]*今日の市場<\/h1>/u)?.[1] ?? "";
  const timestamp = html.match(/<p class="([^"]+)">更新 01\/01 01:02<\/p>/u)?.[1] ?? "";
  assert.match(title, /\bwhitespace-nowrap\b/);
  assert.match(title, /\btext-[2-9]xl\b/);
  assert.doesNotMatch(title, /\b(?:truncate|line-clamp-1|text-ellipsis)\b/);
  assert.match(timestamp, /\bshrink-0\b/);
  assert.match(timestamp, /\bwhitespace-nowrap\b/);
  assert.match(timestamp, /\btext-xs\b/);
  assert.ok(!html.includes(market.updatedAt));
});
