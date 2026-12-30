-- Dedicated DB02 only. No raw messages, credentials or external endpoints.
BEGIN;
CREATE TABLE IF NOT EXISTS cc_operational_event (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 ts timestamptz NOT NULL DEFAULT now(),
 trace_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('ui','provider')),
 ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 99),
 event text NOT NULL CHECK(length(event) BETWEEN 1 AND 80),
 provider text CHECK(length(provider)<=80),
 capability text CHECK(length(capability)<=80),
 outcome text NOT NULL CHECK(outcome IN ('ok','failed','rejected','cancelled','reported')),
 duration_ms double precision CHECK(duration_ms BETWEEN 0 AND 600000),
 occurrences integer NOT NULL CHECK(occurrences BETWEEN 1 AND 100),
 principal_id uuid,
 principal_type text CHECK(principal_type IN ('visitor','user','member','admin','blacklist')),
 sample_permille integer NOT NULL CHECK(sample_permille BETWEEN 0 AND 1000),
 UNIQUE(trace_id,kind,ordinal)
);
CREATE INDEX IF NOT EXISTS cc_operational_event_time ON cc_operational_event(ts,seq);
CREATE INDEX IF NOT EXISTS cc_operational_event_principal ON cc_operational_event(principal_id,ts DESC,seq DESC) WHERE principal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cc_operational_event_provider ON cc_operational_event(provider,capability,ts DESC) WHERE kind='provider';
CREATE INDEX IF NOT EXISTS cc_operational_event_provider_time ON cc_operational_event(ts DESC,seq DESC) WHERE kind='provider';
-- New selection map contains only provider IDs, never credentials. Existing reset
-- deliberately leaves password selection and disabled password providers intact.
ALTER TABLE cc_control_state ADD COLUMN IF NOT EXISTS selected jsonb NOT NULL DEFAULT '{}';
ALTER TABLE cc_control_state ADD COLUMN IF NOT EXISTS password_epoch integer NOT NULL DEFAULT 0 CHECK(password_epoch>=0);
CREATE OR REPLACE FUNCTION cc_control_snapshot() RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object('revision',c.revision,'identities',c.identities,'disabled',c.disabled,'selected',c.selected,'passwordEpoch',c.password_epoch,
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
   disabled=CASE WHEN jsonb_typeof(p->'providers')='array' THEN disabled-ARRAY(SELECT value FROM jsonb_array_elements_text(p->'providers') AS item(value) WHERE value~'^[a-z][a-z0-9-]*\.oauth$') WHEN (p->>'resetProviders')::boolean THEN disabled-'google.oauth' ELSE disabled END WHERE singleton;
 answer:=jsonb_build_object('id',p_id,'status','committed','scope',p_scope,'targets',p->'targets',
    'desired',cc_control_snapshot(),'convergence','on-next-authoritative-read');
 UPDATE cc_control_reset SET committed_at=now(),result=answer WHERE id=p_id;
 INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,target_id,operation,trace_id)
 VALUES(p_owner,'admin','system.reset','ok',p_id,'system.reset.'||p_scope,p_id);
 RETURN answer;
END;
$$;
COMMIT;
