import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as dashboard from "../app/dashboard/dashboardResilience.ts";
import * as ranks from "../app/lib/scanDailyRanking.ts";
import * as labels from "../app/lib/scanDisplayLabels.ts";
import * as quotes from "../app/lib/scanQuoteLabel.ts";

const pages = new Map(["dashboard", "scan-mobile"].map(name => {
  const code = ts.transpileModule(readFileSync(`app/${name}/page.tsx`, "utf8"), {
    fileName: "page.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return [name, new Function("require", "exports", "fetch", "window", "Date", "setTimeout", "clearTimeout", code)];
}));

// Render the actual TSX with deterministic hook dependencies, timers and network.
// No browser, fake global clock or real network is required for the test suite.
function mount(t, name, respond, initialDate = "2026-12-25T09:18:00+09:00") {
  let cursor, nextId = 0, now = Date.parse(initialDate);
  const state = [], deps = [], effects = [], cleanup = [], calls = [];
  const timers = new Map();
  function schedule(fn, delay, repeat = false) {
    timers.set(++nextId, { fn, delay, repeat });
    return nextId;
  }
  const cancel = id => timers.delete(id);
  const clock = { setTimeout: schedule, clearTimeout: cancel, clearInterval: cancel,
    setInterval: (fn, delay) => schedule(fn, delay, true) };
  function changed(key, inputs) {
    if (deps[key] && inputs.every((value, i) => Object.is(deps[key][i], value))) return false;
    deps[key] = inputs;
    return true;
  }
  function memo(factory, inputs) {
    const key = cursor++;
    if (changed(key, inputs)) state[key] = factory();
    return state[key];
  }
  const imports = {
    react: {
      Suspense: "div",
      useRef: value => memo(() => ({ current: value }), []),
      useMemo: memo, useCallback: (fn, inputs) => memo(() => fn, inputs),
      useState(initial) {
        const key = cursor++;
        if (!(key in state)) state[key] = initial;
        return [state[key], value => { state[key] = typeof value === "function" ? value(state[key]) : value; }];
      },
      useEffect(fn, inputs) {
        const key = cursor++;
        if (changed(key, inputs)) effects.push(() => { cleanup[key]?.(); cleanup[key] = fn(); });
      },
    },
    "react/jsx-runtime": jsx,
    "next/link": { default: "a" }, "next/image": { default: "img" },
    "next/navigation": { useRouter: () => ({}), useSearchParams: () => new URLSearchParams() },
    "next-auth/react": { useSession: () => ({ data: null }) },
    "@/app/components/BottomNav": { default: () => null },
    "@/app/components/stock/AiScoreTierBadge": { default: () => null },
    "@/app/lib/aiScoreTier": {}, "@/app/lib/scanQuoteLabel": quotes,
    "@/app/lib/scanDisplayLabels": labels, "@/app/lib/scanDailyRanking": ranks,
    "./dashboardResilience": dashboard,
  };
  const page = {};
  const fetch = async (url, options) => { calls.push({ url, signal: options.signal }); return respond(url); };
  class Clock extends Date { static now() { return now; } }
  pages.get(name)(id => imports[id], page, fetch, clock, Clock, schedule, cancel);
  const component = name === "dashboard" ? page.default : page.default().props.children.type;
  let tree;
  function render() {
    cursor = 0;
    tree = component();
    const html = renderToStaticMarkup(tree);
    effects.splice(0).forEach(run => run());
    return html;
  }
  function unmount() { cleanup.splice(0).forEach(stop => stop?.()); }
  t.after(unmount);
  return {
    initial: render(), calls, timers, unmount,
    async settle() { await setImmediate(); return render(); },
    fire(delay, date) {
      if (date) now = Date.parse(date);
      const items = [...timers].filter(([, timer]) => timer.delay === delay);
      assert.equal(items.length, 1);
      const [id, timer] = items[0];
      if (!timer.repeat) cancel(id);
      timer.fn();
      return render();
    },
    control(tag, label) {
      const matches = [];
      function visit(node) {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!node?.props) return;
        if (node.type === tag && renderToStaticMarkup(node).includes(label)) matches.push(node.props);
        visit(node.props.children);
      }
      visit(tree);
      assert.equal(matches.length, 1);
      return matches[0];
    },
  };
}

const snapshot = n => Response.json({
  status: "fresh", marketClosed: false, marketDateJst: "2026-12-25",
  latestQuoteDateJst: "2026-12-25", oldestQuoteDateJst: "2026-12-25",
  updatedAt: "2026-12-25T09:18:00+09:00", quoteTimestampCount: n,
  stocks: Array.from({ length: n }, (_, i) => ({
    code: String(1001 + i), name: "試験" + i, score: 88, price: 800, changePercent: 1, volumeRatio: 1,
    dataSource: "intraday", latestBarTimestamp: Date.parse("2026-12-25T09:00:00+09:00") / 1000,
  })),
});

test("mount, manual refresh and polling each fetch once even as the card count changes", async t => {
  let count = 3;
  const ui = mount(t, "scan-mobile", () => snapshot(count));
  assert.match(await ui.settle(), /試験2/);
  assert.equal(ui.calls.length, 1);
  count = 1;
  ui.control("button", "更新 ↻").onClick();
  assert.doesNotMatch(await ui.settle(), /試験2/);
  assert.equal(ui.calls.length, 2);
  count = 4;
  ui.fire(60_000);
  assert.match(await ui.settle(), /試験3/);
  assert.equal(ui.calls.length, 3);
  ui.unmount();
  assert.equal(ui.timers.size, 0);
});

test("filter change cancels pending scan and late data cannot replace a newer response", async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const ui = mount(t, "scan-mobile", url => url.includes("market-hot") ? snapshot(1) : pending);
  ui.control("button", "並び替え・条件").onClick();
  await ui.settle();
  ui.control("select", "市場の激熱候補").onChange({ target: { value: "market-hot" } });
  await ui.settle();
  assert.equal(ui.calls[0].signal.aborted, true);
  assert.match(await ui.settle(), /試験0/);
  release(snapshot(3));
  assert.doesNotMatch(await ui.settle(), /試験2|更新に失敗/);
  assert.equal(ui.calls.length, 2);
  ui.fire(60_000);
  ui.unmount();
  assert.equal(ui.calls[2].signal.aborted, true);
  await setImmediate();
  assert.equal(ui.timers.size, 0);
});

test("dashboard initial markup is stable and the weekend card changes at the JST boundaries", async t => {
  const start = "2026-12-25T16:59:59+09:00";
  const fri = mount(t, "dashboard", () => snapshot(1), start);
  const sat = mount(t, "dashboard", () => snapshot(1), "2026-12-26T09:00:00+09:00");
  const mon = mount(t, "dashboard", () => snapshot(1), "2026-12-28T09:09:59+09:00");
  assert.equal(fri.initial, sat.initial);
  assert.equal(mon.initial, sat.initial);
  assert.doesNotMatch(fri.fire(0), /WEEKEND/);
  assert.match(fri.fire(1000, "2026-12-25T17:00:00+09:00"), /WEEKEND/);
  assert.match(sat.fire(0), /WEEKEND/);
  assert.match(mon.fire(0), /WEEKEND/);
  assert.doesNotMatch(mon.fire(1000, "2026-12-28T09:10:00+09:00"), /WEEKEND/);
  for (const ui of [fri, sat, mon]) {
    assert.equal(ui.calls.length, 2);
    ui.unmount();
    assert.equal(ui.timers.size, 0);
  }
});
