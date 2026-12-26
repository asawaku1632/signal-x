-- Optional private same-day retry journal. No historical import, no public
-- schema, no API access. Only the original save can reserve a trading date.
CREATE SCHEMA signalx_learning_recovery;
REVOKE ALL ON SCHEMA signalx_learning_recovery FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE signalx_learning_recovery.learning_recovery_inputs (
  trade_date date PRIMARY KEY,
  run_id uuid NOT NULL UNIQUE,
  source_at timestamptz NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  input_text text NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((source_at AT TIME ZONE 'Asia/Tokyo')::date = trade_date),
  CHECK (source_at <= captured_at)
);
ALTER TABLE signalx_learning_recovery.learning_recovery_inputs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON signalx_learning_recovery.learning_recovery_inputs FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA signalx_learning_recovery TO service_role;
GRANT SELECT, INSERT ON signalx_learning_recovery.learning_recovery_inputs TO service_role;
-- Also support a server role without BYPASSRLS. No UPDATE or DELETE policy.
CREATE POLICY learning_read_original ON signalx_learning_recovery.learning_recovery_inputs
  FOR SELECT TO service_role USING (true);
CREATE POLICY learning_record_original ON signalx_learning_recovery.learning_recovery_inputs
  FOR INSERT TO service_role WITH CHECK (true);
