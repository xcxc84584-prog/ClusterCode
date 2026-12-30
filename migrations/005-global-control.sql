-- Additive DB02 control authority; no passwords, business rows or backups are reset.
BEGIN;
CREATE TABLE IF NOT EXISTS cc_control_state (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 revision integer NOT NULL DEFAULT 0,
 identities jsonb NOT NULL DEFAULT '{}',
 disabled jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO cc_control_state(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS cc_control_reset (
 id uuid PRIMARY KEY,
 owner uuid NOT NULL,
 plan jsonb NOT NULL,
 expires_at timestamptz NOT NULL,
 committed_at timestamptz,
 result jsonb
);
CREATE INDEX IF NOT EXISTS cc_iam_audit_provider_time ON cc_iam_audit(ts DESC,provider) WHERE provider IS NOT NULL;
CREATE INDEX IF NOT EXISTS cc_control_reset_history ON cc_control_reset(expires_at DESC,id);
CREATE OR REPLACE FUNCTION cc_control_snapshot() RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object('revision',c.revision,'identities',c.identities,'disabled',c.disabled,
 'runtimeRevision',r.revision,'iamRevision',i.revision)
 FROM cc_control_state c CROSS JOIN cc_runtime_policy r CROSS JOIN cc_iam_policy i
 WHERE c.singleton AND r.singleton AND i.singleton
$$;
CREATE OR REPLACE FUNCTION cc_control_apply_reset(p_id uuid,p_owner uuid,p_revision integer,p_scope text,p_targets jsonb)
 RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
DECLARE job cc_control_reset%ROWTYPE; snapshot jsonb; p jsonb; answer jsonb;
BEGIN
 -- Lock all configuration rows, in a consistent order. Atomic reset requires no external jobs.
 PERFORM 1 FROM cc_runtime_policy WHERE singleton FOR UPDATE;
 PERFORM 1 FROM cc_iam_policy WHERE singleton FOR UPDATE;
 PERFORM 1 FROM cc_control_state WHERE singleton FOR UPDATE;
 SELECT * INTO job FROM cc_control_reset WHERE id=p_id AND owner=p_owner FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 p:=job.plan;
 IF p->>'version'<>'1' OR p->>'scope'<>p_scope OR p->'selectors'<>p_targets OR (p->>'revision')::integer<>p_revision THEN RETURN NULL; END IF;
 IF job.committed_at IS NOT NULL THEN RETURN job.result; END IF;
 snapshot:=cc_control_snapshot();
 IF job.expires_at<=now() OR p->'snapshot'<>snapshot THEN RETURN NULL; END IF;
 IF p->'runtime'<>'{}'::jsonb THEN
   UPDATE cc_runtime_policy SET settings=settings||(p->'runtime'),revision=revision+1 WHERE singleton;
 END IF;
 IF p->'iam'<>'{}'::jsonb THEN
   UPDATE cc_iam_policy SET
    visitor_days=COALESCE((p->'iam'->>'visitorDays')::integer,visitor_days),
    visitor_touch_min=COALESCE((p->'iam'->>'visitorTouchMin')::integer,visitor_touch_min),
    session_minutes=COALESCE((p->'iam'->>'sessionMinutes')::integer,session_minutes),
    oauth_seconds=COALESCE((p->'iam'->>'oauthSeconds')::integer,oauth_seconds),
    timeout_ms=COALESCE((p->'iam'->>'timeoutMs')::integer,timeout_ms),revision=revision+1 WHERE singleton;
 END IF;
 UPDATE cc_control_state SET revision=revision+1,
   identities=CASE WHEN (p->>'resetIdentities')::boolean THEN '{}'::jsonb ELSE identities END,
   disabled=CASE WHEN (p->>'resetProviders')::boolean THEN disabled-'google.oauth' ELSE disabled END WHERE singleton;
 answer:=jsonb_build_object('id',p_id,'status','committed','scope',p_scope,'targets',p->'targets',
    'desired',cc_control_snapshot(),'convergence','on-next-authoritative-read');
 UPDATE cc_control_reset SET committed_at=now(),result=answer WHERE id=p_id;
 INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,target_id,operation,trace_id)
 VALUES(p_owner,'admin','system.reset','ok',p_id,'system.reset.'||p_scope,p_id);
 RETURN answer;
END;
$$;
CREATE OR REPLACE FUNCTION cc_issue_diagnosis_credential(
 p_id uuid,p_hash text,p_owner uuid,p_role text,p_kind text,p_name text,
 p_scopes jsonb,p_seconds integer,p_generation text,p_max integer,p_replace text
) RETURNS SETOF cc_diagnosis_credential LANGUAGE plpgsql VOLATILE AS $$
DECLARE chosen integer; active_count integer; cfg jsonb;
BEGIN
 IF p_max<1 OR p_max>128 OR p_seconds<60 OR p_seconds>86400 THEN
   RAISE EXCEPTION 'Invalid credential policy';
 END IF;
 -- Share-lock the authoritative policy until issuance commits, fencing concurrent updates.
 SELECT settings INTO STRICT cfg FROM cc_runtime_policy WHERE singleton FOR SHARE;
 IF p_kind='agent' THEN
   p_max:=LEAST(p_max,COALESCE((cfg->>'agentTokenMaxActive')::integer,32));
   IF p_seconds>COALESCE((cfg->>'agentTokenMaxSeconds')::integer,86400) THEN
     RAISE EXCEPTION 'Credential lifetime exceeds current policy' USING ERRCODE='P0001';
   END IF;
 ELSE
   p_max:=LEAST(p_max,COALESCE((cfg->>'adminSessionMaxActive')::integer,16));
   p_seconds:=LEAST(p_seconds,COALESCE((cfg->>'adminSessionSeconds')::integer,3600));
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
