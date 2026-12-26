import { NextResponse } from "next/server";

import { getAdminSession } from "@/app/lib/admin";
import { isValidPriceAuditDate } from "@/app/lib/learning/dailyPriceAudit";
import { getLearningSaveStatus } from "@/app/lib/learning/learningSaveStatus";
import pool from "@/app/lib/postgres";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const outcomes = ["PUSH_ACCEPTED", "LINE_ACCEPTED", "NO_OWNER", "DELIVERY_FAILED", "UNCONFIRMED"] as const;
const pushStates = ["ACCEPTED", "PARTIAL", "NO_SUBSCRIPTION", "FAILED", "SKIPPED"] as const;
const lineStates = ["ACCEPTED", "MONTHLY_LIMIT", "NOT_LINKED", "FAILED", "SKIPPED"] as const;

function allowed<T extends string>(options: readonly T[], value: unknown): value is T {
  return options.some(option => option === value);
}

// Never return the message, raw details or recipient. A missing record (null)
// is distinct from an unreadable or unrecognised record (omitted).
async function readLatestAlert() {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT details->>'targetDate' AS "targetDate", details->>'outcome' AS outcome,
            details->>'push' AS push, details->>'line' AS line
       FROM public.cron_run_logs
      WHERE route = '/internal/learning-alert' AND status = 'PROGRESS'
        AND details->>'event' = 'LEARNING_ALERT'
      ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
  if (!rows.length) return null;
  const { targetDate, outcome, push, line } = rows[0];
  if (typeof targetDate !== "string" || !isValidPriceAuditDate(targetDate) ||
      !allowed(outcomes, outcome) || !allowed(pushStates, push) || !allowed(lineStates, line)) {
    return undefined;
  }
  return { targetDate, outcome, push, line };
}

export type LearningAlertStatus = Awaited<ReturnType<typeof readLatestAlert>>;

async function optionalAlert(): Promise<LearningAlertStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readLatestAlert(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1500); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET() {
  const { isAdmin } = await getAdminSession();

  if (!isAdmin) {
    return NextResponse.json(
      { success: false, error: "Administrator access required" },
      { status: 403 },
    );
  }

  try {
    const [status, latestLearningAlert] = await Promise.all([getLearningSaveStatus(), optionalAlert()]);
    return NextResponse.json(
      { success: true, ...status, latestLearningAlert },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("learning status api error:", error);
    return NextResponse.json(
      {
        success: false,
        error: "AI学習保存状況を取得できませんでした",
      },
      { status: 500 },
    );
  }
}
