// Node 24. Run ONLY on an expendable local PostgreSQL cluster with the
// repository dependencies. The isolated test DB and NOLOGIN roles are
// disposable. Never use DATABASE_URL, real market rows, LINE or live scans.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { mock } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Client, Pool } from "pg";

const { PGHOST, PGPORT, PGUSER, PGPASSWORD } = process.env;
if (PGHOST !== "127.0.0.1" || PGPORT !== "55437" || !PGUSER || !PGPASSWORD || process.env.DATABASE_URL) {
  throw new Error("Require disposable 127.0.0.1:55437 cluster without DATABASE_URL");
}
const config = { host: PGHOST, port: Number(PGPORT), user: PGUSER, password: PGPASSWORD, ssl: false,
  connectionTimeoutMillis: 4000, statement_timeout: 15000, options: "-c timezone=UTC -c search_path=public" };
const database = "sx_journal_" + randomUUID().replaceAll("-", "");
const setup = new Client({ ...config, database: "postgres" });
await setup.connect();
try {
  await setup.query("CREATE DATABASE " + database + " TEMPLATE template0");
} finally { await setup.end(); }
const pool = new Pool({ ...config, database, max: 5 });
const observer = new Client({ ...config, database });
const query = (sql, values) => observer.query(sql, values);
const one = async (sql, values) => (await query(sql, values)).rows[0];
const size = 952;
const day = "2026-01-05";
const sourceAt = day + "T06:35:34.524Z";
const table = "signalx_learning_recovery.learning_recovery_inputs";
const tables = ["pattern_learning_logs", "experience_learning_logs", "market_learning_logs",
  "sector_learning_logs", "pattern_forward_observations"];
const sample = Array.from({length: size}, (_, i) => ({
  code: String(1000 + i), name: "検証データ" + i, score: 54, aiPower: 56, price: 123.45 + i,
  changePercent: 1.25, patternKey: "fixture", latestBarTimestamp: 1767594000, dataSource: "intraday",
  patternLearning: {rsiBand:"MID",trendKey:"RISING",ema20Key:"UP",vwapKey:"UP",macdKey:"MID"},
  patternObservations: [{id:"p",name:"試験",direction:"BUY",confidence:0.9,score:2}],
}));
const state = { scans: 0, lines: 0, pool, size, sample };
const load = async () => {
  globalThis.__sxRecoveryTest = state;
  const mods = new Map([
    ["@/app/lib/postgres", "export default io.pool"],
    ["@/app/lib/learning/learningAlert", "export const notifyLearningFailure = async () => { io.lines++; return { notified: true, duplicate: false }; }"],
    ["@/app/lib/admin", "export const getAdminSession = async () => ({isAdmin:false})"],
    ["@/app/lib/learning/scanEngine", "export const getFallbackTotalStockList = () => io.size"],
  ]);
  const hook = registerHooks({
    resolve(id, context, next) {
      if (id === "./postgres" && context.parentURL?.endsWith("/cronRunLog.ts")) id = "@/app/lib/postgres";
      if (mods.has(id)) return {url:"data:text/javascript," +
        encodeURIComponent("const io = globalThis.__sxRecoveryTest;" + mods.get(id)),shortCircuit:true};
      if (id.startsWith("@/")) return {url:new URL("../../"+id.slice(2)+".ts",import.meta.url).href,shortCircuit:true};
      return next(id === "next/server" ? "next/server.js" : id, context);
    },
  });
  try {
    const { GET } = await import("../../app/api/learning/save-daily/route.ts");
    const { GET: lite } = await import("../../app/api/learning/save-daily-lite/route.ts");
    const { saveCronRunLog } = await import("../../app/lib/cronRunLog.ts");
    await saveCronRunLog({ route: "/fixture", status: "STARTED" });
    const { GET: monitor } = await import("../../app/api/cron/learning-save-monitor/route.ts");
    return { GET, lite, monitor };
  } finally { hook.deregister(); }
};
async function seed() {
  for (const role of ["anon","authenticated","service_role","postgres"]) {
    const found = await one("select rolcanlogin,rolbypassrls,rolsuper from pg_roles where rolname=$1",[role]);
    if (!found) await query("CREATE ROLE " + role + " NOLOGIN");
    else if (role !== "postgres") assert.deepEqual(found, {rolcanlogin:false,rolbypassrls:false,rolsuper:false});
  }
  await query(`
    CREATE TABLE daily_stock_results(id text PRIMARY KEY,date text,code text,name text,score numeric,price float8,
      result text,created_at timestamp,checked_at timestamp,next_price float8,change_percent float8);
    CREATE TABLE pattern_learning_logs(trade_date date,code text,name text,pattern_key text,rsi_band text,
      macd_key text,vwap_key text,ema20_key text,trend_key text,ai_power int,entry_price float8);
    CREATE TABLE experience_learning_logs(experience_key text,trade_date date,code text,pattern_key text,
      sector_key text,market_pattern text,result text,ai_power int,trade_year int,trade_month int,trade_day int,
      weekday int,month_phase text,season_key text);
    CREATE TABLE market_learning_logs(trade_date date,nikkei numeric,topix numeric,usd_jpy numeric,vix numeric,
      market_trend text,market_score int,market_comment text,market_pattern text,total_count int,win_count int,
      lose_count int,hold_count int,judged_count int,win_rate numeric,ai_bonus int,confidence int);
    CREATE TABLE sector_learning_logs(trade_date date,sector_key text,sector_name text,total_count int,win_count int,
      lose_count int,hold_count int,judged_count int,win_rate numeric,ai_bonus int,confidence int,
      average_ai_power numeric,average_change numeric(8,2));
    CREATE TABLE fault (kind text);
    CREATE FUNCTION refuse_test_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME = 'cron_run_logs' THEN
        IF NEW.status='SAVE_SUCCESS' THEN PERFORM pg_advisory_xact_lock(77403); END IF;
        IF EXISTS (SELECT 1 FROM fault WHERE kind=NEW.status) THEN RAISE EXCEPTION 'receipt refused'; END IF;
      ELSIF EXISTS (SELECT 1 FROM fault WHERE kind='forward') THEN
        RAISE EXCEPTION 'forward refused';
      END IF;
      RETURN NEW;
    END $$;
  `);
  for (const path of ["scripts/migrations/20260810_create_cron_execution_locks.sql",
    "supabase/migrations/20261007_create_pattern_forward_learning.sql",
    "supabase/migrations/20261009_create_daily_result_price_provenance.sql",
    "supabase/migrations/20261226000000_learning_recovery_inputs.sql"]) {
    await query(readFileSync(path,"utf8"));
  }
  await query(`CREATE TRIGGER reject_observations BEFORE INSERT ON pattern_forward_observations
    FOR EACH ROW EXECUTE FUNCTION refuse_test_write();
    CREATE TRIGGER reject_receipt BEFORE INSERT ON cron_run_logs
    FOR EACH ROW EXECUTE FUNCTION refuse_test_write();`);
}
async function invoke(handler, auth = true) {
  const response = await handler(new Request("https://fixture.invalid/api/learning/save-daily", {
    headers: auth ? {authorization:"Bearer " + process.env.CRON_SECRET} : {},
  }));
  return { status: response.status, ...await response.json() };
}
const total = async name => (await one("SELECT count(*)::int n FROM " + name)).n;
async function checkEmpty() {
  for (const name of tables) assert.equal(await total(name),0,name);
}
async function permissions() {
  for (const role of ["anon","authenticated","service_role"]) {
    await query("SET ROLE " + role);
    try {
      const refused = {code:"42501"};
      if (role !== "service_role") {
        await assert.rejects(query("SELECT * FROM " + table),refused);
        await assert.rejects(query("INSERT INTO " + table + " DEFAULT VALUES"),refused);
      } else {
        assert.equal(await total(table),1);
        await query("BEGIN");
        await query(`INSERT INTO ${table} (trade_date,run_id,source_at,digest,input_text)
           VALUES ('2025-01-06',gen_random_uuid(),'2025-01-06T06:00Z',repeat('f',64),'fixture')`);
        assert.equal(await total(table),2);
        await query("ROLLBACK");
        await assert.rejects(query("UPDATE " + table + " SET digest=digest WHERE false"),refused);
        await assert.rejects(query("DELETE FROM " + table + " WHERE false"),refused);
        await assert.rejects(query("TRUNCATE " + table),refused);
      }
    } finally { await query("RESET ROLE"); }
  }
}
async function reset(fault) {
  // Synthetic, private database created in this process only.
  assert.equal((await one("select current_database() db")).db, database);
  await query("TRUNCATE " + [...tables,table,"cron_run_logs","daily_stock_results",
    "daily_result_price_provenance","fault"].join(","));
  if (fault) await query("INSERT INTO fault VALUES($1)", [fault]);
}
const realFetch = globalThis.fetch;
const secret = process.env.CRON_SECRET;
try {
  await observer.connect();
  process.env.CRON_SECRET = randomUUID();
  mock.timers.enable({ apis:["Date"], now:Date.parse(day+"T06:36:10Z") });
  globalThis.fetch = async url => {
    assert.equal(String(url),"https://fixture.invalid/api/scan?limit=1000");
    state.scans++;
    return Response.json({status:"fresh",updatedAt:sourceAt,stocks:state.sample});
  };
  const { GET, lite, monitor } = await load();
  const check = async (auth = true) => {
    const res = await monitor(new Request("https://fixture.invalid/api/cron/learning-save-monitor", {
      headers: auth ? {authorization: "Bearer " + process.env.CRON_SECRET} : {},
    }));
    const body = await res.json();
    return { http: res.status, ...body };
  };
  await seed();
  assert.equal((await invoke(lite,false)).status,401);
  assert.equal(state.scans,0);
  await query("INSERT INTO fault VALUES('forward'); SELECT pg_advisory_lock(77403)");
  const first = invoke(GET);
  try {
    let waited = false;
    for (let i=0;i<150;i++) {
      if ((await one("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=77403 AND NOT granted) ok")).ok) {
        waited = true; break;
      }
      await pause(20);
    }
    assert.ok(waited,"first run must be blocked inside the receipt transaction");
    assert.equal(await total("daily_stock_results"),0);
    assert.equal(await total(table),0);
    assert.equal((await invoke(lite)).reason,"ALREADY_RUNNING");
  } finally { await query("SELECT pg_advisory_unlock(77403)"); }
  const failed = await first;
  assert.match(failed.failureReason,/forward refused/);
  assert.equal(await total("daily_stock_results"),size);
  assert.equal(await total(table),1);
  await checkEmpty();
  await permissions();
  const bytes = await one(`SELECT octet_length(input_text) AS raw,pg_column_size(input_text) AS stored FROM ${table}`);
  const original = await one("SELECT * FROM " + table);
  await query("UPDATE fault SET kind='COMPLETED'");
  assert.match((await invoke(GET)).failureReason,/receipt refused/);
  await checkEmpty();
  await query("DELETE FROM fault");
  const restored = await invoke(GET);
  assert.equal(restored.recoveredFromOriginal,true,JSON.stringify(restored));
  assert.equal(restored.sourceRunId,failed.runId);
  assert.equal((await invoke(lite)).skipped,true);
  assert.equal(state.scans,1);
  assert.deepEqual(await one("SELECT * FROM " + table),original);
  for (const name of tables) assert.ok(await total(name)>0);
  for (const name of [tables[0],tables[1],tables[4]]) assert.equal(await total(name),size);
  assert.equal((await one("SELECT count(*)::int n FROM cron_run_logs WHERE status='COMPLETED'")).n,1);
  // Real authenticated 16:25 monitor. Simulate 15:35 save failure; a prior
  // alert must not suppress restoration. Do not invoke the stock scan twice.
  const failedDay = async () => {
    mock.timers.setTime(Date.parse(day + "T06:36:10Z"));
    await reset("forward");
    const initial = await invoke(GET);
    assert.match(initial.failureReason,/forward refused/);
    await query("DELETE FROM fault");
    mock.timers.setTime(Date.parse(day + "T07:25:00Z"));
    return { initial, scans: state.scans, lines: state.lines };
  };
  const run = await failedDay();
  assert.equal((await check(false)).http,401);
  await checkEmpty();
  const recovery = await check();
  assert.equal(recovery.http,200,JSON.stringify(recovery));
  assert.equal(recovery.status.recovery.state,"RESTORED",JSON.stringify(recovery));
  assert.equal(recovery.status.recovery.attempted,true);
  assert.equal(recovery.status.recovery.originalRunId,run.initial.runId);
  assert.equal(recovery.status.health,"ok");
  assert.equal(recovery.status.previousBusinessDay,null);
  assert.equal(recovery.status.latestCron.details.dailyRowsAdded,0);
  assert.equal((await check()).status.recovery.state,"RESTORED");
  assert.equal(await total("daily_stock_results"),size);
  assert.equal(await total(tables[4]),size);
  assert.equal(state.scans,run.scans);
  assert.equal(state.lines,run.lines);
  const automaticCount = async () => (await one(`SELECT count(*)::int AS n FROM cron_run_logs
    WHERE status='STARTED' AND details->>'automaticRecovery'='true'`)).n;
  assert.equal(await automaticCount(),1);

  // A process can stop without emitting an ERROR. Exercise the grace
  // period with a committed snapshot and no success or error record.
  const stalled = await failedDay();
  await query("DELETE FROM cron_run_logs WHERE status IN ('ERROR','LINE_SUCCESS')");
  await query("UPDATE cron_run_logs SET created_at='2026-01-05T06:37:00Z'");
  assert.equal((await check()).status.recovery.state,"RESTORED");
  assert.equal(state.scans,stalled.scans);
  assert.equal(state.lines,stalled.lines);
  assert.equal(await automaticCount(),1);

  const altered = await failedDay();
  await query("UPDATE daily_stock_results SET price = price + 1 WHERE code='1000'");
  assert.equal((await check()).status.recovery.state,"RETRY_UNCONFIRMED");
  assert.equal((await check()).status.recovery.state,"RETRY_UNCONFIRMED");
  assert.equal(await automaticCount(),1);
  assert.equal(state.scans,altered.scans);
  await checkEmpty();
  const empty = await failedDay();
  await query("DELETE FROM daily_stock_results");
  assert.equal((await check()).status.recovery.state,"NO_DAILY");
  assert.equal(await automaticCount(),0);
  assert.equal(state.scans,empty.scans);
  await checkEmpty();

  await failedDay();
  mock.timers.setTime(Date.parse("2026-01-06T07:25:00Z"));
  assert.equal((await check()).status.recovery.state,"NO_DAILY");
  assert.equal(await automaticCount(),0);
  await checkEmpty();
  mock.timers.setTime(Date.parse(day+"T06:36:10Z"));
  await reset("SAVE_SUCCESS");
  const noProof = await invoke(GET);
  assert.equal(noProof.recoveryInput,"RECEIPT_UNAVAILABLE");
  assert.equal(await total(table),0);
  assert.equal(await total("daily_stock_results"),size);
  assert.equal(await total(tables[4]),size);
  await reset();
  state.sample = [{...sample[0],changePercent:3999999.68},...sample.slice(1)];
  const partial = await invoke(GET);
  assert.equal(partial.status,409);
  assert.equal(partial.partial,true);
  assert.equal(await total("daily_stock_results"),size);
  assert.equal(await total(tables[4]),size-1);
  assert.equal(await total(table),1);
  assert.equal((await invoke(GET)).status,409);
  const quarantine = (await check()).status.recovery;
  assert.equal(quarantine.state,"PARTIAL");
  assert.equal(quarantine.excluded,1);
  assert.equal(quarantine.captured,true);
  assert.equal(await automaticCount(),0);
  await reset();
  state.sample = sample;
  await query("ALTER SCHEMA signalx_learning_recovery RENAME TO disabled_recovery");
  assert.equal((await invoke(GET)).recoveryInput,"UNAVAILABLE");
  assert.equal(await total("daily_stock_results"),size);
  assert.equal(await total(tables[4]),size);
  console.log(JSON.stringify({result:"PASS",version:(await one("SHOW server_version")).server_version,
    synthetic:size, bytes, roles:3, isolated:true, concurrentSkip:true, rollbackOnCompletionError:true,
    singleScanReplay:true, scheduledRetry:true, tamperRefused:true, noCrossDate:true, missingJournalFallback:true, partial:size-1}));
} finally {
  globalThis.fetch = realFetch;
  mock.timers.reset();
  if (secret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET=secret;
  delete globalThis.__sxRecoveryTest;
  await pool.end();
  await observer.end();
}
