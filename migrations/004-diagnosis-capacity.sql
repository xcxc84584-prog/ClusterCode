-- Preserve existing credentials and IDs. Capacity is scoped to a password generation
-- so a rotation cannot lock out the next administrator. Apply before this runtime.
BEGIN;
ALTER TABLE cc_diagnosis_credential DROP CONSTRAINT IF EXISTS cc_diagnosis_credential_owner_id_owner_role_kind_slot_key;
CREATE UNIQUE INDEX IF NOT EXISTS cc_diagnosis_credential_generation_slot
 ON cc_diagnosis_credential(owner_id,owner_role,kind,COALESCE(generation,''),slot);
ALTER TABLE cc_iam_audit ADD COLUMN IF NOT EXISTS target_id uuid;
CREATE INDEX IF NOT EXISTS cc_iam_audit_trace ON cc_iam_audit(trace_id,seq DESC);
CREATE INDEX IF NOT EXISTS cc_iam_audit_target ON cc_iam_audit(target_id,seq DESC) WHERE target_id IS NOT NULL;
-- VOLATILE PL/pgSQL uses a fresh statement snapshot after the transaction lock.
-- Serialize issuance per owner, role, kind and generation; no cross-owner lock.
-- Revocation can only decrease capacity. A confirmed re-login replaces its own
-- admin token atomically, without first losing the old session on failure.
CREATE OR REPLACE FUNCTION cc_issue_diagnosis_credential(
 p_id uuid,p_hash text,p_owner uuid,p_role text,p_kind text,p_name text,
 p_scopes jsonb,p_seconds integer,p_generation text,p_max integer,p_replace text
) RETURNS SETOF cc_diagnosis_credential LANGUAGE plpgsql VOLATILE AS $$
DECLARE chosen integer; active_count integer;
BEGIN
 IF p_max<1 OR p_max>128 OR p_seconds<60 OR p_seconds>86400 THEN
   RAISE EXCEPTION 'Invalid credential policy';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_owner::text||':'||p_role||':'||p_kind||':'||COALESCE(p_generation,''),0));
 IF p_kind='admin' AND p_replace IS NOT NULL THEN
   UPDATE cc_diagnosis_credential SET revoked_at=clock_timestamp()
   WHERE owner_id=p_owner AND owner_role=p_role AND kind='admin'
     AND generation IS NOT DISTINCT FROM p_generation AND token_hash=p_replace AND revoked_at IS NULL;
 END IF;
 SELECT count(*) INTO active_count FROM cc_diagnosis_credential 
 WHERE owner_id=p_owner AND owner_role=p_role AND kind=p_kind AND generation IS NOT DISTINCT FROM p_generation
   AND expires_at>clock_timestamp() AND revoked_at IS NULL;
 -- Existing tokens remain valid if the limit is reduced; do not issue more.
 IF active_count>=p_max THEN
   -- Roll back a tentative replacement rather than logging out on capacity failure.
   IF p_replace IS NOT NULL THEN RAISE EXCEPTION 'Credential capacity reached' USING ERRCODE='P0001'; END IF;
   RETURN;
 END IF;
 SELECT s INTO chosen FROM generate_series(1,128) s
 WHERE NOT EXISTS (SELECT 1 FROM cc_diagnosis_credential c WHERE c.owner_id=p_owner AND c.owner_role=p_role
   AND c.kind=p_kind AND c.generation IS NOT DISTINCT FROM p_generation AND c.slot=s
   AND c.expires_at>clock_timestamp() AND c.revoked_at IS NULL) ORDER BY s LIMIT 1;
 IF chosen IS NULL THEN RETURN; END IF;
 RETURN QUERY INSERT INTO cc_diagnosis_credential(id,token_hash,owner_id,owner_role,kind,slot,name,scopes,generation,created_at,expires_at)
 VALUES(p_id,p_hash,p_owner,p_role,p_kind,chosen,p_name,p_scopes,p_generation,now(),now()+p_seconds*interval '1 second')
 ON CONFLICT(owner_id,owner_role,kind,(COALESCE(generation,'')),slot) DO UPDATE SET
 id=EXCLUDED.id, token_hash=EXCLUDED.token_hash, name=EXCLUDED.name, scopes=EXCLUDED.scopes,
 created_at=EXCLUDED.created_at, expires_at=EXCLUDED.expires_at, revoked_at=NULL
 WHERE cc_diagnosis_credential.expires_at<=clock_timestamp() OR cc_diagnosis_credential.revoked_at IS NOT NULL
 RETURNING *;
END;
$$;
COMMIT;
