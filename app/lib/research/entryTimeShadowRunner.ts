import "server-only";
import pool from "@/app/lib/postgres";
import {isTseTradingDate} from "@/app/lib/technicalObservation/tseMarketCalendar";
import {ENTRY_TIME_SHADOW_VERSION, jstParts, selectPriorDayCandidates, evaluateEntryTimes} from "./entryTimeShadow.mjs";
import {evaluateEntry0920Observation,selectEntry0920DayBars} from "./entry0920Observation.mjs";
import {MORNING_FINAL_POLICY} from "./morningFinalCheck.mjs";
import {evaluateExitTimeStudy} from "./exitTimingStudy.mjs";
import {captureHoldingEntryAnchors} from "./nightTimingHolding.mjs";

type SavedSignal = {code:string;name:string;score:number|string;price:number|string};
type FrozenSignal = {code:string;name:string;score:number;referencePrice:number;rank:number};
type Candle = {time:number;open:number|null;high:number|null;close:number|null;low:number|null;
  invalidSourceTypes:boolean};
const MAX_CODES=5;
const YAHOO_TIMEOUT_MS=8_000;

function previousTradingDate(today:string) {
  const t=Date.parse(today+"T00:00:00Z");
  for(let offset=1;offset<=7;offset++){
    const day=new Date(t-offset*86_400_000).toISOString().slice(0,10);
    if(isTseTradingDate(day)) return day;
  }
  throw Error("PREVIOUS_TRADING_DATE_UNRESOLVED");
}
function allowedStudyTime(now:Date) {
  const j=jstParts(now);
  let trading=false;
  try {trading=isTseTradingDate(j.date);}catch {return {ok:false,date:j.date,reason:"CALENDAR_UNAVAILABLE"};}
  if(!trading) return {ok:false,date:j.date,reason:"TSE_CLOSED"};
  if(j.minute<16*60+35||j.minute>=18*60) return {ok:false,date:j.date,reason:"OUTSIDE_AFTER_CLOSE_WINDOW"};
  return {ok:true,date:j.date,reason:"OK"};
}

async function yahooIntraday(code:string):Promise<Candle[]> {
  if(!/^[0-9]{4}$/.test(code)) throw Error("INVALID_CODE");
  const endpoint="https://query1.finance.yahoo.com/v8/finance/chart/"+encodeURIComponent(code+".T")+"?range=5d&interval=5m";
  const res=await fetch(endpoint,{cache:"no-store",headers:{"User-Agent":"Mozilla/5.0"},
    signal:AbortSignal.timeout(YAHOO_TIMEOUT_MS)});
  if(!res.ok) throw Error("YAHOO_UNAVAILABLE");
  const json=await res.json();
  const result=json?.chart?.result?.[0];
  const times:number[]=result?.timestamp??[];
  const q=result?.indicators?.quote?.[0];
  if(!Array.isArray(times)||!q||times.length<20) throw Error("INVALID_YAHOO_BARS");
  return times.slice(-500).map((time,index,array)=>{
    const realIndex=times.length-array.length+index;
    // Keep legacy conversions intact. The 09:20 observation rejects coercions
    // such as Number(true) and Number([2000]) before classifying a price.
    const invalidSourceTypes=typeof time!=="number"||
      [q.open,q.close,q.low,q.high].some(column=>{
        const value=column?.[realIndex];
        return !Array.isArray(column)||(value!=null&&typeof value!=="number");
      });
    const open=Number(q.open?.[realIndex]);
    const close=Number(q.close?.[realIndex]);
    const low=Number(q.low?.[realIndex]);
    const high=Number(q.high?.[realIndex]);
    return {time:Number(time),invalidSourceTypes,open:Number.isFinite(open)&&open>0?open:null,
      close:Number.isFinite(close)&&close>0?close:null,
      low:Number.isFinite(low)&&low>0?low:null,
      high:Number.isFinite(high)&&high>0?high:null};
  });
}

/** POST-CONFIRMED 16:45 JST only. One daily claim precedes all requests.
 * Archive is research-isolated; never calls scan, scores, orders or alerts.
 */
export async function runEntryTimeShadowDaily(now=new Date()) {
  const preflight=allowedStudyTime(now);
  if(!preflight.ok) return {success:true,skipped:true,date:preflight.date,reason:preflight.reason};
  const date=preflight.date;
  const priorDate=previousTradingDate(date);
  const {rows}=await pool.query<SavedSignal>(
    "SELECT code,name,score,price FROM public.daily_stock_results WHERE date=$1 AND score>=85 AND price>0 AND code ~ '^[0-9]{4}$' ORDER BY score DESC,code ASC LIMIT 5",
    [priorDate]
  );
  const cohort:FrozenSignal[]=selectPriorDayCandidates(rows);
  if(!cohort.length) return {success:true,skipped:true,date,priorDate,reason:"NO_FROZEN_PRIOR_DAY_SIGNALS"};
  // Freeze the prior-session Momentum candidates before requesting any candles.
  // The cutoff is before the session opens, even though this job runs after close.
  const {rows: momentumCodes}=await pool.query<{code:string}>(`
    SELECT code
    FROM public.momentum_memory_observations
    WHERE trade_date=$1::date AND observation_flag AND validation_mode='FORWARD'
      AND code ~ '^[0-9]{4}$'
      AND created_at < (($2::date + time '09:00') AT TIME ZONE 'Asia/Tokyo')
    GROUP BY code
    ORDER BY max(research_score) DESC NULLS LAST, code
    LIMIT 5
  `,[priorDate,date]).catch((error: unknown)=>{
    console.warn("optional Momentum cohort unavailable",error);
    return {rows:[] as {code:string}[]};
  });
  // A claim caps the additional research requests at five per session.
  const claim=await pool.query<{trade_date:string}>(
    "INSERT INTO public.entry_time_shadow_runs (trade_date,prior_date,policy_version,cohort,results) VALUES ($1::date,$2::date,$3,$4::jsonb,$5::jsonb) ON CONFLICT (trade_date) DO NOTHING RETURNING trade_date::text",
    [date,priorDate,ENTRY_TIME_SHADOW_VERSION,JSON.stringify(cohort),JSON.stringify([{momentum915:{codes:momentumCodes.map(row=>row.code),state:"CLAIMED"}}])]
  );
  if(!claim.rows.length) return {success:true,skipped:true,date,reason:"ALREADY_CLAIMED"};
  try {
    // The legacy top five are re-read after close. Only an independently
    // frozen match can support the optional 09:20 observation.
    const freezeQuery={
      text:"SELECT trade_date::text,prior_date::text,policy_version,to_json(frozen_at) AS frozen_at,cohort, "+
        "(SELECT json_build_object('budgetYen',budget_yen,'targetProfitYen',target_profit_yen,"+
        "'lossThresholdYen',loss_threshold_yen) FROM signalx_research_private.entry_observation_policy "+
        "WHERE singleton AND configured_at < (($1::date + TIME '09:00') AT TIME ZONE 'Asia/Tokyo')) AS policy "+
        "FROM public.morning_final_check_runs WHERE trade_date=$1::date AND prior_date=$2::date AND policy_version=$3 "+
        "AND created_at < ((trade_date + TIME '09:00') AT TIME ZONE 'Asia/Tokyo')",
      values:[date,priorDate,MORNING_FINAL_POLICY],query_timeout:2_000,
    };
    let frozenRun:{policy?:unknown}|null=null;
    try {
      const {rows}=await pool.query(freezeQuery);
      if(rows.length===1)frozenRun=rows[0];
    } catch {
      console.warn("optional 09:20 night freeze unavailable");
    }
    const observation=(candidate:FrozenSignal,candles:Candle[])=>{
      try {
        return {entry0920Observation:evaluateEntry0920Observation({
          tradeDate:date,priorDate,candidate,frozenRun,policy:frozenRun?.policy,
          bars:selectEntry0920DayBars(date,candles),
        })};
      } catch {
        console.warn("optional 09:20 observation unavailable",candidate.code);
        return {};
      }
    };
    const candleRequests=new Map<string,Promise<Candle[]>>();
    const candlesFor=(code:string)=>{
      const existing=candleRequests.get(code);
      if(existing) return existing;
      const request=yahooIntraday(code);
      candleRequests.set(code,request);
      return request;
    };
    const results=await Promise.all(cohort.slice(0,MAX_CODES).map(async signal=>{
      try {
        const candles=await candlesFor(signal.code);
        const original={...evaluateEntryTimes(date,signal,candles),...observation(signal,candles)};
        // Optional entry-price record: reuse the SAME Yahoo response and frozen
        // candidate. Missing 09:15 or a helper failure stays missing; never
        // disrupt the existing 16:45 closing study.
        let holdingAnchors=null;
        try {
          holdingAnchors=captureHoldingEntryAnchors(date,signal.code,candles);
        } catch(error) {
          console.warn("optional night holding anchors unavailable",signal.code,error);
        }
        const extended=holdingAnchors?{...original,holdingAnchors}:original;
        // Optional additive shadow: same frozen cohort / same 5 market-data requests.
        // Any new evaluator error must not disrupt legacy 16:45 saved outcomes.
        try {
          const exitTimeStudy=evaluateExitTimeStudy(date,signal,candles);
          return {...extended,exitTimeStudy};
        } catch (error) {
          console.warn("exit timing optional study unavailable",signal.code,error);
          return extended;
        }
      }catch(e) {
        return {code:signal.code,name:signal.name,rank:signal.rank,
          priorScore:signal.score,priorReferencePrice:signal.referencePrice,
          date,closePrice:null,complete:false,entries:[],...observation(signal,[]),
          error:e instanceof Error?e.message:"YAHOO_UNKNOWN"};
      }
    }));
    const momentumAnchors=await Promise.all(momentumCodes.map(async ({code})=>{
      try {
        const candles=await candlesFor(code);
        const anchors=captureHoldingEntryAnchors(date,code,candles);
        const price=anchors?.entries.find(entry=>entry.time==="09:15")?.price??null;
        return {code,price,reason:price===null?"MISSING_0915_BAR":null};
      } catch(error) {
        return {code,price:null,reason:error instanceof Error?error.message:"YAHOO_UNKNOWN"};
      }
    }));
    const momentum915={version:"MOMENTUM_0915_AFTER_CLOSE_V1",priorDate,date,
      source:"YAHOO_5M_OPEN_AFTER_CLOSE",capturedAt:new Date().toISOString(),anchors:momentumAnchors};
    const archivedResults=results.map((row,index)=>index===0?{...row,momentum915}:row);
    const done=results.filter(x=>x.complete).length;
    const status=done===cohort.length?"COMPLETE":"PARTIAL";
    await pool.query(
      "UPDATE public.entry_time_shadow_runs SET results=$2::jsonb,status=$3,finished_at=now(),note=$4 WHERE trade_date=$1::date AND status='CLAIMED'",
      [date,JSON.stringify(archivedResults),status,done+"/"+cohort.length+" complete; no automatic retries"]
    );
    return {success:true,skipped:false,date,priorDate,status,sampled:done,requested:cohort.length};
  }catch(error){
    await pool.query(
      "UPDATE public.entry_time_shadow_runs SET status='FAILED',finished_at=now(),note=$2 WHERE trade_date=$1::date AND status='CLAIMED'",
      [date,error instanceof Error?error.message:"RESEARCH_ERROR"]
    ).catch(()=>undefined);
    return {success:false,skipped:false,date,status:"FAILED",error:"RESEARCH_ARCHIVE_UNAVAILABLE"};
  }
}
