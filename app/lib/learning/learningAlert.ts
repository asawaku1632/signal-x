import { randomUUID } from "node:crypto";
import pool from "@/app/lib/postgres";
import { isSingleAccountLearningOwner } from "@/app/lib/learningOwnerAccess";
import { pushWebToUser } from "@/app/lib/push/userPush";
import { pushLineToUser } from "@/app/lib/line/userPush";

type Source = "save" | "monitor";
type State = {
  outcome: "PUSH_ACCEPTED" | "LINE_ACCEPTED" | "NO_OWNER" | "DELIVERY_FAILED" | "UNCONFIRMED";
  push: "ACCEPTED" | "PARTIAL" | "NO_SUBSCRIPTION" | "FAILED" | "SKIPPED";
  line: "ACCEPTED" | "MONTHLY_LIMIT" | "NOT_LINKED" | "FAILED" | "SKIPPED";
};

function configuredOwner() {
  const owner = (process.env.SIGNALX_LEARNING_OWNER_EMAIL || process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!isSingleAccountLearningOwner(owner, owner)) return null;
  // The linked page is admin-only. Never expand a list into multiple recipients.
  const admin = [process.env.ADMIN_EMAIL, process.env.ADMIN_EMAILS]
    .flatMap(value => (value ?? "").split(",")).some(email => email.trim().toLowerCase() === owner);
  return admin ? owner : null;
}

async function linkedRecipient(owner: string) {
  const { rows } = await pool.query<{ line_user_id: string }>(
    `SELECT b.line_user_id FROM public.line_user_bindings b
       JOIN public.signalx_identities i ON i.user_id=b.signalx_user_id AND i.provider='google'
      WHERE b.user_email=$1 AND lower(i.provider_email)=$1
        AND (SELECT count(*) FROM public.line_user_bindings WHERE user_email=$1)=1
      LIMIT 2`, [owner]);
  return rows.length === 1 ? rows[0].line_user_id : null;
}

async function receipt(targetDate: string, source: Source, state: State) {
  // This receipt is separate from save-daily's state machine. No error text,
  // provider response, account identifier or user data belongs in these logs.
  await pool.query(
    `INSERT INTO public.cron_run_logs(route,status,details)
     VALUES ('/internal/learning-alert','PROGRESS',$1::jsonb)`,
    [JSON.stringify({ event: "LEARNING_ALERT", targetDate, source, ...state })]);
}

async function dispatch(targetDate: string, state: State) {
  const owner = configuredOwner();
  if (!owner) {
    state.outcome = "NO_OWNER";
    return;
  }
  const title = "SIGNALX 学習保存の確認";
  const body = targetDate + " の保存状況に確認が必要です。管理画面で最新の状態を確認してください。";
  try {
    const push = await pushWebToUser(owner, {
      title, body, url: "/admin/learning-status", tag: "signalx-learning-" + targetDate,
    });
    if (push.ok) {
      state.push = push.failed > 0 ? "PARTIAL" : "ACCEPTED";
      state.outcome = "PUSH_ACCEPTED";
      return;
    }
    state.push = push.reason === "NO_SUBSCRIPTION" ? "NO_SUBSCRIPTION" : "FAILED";
  } catch {
    state.push = "FAILED";
  }

  let lineUserId: string | null;
  try {
    lineUserId = await linkedRecipient(owner);
  } catch {
    state.line = "FAILED";
    state.outcome = "DELIVERY_FAILED";
    return;
  }
  if (!lineUserId) {
    state.line = "NOT_LINKED";
    state.outcome = "DELIVERY_FAILED";
    return;
  }
  try {
    const line = await pushLineToUser(lineUserId, title + "\n" + body);
    state.line = line.ok ? "ACCEPTED" : "monthlyLimit" in line && line.monthlyLimit ? "MONTHLY_LIMIT" : "FAILED";
    state.outcome = line.ok ? "LINE_ACCEPTED" : "DELIVERY_FAILED";
  } catch {
    // A timeout during a POST does not prove the message wasn't accepted.
    state.line = "FAILED";
    state.outcome = "UNCONFIRMED";
  }
}

// The app has two production deployments. Reserve the same day on both paths.
// Only the scheduled monitor can take over a known failed first attempt.
// A crash or missing final receipt keeps the reservation, preventing a resend.
export async function notifyLearningFailure(targetDate: string, source: Source) {
  const state: State = { outcome: "UNCONFIRMED", push: "SKIPPED", line: "SKIPPED" };
  const key = "signalx-learning-alert:" + targetDate;
  const attempt = randomUUID();
  try {
    if (new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10) !== targetDate) {
      return { notified: false, duplicate: false, ...state };
    }
    const claimed = await pool.query(
      `INSERT INTO public.cron_execution_locks AS l(lock_key,owner_id,acquired_at,expires_at)
       SELECT $1,$2,now(),now()+interval '1 day'
       WHERE NOT EXISTS (
         SELECT 1 FROM public.cron_run_logs
          WHERE created_at >= ($3::date::timestamp AT TIME ZONE 'Asia/Tokyo')
            AND created_at < (($3::date+1)::timestamp AT TIME ZONE 'Asia/Tokyo')
            AND ((route IN ('/api/learning/save-daily','/api/cron/learning-save-monitor') AND status='LINE_SUCCESS')
              OR (route='/internal/learning-alert' AND details->>'event'='LEARNING_ALERT'
                AND details->>'targetDate'=$3::text AND details->>'outcome' IN ('PUSH_ACCEPTED','LINE_ACCEPTED'))))
       ON CONFLICT(lock_key) DO UPDATE SET owner_id=excluded.owner_id, acquired_at=now(),
         expires_at=excluded.expires_at
       WHERE $4::boolean AND l.expires_at <= now()
       RETURNING lock_key`, [key, attempt, targetDate, source === "monitor"]);
    if (!claimed.rowCount) return { notified: false, duplicate: true, ...state };
    await receipt(targetDate, source, state);
    await dispatch(targetDate, state);
    await receipt(targetDate, source, state);
    if (source === "save" && (state.outcome === "DELIVERY_FAILED" || state.outcome === "NO_OWNER")) {
      await pool.query(
        "UPDATE public.cron_execution_locks SET expires_at=now() WHERE lock_key=$1 AND owner_id=$2",
        [key, attempt]);
    }
  } catch {
    console.error("Learning alert reservation or receipt unavailable");
  }
  return {
    notified: state.outcome === "PUSH_ACCEPTED" || state.outcome === "LINE_ACCEPTED",
    duplicate: false, ...state,
  };
}
