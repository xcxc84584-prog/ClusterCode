-- Additive, only ClusterCode DB02. Existing IAM session and audit data preserved.
BEGIN;
CREATE TABLE IF NOT EXISTS cc_diagnosis_credential (
 id uuid PRIMARY KEY, token_hash text UNIQUE NOT NULL,
 owner_id uuid NOT NULL, owner_role text NOT NULL CHECK(owner_role IN ('visitor','user','admin')),
 kind text NOT NULL CHECK(kind IN ('agent','admin')),
 slot integer NOT NULL CHECK(slot BETWEEN 1 AND 128),
 name text NOT NULL, scopes jsonb NOT NULL CHECK(jsonb_typeof(scopes)='array'),
 generation text, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, revoked_at timestamptz,
 UNIQUE(owner_id,owner_role,kind,slot),
 CHECK(expires_at<=created_at+interval '24 hours'),
 CHECK(kind<>'admin' OR owner_role='admin'),
 CHECK((owner_role='admin')=(generation IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cc_diagnosis_expiry ON cc_diagnosis_credential(expires_at);
ALTER TABLE cc_iam_audit ADD COLUMN IF NOT EXISTS actor_type text;
ALTER TABLE cc_iam_audit ADD COLUMN IF NOT EXISTS token_id uuid;
ALTER TABLE cc_iam_audit ADD COLUMN IF NOT EXISTS transport text;
ALTER TABLE cc_iam_audit ADD COLUMN IF NOT EXISTS operation text;
CREATE INDEX IF NOT EXISTS cc_iam_audit_token ON cc_iam_audit(token_id,seq DESC) WHERE token_id IS NOT NULL;
COMMIT;
