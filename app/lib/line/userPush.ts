import { deliverLineText } from "@/app/lib/line/messageDelivery";
import pool from "@/app/lib/postgres";

export async function getLineUserIdByEmail(userEmail: string) {
  const result = await pool.query<{ line_user_id: string }>(`
    SELECT line_user_id
    FROM public.line_user_bindings
    WHERE user_email = $1
    LIMIT 1
  `, [userEmail.trim().toLowerCase()]);
  return result.rows[0]?.line_user_id ?? null;
}

export async function pushLineToUser(lineUserId: string, message: string) {
  if (!lineUserId?.trim()) return { ok: false, status: 400, text: "Missing recipient" };
  return deliverLineText(message, lineUserId);
}
