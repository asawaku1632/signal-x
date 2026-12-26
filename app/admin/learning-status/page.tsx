"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { LearningAlertStatus } from "@/app/api/admin/learning-status/route";

type SaveLog = {
  status: string;
  message: string | null;
  httpStatus: number | null;
  details: Record<string, unknown> | null;
  createdAt: string | null;
};

const recoveryLabels = {
  NO_DAILY: "日次データは未保存です",
  RUNNING: "関連学習の保存処理を実行中です",
  COMPLETE: "関連学習まで保存しました",
  RESTORED: "保存時の入力から関連学習を復旧しました。日次の追加はありません",
  PARTIAL: "関連学習は一部だけ保存しました。自動で上書きしません",
  CHECK_ORIGINAL: "復旧用の記録があります。定時の再試行では元の入力を照合します",
  RETRY_UNCONFIRMED: "自動再試行の完了を確認できません。保存内容の確認が必要です",
  UNVERIFIED: "関連学習の完了を確認できません。別の時刻の株価で補いません",
};

type LearningStatus = {
  success: true;
  checkedAt: string;
  today: string;
  isBusinessDay: boolean;
  latestSavedDate: string | null;
  latestConfirmedDate: string | null;
  savedToday: boolean;
  savedCount: number;
  judgedCount: number;
  unknownCount: number;
  latestCron: SaveLog | null;
  lastError: SaveLog | null;
  latestLearningAlert?: LearningAlertStatus;
  health: "ok" | "error" | "running";
  recovery: { state: keyof typeof recoveryLabels; captured: boolean; attempted: boolean };
  alerts: string[];
};

function formatDateTime(value: string | null) {
  if (!value) return "記録なし";
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(value));
}

export default function LearningStatusPage() {
  const [data, setData] = useState<LearningStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [runMessage, setRunMessage] = useState("");

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      const response = await fetch("/api/admin/learning-status", {
        cache: "no-store",
      });
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(
          response.status === 403
            ? "管理者としてログインしてください"
            : payload.error || "保存状況を取得できませんでした",
        );
      }

      setData(payload);
    } catch (loadError) {
      setData(null);
      setError(
        loadError instanceof Error
          ? loadError.message
          : "保存状況を取得できませんでした",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 初回表示時に管理APIから最新状態を取得するため。
    void load();
  }, [load]);

  async function runSaveApi() {
    if (!data?.isBusinessDay || running) return;

    try {
      setRunning(true);
      setRunMessage("保存APIを実行しています。完了までお待ちください。");
      const response = await fetch("/api/learning/save-daily", {
        cache: "no-store",
      });
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.failureReason || "保存APIの実行に失敗しました");
      }

      setRunMessage(
        `保存完了：${payload.targetDate} / ${payload.savedCount}件追加 / ${payload.skippedCount}件スキップ`,
      );
      await load();
    } catch (runError) {
      setRunMessage(
        runError instanceof Error
          ? `実行失敗：${runError.message}`
          : "保存APIの実行に失敗しました",
      );
      await load();
    } finally {
      setRunning(false);
    }
  }

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-6 text-slate-950 dark:bg-slate-950 dark:text-slate-100">
      <div className="mx-auto max-w-5xl">
        <header className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Link href="/" className="text-sm font-bold text-blue-600">
              ← SIGNALX Home
            </Link>
            <Link href="/admin/daily-price-audit" className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-bold text-blue-700">
              🔎 日次株価の差額調査
            </Link>
          </div>
          <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="text-xs font-black tracking-[0.16em] text-blue-600">
                ADMIN MONITORING
              </p>
              <h1 className="mt-2 text-3xl font-black">AI学習保存状況</h1>
              <p className="mt-2 text-sm text-slate-500 dark:text-slate-300">
                日次スナップショットと自動保存Cronの状態を確認します
              </p>
            </div>
            {data && (
              <button
                type="button"
                onClick={() => void runSaveApi()}
                disabled={running || !data.isBusinessDay || data.savedToday}
                className="min-h-12 rounded-xl bg-blue-600 px-5 text-sm font-black text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300 dark:disabled:bg-slate-700"
              >
                {running
                  ? "保存API実行中..."
                  : data.savedToday
                    ? "日次データ保存済み"
                    : "保存API実行"}
              </button>
            )}
          </div>
        </header>

        <div className="mt-5">
          <Link href="/admin/stock-win-rate-ranking" className="block rounded-2xl border border-amber-200 bg-amber-50 p-4 font-black text-amber-900 shadow-sm dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200">
            🏆 全銘柄・勝敗ランキング（管理者専用） →
          </Link>
        </div>

        <div className="mt-5">
          <Link href="/admin/ai-win-rate-audit" className="block rounded-2xl border border-blue-200 bg-blue-50 p-4 font-black text-blue-900 shadow-sm dark:border-blue-700 dark:bg-slate-900 dark:text-blue-200">
            📊 AI勝率の信頼性監査（管理者専用） →
          </Link>
        </div>

        <div className="mt-5">
          <Link href="/admin/golden-zone" className="block rounded-2xl border border-amber-300 bg-amber-50 p-4 font-black text-amber-900 shadow-sm transition hover:bg-amber-100 dark:border-amber-800 dark:bg-slate-900 dark:text-amber-200">
            🏆 ゴールデンゾーン分析（曜日 × 時間帯） →
          </Link>
        </div>

        <div className="mt-3">
          <Link
            href="/admin/momentum-memory"
            className="block rounded-2xl border border-blue-200 bg-blue-50 p-4 font-black text-blue-700 shadow-sm transition hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-200"
          >
            Momentum Memory FORWARD監視 →
          </Link>
        </div>

        <div className="mt-3">
          <Link
            href="/admin/high-ai-pullback"
            className="block rounded-2xl border border-violet-200 bg-violet-50 p-4 font-black text-violet-700 shadow-sm transition hover:bg-violet-100 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-200"
          >
            💎 高AI・押し目研究 HAP_V1 →
          </Link>
        </div>

        <div className="mt-3">
          <Link href="/admin/ai-reversal" className="block rounded-2xl border border-fuchsia-200 bg-fuchsia-50 p-4 font-black text-fuchsia-700 shadow-sm transition hover:bg-fuchsia-100 dark:border-fuchsia-800 dark:bg-fuchsia-950 dark:text-fuchsia-200">
            ⛏️ AI反転・深押し研究 AIR_V1 →
          </Link>
        </div>

        <div className="mt-3">
          <Link href="/admin/trend-pullback-reversal" className="block rounded-2xl border border-emerald-200 bg-emerald-50 p-4 font-black text-emerald-700 shadow-sm transition hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
            💎 トレンド押し目反転研究 TPR_V1 →
          </Link>
        </div>

        <div className="mt-3">
          <Link href="/admin/ema-signals" className="block rounded-2xl border border-blue-300 bg-blue-50 p-4 font-black text-blue-800 shadow-sm transition hover:bg-blue-100 dark:border-blue-700 dark:bg-blue-950 dark:text-blue-200">
            📈 EMA9×EMA21 売買サイン研究（管理者専用・観察） →
          </Link>
        </div>

        <div className="mt-3">
          <Link href="/admin/research-lab" className="block rounded-2xl border-2 border-violet-300 bg-violet-50 p-5 font-black text-violet-800 shadow-sm transition hover:bg-violet-100 dark:border-violet-700 dark:bg-violet-950 dark:text-violet-100">
            ⛏️ SIGNALX 鉱脈研究所 — 4研究を統合監視 →
          </Link>
        </div>

        {loading && (
          <div className="mt-5 rounded-3xl border border-slate-200 bg-white p-8 text-center font-bold text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
            保存状況を確認しています...
          </div>
        )}

        {!loading && error && (
          <div className="mt-5 rounded-3xl border border-red-200 bg-red-50 p-6 font-bold text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            {error}
          </div>
        )}

        {data && (
          <>
            <section
              className={`mt-5 rounded-3xl border p-5 shadow-sm ${
                data.health === "error"
                  ? "border-red-300 bg-red-50 dark:border-red-800 dark:bg-red-950"
                  : "border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950"
              }`}
            >
              <p className="text-lg font-black">
                {!data.isBusinessDay ? "本日は休場日です"
                  : data.health === "running" ? "保存処理を実行中です"
                  : data.health === "error" ? "⚠ 保存状況の確認が必要です"
                  : data.recovery?.state === "RESTORED" ? "✓ 関連学習を復旧しました"
                  : data.recovery?.state === "COMPLETE" ? "✓ 保存が完了しました"
                  : "保存状況を確認してください"}
              </p>
              {data.recovery && data.isBusinessDay && (
                <div className="mt-3 space-y-2 text-sm">
                  <p>{recoveryLabels[data.recovery.state]}</p>
                  {data.savedToday && <p>当日の復旧用入力の保存記録　{data.recovery.captured ? "あり" : "未確認"}</p>}
                  {data.recovery.attempted && <p>定時の再試行を実施済み</p>}
                </div>
              )}
              {data.alerts.length > 0 && (
                <ul className="mt-3 space-y-1 text-sm font-bold text-red-700 dark:text-red-200">
                  {data.alerts.map((alert) => (
                    <li key={alert}>・{alert}</li>
                  ))}
                </ul>
              )}
              <p className="mt-3 text-xs text-slate-500 dark:text-slate-300">
                確認日時 {formatDateTime(data.checkedAt)}
              </p>
            </section>

            <LearningAlertCard alert={data.latestLearningAlert} />

            <section className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
              <Metric label="最新保存取引日" value={data.latestSavedDate ?? "なし"} danger={!data.savedToday && data.isBusinessDay} />
              <Metric label="最新完全判定日" value={data.latestConfirmedDate ?? "なし"} />
              <Metric label="本日保存済み" value={data.savedToday ? "はい" : "いいえ"} danger={!data.savedToday && data.isBusinessDay} />
              <Metric label="保存件数" value={`${data.savedCount.toLocaleString()}件`} danger={data.isBusinessDay && data.savedCount === 0} />
              <Metric label="判定件数" value={`${data.judgedCount.toLocaleString()}件`} />
              <Metric label="UNKNOWN件数" value={`${data.unknownCount.toLocaleString()}件`} />
              <Metric label="本日の区分" value={data.isBusinessDay ? "営業日" : "非営業日"} />
              <Metric label="Cron最終実行" value={formatDateTime(data.latestCron?.createdAt ?? null)} danger={data.latestCron?.status === "ERROR"} />
            </section>

            <section className="mt-5 grid gap-5 md:grid-cols-2">
              <LogCard title="Cron最終実行" log={data.latestCron} />
              <LogCard title="最後のエラー内容" log={data.lastError} error />
            </section>

            {runMessage && (
              <p className="mt-5 rounded-2xl border border-blue-200 bg-blue-50 p-4 text-sm font-bold text-blue-700 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-200">
                {runMessage}
              </p>
            )}
          </>
        )}
      </div>
    </main>
  );
}

const outcomeLabels = {
  PUSH_ACCEPTED: "プッシュ通知の送信を受け付けました",
  LINE_ACCEPTED: "LINEが送信を受け付けました",
  NO_OWNER: "管理者の通知先を特定できません",
  DELIVERY_FAILED: "通知を送信できませんでした",
  UNCONFIRMED: "送信結果を確認できません",
};

const pushLabels = {
  ACCEPTED: "受付済み", PARTIAL: "一部のみ受付済み", NO_SUBSCRIPTION: "登録端末なし",
  FAILED: "送信失敗", SKIPPED: "送信なし",
};

const lineLabels = {
  ACCEPTED: "受付済み", MONTHLY_LIMIT: "月間送信上限に到達", NOT_LINKED: "未連携",
  FAILED: "送信失敗", SKIPPED: "送信なし",
};

function LearningAlertCard({ alert }: { alert: LearningAlertStatus }) {
  return (
    <section className="mt-5 rounded-3xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <h2 className="text-lg font-black">学習保存の障害通知</h2>
      {alert ? (
        <div className="mt-3 space-y-2 text-sm">
          <p className="text-slate-600 dark:text-slate-300">直近の通知対象日　{alert.targetDate}</p>
          <p className="font-bold">{outcomeLabels[alert.outcome]}</p>
          <dl className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
              <dt className="text-xs">プッシュ通知</dt>
              <dd className="mt-1 font-bold">{pushLabels[alert.push]}</dd>
            </div>
            <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
              <dt className="text-xs">LINE</dt>
              <dd className="mt-1 font-bold">{lineLabels[alert.line]}</dd>
            </div>
          </dl>
          <p className="text-xs text-slate-600 dark:text-slate-300">
            受付済みでも、端末での受信は未確認です。
          </p>
        </div>
      ) : (
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
          {alert === null ? "障害通知の記録はありません" : "通知状況を確認できません"}
        </p>
      )}
    </section>
  );
}

function Metric({ label, value, danger = false }: { label: string; value: string; danger?: boolean }) {
  return (
    <div className={`min-w-0 rounded-2xl border bg-white p-4 shadow-sm dark:bg-slate-900 ${danger ? "border-red-300 dark:border-red-800" : "border-slate-200 dark:border-slate-700"}`}>
      <p className="text-xs font-bold text-slate-500 dark:text-slate-300">{label}</p>
      <p className={`mt-2 break-words text-lg font-black ${danger ? "text-red-600 dark:text-red-300" : "text-slate-950 dark:text-slate-100"}`}>{value}</p>
    </div>
  );
}

function LogCard({ title, log, error = false }: { title: string; log: SaveLog | null; error?: boolean }) {
  return (
    <article className={`rounded-3xl border bg-white p-5 shadow-sm dark:bg-slate-900 ${error && log ? "border-red-300 dark:border-red-800" : "border-slate-200 dark:border-slate-700"}`}>
      <h2 className="text-lg font-black">{title}</h2>
      {log ? (
        <div className="mt-3 space-y-2 text-sm text-slate-600 dark:text-slate-300">
          <p><span className="font-bold">状態：</span>{log.status}</p>
          <p><span className="font-bold">日時：</span>{formatDateTime(log.createdAt)}</p>
          <p className={error ? "font-bold text-red-600 dark:text-red-300" : ""}>{log.message ?? "詳細なし"}</p>
          {typeof log.details?.failureReason === "string" && <p className="break-words text-red-600 dark:text-red-300">{log.details.failureReason}</p>}
        </div>
      ) : (
        <p className="mt-3 text-sm text-slate-500 dark:text-slate-300">記録はありません</p>
      )}
    </article>
  );
}
