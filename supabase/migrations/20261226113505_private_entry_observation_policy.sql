-- The server compares each session against a policy set before the open.
-- No default amounts or public access. Missing settings disable only this study.
CREATE SCHEMA signalx_research_private;
REVOKE ALL ON SCHEMA signalx_research_private FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE signalx_research_private.entry_observation_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  budget_yen integer NOT NULL CHECK (budget_yen > 0),
  target_profit_yen integer NOT NULL CHECK (target_profit_yen BETWEEN 1 AND budget_yen),
  loss_threshold_yen integer NOT NULL CHECK (loss_threshold_yen BETWEEN 1 AND budget_yen),
  configured_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE signalx_research_private.entry_observation_policy ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON signalx_research_private.entry_observation_policy FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA signalx_research_private TO service_role;
GRANT SELECT ON signalx_research_private.entry_observation_policy TO service_role;
CREATE POLICY entry_policy_read ON signalx_research_private.entry_observation_policy
  FOR SELECT TO service_role USING (true);
