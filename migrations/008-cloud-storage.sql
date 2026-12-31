BEGIN;
-- Account-local quota lock; immutable block revisions; reserved bytes count until
-- a staged object is successfully removed or committed. No global write lock.
CREATE TABLE IF NOT EXISTS cc_storage_account (
 principal_id uuid PRIMARY KEY REFERENCES cc_iam_principal(id),
 used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes>=0),
 reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes>=0),
 lru_enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS cc_storage_block (
 principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
 operation uuid NOT NULL,
 path text NOT NULL,
 revision text NOT NULL CHECK (revision ~ '^[a-f0-9]{64}$'),
 parent text,
 hash text NOT NULL CHECK (hash ~ '^[a-f0-9]{64}$'),
 size integer NOT NULL CHECK (size BETWEEN 1 AND 1048576),
 state text NOT NULL CHECK (state IN ('reserved','committed','deleting','aborted')),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
 committed_at timestamptz,
 PRIMARY KEY(principal_id,operation),
 UNIQUE(principal_id,revision)
);
CREATE TABLE IF NOT EXISTS cc_storage_head (
 principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
 path text NOT NULL,
 revision text NOT NULL,
 PRIMARY KEY(principal_id,path),
 FOREIGN KEY(principal_id,revision) REFERENCES cc_storage_block(principal_id,revision)
);
CREATE INDEX IF NOT EXISTS cc_storage_expiring ON cc_storage_block(expires_at) WHERE state IN ('reserved','deleting');

-- Quota is read from the authoritative principal and runtime settings in the
-- same transaction, not the client or the Worker's possibly stale policy cache.
CREATE OR REPLACE FUNCTION cc_storage_quota(p_owner uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN blocked OR kind='visitor' THEN 0
  WHEN kind='user' AND member_level IS NULL THEN COALESCE((r.settings->>'storageUserQuotaGB')::bigint,5)*1000000000
  WHEN kind='user' AND member_level=1 THEN COALESCE((r.settings->>'storageMember1QuotaGB')::bigint,10)*1000000000
  ELSE NULL END
 FROM cc_iam_principal p CROSS JOIN cc_runtime_policy r WHERE p.id=p_owner AND r.singleton
$$;
CREATE OR REPLACE FUNCTION cc_storage_reserve(p_owner uuid,p_op uuid,p_path text,p_rev text,p_parent text,p_hash text,p_size integer)
 RETURNS text LANGUAGE plpgsql AS $$
DECLARE a cc_storage_account%ROWTYPE; b cc_storage_block%ROWTYPE; h text; q bigint;
BEGIN
 q:=cc_storage_quota(p_owner);
 IF q IS NULL OR q<=0 THEN RETURN 'QUOTA_UNAVAILABLE'; END IF;
 INSERT INTO cc_storage_account(principal_id) VALUES(p_owner) ON CONFLICT DO NOTHING;
 SELECT * INTO a FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 SELECT * INTO b FROM cc_storage_block WHERE principal_id=p_owner AND operation=p_op;
 IF FOUND THEN
  IF b.revision<>p_rev OR b.path<>p_path OR b.hash<>p_hash OR b.size<>p_size OR b.parent IS DISTINCT FROM p_parent THEN RETURN 'OPERATION_CONFLICT'; END IF;
  IF b.state='committed' THEN RETURN 'committed'; END IF;
  -- Do not extend pending leases or allow concurrent writes to one staging key.
  RETURN CASE WHEN b.state='aborted' THEN 'OPERATION_EXPIRED' ELSE 'OPERATION_PENDING' END;
 END IF;
 SELECT revision INTO h FROM cc_storage_head WHERE principal_id=p_owner AND path=p_path;
 IF h IS DISTINCT FROM p_parent THEN RETURN 'REVISION_CONFLICT'; END IF;
 IF a.used_bytes+a.reserved_bytes+p_size>q THEN RETURN 'QUOTA_EXCEEDED'; END IF;
 INSERT INTO cc_storage_block(principal_id,operation,path,revision,parent,hash,size,state)
 VALUES(p_owner,p_op,p_path,p_rev,p_parent,p_hash,p_size,'reserved');
 UPDATE cc_storage_account SET reserved_bytes=reserved_bytes+p_size WHERE principal_id=p_owner;
 RETURN 'reserved';
END $$;
CREATE OR REPLACE FUNCTION cc_storage_commit(p_owner uuid,p_op uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE a cc_storage_account%ROWTYPE; b cc_storage_block%ROWTYPE; h text; q bigint;
BEGIN
 SELECT * INTO a FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 SELECT * INTO b FROM cc_storage_block WHERE principal_id=p_owner AND operation=p_op;
 IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
 IF b.state='committed' THEN RETURN 'committed'; END IF;
 IF b.state<>'reserved' OR b.expires_at<=now() THEN RETURN 'OPERATION_EXPIRED'; END IF;
 q:=cc_storage_quota(p_owner);
 IF q IS NULL OR q<=0 OR a.used_bytes+a.reserved_bytes>q THEN RETURN 'QUOTA_EXCEEDED'; END IF;
 SELECT revision INTO h FROM cc_storage_head WHERE principal_id=p_owner AND path=b.path;
 IF h IS DISTINCT FROM b.parent THEN RETURN 'REVISION_CONFLICT'; END IF;
 UPDATE cc_storage_block SET state='committed',committed_at=now() WHERE principal_id=p_owner AND operation=p_op;
 INSERT INTO cc_storage_head(principal_id,path,revision) VALUES(p_owner,b.path,b.revision)
 ON CONFLICT(principal_id,path) DO UPDATE SET revision=EXCLUDED.revision;
 UPDATE cc_storage_account SET reserved_bytes=reserved_bytes-b.size,used_bytes=used_bytes+b.size WHERE principal_id=p_owner;
 RETURN 'committed';
END $$;
-- Cancellation prevents subsequent publication. Never decrement reserved
-- accounting before the object adapter reports successful removal.
CREATE OR REPLACE FUNCTION cc_storage_cancel(p_owner uuid,p_op uuid) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 UPDATE cc_storage_block SET state='deleting' WHERE principal_id=p_owner AND operation=p_op AND state IN ('reserved','deleting');
 RETURN FOUND;
END $$;
CREATE OR REPLACE FUNCTION cc_storage_release(p_owner uuid,p_op uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
 PERFORM 1 FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 UPDATE cc_storage_block SET state='aborted' WHERE principal_id=p_owner AND operation=p_op AND state='deleting' RETURNING size INTO n;
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE cc_storage_account SET reserved_bytes=reserved_bytes-n WHERE principal_id=p_owner;
 RETURN true;
END $$;

COMMIT;
