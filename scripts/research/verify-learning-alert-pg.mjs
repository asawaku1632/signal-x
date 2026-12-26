// Node 24. Exercise real PostgreSQL leases in a fresh, disposable local DB.
// Providers are in-memory spies. The script will never open a delivery URL.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { Client, Pool } from "pg";

const { PGHOST, PGPORT, PGUSER, PGPASSWORD } = process.env;
if (PGHOST !== "127.0.0.1" || PGPORT !== "55437" || !PGUSER || !PGPASSWORD || process.env.DATABASE_URL) {
  throw new Error("Requires isolated localhost:55437 PostgreSQL and no DATABASE_URL");
}
const config = { host: PGHOST, port: Number(PGPORT), user: PGUSER, password: PGPASSWORD,
  ssl: false, statement_timeout: 8000, connectionTimeoutMillis: 5000 };
const dbName = "sx_alert_" + randomUUID().replaceAll("-", "");
const setup = new Client({ ...config, database: "postgres" });
await setup.connect();
await setup.query("CREATE DATABASE " + dbName + " TEMPLATE template0");
const pool = new Pool({ ...config, database: dbName, max: 6 });
const query = (sql, params) => pool.query(sql, params);
const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
const owner = "owner@example.invalid";
process.env.ADMIN_EMAIL = owner;
process.env.SIGNALX_LEARNING_OWNER_EMAIL = owner;
delete process.env.LINE_CHANNEL_ACCESS_TOKEN;
globalThis.fetch = () => { throw new Error("Unexpected network attempt"); };
const io = { pool, pushes: [], direct: [], mode: "accepted" };
io.push = async (email, msg) => {
  io.pushes.push([email, msg]);
  if (io.mode === "throw") throw new Error("fixture push error");
  if (io.mode === "accepted") return { ok: true, sent: 1, failed: 0 };
  if (io.mode === "partial") return { ok: true, sent: 1, failed: 1 };
  return { ok: false, reason: "NO_SUBSCRIPTION", sent: 0, failed: 0 };
};
io.line = async (id, text) => {
  io.direct.push([id, text]);
  if (io.mode === "timeout") throw new Error("unconfirmed");
  if (io.mode === "quota") return { ok: false, monthlyLimit: true, status: 429 };
  return { ok: true, status: 200 };
};
globalThis.__sxAlert = io;
const mocks = new Map([
  ["@/app/lib/postgres", "export default io.pool"],
  ["@/app/lib/push/userPush", "export const pushWebToUser = io.push"],
  ["@/app/lib/line/userPush", "export const pushLineToUser = io.line"],
]);
const hook = registerHooks({ resolve(id, context, next) {
  if (mocks.has(id)) return { shortCircuit: true, url: "data:text/javascript," +
    encodeURIComponent("const io=globalThis.__sxAlert;" + mocks.get(id)) };
  if (id.startsWith("@/")) return { shortCircuit: true, url: new URL("../../" + id.slice(2) + ".ts", import.meta.url).href };
  return next(id, context);
}});
try {
  const { notifyLearningFailure: notify } = await import("../../app/lib/learning/learningAlert.ts");
  await query(readFileSync(new URL("../migrations/20260810_create_cron_execution_locks.sql", import.meta.url), "utf8"));
  await query(`
    CREATE TABLE cron_run_logs (id bigserial PRIMARY KEY,route text,status text,details jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE signalx_identities(user_id uuid, provider text, provider_email text);
    CREATE TABLE line_user_bindings(signalx_user_id uuid,user_email text,line_user_id text);
    INSERT INTO signalx_identities VALUES (gen_random_uuid(),'google','owner@example.invalid');
    INSERT INTO line_user_bindings SELECT user_id,provider_email,'bound-fixture' FROM signalx_identities;`);
  const reset = async mode => {
    io.mode = mode;
    io.pushes.length = io.direct.length = 0;
    await query("TRUNCATE cron_run_logs,cron_execution_locks");
  };
  const race = (source, count = 8) => Promise.all(Array.from({length: count}, () => notify(today, source)));
  const last = async () => (await query("SELECT details FROM cron_run_logs ORDER BY id DESC LIMIT 1")).rows[0]?.details;
  const first = await race("save");
  assert.equal(first.filter(r => r.notified).length, 1, JSON.stringify(first));
  assert.equal(first.filter(r => r.duplicate).length, 7);
  assert.ok((await notify(today,"monitor")).duplicate);
  assert.equal(io.pushes.length, 1);
  assert.equal(io.pushes[0][0], owner);
  assert.equal(io.pushes[0][1].url, "/admin/learning-status");
  assert.equal(io.direct.length, 0);
  assert.equal((await last()).outcome, "PUSH_ACCEPTED");
  assert.equal((await query("SELECT count(*) FROM cron_run_logs WHERE details::text LIKE '%@%'")).rows[0].count, "0");
  await reset("partial");
  assert.equal((await notify(today,"monitor")).push, "PARTIAL");
  assert.equal(io.direct.length,0);
  await reset("throw");
  assert.equal((await notify(today,"save")).outcome, "LINE_ACCEPTED");
  assert.deepEqual(io.direct.map(a=>a[0]), ["bound-fixture"]);
  assert.ok((await notify(today,"monitor")).duplicate);
  assert.doesNotMatch(JSON.stringify(await last()),/bound-fixture|example.invalid|fixture push error/);
  await reset("quota");
  assert.equal((await notify(today,"save")).line, "MONTHLY_LIMIT");
  assert.ok((await notify(today,"save")).duplicate);
  io.mode = "accepted";
  assert.equal((await race("monitor")).filter(a => a.notified).length,1);
  assert.equal(io.direct.length,1);
  assert.equal(io.pushes.length,2);
  await reset("quota");
  await notify(today,"save");
  await race("monitor");
  assert.ok((await notify(today,"monitor")).duplicate);
  assert.equal(io.direct.length,2);
  assert.equal((await last()).outcome,"DELIVERY_FAILED");
  await reset("timeout");
  assert.equal((await notify(today,"save")).outcome,"UNCONFIRMED");
  assert.ok((await notify(today,"monitor")).duplicate);
  assert.equal(io.direct.length,1);
  await reset("accepted");
  await query("INSERT INTO cron_run_logs(route,status) VALUES ('/api/learning/save-daily','LINE_SUCCESS')");
  assert.ok((await notify(today,"monitor")).duplicate);
  assert.equal(io.pushes.length,0);
  await reset("accepted");
  assert.equal((await notify("2001-01-01","save")).outcome,"UNCONFIRMED");
  process.env.SIGNALX_LEARNING_OWNER_EMAIL = owner + ",second@example.invalid";
  assert.equal((await notify(today,"save")).outcome,"NO_OWNER");
  assert.equal(io.pushes.length+io.direct.length,0);
  process.env.SIGNALX_LEARNING_OWNER_EMAIL = owner;
  await reset("missing");
  await query("INSERT INTO line_user_bindings VALUES (gen_random_uuid(),$1,'second')",[owner]);
  assert.equal((await notify(today,"save")).line,"NOT_LINKED");
  assert.equal(io.direct.length,0);
  await reset("accepted");
  await query(`ALTER TABLE cron_run_logs ADD CONSTRAINT simulated_receipt_failure
    CHECK ((details->>'outcome') IS DISTINCT FROM 'PUSH_ACCEPTED')`);
  await notify(today,"save");
  assert.equal((await last()).outcome,"UNCONFIRMED");
  assert.ok((await notify(today,"monitor")).duplicate);
  assert.equal(io.pushes.length,1);
  console.log(JSON.stringify({ result:"PASS", isolated:true, parallel:8, accepted:1, realMessages:0,
    monitorOnlyRetry:true, noBlindRetry:true, fallback:true, duplicateBindingRejected:true, lostReceiptSuppressed:true }));
} finally {
  hook.deregister();
  delete globalThis.__sxAlert;
  await pool.end();
  try { await setup.query("DROP DATABASE " + dbName); } finally { await setup.end(); }
}
