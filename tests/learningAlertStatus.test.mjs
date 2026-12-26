import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as dates from "../app/lib/learning/dailyPriceAudit.ts";

// Run the actual GET handler and page isolated from sessions, browsers and senders.
function compile(file) {
  const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}
const route = compile("app/api/admin/learning-status/route.ts");
const page = compile("app/admin/learning-status/page.tsx");
const summary = {
  checkedAt: "2026-12-28T07:30:00Z", today: "2026-12-28", isBusinessDay: true, savedToday: true,
  savedCount: 952, judgedCount: 0, unknownCount: 952, health: "ok", alerts: [], recovery: { state: "COMPLETE" },
};
const accepted = { targetDate: "2026-12-25", outcome: "PUSH_ACCEPTED", push: "ACCEPTED", line: "SKIPPED" };
function load(code, modules, timers = {}) {
  const exports = {};
  runInNewContext(code, {
    exports, setTimeout, clearTimeout, ...timers,
    require(name) {
      if (!Object.hasOwn(modules, name)) throw new Error("Unexpected dependency " + name);
      return modules[name];
    },
  });
  return exports;
}
function get(query, admin = true, timers) {
  return load(route, {
    "next/server": { NextResponse: Response },
    "@/app/lib/admin": { getAdminSession: () => ({ isAdmin: admin }) },
    "@/app/lib/learning/dailyPriceAudit": dates,
    "@/app/lib/learning/learningSaveStatus": {
      getLearningSaveStatus: () => { assert.ok(admin); return summary; },
    },
    "@/app/lib/postgres": { default: { query } },
  }, timers).GET();
}
function render(data) {
  const Page = load(page, {
    "react/jsx-runtime": jsx,
    "next/link": { default: ({ children }) => children },
    react: { useState: v => [v === null ? data : v], useCallback: fn => fn, useEffect() {} },
  }).default;
  return renderToStaticMarkup(jsx.jsx(Page, {}));
}

test("non-admin cannot read the save state or delivery record", async () => {
  let queries = 0;
  const response = await get(() => { queries++; }, false);
  assert.equal(response.status, 403);
  assert.equal(queries, 0);
});

test("only the newest matching alert is returned, even with tied timestamps and unrelated logs", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE cron_run_logs(id INTEGER PRIMARY KEY,route,status,details,created_at)");
  const add = (data, route = "/internal/learning-alert", status = "PROGRESS", at = 1) =>
    db.prepare("INSERT INTO cron_run_logs(route,status,details,created_at) VALUES(?,?,?,?)")
      .run(route, status, JSON.stringify({ event: "LEARNING_ALERT", ...data }), at);
  add({ ...accepted, outcome: "UNCONFIRMED" });
  add({ ...accepted, recipient: "private@example.invalid", body: "private text" });
  add({ ...accepted, outcome: "NO_OWNER" }, "/api/learning/save-daily");
  add({ ...accepted, outcome: "NO_OWNER" }, undefined, "ERROR");
  add({ ...accepted, outcome: "NO_OWNER", event: "UNRELATED" });
  add({ ...accepted, outcome: "NO_OWNER" }, undefined, undefined, 0);
  db.exec("PRAGMA query_only = ON");
  const response = await get(sql => ({ rows: db.prepare(sql.replace("public.", "")).all() }));
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body = await response.json();
  assert.deepEqual(body, { success: true, ...summary, latestLearningAlert: accepted });
  const html = render(body);
  assert.match(html, /2026-12-25/);
  assert.match(html, /プッシュ通知の送信を受け付けました/);
  assert.match(html, /端末での受信は未確認/);
  assert.match(html, /関連学習まで保存しました/);
});

test("absent, malformed, slow and unavailable alert records cannot obscure the save result", async () => {
  const absent = await (await get(() => ({ rows: [] }))).json();
  assert.equal(absent.latestLearningAlert, null);
  assert.match(render(absent), /障害通知の記録はありません/);
  for (const query of [
    () => { throw new Error("private storage failure"); },
    () => new Promise(() => {}),
    ...[{ targetDate: "2026-02-30" }, { push: "private" }, { line: "private" }, { outcome: "private" }]
      .map(fields => () => ({ rows: [{ ...accepted, ...fields }] })),
  ]) {
    const response = await get(query, true, { setTimeout: fn => setTimeout(fn, 0) });
    const body = await response.json();
    assert.deepEqual(body, { success: true, ...summary });
    assert.match(render(body), /通知状況を確認できません/);
  }
});

test("delivery states distinguish partial acceptance, monthly limits and missing subscriptions", async () => {
  for (const [outcome, push, line, match] of [
    ["PUSH_ACCEPTED", "PARTIAL", "SKIPPED", /一部のみ受付済み/],
    ["LINE_ACCEPTED", "NO_SUBSCRIPTION", "ACCEPTED", /LINEが送信を受け付けました.*登録端末なし/],
    ["DELIVERY_FAILED", "FAILED", "MONTHLY_LIMIT", /通知を送信できませんでした.*月間送信上限/],
    ["NO_OWNER", "SKIPPED", "SKIPPED", /管理者の通知先を特定できません/],
    ["UNCONFIRMED", "FAILED", "NOT_LINKED", /送信結果を確認できません.*未連携/],
  ]) {
    const response = await get(() => ({ rows: [{ ...accepted, outcome, push, line }] }));
    assert.match(render(await response.json()), match);
  }
});
