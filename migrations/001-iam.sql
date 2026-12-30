-- Run explicitly against the authoritative DB02 Neon database, never DB01/DB03.
BEGIN;
CREATE TABLE IF NOT EXISTS cc_iam_principal (
 id uuid PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('visitor','user')),
 visitor_hash text UNIQUE, issuer text, subject text, display_name text NOT NULL DEFAULT '',
 email text, expires_at timestamptz, last_active timestamptz NOT NULL DEFAULT now(),
 UNIQUE (issuer,subject),
 CHECK ((kind='visitor' AND visitor_hash IS NOT NULL AND expires_at IS NOT NULL AND issuer IS NULL AND subject IS NULL)
 OR (kind='user' AND visitor_hash IS NULL AND expires_at IS NULL AND issuer IS NOT NULL AND subject IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cc_iam_visitor_expiry ON cc_iam_principal(expires_at) WHERE kind='visitor';
CREATE TABLE IF NOT EXISTS cc_iam_session (
 token_hash text PRIMARY KEY, principal_id uuid NOT NULL REFERENCES cc_iam_principal(id),
 expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS cc_iam_session_expiry ON cc_iam_session(expires_at);
CREATE TABLE IF NOT EXISTS cc_iam_oauth (
 state_hash text PRIMARY KEY, browser_hash text NOT NULL, provider text NOT NULL,
 verifier text NOT NULL, nonce text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS cc_iam_oauth_expiry ON cc_iam_oauth(expires_at);
CREATE TABLE IF NOT EXISTS cc_iam_audit (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(),
 principal_id uuid, principal_type text, event text NOT NULL, outcome text NOT NULL,
 provider text, trace_id uuid NOT NULL
);
CREATE INDEX IF NOT EXISTS cc_iam_audit_user ON cc_iam_audit(principal_id,ts DESC,seq DESC);
CREATE INDEX IF NOT EXISTS cc_iam_audit_time ON cc_iam_audit(ts DESC,seq DESC);
CREATE TABLE IF NOT EXISTS cc_iam_policy (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), revision integer NOT NULL DEFAULT 0,
 visitor_days integer NOT NULL DEFAULT 7 CHECK(visitor_days BETWEEN 1 AND 30),
 visitor_touch_min integer NOT NULL DEFAULT 10 CHECK(visitor_touch_min BETWEEN 1 AND 60),
 session_minutes integer NOT NULL DEFAULT 1440 CHECK(session_minutes BETWEEN 5 AND 43200),
 oauth_seconds integer NOT NULL DEFAULT 300 CHECK(oauth_seconds BETWEEN 60 AND 600),
 timeout_ms integer NOT NULL DEFAULT 15000 CHECK(timeout_ms BETWEEN 1000 AND 60000)
);
INSERT INTO cc_iam_policy(singleton) VALUES (true) ON CONFLICT DO NOTHING;
COMMIT;
