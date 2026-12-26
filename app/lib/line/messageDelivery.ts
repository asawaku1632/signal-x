// Shared by metered push/broadcast only. Reply messages have separate semantics.
// Inspect the quota with the current channel's token, never infer exhaustion
// from a rate-limit response or from a different project's error log.
const API = "https://api.line.me/v2/bot/message";
const MONTHLY_MESSAGE = "You have reached your monthly limit.";
const BLOCK_MS = 15 * 60_000;
type Availability = "AVAILABLE" | "FULL" | "UNKNOWN";
type QuotaState = {
  token: string;
  month: string;
  status: Availability;
  until: number;
  reading?: Promise<void>;
};
let current: QuotaState | undefined;

function currentMonth() {
  return new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 7);
}

async function quotaPart(token: string, suffix: "" | "/consumption") {
  const res = await fetch(API + "/quota" + suffix, {
    headers: { Authorization: "Bearer " + token },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) return null;
  return await res.json() as { type?: string; value?: number; totalUsage?: number };
}

async function readAvailability(token: string): Promise<Availability> {
  try {
    const [limit, usage] = await Promise.all([quotaPart(token, ""), quotaPart(token, "/consumption")]);
    if (limit?.type === "none") return "AVAILABLE";
    const cap = limit?.value;
    const used = usage?.totalUsage;
    if (limit?.type === "limited" && typeof cap === "number" && Number.isSafeInteger(cap) && cap >= 0 &&
        typeof used === "number" && Number.isSafeInteger(used) && used >= 0) {
      return used >= cap ? "FULL" : "AVAILABLE";
    }
  } catch {
    // Accounting can fail independently of delivery. Permit a single POST.
  }
  return "UNKNOWN";
}

function pause(state: QuotaState) {
  state.status = "FULL";
  state.until = Date.now() + BLOCK_MS;
}

async function checkQuota(token: string): Promise<QuotaState> {
  const month = currentMonth();
  if (!current || current.token !== token || current.month !== month) {
    current = { token, month, status: "UNKNOWN", until: 0 };
  }
  const state = current;
  if (state.until <= Date.now()) {
    state.reading ??= readAvailability(token).then(status => {
      // A concurrent send may have already received an explicit monthly error.
      if (state.status === "FULL" && state.until > Date.now()) return;
      if (status === "FULL") pause(state);
      else {
        state.status = status;
        state.until = Date.now() + (status === "AVAILABLE" ? 5 * 60_000 : 60_000);
      }
    }).finally(() => { state.reading = undefined; });
    await state.reading;
  }
  return state;
}

function monthlyError(status: number, body: string) {
  if (status !== 429) return false;
  try {
    return JSON.parse(body)?.message === MONTHLY_MESSAGE;
  } catch {
    return false;
  }
}

export async function deliverLineText(message: string, recipient?: string) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) return { ok: false, status: 500, text: "LINE token missing" };
  // An empty direct recipient must never be converted into a broadcast.
  if (recipient !== undefined && !recipient.trim()) return { ok: false, status: 400, text: "Missing recipient" };
  const state = await checkQuota(token);
  if (state.status === "FULL" && state.month === currentMonth()) {
    return { ok: false, status: 429, text: "Quota check paused delivery", monthlyLimit: true, skipped: true };
  }

  // Never replay an ambiguous POST or a rejection in a tight loop.
  const res = await fetch(API + (recipient === undefined ? "/broadcast" : "/push"), {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(6500),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ to: recipient, messages: [{ type: "text", text: message }] }),
  }).catch(() => { throw new Error("LINE delivery unconfirmed"); });
  const monthlyLimit = monthlyError(res.status, await res.text().catch(() => ""));
  if (monthlyLimit) pause(state);
  const text = res.ok ? "Accepted" : monthlyLimit ? MONTHLY_MESSAGE : "LINE request rejected";
  return { ok: res.ok, status: res.status, text, monthlyLimit };
}
