"use client";
import {useState} from "react";
import {PURCHASE_REASONS, REVIEW_LABELS, reasonStats, type Reason, type PurchaseContext, type Review} from "@/app/lib/paperTradeJournal";

const yen = (n:number|null) => n===null?"—":`${n>0?"+":""}${Math.round(n).toLocaleString("ja-JP")}円`;
const date = (s:string|null) => s && Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString("ja-JP",{timeZone:"Asia/Tokyo"}) : "未取得";
export function ReasonPicker({reasons,setReasons,memo,setMemo,source}:{reasons:Reason[];setReasons:(v:Reason[])=>void;memo:string;setMemo:(v:string)=>void;source:Reason|null}){
 return <section className="mt-5 space-y-3 rounded-2xl border border-blue-100 bg-blue-50/50 p-3">
   <div className="flex items-center justify-between"><h3 className="font-black text-slate-900">購入理由</h3><span className="text-xs font-bold text-blue-700">{reasons.length}件選択・複数可</span></div>
   {source&&<p className="text-xs text-blue-700">{PURCHASE_REASONS[source]}から引き継ぎました。変更できます。</p>}
   <div className="grid grid-cols-2 gap-2">{(Object.entries(PURCHASE_REASONS) as [Reason,string][]).map(([key,label])=><label key={key} className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border px-2 py-2 text-xs font-bold ${reasons.includes(key)?"border-blue-500 bg-blue-100 text-blue-800":"border-slate-200 bg-white text-slate-700"}`}><input type="checkbox" className="h-4 w-4 shrink-0 accent-blue-600" checked={reasons.includes(key)} onChange={e=>setReasons(e.target.checked?[...reasons,key]:reasons.filter(r=>r!==key))}/>{label}</label>)}</div>
   <label className="block text-sm font-bold">購入メモ（任意）<textarea rows={2} maxLength={1000} value={memo} onChange={e=>setMemo(e.target.value)} placeholder="なぜ買う？ 期待する値動きなど" className="mt-1 w-full resize-y rounded-xl border border-slate-200 bg-white p-3 text-sm font-normal"/></label>
 </section>
}
export function ReasonBadges({context}:{context?:PurchaseContext|null}){
 return <div className="mt-2 flex flex-wrap gap-1">{context?.reasons.length?context.reasons.map(r=><span key={r} className="rounded-full bg-blue-50 px-2 py-1 text-[11px] font-bold text-blue-700">{PURCHASE_REASONS[r]}</span>):<span className="text-xs text-slate-500">{context?"理由未選択":"購入理由の記録なし（旧データ）"}</span>}</div>
}
export function JournalDetail({trade,onSaved}:{trade:{id:number;purchaseContext?:PurchaseContext|null;review?:Review|null;aiScore:number|null;aiLabel:string|null;startedAt:string;closedAt?:string|null};onSaved:(review:Review)=>void}){
 const c=trade.purchaseContext;
 const [judgment,setJudgment]=useState<Review["judgment"]>(trade.review?.judgment??"pending");
 const [memo,setMemo]=useState(trade.review?.memo??"");
 const [savedAt,setSavedAt]=useState(trade.review?.reviewedAt??null);
 const [busy,setBusy]=useState(false),[message,setMessage]=useState("");
 const elapsed=Math.max(0,Math.floor((Date.parse(trade.closedAt??new Date().toISOString())-Date.parse(trade.startedAt))/86400000));
 async function save(){
  setBusy(true);setMessage("");
  try{const r=await fetch("/api/paper-trades",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"review",id:trade.id,review:{judgment,memo}})});const j=await r.json();if(!r.ok||!j.trade?.review)throw new Error(j.error??"保存に失敗しました");setSavedAt(j.trade.review.reviewedAt);onSaved(j.trade.review);setMessage("振り返りを保存しました");}catch(e){setMessage(e instanceof Error?e.message:"保存に失敗しました")}finally{setBusy(false)}
 }
 return <div className="mt-4 space-y-3">
   <section className="rounded-2xl border border-blue-100 p-3 text-sm">
     <h3 className="font-black text-blue-800">購入時の記録</h3><ReasonBadges context={c}/>
     {c?.memo&&<p className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-slate-50 p-2">{c.memo}</p>}
     <dl className="mt-3 space-y-1 text-xs text-slate-600">
       <div className="flex justify-between gap-2"><dt>購入時AIスコア</dt><dd className="font-bold">{trade.aiScore??"未取得"} {trade.aiLabel??""}</dd></div>
       <div className="flex justify-between gap-2"><dt>経過日数（暦日）</dt><dd>{elapsed}日</dd></div>
       {c&&<><div className="flex justify-between gap-2"><dt>購入導線</dt><dd>{c.source?PURCHASE_REASONS[c.source]:"直接購入"}</dd></div><div className="flex justify-between gap-2"><dt>導線での表示順位</dt><dd>{c.sourceRank===null?"未取得":`${c.sourceRank}位`}</dd></div><div className="flex justify-between gap-2"><dt>保存スキャン日時</dt><dd>{date(c.scanUpdatedAt)}</dd></div><div className="flex justify-between gap-2"><dt>参照足の日時</dt><dd>{date(c.barTimestamp===null?null:new Date(c.barTimestamp*1000).toISOString())}</dd></div><div className="flex justify-between gap-2"><dt>RSI / 出来高倍率 / 騰落率</dt><dd>{c.rsi??"—"} / {c.volumeRatio??"—"} / {c.changePercent===null?"—":c.changePercent+"%"}</dd></div></>}
     </dl>
     {c?.sourceTitle&&<div className="mt-2 rounded-xl bg-slate-50 p-2"><p className="text-xs font-bold">{c.sourceTitle}</p><p className="mt-1 whitespace-pre-wrap break-words text-xs">{c.sourceDetail??"通知詳細未取得"}</p></div>}
     <p className="mt-2 text-xs text-slate-500">購入時に取得できた情報のみ固定保存。期間中の最大含み益・損は未計測です。</p>
   </section>
   <section className="rounded-2xl border p-3">
     <h3 className="text-sm font-black">購入判断の振り返り</h3>
     <label className="mt-2 block text-xs font-bold">自己評価<select value={judgment} onChange={e=>setJudgment(e.target.value as Review["judgment"])} className="mt-1 w-full rounded-xl border bg-white p-3 text-sm">{Object.entries(REVIEW_LABELS).map(([k,label])=><option key={k} value={k}>{label}</option>)}</select></label>
     <label className="mt-2 block text-xs font-bold">振り返りメモ<textarea maxLength={1000} rows={3} value={memo} onChange={e=>setMemo(e.target.value)} className="mt-1 w-full rounded-xl border p-3 text-sm font-normal" placeholder="次回に活かしたいこと"/></label>
     <button type="button" disabled={busy} onClick={()=>void save()} className="mt-2 w-full rounded-xl bg-blue-600 py-3 text-sm font-bold text-white disabled:opacity-50">{busy?"保存中…":"振り返りを保存"}</button>
     {savedAt&&<p className="mt-1 text-xs text-slate-500">最終保存：{date(savedAt)}</p>}{message&&<p role="status" className="mt-1 text-xs font-bold">{message}</p>}
   </section>
 </div>
}
export function ReasonPerformance({trades}:{trades:Parameters<typeof reasonStats>[0]}){
 const rows=reasonStats(trades);
 return <section className="rounded-2xl border p-4"><h3 className="font-black">購入理由別の確定成績</h3><p className="mt-1 text-xs text-slate-500">売却済み取引のみ。複数理由は各理由に1件ずつ計上するため合計は重複します。少数件の勝率は参考値です。</p>
 {rows.length===0?<p className="mt-3 text-sm text-slate-500">集計対象の取引がありません。</p>:<div className="mt-3 space-y-2">{rows.map(r=><div key={r.key} className="rounded-xl bg-slate-50 p-3"><div className="flex items-center justify-between gap-2"><p className="text-sm font-bold">{r.key==="unrecorded"?"理由未記録":PURCHASE_REASONS[r.key as Reason]}</p><p className="text-sm font-black">{r.count}件 / 勝率 {r.winRate.toFixed(1)}%</p></div><div className="mt-2 h-1.5 rounded-full bg-slate-200"><div className="h-full rounded-full bg-blue-500" style={{width:r.winRate+"%"}}/></div><dl className="mt-2 grid grid-cols-2 gap-1 text-xs"><div>累計 <b>{yen(r.total)}</b></div><div>平均 <b>{yen(r.avg)}</b></div><div>平均利益 {yen(r.avgWin)}</div><div>平均損失 {yen(r.avgLoss)}</div><div>最大損失 {yen(r.worst)}</div></dl></div>)}</div>}
 </section>
}
