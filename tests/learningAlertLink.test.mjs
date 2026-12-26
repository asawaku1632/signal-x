import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const origin = "https://app.invalid";
const statusPath = "/admin/learning-status";

// Load the actual worker with in-memory browser APIs. No network or push service.
function worker(existing = false) {
  const handlers = {};
  const actions = [];
  let shown;
  const page = {
    url: origin + "/dashboard",
    navigate: async url => { actions.push(["navigate", url]); return page; },
    focus: async () => { actions.push(["focus"]); },
  };
  const self = {
    location: { origin },
    addEventListener(type, callback) { handlers[type] = callback; },
    registration: {
      async showNotification(_title, options) { shown = options.data; },
    },
    clients: {
      matchAll: async () => existing ? [page] : [],
      openWindow: async url => { actions.push(["open", url]); return page; },
    },
  };
  runInNewContext(source, { self, URL });

  async function dispatch(name, event) {
    let completion;
    handlers[name]({ ...event, waitUntil(promise) { completion = promise; } });
    assert.ok(completion);
    await completion;
  }
  return {
    async push(url) {
      await dispatch("push", { data: { json: () => ({ url }) } });
      return shown.url;
    },
    async click(url) {
      actions.length = 0;
      await dispatch("notificationclick", {
        notification: { data: { url }, close() { actions.push(["close"]); } },
      });
      return actions;
    },
  };
}

test("learning alert opens the exact same-origin status page in a new or existing window", async () => {
  for (const existing of [false, true]) {
    const sw = worker(existing);
    const shown = await sw.push(statusPath);
    assert.equal(shown, statusPath);
    assert.deepEqual(await sw.click(shown), [
      ["close"], [existing ? "navigate" : "open", origin + statusPath], ["focus"],
    ]);
  }
});

test("both notification display and clicks reject other admin targets and nonliteral variants", async () => {
  const sw = worker();
  for (const value of [
    "/admin", "/admin/other", statusPath + "/", statusPath + "/more",
    statusPath + "?next=/", statusPath + "#fragment", statusPath + "?", statusPath + "#",
    origin + statusPath, "https://another.invalid" + statusPath, "//another.invalid" + statusPath,
    "/analysis/.." + statusPath, "/admin/%2e/learning-status", "admin/learning-status",
    " " + statusPath, statusPath + "\n", "/admin%2Flearning-status",
  ]) {
    assert.equal(await sw.push(value), "/", value);
    // Revalidate even if notification data was not produced by this worker.
    assert.deepEqual(await sw.click(value), [["close"], ["open", origin + "/"], ["focus"]], value);
  }
});

test("existing account, analysis and result notification links retain their query parameters", async () => {
  const sw = worker();
  for (const value of ["/", "/mypage", "/analysis/1001?source=prime", "/alerts/result/1001?result=WIN"]) {
    assert.equal(await sw.push(value), value);
    assert.deepEqual(await sw.click(value), [["close"], ["open", origin + value], ["focus"]]);
  }
});
