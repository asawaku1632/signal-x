// Render the actual server components with isolated, in-memory I/O. No Next
// server, session, live database or market connection is used in these tests.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as catalog from "../app/lib/chartPatternCatalog.ts";
import * as evidence from "../app/lib/research/doubleBottomEvidence.ts";
import * as marks from "../app/lib/research/shapeReferenceMarks.mjs";
import * as timing from "../app/lib/research/shapeReplayTiming.mjs";

const compiled = new Map();
export function shapePage(file, { owner = true, query, fetch, clock = Date } = {}) {
  if (!compiled.has(file)) {
    const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    compiled.set(file, ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText);
  }

  const modules = {
    "react/jsx-runtime": jsx,
    "next/navigation": { notFound: () => { throw new Error("notFound"); } },
    "next/link": { default: ({ href, children, prefetch }) => jsx.jsx("a", { href, children, "data-prefetch": String(prefetch) }) },
    "@/app/components/BottomNav": { default: () => null },
    "@/app/components/analysis/OwnerCandleNineSummary": { default: ({ code }) => "owner-card-" + code },
    "@/app/lib/learningOwner": { getLearningOwnerSession: async () => ({ isOwner: owner }) },
    "@/app/lib/postgres": { default: { query } },
    "@/app/lib/scanSnapshot": { SCAN_SNAPSHOT_KEY: "fixture" },
    "@/app/lib/chartPatternCatalog": catalog,
    "@/app/lib/chartPatternEngine": { detectChartPatterns: () => [] },
    "@/app/lib/research/doubleBottomEvidence": evidence,
    "@/app/lib/research/shapeReferenceMarks.mjs": marks,
    "@/app/lib/research/shapeReplayTiming.mjs": timing,
  };
  const exports = {};
  runInNewContext(compiled.get(file), {
    exports, fetch, Date: clock, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (!Object.hasOwn(modules, name)) throw new Error("Unexpected dependency: " + name);
      return modules[name];
    },
  }, { filename: file });
  return async props => renderToStaticMarkup(await exports.default(props));
}

export const replayFile = "app/admin/shape-precision-audit/replay/page.tsx";
export const morning = "2024-01-31T00:20:00.000Z";

export function replayFixture({ at = morning, bar = "2024-01-31T00:15:00Z", pivots = true, requestedAt = "2024-02-01T00:00:00Z" } = {}) {
  const queries = [], requests = [];
  const render = shapePage(replayFile, {
    clock: class extends Date {
      static now() { return Date.parse(requestedAt) + (requests.length ? 2000 : 0); }
    },
    query(sql, params) {
      queries.push({ sql, params: [...params] });
      return { rows: [{ timestamp: at, payload: { dataSource: "intraday", latestBarTimestamp: Date.parse(bar) / 1000 } }] };
    },
    fetch(url, options) {
      requests.push({ url, options });
      const timestamp = Array.from({ length: 31 }, (_, i) => Date.UTC(2024, 0, i + 1) / 1000);
      const quote = {
        open: timestamp.map(() => 105), close: timestamp.map(() => 104), high: timestamp.map(() => 110),
        low: timestamp.map((_, i) => pivots && i === 3 ? 80 : pivots && i === 23 ? 81 : 90 + i / 10),
      };
      return Response.json({ chart: { result: [{ timestamp, indicators: { quote: [quote] } }] } });
    },
  });
  return {
    queries, requests,
    open: args => render({ searchParams: Promise.resolve({ code: "1234", at, ...args }) }),
  };
}
