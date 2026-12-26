import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { inspect } from "node:util";
import { readFileSync } from "node:fs";

// Exercise the real broadcast and single-recipient entry points. No real token,
// database or network is available to this suite, including during imports.
const originalToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
delete process.env.LINE_CHANNEL_ACCESS_TOKEN;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error("network disabled"); };
after(() => {
  globalThis.fetch = realFetch;
  if (originalToken === undefined) delete process.env.LINE_CHANNEL_ACCESS_TOKEN;
  else process.env.LINE_CHANNEL_ACCESS_TOKEN = originalToken;
});
const hooks = registerHooks({
  resolve(name, ctx, next) {
    if (name === "@/app/lib/postgres") return {
      url: "data:text/javascript,export default {query(){throw Error('DB disabled')}}", shortCircuit: true,
    };
    if (name === "@/app/lib/line/messageDelivery") return {
      url: new URL("../app/lib/line/messageDelivery.ts", import.meta.url).href, shortCircuit: true,
    };
    return next(name, ctx);
  },
});
const { sendLine } = await import("../app/lib/line/sendLine.ts");
const { pushLineToUser } = await import("../app/lib/line/userPush.ts");
hooks.deregister();

const monthly = "You have reached your monthly limit.";
const content = "fixture-private-text";
const to = "fixture-private-recipient";
const post = () => pushLineToUser(to, content);
const broadcast = () => sendLine(content);
const json = (value, status = 200) => Response.json(value, { status });
const monthEnd = Date.parse("2026-12-31T23:59:59.999+09:00");
let counter = 0;

function setup(t, now = Date.parse("2026-12-28T09:18:00+09:00")) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const token = "fixture-private-token-" + ++counter;
  process.env.LINE_CHANNEL_ACCESS_TOKEN = token;
  const logs = [];
  for (const method of ["log", "debug", "info", "warn", "error"]) {
    t.mock.method(console, method, (...args) => logs.push(inspect(args, { depth: null })));
  }
  t.after(() => assert.doesNotMatch(JSON.stringify(logs), /fixture-private-/));
  const io = {
    token, requests: [], posts: [], limits: 0, usages: 0,
    limit: () => json({ type: "limited", value: 10 }),
    usage: () => json({ totalUsage: 9 }),
    send: () => json({}),
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = url.replace("https://api.line.me/v2/bot/message/", "");
    io.requests.push({ path, init });
    if (path === "quota") { io.limits++; return io.limit(init); }
    if (path === "quota/consumption") { io.usages++; return io.usage(init); }
    if (path !== "push" && path !== "broadcast") throw Error("unexpected call");
    io.posts.push([path, JSON.parse(init.body)]);
    return io.send(init);
  });
  return io;
}

test("blank direct recipient cannot become a broadcast, and missing token stops all I/O", async t => {
  const io = setup(t);
  for (const recipient of ["", "  ", "\n", undefined, null]) {
    assert.equal((await pushLineToUser(recipient, content)).status, 400);
  }
  delete process.env.LINE_CHANNEL_ACCESS_TOKEN;
  assert.equal((await broadcast()).ok, false);
  assert.equal((await post()).ok, false);
  assert.equal(io.requests.length, 0);
});

test("concurrent direct and broadcast calls share a quota read, preserving recipient scopes", async t => {
  const io = setup(t);
  const replies = await Promise.all([post(), broadcast(), post()]);
  assert.ok(replies.every(r => r.ok));
  assert.deepEqual([io.limits, io.usages, io.posts.length], [1, 1, 3]);
  for (const { path, init } of io.requests) {
    assert.equal(init.headers.Authorization, "Bearer " + io.token);
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal instanceof AbortSignal);
    if (path.startsWith("quota")) {
      assert.equal(init.method ?? "GET", "GET");
      assert.equal(init.body, undefined);
    } else assert.equal(init.method, "POST");
  }
  assert.deepEqual(io.posts.map(([path]) => path).sort(), ["broadcast", "push", "push"]);
  for (const [path, payload] of io.posts) {
    const messages = [{ type: "text", text: content }];
    assert.deepEqual(payload, path === "push" ? { to, messages } : { messages });
  }
});

test("a verified full quota stops both routes and rechecks at 15 minutes", async t => {
  const io = setup(t);
  io.usage = () => json({ totalUsage: 10 });
  const replies = await Promise.all([post(), broadcast(), post()]);
  assert.ok(replies.every(r => !r.ok && r.status === 429 && r.monthlyLimit && r.skipped));
  io.limit = () => json({ type: "limited", value: 100 });
  t.mock.timers.tick(899_999);
  assert.equal((await post()).skipped, true);
  assert.deepEqual([io.limits, io.usages, io.posts.length], [1, 1, 0]);
  t.mock.timers.tick(1);
  assert.equal((await broadcast()).ok, true);
  assert.deepEqual([io.limits, io.usages, io.posts.length], [2, 2, 1]);
});

test("explicit monthly rejection pauses all metered sends until a fresh JST month", async t => {
  const io = setup(t, monthEnd);
  io.send = () => json({ message: monthly }, 429);
  const sent = await post();
  assert.equal(sent.monthlyLimit, true);
  assert.ok(!sent.ok && !sent.skipped);
  assert.equal((await broadcast()).skipped, true);
  assert.equal(io.posts.length, 1);
  t.mock.timers.tick(1);
  io.send = () => json({});
  assert.equal((await broadcast()).ok, true);
  assert.deepEqual([io.limits, io.usages, io.posts.length], [2, 2, 2]);
});

test("a different token cannot inherit another channel's pause", async t => {
  const io = setup(t);
  io.usage = () => json({ totalUsage: 11 });
  assert.equal((await post()).skipped, true);
  process.env.LINE_CHANNEL_ACCESS_TOKEN = io.token + "-rotated";
  io.limit = () => json({ type: "none" });
  assert.equal((await post()).ok, true);
  assert.deepEqual([io.limits, io.usages, io.posts.length], [2, 2, 1]);
});

test("rate limiting, malformed responses and unrelated 4xx never pause later requests", async t => {
  const io = setup(t);
  for (const failure of [
    () => json({ message: "Too Many Requests" }, 429),
    () => new Response("monthly", { status: 429 }),
    () => json({ message: monthly }, 400),
  ]) {
    io.send = failure;
    const r = await post();
    assert.ok(!r.ok && !r.monthlyLimit && !r.skipped);
  }
  io.send = () => json({});
  assert.equal((await broadcast()).ok, true);
  assert.equal(io.posts.length, 4);
});

for (const failure of ["timeout", "transport", "server", "bad-count"]) {
  test("quota " + failure + " permits one send and rechecks after a minute", async t => {
    const io = setup(t);
    const delays = [];
    t.mock.method(AbortSignal, "timeout", ms => {
      delays.push(ms);
      return failure === "timeout" && ms === 2500
        ? AbortSignal.abort(new DOMException("timeout", "TimeoutError"))
        : new AbortController().signal;
    });
    io.usage = ({ signal }) => {
      signal.throwIfAborted();
      if (failure === "transport") throw Error(io.token);
      if (failure === "server") return json({}, 503);
      return json({ totalUsage: "42" });
    };
    assert.equal((await post()).ok, true);
    assert.deepEqual(delays, [2500, 2500, 6500]);
    assert.equal(io.posts.length, 1);
    io.usage = () => json({ totalUsage: 100 });
    t.mock.timers.tick(59_999);
    assert.equal((await broadcast()).ok, true);
    assert.equal(io.usages, 1);
    t.mock.timers.tick(1);
    assert.equal((await broadcast()).skipped, true);
    assert.deepEqual([io.usages, io.posts.length], [2, 2]);
  });
}

test("a stale quota read cannot undo a concurrent monthly rejection", async t => {
  const io = setup(t);
  const first = Promise.withResolvers();
  io.send = () => first.promise;
  const sent = post();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(io.posts.length, 1);
  t.mock.timers.tick(300_000);
  const pending = Promise.withResolvers();
  io.usage = () => pending.promise;
  const next = broadcast();
  assert.equal(io.usages, 2);
  first.resolve(json({ message: monthly }, 429));
  assert.equal((await sent).monthlyLimit, true);
  pending.resolve(json({ totalUsage: 1 }));
  assert.equal((await next).skipped, true);
  assert.equal(io.posts.length, 1);
});

test("a failed POST is never retried automatically or logged with the recipient and token", async t => {
  const io = setup(t);
  io.send = () => { throw new Error([io.token, content, to].join(" ")); };
  await assert.rejects(post(), { message: "LINE delivery unconfirmed" });
  assert.equal(io.posts.length, 1);
});

test("provider response bodies are not exposed to log writers or report clients", async t => {
  const io = setup(t);
  for (const status of [200, 401, 429]) {
    io.send = () => json({ message: status === 429 ? monthly : content, errors: [io.token, to] }, status);
    const response = await broadcast();
    assert.equal(response.status, status);
    assert.equal(response.ok, status === 200);
    assert.equal(response.monthlyLimit, status === 429);
    assert.doesNotMatch(JSON.stringify(response), /fixture-private-/);
  }
});

test("existing report routes and favorite routes use shared metering", () => {
  for (const name of ["cron/evening-report", "cron/line-ranking", "cron/line", "cron/night-market-report",
    "line", "line/evolution-report", "line/favorites", "cron/favorite-ai-monitor", "cron/favorite-ai-check"]) {
    const source = readFileSync("app/api/" + name + "/route.ts", "utf8");
    assert.match(source, /const unauthorized = requireCronAuth\(\w+\);\s*if \(unauthorized\) return unauthorized;/);
    assert.ok(source.includes(name.startsWith("cron/favorite-") ? "/line/userPush" : "/line/sendLine"), name);
    assert.doesNotMatch(source, /api\.line\.me\/v2\/bot\/message\/(broadcast|push)/);
  }
  const alert = readFileSync("app/lib/learning/learningAlert.ts", "utf8");
  assert.match(alert, /@\/app\/lib\/line\/userPush/);
  assert.doesNotMatch(alert, /sendLine\(|pushWebToAll\(/);
});
