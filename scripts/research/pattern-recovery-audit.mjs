// Run with Node 24 to print one read-only PostgreSQL statement. This file
// accepts no credentials, opens no connection and never emits stock prices.
import { TSE_MARKET_CALENDAR } from "../../app/lib/technicalObservation/tseMarketCalendar.ts";
import { DAILY_CHECK_MIN_FUTURE_COVERAGE, DAILY_CHECK_MIN_SNAPSHOT_ROWS, PRICE_REVIEW_AT }
  from "../../app/lib/learning/dailyCheckMarketGuard.ts";
import { PATTERN_PRICE_EVIDENCE_SQL, PATTERN_PRICE_REVIEW_SQL, SINGLE_PATTERN_PER_DAY_SQL }
  from "../../app/lib/learning/patternPriceEvidence.ts";

const iso = value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Invalid calendar date");
  return "DATE '" + value + "'";
};
const { startDate, endDate, closedDates } = TSE_MARKET_CALENDAR;
const sessions = `
  SELECT dt::date AS target_day, LEAD(dt::date) OVER (ORDER BY dt) AS source_day
  FROM generate_series(${iso(startDate)}::timestamp, ${iso(endDate)}::timestamp, INTERVAL '1 day') dt
  WHERE EXTRACT(ISODOW FROM dt) BETWEEN 1 AND 5
    AND dt::date NOT IN (${Array.from(closedDates, iso).join(",")})
`;

// Reasons are mutually exclusive WITHIN each queue state. Even when the
// historical daily values line up, absence of provenance is a hard stop.
console.log(`WITH sessions AS (${sessions}),
coverage AS (
  SELECT date, COUNT(*) AS saved,
         COUNT(*) FILTER (WHERE price > 0 AND price < ${PRICE_REVIEW_AT}) AS priced
  FROM daily_stock_results GROUP BY date
),
audit AS (
  SELECT COALESCE(p.judge_status,'PENDING') AS queue, p.trade_date,
    CASE
      WHEN NOT (${SINGLE_PATTERN_PER_DAY_SQL}) THEN 'DUPLICATE_CODE_DAY'
      WHEN pairs.target_day IS NULL THEN 'NON_SESSION_OR_UNKNOWN'
      WHEN pairs.source_day IS NULL OR pairs.source_day + TIME '15:40' >
        (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo') THEN 'NOT_READY'
      WHEN COALESCE(a.saved,0) < ${DAILY_CHECK_MIN_SNAPSHOT_ROWS} OR
           COALESCE(b.priced,0) < CEIL(a.saved * ${DAILY_CHECK_MIN_FUTURE_COVERAGE}) THEN 'COVERAGE'
      WHEN d.id IS NULL OR NOT COALESCE(p.entry_price=d.price AND
           d.price > 0 AND d.price < 'Infinity'::float8,false) THEN 'ENTRY_MISMATCH'
      WHEN s.id IS NULL OR s.created_at IS NULL OR NOT COALESCE(
           s.price > 0 AND s.price < 'Infinity'::float8,false) THEN 'NO_NEXT_QUOTE'
      WHEN ${PATTERN_PRICE_REVIEW_SQL} THEN 'PRICE_REVIEW'
      WHEN v.daily_result_id IS NULL THEN 'NO_PROVENANCE'
      WHEN NOT COALESCE(v.code=p.code AND v.source_trade_date=pairs.source_day AND
           v.trade_date=pairs.target_day AND v.source_table='daily_stock_results' AND
           v.source_row_id=s.id AND ${PATTERN_PRICE_EVIDENCE_SQL},false) THEN 'INCONSISTENT_EVIDENCE'
      WHEN p.judge_status='ERROR' THEN 'ERROR_NOT_RETRIED'
      WHEN COALESCE(p.result,'UNKNOWN') <> 'UNKNOWN' OR p.judged_at IS NOT NULL
           OR p.judged_price IS NOT NULL THEN 'ALREADY_TOUCHED'
      WHEN d.next_price=v.source_price THEN 'READY_EXACT'
      ELSE 'READY_DECIMAL_REPLAY'
    END AS reason
  FROM pattern_learning_logs p
  LEFT JOIN sessions pairs ON pairs.target_day=p.trade_date
  LEFT JOIN coverage a ON a.date=pairs.target_day::text
  LEFT JOIN coverage b ON b.date=pairs.source_day::text
  LEFT JOIN daily_stock_results d ON d.id=p.trade_date::text||'-'||p.code
    AND d.code=p.code AND d.date=p.trade_date::text
  LEFT JOIN daily_stock_results s ON s.id=pairs.source_day::text||'-'||p.code
    AND s.code=p.code AND s.date=pairs.source_day::text
  LEFT JOIN public.daily_result_price_provenance v ON v.daily_result_id=d.id
  WHERE COALESCE(p.judge_status,'PENDING') IN ('PENDING','ERROR')
)
SELECT queue, reason, COUNT(*)::int AS n, COUNT(DISTINCT trade_date)::int AS days
FROM audit GROUP BY queue, reason ORDER BY queue, reason;`);
