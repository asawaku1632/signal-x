import { PRICE_REVIEW_AT } from "./dailyCheckMarketGuard.ts";

// Shared by the queue and its aggregate-only audit. Identifiers are fixed
// aliases, never request parameters. The source row must still be identical
// to the provenance record. Only the SECOND copy (daily.next_price) may have
// made a 15-significant-digit PostgreSQL float8 -> text -> JS round trip.
const sourceRate = "((v.source_price - d.price) / NULLIF(d.price, 0) * 100)";
const dailyRate = "((d.next_price - d.price) / NULLIF(d.price, 0) * 100)";
const roundedChange = (price: "v.source_price" | "d.next_price") =>
  `(FLOOR(((${price} - d.price) / NULLIF(d.price, 0)) * 10000 + 0.5) / 100.0)`;

// A consistent copy can still carry a suspect price. Check both endpoints
// and the decimal replay before taking any slots from the pending queue.
export const PATTERN_PRICE_REVIEW_SQL = `(
  d.price >= ${PRICE_REVIEW_AT} OR s.price >= ${PRICE_REVIEW_AT} OR d.next_price >= ${PRICE_REVIEW_AT}
)`;

export const PATTERN_PRICE_EVIDENCE_SQL = `(
  s.price = v.source_price AND s.created_at = v.source_snapshot_created_at
  AND d.result = v.judged_result
  AND d.created_at <= s.created_at AND s.created_at <= d.checked_at
  AND d.checked_at = (v.recorded_at AT TIME ZONE 'UTC')
  AND d.price > 0 AND d.price < 'Infinity'::float8
  AND s.price > 0 AND s.price < 'Infinity'::float8
  AND d.next_price > 0 AND d.next_price < 'Infinity'::float8
  AND NOT ${PATTERN_PRICE_REVIEW_SQL}
  AND d.change_percent = ${roundedChange("v.source_price")}
  AND d.result = CASE WHEN d.change_percent >= 2 THEN 'WIN'
                      WHEN d.change_percent <= -2 THEN 'LOSE' ELSE 'HOLD' END
  AND (
    d.next_price = v.source_price
    OR (
      d.next_price = v.source_price::numeric::float8
      AND d.change_percent = ${roundedChange("d.next_price")}
      AND (${sourceRate} >= 3) = (${dailyRate} >= 3)
      AND (${sourceRate} <= -2) = (${dailyRate} <= -2)
    )
  )
)`;

// A previous save may have included several, sometimes conflicting, pattern
// keys on the same day. Do not silently pick one or train on them repeatedly.
export const SINGLE_PATTERN_PER_DAY_SQL = `NOT EXISTS (
  SELECT 1 FROM pattern_learning_logs other
  WHERE other.trade_date = p.trade_date AND other.code = p.code AND other.id <> p.id
)`;
