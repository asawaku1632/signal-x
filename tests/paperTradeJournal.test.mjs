import test from "node:test";
import assert from "node:assert/strict";
import {normalizePurchase,normalizeReview,purchaseHref,sourceParams,reasonStats} from "../app/lib/paperTradeJournal.ts";
import {readFileSync} from "node:fs";
test("multiple reasons are deduplicated, validated and remain distinct from source",()=>{
 const c=normalizePurchase({reasons:["top5","top5","own","__proto__","INVALID"],source:"ranking",sourceRank:"2",memo:"  why  ",scanUpdatedAt:"2026-12-17T01:00:00Z",rsi:0,barTimestamp:1.8e9});
 assert.deepEqual(c.reasons,["top5","own"]);assert.equal(c.source,"ranking");assert.equal(c.sourceRank,2);assert.equal(c.memo,"why");assert.equal(c.rsi,0);assert.equal(c.barTimestamp,1.8e9);
});
test("legacy and missing evidence are not classified or invented",()=>{
 assert.equal(normalizePurchase(null),null);
 const c=normalizePurchase({source:"toString",sourceRank:1,barTimestamp:1e99,scanUpdatedAt:"bad",rsi:null,memo:"x".repeat(1500)});
 assert.deepEqual(c.reasons,[]);assert.equal(c.source,null);assert.equal(c.sourceRank,null);assert.equal(c.barTimestamp,null);assert.equal(c.scanUpdatedAt,null);assert.equal(c.rsi,null);assert.equal(c.memo.length,1000);
});
test("link preserves selected source and rank, uses fallback only when no known source",()=>{
 const src=new URLSearchParams(sourceParams("prime",3,"通知","内容&詳細"));
 const href=purchaseHref("6481",src,"analysis");
 const q=new URL(href,"https://example.test").searchParams;
 assert.equal(q.get("code"),"6481");assert.equal(q.get("source"),"prime");assert.equal(q.get("sourceRank"),"3");assert.equal(q.get("sourceDetail"),"内容&詳細");
 assert.equal(new URL(purchaseHref("6481",new URLSearchParams(),"technical"),"https://example.test").searchParams.get("source"),"technical");
});
test("review is independently validated and timestamped",()=>{
 const now=new Date("2026-12-17T00:00:00Z");
 assert.deepEqual(normalizeReview({judgment:"early",memo:" test "},now),{judgment:"early",memo:"test",reviewedAt:now.toISOString()});
 assert.equal(normalizeReview({judgment:"invalid"}),null);
});
test("closed-only reason stats, overlapping reasons, unrecorded and draws",()=>{
 const row=(reasons,exitPrice,status="CLOSED")=>({purchaseContext:reasons?normalizePurchase({reasons}):null,entryPrice:100,exitPrice,quantity:100,status});
 const result=reasonStats([row(["top5","ranking","ranking"],110),row(["ranking"],90),row(null,100),row(["top5"],200,"OPEN")]);
 const top=result.find(r=>r.key==="top5"),ranking=result.find(r=>r.key==="ranking"),legacy=result.find(r=>r.key==="unrecorded");
 assert.equal(top.count,1);assert.equal(top.total,1000);assert.equal(ranking.count,2);assert.equal(ranking.winRate,50);assert.equal(ranking.total,0);assert.equal(ranking.worst,-1000);assert.equal(legacy.count,1);assert.equal(legacy.total,0);
});
test("review update scoped by user, leaves purchase context immutable",()=>{
 const s=readFileSync(new URL("../app/lib/paperTrades.ts",import.meta.url),"utf8");
 assert.match(s,/SET review=\$3::jsonb,updated_at=now\(\) WHERE id=\$1 AND user_email=\$2/);
 assert.doesNotMatch(s,/UPDATE[^\n]*SET purchase_context/);
});
