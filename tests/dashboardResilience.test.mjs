import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as dashboard from "../app/dashboard/dashboardResilience.ts";

// Exercise the real page, including its two independent effects and its TSX,
// without depending on variable names, formatting or an available browser.
const page = ts.transpileModule(readFileSync("app/dashboard/page.tsx", "utf8"), {
  fileName: "page.tsx",
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const loadPage = new Function("require", "exports", "fetch", page);
const marketPath = "/api/scan?limit=100&top=100";
const learningPath = "/api/learning/dashboard";
const stock = { code: "7203", name: "Toyota", score: 96 };
const fresh = {
  status: "fresh", stocks: [stock], marketClosed: false, quoteTimestampCount: 1,
  marketDateJst: "2026-12-25", oldestQuoteDateJst: "2026-12-25", latestQuoteDateJst: "2026-12-25",
};
const counts = { success: true, total: 1234, win: 430, lose: 200, hold: 600 };
const ok = data => () => Response.json(data);

function mount(t, market, learning = ok(counts)) {
  let cursor, retry;
  const calls = [], state = [], effects = [], cleanups = [], deps = [];
  const imports = {
    "react/jsx-runtime": jsx,
    "react": {
      useState(initial) {
        const key = cursor++;
        if (!(key in state)) state[key] = initial;
        return [state[key], v => { state[key] = typeof v === "function" ? v(state[key]) : v; }];
      },
      useEffect(callback, inputs) {
        const key = cursor++;
        if (deps[key] && inputs.every((v, i) => Object.is(deps[key][i], v))) return;
        deps[key] = inputs;
        effects.push(() => { cleanups[key]?.(); cleanups[key] = callback(); });
      },
    },
    "next/link": { default: "a" },
    "next/image": { default: ({ src, width, height, alt }) => jsx.jsx("img", { src, width, height, alt }) },
    "next/navigation": { useRouter: () => ({}) },
    "next-auth/react": { useSession: () => ({ data: null }) },
    "@/app/components/BottomNav": { default: () => jsx.jsx("nav", { "aria-label": "BottomNav" }) },
    "./dashboardResilience": dashboard,
  };
  const component = {};
  loadPage(id => imports[id], component, async url => {
    calls.push(url);
    if (url === marketPath) return market();
    if (url === learningPath) return learning();
    throw new Error("Unexpected request");
  });
  function render() {
    cursor = 0;
    const tree = component.default();
    function visit(node) {
      if (Array.isArray(node)) node.forEach(visit);
      if (!node?.props) return;
      if (node.type === "button" && node.props.children === "再読み込み") retry = node.props.onClick;
      visit(node.props.children);
    }
    visit(tree);
    const html = renderToStaticMarkup(tree);
    effects.splice(0).forEach(run => run());
    return html;
  }
  t.after(() => cleanups.forEach(cancel => cancel?.()));
  return {
    calls,
    initial: render(),
    async settle() { await setImmediate(); return render(); },
    retry() { retry(); return render(); },
  };
}

test("202 stays in preparation without fabricated zero counts; retry refreshes just the scan", async t => {
  assert.equal(dashboard.isTodayMarketReady(202, { status: "loading", topStock: null }), false);
  let loading = true;
  const ui = mount(t, () => loading ? Response.json({ ...fresh, topStock: null }, { status: 202 }) : Response.json(fresh));
  assert.match(ui.initial, /読み込み中/);
  const html = await ui.settle();
  assert.match(html, /市場データ準備中/);
  assert.match(html, /1,234/);
  assert.equal(html.match(/>--</g)?.length, 4);
  assert.doesNotMatch(html, /Toyota|>0</);
  loading = false;
  ui.retry();
  assert.match(await ui.settle(), /1\. 7203 Toyota/);
  assert.deepEqual(ui.calls, [marketPath, learningPath, marketPath]);
});

test("200 renders the TOP5 code, name, order and analysis link from the current scan API", async t => {
  assert.equal(dashboard.isTodayMarketReady(200, { status: "fresh", topStock: stock }), true);
  const stocks = [stock, ...[90, 91, 92, 93, 94].map(score => ({
    code: "10" + score, name: "other", score,
  }))];
  const html = await mount(t, ok({ ...fresh, stocks, quoteTimestampCount: stocks.length })).settle();
  assert.match(html, /今日のAI TOP5/);
  assert.match(html, /href="\/analysis\/7203"/);
  assert.match(html, /1\. 7203 Toyota/);
  assert.match(html, /5\. 1091 other/);
  assert.doesNotMatch(html, /1090 other|準備中|取得できません/);
  assert.equal(html.match(/href="\/analysis\//g)?.length, 5);
});

test("a learning API failure stays in its own card and preserves navigation and the market result", async t => {
  const html = await mount(t, ok(fresh), () => Response.json(counts, { status: 500 })).settle();
  assert.match(html, /AI学習データを取得できませんでした/);
  assert.match(html, /今日のSIGNALX AI/);
  assert.match(html, /今日のAI TOP5/);
  assert.match(html, /7203 Toyota/);
  assert.match(html, /aria-label="BottomNav"/);
  assert.doesNotMatch(html, /1,234/);
});

test("both API failures retain local fallbacks and never render an unverified stock", async t => {
  assert.equal(dashboard.isTodayMarketReady(500, null), false);
  assert.equal(dashboard.isTodayMarketReady(500, { topStock: stock }), false);
  const html = await mount(t, () => Response.json(fresh, { status: 503 }), () => { throw new Error("offline"); }).settle();
  assert.match(html, /市場データを取得できませんでした/);
  assert.match(html, /AI学習データを取得できませんでした/);
  assert.match(html, /aria-label="BottomNav"/);
  assert.doesNotMatch(html, /Toyota|>0<|NaN/);
});

test("incomplete or old snapshots are labelled as saved, not today's signals", async t => {
  for (const changes of [
    { status: "stale" }, { marketClosed: true }, { oldestQuoteDateJst: "2026-12-24" },
    { quoteTimestampCount: 0 },
  ]) {
    const html = await mount(t, ok({ ...fresh, ...changes })).settle();
    assert.match(html, /保存時点のSIGNALX AI/);
    assert.match(html, /保存時点のAI TOP5/);
    assert.match(html, /7203 Toyota/);
    assert.doesNotMatch(html, /今日のAI TOP5|今日のSIGNALX AI/);
  }
});

test("a 200 payload with failed or malformed data is distinct from real empty counts", async t => {
  const malformed = await mount(t, ok({ ...fresh, stocks: [null] }), ok({ ...counts, success: false })).settle();
  assert.match(malformed, /市場データを取得できませんでした/);
  assert.match(malformed, /AI学習データを取得できませんでした/);
  const empty = await mount(t, ok({ stocks: [] }), ok({ success: true, total: 0, win: 0, lose: 0, hold: 0 })).settle();
  assert.match(empty, /表示できる銘柄がありません/);
  assert.equal(empty.match(/>0</g)?.length, 4);
  assert.doesNotMatch(empty, /取得できませんでした/);
});
