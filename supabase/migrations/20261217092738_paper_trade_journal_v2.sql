-- Additive only: existing trades remain NULL (not retrospectively classified).
ALTER TABLE public.paper_trades
  ADD COLUMN IF NOT EXISTS purchase_context jsonb,
  ADD COLUMN IF NOT EXISTS review jsonb;
