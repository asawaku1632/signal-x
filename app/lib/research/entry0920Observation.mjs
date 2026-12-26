import {isTseTradingDate,resolveTseTradingDatesAfter} from "../technicalObservation/tseMarketCalendar.ts";
import {gatePhase,MORNING_FINAL_POLICY} from "./morningFinalCheck.mjs";
import {PRICE_REVIEW_AT} from "../learning/dailyCheckMarketGuard.ts";

// Independent per-symbol reference observations from after-close data. No
// morning signal, delivery, fill, portfolio selection or transaction costs.
const STUDY=Object.freeze({
  version:"FROZEN_NIGHT_0920_OHLC_V1",
  source:"YAHOO_5M_AFTER_CLOSE",
  evidence:"PRIOR_NIGHT_REFERENCE_ONLY",
  notificationVerified:false,fillVerified:false,
  shares:100,
  entryTime:"09:20",
});
const CHECKPOINTS=Object.freeze([9*60+30,10*60,11*60+30]);
// Convert each 100-share price to integer yen before subtracting thresholds.
// Keep feed rounding noise from changing a boundary decision.
const cost=price=>Math.round(price*STUDY.shares);
const positive=n=>Number.isFinite(n)&&n<PRICE_REVIEW_AT&&Number.isSafeInteger(cost(n))&&cost(n)>0;
function validPolicy(p){
  if(!p||typeof p!=="object"||Array.isArray(p))return false;
  const fields=["budgetYen","targetProfitYen","lossThresholdYen"];
  return Object.keys(p).length===fields.length&&fields.every(k=>Object.hasOwn(p,k)&&
    Number.isSafeInteger(p[k])&&p[k]>0&&p[k]<=2147483647)&&
    p.targetProfitYen<=p.budgetYen&&p.lossThresholdYen<=p.budgetYen;
}
const at=(day,time)=>Date.parse(day+"T"+time+":00+09:00");
const validDay=day=>typeof day==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(day)&&
  Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day;
const hhmm=m=>String(Math.floor(m/60)).padStart(2,"0")+":"+String(m%60).padStart(2,"0");
const validBar=b=>!!b&&b.invalidSourceTypes!==true&&positive(b.open)&&positive(b.high)&&positive(b.low)&&
  positive(b.close)&&b.low<=Math.min(b.open,b.close)&&b.high>=Math.max(b.open,b.close);

function matchesFreeze(tradeDate,priorDate,candidate,run){
  if(!validDay(tradeDate)||!validDay(priorDate)||run?.trade_date!==tradeDate||
    run.prior_date!==priorDate||run.policy_version!==MORNING_FINAL_POLICY||
    !Number.isInteger(candidate?.rank)||!Array.isArray(run.cohort)||!run.cohort.length||run.cohort.length>5||
    typeof run.frozen_at!=="string"||!/(Z|[+-]\d{2}:\d{2})$/.test(run.frozen_at))return false;
  const frozen=Date.parse(run.frozen_at);
  if(!Number.isFinite(frozen)||!validDay(run.frozen_at.slice(0,10)))return false;
  try {
    const gate=gatePhase(frozen,"freeze",isTseTradingDate);
    if(!gate.ok||gate.date!==priorDate)return false;
    if(resolveTseTradingDatesAfter(priorDate,1)[0]!==tradeDate)return false;
  } catch {
    return false;
  }
  const seen=new Set();
  for(const [index,row] of run.cohort.entries()){
    if(row?.rank!==index+1||typeof row.code!=="string"||!/^\d{4}$/.test(row.code)||
      seen.has(row.code)||!Number.isFinite(row.score)||row.score<85||row.score>100||
      !positive(row.referencePrice))return false;
    seen.add(row.code);
  }
  const row=run.cohort[candidate?.rank-1];
  return !!row&&candidate.rank===row.rank&&candidate.code===row.code&&
    candidate.score===row.score&&candidate.referencePrice===row.referencePrice;
}

// The existing HTTP response contains up to five days. Never substitute the
// most recent available day, reorder the evidence, or silently drop duplicates.
export function selectEntry0920DayBars(tradeDate,bars){
  if(!validDay(tradeDate)||!Array.isArray(bars))return [];
  const start=at(tradeDate,"00:00")/1000;
  return bars.filter(b=>Number.isSafeInteger(b?.time)&&b.time>=start&&b.time<start+86400);
}

/** Single-session, timestamped five-minute bars, in epoch seconds.
 * exitTime identifies the bucket, never an actual execution timestamp.
 * Only the continuous path up to the first hit is required. A later price
 * cannot turn a gap in the evidence into a win, loss or end-of-day close.
 */
export function evaluateEntry0920Observation(input){
  const {tradeDate,priorDate,candidate,frozenRun,bars,policy}=input??{};
  const base={...STUDY,status:"UNKNOWN",reason:null,entryPrice:null,
    exitTime:null,exitPrice:null,exitReason:null,pnl100:null};
  // A checkpoint is an alternative exit, never a change to the full-day
  // path. Preserve known snapshots. Carry the first hit or missing evidence
  // forward only into the remaining horizons.
  const checkpoints=[];
  const checkpoint=(minute,{status,reason,exitTime,exitPrice,exitReason,pnl100})=>
    ({time:hhmm(minute),status,reason,exitTime,exitPrice,exitReason,pnl100});
  const finish=result=>({...result,checkpoints:CHECKPOINTS.map((minute,i)=>
    checkpoints[i]??checkpoint(minute,result))});
  const unknown=(reason,atTime=null)=>finish({...base,reason,atTime});
  if(!validPolicy(policy))return unknown("INVALID_POLICY");
  const {budgetYen,targetProfitYen,lossThresholdYen}=policy;
  Object.assign(base,{budgetYen,targetProfitYen,lossThresholdYen});
  if(!matchesFreeze(tradeDate,priorDate,candidate,frozenRun))return unknown("UNVERIFIED_FREEZE");
  if(candidate.referencePrice*STUDY.shares>budgetYen)
    return finish({...base,status:"OVER_BUDGET",reason:"PRIOR_BUDGET"});
  if(!Array.isArray(bars)||!bars.length)return unknown("MISSING_BARS");

  const start=at(tradeDate,"00:00")/1000;
  const byMinute=new Map();
  let previous=-1,invalidFrom=Infinity;
  for(const bar of bars){
    if(!Number.isSafeInteger(bar?.time)||bar.time<start||bar.time>=start+86400){
      invalidFrom=Math.min(invalidFrom,previous+5);
      continue;
    }
    const m=(bar.time-start)/60;
    if(m%5!==0||m<=previous){
      invalidFrom=Math.min(invalidFrom,Math.floor(m/5)*5);
      continue;
    }
    previous=m;
    byMinute.set(m,bar);
  }
  if(invalidFrom<=9*60+20)return unknown("INVALID_BAR_SEQUENCE",STUDY.entryTime);
  const entry=byMinute.get(9*60+20);
  if(!validBar(entry))return unknown("MISSING_OR_INVALID_BAR",STUDY.entryTime);
  const entryCost=cost(entry.open);
  base.entryPrice=entryCost/STUDY.shares;
  if(entry.open*STUDY.shares>budgetYen)
    return finish({...base,status:"OVER_BUDGET",reason:"ENTRY_BUDGET"});
  const target=entryCost+targetProfitYen;
  const stop=entryCost-lossThresholdYen;
  const settled=(minute,exitCost,exitReason)=>({...base,status:"OBSERVED",
    exitTime:hhmm(minute),exitPrice:exitCost/STUDY.shares,exitReason,pnl100:exitCost-entryCost});

  for(const [from,to] of [[9*60+20,11*60+25],[12*60+30,15*60+25]]){
    for(let m=from;m<=to;m+=5){
      if(m>=invalidFrom)return unknown("INVALID_BAR_SEQUENCE",hhmm(m));
      const bar=byMinute.get(m);
      if(!validBar(bar))return unknown("MISSING_OR_INVALID_BAR",hhmm(m));
      const hitTarget=cost(bar.high)>=target,hitStop=cost(bar.low)<=stop;
      if(hitTarget&&hitStop)return unknown("AMBIGUOUS_BAR",hhmm(m));
      if(hitStop)return finish(settled(m,Math.min(cost(bar.open),stop),"STOP_LOSS"));
      if(hitTarget)return finish(settled(m,target,"TAKE_PROFIT"));
      // At 09:30 only the 09:25 bar has closed. The price of the 09:30
      // bar may affect later outcomes but never this observation.
      if(CHECKPOINTS.includes(m+5)){
        checkpoints.push(checkpoint(m+5,settled(m+5,cost(bar.close),"CHECKPOINT_CLOSE")));
      }
    }
  }
  // An actual 15:30 closing observation is mandatory for unresolved paths.
  // No 15:25 proxy close. A gap through the stop retains the worse price.
  const auction=15*60+30;
  if(auction>=invalidFrom)return unknown("INVALID_BAR_SEQUENCE","15:30");
  const last=byMinute.get(auction);
  if(!positive(last?.close)||last.invalidSourceTypes===true)
    return unknown("MISSING_OR_INVALID_CLOSE","15:30");
  const close=cost(last.close);
  if(close>=target)return finish(settled(auction,target,"TAKE_PROFIT"));
  if(close<=stop)return finish(settled(auction,close,"STOP_LOSS"));
  return finish(settled(auction,close,"CLOSE"));
}
