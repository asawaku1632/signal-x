"use client";

import Image from "next/image";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import BottomNav from "@/app/components/BottomNav";
import {
  dashboardLearning, dashboardScan, type DashboardScan, type LearningSummary,
} from "./dashboardResilience";

const scanMessage = {
  loading: "読み込み中...",
  preparing: "市場データ準備中です。",
  error: "市場データを取得できませんでした。",
  empty: "表示できる銘柄がありません。",
  fresh: "",
  saved: "",
};

export default function HomePage() {
  const router = useRouter();
  const { data: session } = useSession();
  const [searchText, setSearchText] = useState("");
  const [scan, setScan] = useState<DashboardScan>({ status: "loading", stocks: [] });
  const [requestId, setRequestId] = useState(0);
  const [learningData, setLearningData] = useState<LearningSummary | null>();
  const [weekend, setWeekend] = useState(false);

  // Static HTML and the first client render must agree, even if the build
  // and the visit are on opposite sides of the weekend.
  useEffect(() => {
    function updateWeekend() {
      const now = Date.now();
      const jst = new Date(now + 9 * 60 * 60_000);
      const day = jst.getUTCDay();
      const minutes = jst.getUTCHours() * 60 + jst.getUTCMinutes();
      setWeekend((day === 5 && minutes >= 17 * 60) || day === 6 || day === 0 ||
        (day === 1 && minutes < 9 * 60 + 10));
      timer = setTimeout(updateWeekend, 60_000 - now % 60_000);
    }
    let timer = setTimeout(updateWeekend, 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function loadScan() {
      try {
        const response = await fetch("/api/scan?limit=100&top=100", { cache: "no-store", signal });
        const payload = response.status === 200 ? await response.json() : null;
        if (!signal.aborted) setScan(dashboardScan(response.status, payload));
      } catch {
        if (!signal.aborted) setScan({ status: "error", stocks: [] });
      }
    }
    void loadScan();
    return () => controller.abort();
  }, [requestId]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function loadLearning() {
      try {
        const response = await fetch("/api/learning/dashboard", { cache: "no-store", signal });
        const payload = response.ok ? await response.json() : null;
        if (!signal.aborted) setLearningData(dashboardLearning(response.status, payload));
      } catch {
        if (!signal.aborted) setLearningData(null);
      }
    }
    void loadLearning();
    return () => controller.abort();
  }, []);

  function retryScan() {
    setScan({ status: "loading", stocks: [] });
    setRequestId(id => id + 1);
  }

  const { stocks } = scan;
  const saved = scan.status === "saved";
  const aiSummary = {
    sRank: stocks.filter(s => s.score >= 95).length,
    buyCandidates: stocks.filter(s => s.score >= 85).length,
    wBottom: stocks.filter(s => s.patternSignal === "W_BOTTOM_BREAK").length,
    volumeHot: stocks.filter(s => (s.volumeRatio ?? 1) >= 2).length,
  };

  return (
    <main className="min-h-screen bg-[#f7f9fc] text-slate-900 pb-24">
      <div className="mx-auto max-w-md px-3 pt-2 lg:max-w-6xl lg:px-6 lg:pt-5">
        <header className="flex items-center justify-between mb-3 lg:mb-5">
          <div>
            <div className="text-3xl font-black">SIGNAL<span className="text-blue-600">X</span></div>
            <div className="text-xs font-black tracking-[.2em] text-slate-500">AI MARKET SYSTEM</div>
          </div>
          <div className="flex gap-2">
            <Link href="/alerts" className="w-10 h-10 rounded-xl bg-white shadow grid place-items-center">🔔</Link>
            <Link href="/mypage" className="h-11 rounded-2xl bg-white shadow grid place-items-center px-3">
              {session?.user?.image ? <Image src={session.user.image} alt="マイページ" width={32} height={32} unoptimized className="w-8 h-8 rounded-full" /> : "👤"}
            </Link>
          </div>
        </header>
        <form
          onSubmit={event => {
            event.preventDefault();
            const code = searchText.trim();
            if (code) router.push(`/analysis/${code}`);
          }}
          className="bg-white rounded-2xl shadow-sm border px-3 py-2 mb-2 flex gap-3 lg:mb-4 lg:px-5 lg:py-3"
        >
          🔍<input value={searchText} onChange={event => setSearchText(event.target.value)}
            className="w-full outline-none text-sm font-bold" placeholder="銘柄コードを入力 例：9983" />
          <button>→</button>
        </form>
        <section className="mb-3 mt-1 lg:mb-5">
          <p className="mb-2 text-xs font-black text-slate-700">予算から銘柄を探す</p>
          <div className="grid grid-cols-4 gap-1.5">
            <Link href="/scan-mobile?budget=100000" className="rounded-xl bg-gradient-to-r from-emerald-500 to-teal-400 px-1 py-2.5 text-center text-[10px] font-black text-white shadow-sm active:scale-[.98]">💴 10万円以内</Link>
            <Link href="/scan-mobile?budget=300000" className="rounded-xl bg-gradient-to-r from-blue-600 to-sky-400 px-1 py-2.5 text-center text-[10px] font-black text-white shadow-sm active:scale-[.98]">💴 30万円以内</Link>
            <Link href="/scan-mobile?budget=500000" className="rounded-xl bg-gradient-to-r from-orange-500 to-amber-400 px-1 py-2.5 text-center text-[10px] font-black text-white shadow-sm active:scale-[.98]">💴 50万円以内</Link>
            <Link href="/scan-mobile?budget=1000000" className="rounded-xl bg-gradient-to-r from-fuchsia-500 to-purple-500 px-1 py-2.5 text-center text-[10px] font-black text-white shadow-sm active:scale-[.98]">💴 100万円以内</Link>
          </div>
        </section>
        {weekend && <Link href="/weekend-analysis" className="mb-2 block rounded-2xl bg-gradient-to-r from-blue-700 to-indigo-600 p-4 text-white shadow-lg"><div className="flex justify-between"><div><span className="rounded-full bg-white/20 px-2 py-1 text-[10px] font-black">WEEKEND</span><h2 className="mt-2 text-xl font-black">🌅 週末分析</h2><p className="mt-1 text-xs font-bold text-blue-100">金曜データを整理して月曜に備える</p></div><span className="text-3xl">›</span></div></Link>}
        <section className="rounded-2xl bg-gradient-to-br from-white to-blue-50 border border-blue-200 p-3 mb-2 lg:mb-4 lg:p-5">
          <p className="text-sm font-black text-blue-600">🤖 {saved ? "保存時点のSIGNALX AI" : "今日のSIGNALX AI"}</p>
          {saved && <p className="mt-1 text-xs text-slate-600">保存済みの集計です。当日分と確認できない株価を含む場合があります。</p>}
          <div className="mt-2 grid grid-cols-4 gap-1.5">
            <MiniStat label="Sランク" value={!stocks.length ? "--" : `${aiSummary.sRank}`} color="text-yellow-500" href="/signals?type=s-rank" />
            <MiniStat label="買い候補" value={!stocks.length ? "--" : `${aiSummary.buyCandidates}`} color="text-green-600" href="/signals?type=buy" />
            <MiniStat label="W突破" value={!stocks.length ? "--" : `${aiSummary.wBottom}`} color="text-blue-600" href="/signals?type=w-break" />
            <MiniStat label="出来高" value={!stocks.length ? "--" : `${aiSummary.volumeHot}`} color="text-purple-600" href="/signals?type=volume" />
          </div>
        </section>
        <Link href="/learning" className="block rounded-2xl border border-blue-200 bg-blue-50 p-3 mb-2 lg:mb-4 lg:p-5">
          <div className="flex justify-between"><h2 className="text-lg font-black">🧠 AI学習状況</h2><span>詳細へ ›</span></div>
          {learningData === null ? (
            <p role="status" className="p-3 text-sm">AI学習データを取得できませんでした。</p>
          ) : (
            <div className="mt-3 grid grid-cols-4 gap-2">
              <MiniStat label="累計" value={learningData?.total.toLocaleString("ja-JP") ?? "--"} color="text-blue-600" />
              <MiniStat label="WIN" value={learningData?.win.toLocaleString("ja-JP") ?? "--"} color="text-green-600" />
              <MiniStat label="LOSE" value={learningData?.lose.toLocaleString("ja-JP") ?? "--"} color="text-red-600" />
              <MiniStat label="観察中" value={learningData?.hold.toLocaleString("ja-JP") ?? "--"} color="text-orange-500" />
            </div>
          )}
        </Link>
        <section className="space-y-1.5 mb-2 lg:grid lg:grid-cols-2 lg:gap-3 lg:space-y-0 xl:grid-cols-3">
          <MenuCard href="/simulation" icon="📈" color="from-fuchsia-500 to-purple-500" title="疑似購入" desc="実際のお金を使わず株取引を体験" />
          {weekend && <MenuCard href="/weekend-analysis" icon="🌅" color="from-indigo-600 to-blue-400" title="週末分析" desc="金曜データを整理して次の取引日に備える"/>}
          <MenuCard href="/ranking" icon="🏆" color="from-yellow-400 to-orange-400" title="AIランキング" desc="AI POWER上位100銘柄を確認" />
          <MenuCard href="/ai-analysis" icon="🧠" color="from-blue-600 to-indigo-400" title="AI分析" desc="AIの判断理由を詳しく確認" />
          <MenuCard href="/scan-mobile" icon="🔍" color="from-sky-500 to-cyan-400" title="銘柄スキャン" desc="1000銘柄を監視し注目銘柄を発見" />
          <MenuCard href="/alerts" icon="🔔" color="from-orange-500 to-yellow-400" title="AI通知" desc="買い時・利確・損切を通知" />
          <MenuCard href="/favorites" icon="⭐" color="from-yellow-400 to-orange-400" title="お気に入り" desc="登録銘柄を自動監視" />
          <MenuCard href="/learning" icon="📈" color="from-green-500 to-emerald-400" title="AI学習" desc="勝率・得意銘柄・成長を確認" />
          <MenuCard href="/weekly-sector-report" icon="🔮" color="from-indigo-500 to-blue-500" title="セクターレポート" desc="来週の注目セクター TOP3を確認" />
          <MenuCard href="/result-stats" icon="📊" color="from-slate-400 to-slate-500" title="勝率検証" desc="AI判断の成績を公開" />
          <MenuCard href="/beginner" icon="🔰" color="from-emerald-400 to-cyan-400" title="はじめての株" desc="株の仕組み・注文・取引の流れをゼロから学ぶ" />
          <MenuCard href="/glossary" icon="📘" color="from-blue-500 to-cyan-400" title="かんたん用語集" desc="HOLD・AIスコア・投資用語をやさしく解説" />
        </section>
        <section className="rounded-xl bg-white border shadow-sm overflow-hidden lg:mt-4">
          <div className="flex justify-between items-center px-3 py-2.5 border-b">
            <h2 className="text-sm font-black">👑 {saved ? "保存時点のAI TOP5" : "今日のAI TOP5"}</h2>
            <Link href="/ranking" className="text-[11px] font-bold">もっと見る ›</Link>
          </div>
          {!stocks.length ? (
            <div className="flex items-center justify-between p-3 text-sm">
              <p role="status">{scanMessage[scan.status]}</p>
              {scan.status !== "loading" && (
                <button type="button" onClick={retryScan} className="shrink-0 px-2 py-2 font-bold text-blue-700">
                  再読み込み
                </button>
              )}
            </div>
          ) : stocks.slice(0, 5).map((stock, index) => (
            <Link key={stock.code} href={`/analysis/${stock.code}`}
              className="flex items-center justify-between gap-2 px-3 py-2.5 border-b last:border-b-0">
              <b className="min-w-0 truncate text-sm">{index + 1}. {stock.code} {stock.name}</b>
              <b className="shrink-0 text-sm text-blue-600">AI {Math.round(stock.score * 10) / 10}</b>
            </Link>
          ))}
        </section>
      </div>
      <BottomNav />
    </main>
  );
}

function MiniStat({ label, value, color, href }: {
  label: string; value: string; color: string; href?: string;
}) {
  const content = (
    <>
      <p className="text-[10px] font-black text-slate-500">{label}</p>
      <p className={`text-sm font-black ${color}`}>{value}</p>
      {href && <p className="mt-0.5 text-[8px] font-black text-slate-300">タップして一覧 ›</p>}
    </>
  );
  return href
    ? <Link href={href} className="bg-white rounded-xl px-1 py-2 text-center active:scale-[.98] transition-transform">{content}</Link>
    : <div className="bg-white rounded-xl px-1 py-2 text-center">{content}</div>;
}

function MenuCard({ href, icon, color, title, desc }: {
  href: string; icon: string; color: string; title: string; desc: string;
}) {
  return (
    <Link href={href} className="bg-white rounded-2xl border shadow-sm p-3 flex items-center gap-3 lg:min-h-[92px] lg:p-4">
      <div className={`w-12 h-12 rounded-2xl bg-gradient-to-br ${color} grid place-items-center text-2xl`}>{icon}</div>
      <div className="flex-1">
        <p className="text-lg font-black">{title}</p>
        <p className="text-xs text-slate-500 font-bold">{desc}</p>
      </div>
      <b>›</b>
    </Link>
  );
}
