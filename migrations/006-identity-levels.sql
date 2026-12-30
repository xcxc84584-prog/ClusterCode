-- Additive migration on ClusterCode's DB02 only. Authentication kind stays
-- stable: a member is a registered user, a blacklist entry can be either kind.
BEGIN;
CREATE TABLE IF NOT EXISTS cc_iam_member_level (
 level_id integer PRIMARY KEY CHECK(level_id>0),
 level_name text NOT NULL UNIQUE CHECK(level_name ~ '^[a-z][a-z0-9_-]{0,31}$')
);
INSERT INTO cc_iam_member_level(level_id,level_name) VALUES (1,'plus'),(2,'pro'),(3,'ultra') ON CONFLICT DO NOTHING;
ALTER TABLE cc_iam_principal ADD COLUMN IF NOT EXISTS blocked boolean NOT NULL DEFAULT false;
ALTER TABLE cc_iam_principal ADD COLUMN IF NOT EXISTS member_level integer REFERENCES cc_iam_member_level(level_id);
ALTER TABLE cc_iam_principal ADD COLUMN IF NOT EXISTS identity_revision integer NOT NULL DEFAULT 0;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='cc_iam_principal'::regclass AND conname='cc_iam_registered_member') THEN
  ALTER TABLE cc_iam_principal ADD CONSTRAINT cc_iam_registered_member CHECK (member_level IS NULL OR kind='user');
 END IF;
END $$;
COMMIT;
