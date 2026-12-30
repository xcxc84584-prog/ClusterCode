-- Apply only to ClusterCode DB02 after 001-iam.sql. No existing records changed.
BEGIN;
CREATE TABLE IF NOT EXISTS cc_runtime_task (
  id text PRIMARY KEY,
  state text NOT NULL CHECK(state IN ('running','paused','completed')),
  revision integer NOT NULL DEFAULT 0,
  lease_id uuid,
  lease_until timestamptz,
  checkpoint jsonb NOT NULL DEFAULT '{"batches":0}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state='running')=(lease_id IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS cc_runtime_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  revision integer NOT NULL DEFAULT 0,
  settings jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO cc_runtime_policy(singleton) VALUES(true) ON CONFLICT DO NOTHING;
COMMIT;
