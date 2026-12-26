// The scanner emits percentage points to two decimals. Reject suspect rows
// before averaging: dilution or summation order must never conceal overflow.
// The daily price snapshot is independent and is never rewritten here.
const MAX_STORABLE_CHANGE = 999_999.99; // sector_learning_logs.average_change numeric(8,2)

type ChangeInput = { changePercent?: unknown; dataSource?: unknown };

export function partitionLearningChanges<T extends ChangeInput>(rows: readonly T[]) {
  const eligible: T[] = [];
  const audit = {
    total: rows.length, missing: 0, zero: 0, quarantined: 0,
    invalid: 0, belowMinimum: 0, aboveMaximum: 0,
    rejectedSources: { intraday: 0, dailyFallback: 0, unknown: 0 },
  };
  for (const row of rows) {
    const change = row.changePercent;
    // Keep the existing semantics for missing values: not in the average.
    if (change == null) {
      audit.missing++;
    } else if (typeof change !== "number" || !Number.isFinite(change) ||
               change < -100 || change > MAX_STORABLE_CHANGE) {
      if (typeof change !== "number" || !Number.isFinite(change)) audit.invalid++;
      else if (change < -100) audit.belowMinimum++;
      else audit.aboveMaximum++;
      audit.quarantined++;
      if (row.dataSource === "intraday") audit.rejectedSources.intraday++;
      else if (row.dataSource === "daily_fallback") audit.rejectedSources.dailyFallback++;
      else audit.rejectedSources.unknown++;
      continue;
    } else if (change === 0) {
      audit.zero++;
    }
    eligible.push(row);
  }
  return { eligible, audit };
}

// Manual rebuilds and legacy writers must not silently replace a complete day
// with a partial batch. Only the primary daily save handles partial batches.
export function assertLearningChanges(rows: readonly ChangeInput[]) {
  const { audit } = partitionLearningChanges(rows);
  if (audit.quarantined) throw new Error(`Unsafe learning changes: ${JSON.stringify(audit)}`);
}
