BEGIN;
-- A force sync is one account transaction. Reserved objects are invisible until
-- confirmation, and ordinary block commit cannot publish a force reservation.
CREATE TABLE IF NOT EXISTS cc_storage_force_plan (
 id uuid PRIMARY KEY, principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
 device_id text NOT NULL, generation bigint NOT NULL, pointer_seq bigint NOT NULL,
 entries jsonb NOT NULL, expires_at timestamptz NOT NULL, result jsonb
);
CREATE INDEX IF NOT EXISTS cc_storage_force_plan_expiry ON cc_storage_force_plan(principal_id,expires_at);
ALTER TABLE cc_storage_block ADD COLUMN IF NOT EXISTS force_plan uuid,
 ADD COLUMN IF NOT EXISTS force_ready boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS force_dependencies jsonb NOT NULL DEFAULT '[]'::jsonb,
 ADD COLUMN IF NOT EXISTS force_gc_job uuid;
CREATE INDEX IF NOT EXISTS cc_storage_force_blocks ON cc_storage_block(principal_id,force_plan) WHERE force_plan IS NOT NULL;

CREATE OR REPLACE FUNCTION cc_storage_force_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.force_plan IS NOT NULL AND NEW.state='committed' AND OLD.state<>'committed'
    AND current_setting('cc.force_plan',true) IS DISTINCT FROM OLD.force_plan::text THEN
   RAISE EXCEPTION 'Force reservation requires atomic confirmation';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS cc_storage_force_guard ON cc_storage_block;
CREATE TRIGGER cc_storage_force_guard BEFORE UPDATE OF state ON cc_storage_block
 FOR EACH ROW EXECUTE FUNCTION cc_storage_force_guard();

CREATE INDEX IF NOT EXISTS cc_storage_force_expiry_global ON cc_storage_force_plan(expires_at);

CREATE OR REPLACE FUNCTION cc_storage_force_device(p_owner uuid,p_device text,p_token text)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM cc_storage_device WHERE principal_id=p_owner AND device_id=p_device
  AND revoked_at IS NULL AND token_hash IS NOT NULL AND token_hash=p_token)
$$;

CREATE OR REPLACE FUNCTION cc_storage_force_prepare(p_owner uuid,p_id uuid,p_device text,p_token text,
 p_generation bigint,p_entries jsonb,p_ttl integer) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE a cc_storage_account%ROWTYPE; snapshot jsonb; side_count integer;
BEGIN
 INSERT INTO cc_storage_account(principal_id) VALUES(p_owner) ON CONFLICT DO NOTHING;
 SELECT * INTO a FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 IF NOT cc_storage_force_device(p_owner,p_device,p_token) THEN RETURN jsonb_build_object('state','DEVICE_UNAUTHORIZED'); END IF;
 IF a.generation<>p_generation THEN RETURN jsonb_build_object('state','STALE_FORCE_PLAN'); END IF;
 -- A sparse device cannot authorize deletion of an unloaded VP's branches.
 IF EXISTS(SELECT 1 FROM cc_storage_block b WHERE b.principal_id=p_owner AND b.state='committed'
   AND b.branch_id<>'main' AND NOT (p_entries ? b.path)) OR
   EXISTS(SELECT 1 FROM cc_storage_file_branch f WHERE f.principal_id=p_owner AND f.branch_id<>'main'
   AND NOT (p_entries ? f.path)) THEN
   RETURN jsonb_build_object('state','FORCE_UNLOADED_BRANCHES');
 END IF;
 IF EXISTS(SELECT 1 FROM cc_storage_tombstone t,jsonb_object_keys(p_entries) AS k(path)
    WHERE t.principal_id=p_owner AND cc_storage_path_matches(k.path,t.path)) THEN
   RETURN jsonb_build_object('state','PATH_ERASED');
 END IF;
 SELECT COALESCE(jsonb_object_agg(e.key,jsonb_build_object('hash',e.value,'expected',h.revision,
   'same',COALESCE(CASE WHEN e.value='null'::jsonb THEN (h.revision IS NULL AND NOT EXISTS(SELECT 1 FROM cc_storage_file_branch fb WHERE fb.principal_id=p_owner AND fb.path=e.key AND fb.branch_id<>'main')) OR b.tombstone
      ELSE h.revision IS NOT NULL AND NOT b.tombstone AND b.content_hash=(e.value#>>'{}') END,false))), '{}'::jsonb)
 INTO snapshot FROM jsonb_each(p_entries) e
 LEFT JOIN cc_storage_head h ON h.principal_id=p_owner AND h.path=e.key
 LEFT JOIN cc_storage_block b ON b.principal_id=p_owner AND b.revision=h.revision;
 SELECT count(*) INTO side_count FROM cc_storage_file_branch WHERE principal_id=p_owner AND branch_id<>'main';
 DELETE FROM cc_storage_force_plan WHERE principal_id=p_owner AND expires_at<now() AND (result IS NULL OR expires_at<now()-interval '24 hours');
 INSERT INTO cc_storage_force_plan VALUES(p_id,p_owner,p_device,a.generation,a.pointer_seq,snapshot,
  now()+make_interval(secs=>p_ttl),NULL);
 RETURN jsonb_build_object('state','preview','plan',p_id,'entries',snapshot,'branches',side_count);
END $$;

CREATE OR REPLACE FUNCTION cc_storage_force_stage(p_owner uuid,p_plan uuid,p_device text,p_token text,
 p_op uuid,p_path text,p_revision text,p_parent text,p_hash text,p_size integer,p_order bigint,
 p_tombstone boolean,p_content text,p_deps jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE a cc_storage_account%ROWTYPE; f cc_storage_force_plan%ROWTYPE; e jsonb; state text;
BEGIN
 SELECT * INTO a FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 SELECT * INTO f FROM cc_storage_force_plan WHERE id=p_plan AND principal_id=p_owner;
 IF NOT FOUND OR f.device_id<>p_device OR NOT cc_storage_force_device(p_owner,p_device,p_token) THEN RETURN 'DEVICE_UNAUTHORIZED'; END IF;
 IF f.result IS NOT NULL OR f.expires_at<=now() OR a.generation<>f.generation OR a.pointer_seq<>f.pointer_seq THEN RETURN 'STALE_FORCE_PLAN'; END IF;
 e:=f.entries->p_path;
 IF e IS NULL THEN
   -- Immutable chunks of a changed record may be staged, never arbitrary VPs.
   IF p_path !~ '/\.parts/[a-f0-9]{64}/[0-9]+$' OR p_parent IS NOT NULL OR p_tombstone OR p_content IS NOT NULL
      OR NOT EXISTS(SELECT 1 FROM jsonb_each(f.entries) j WHERE NOT (j.value->>'same')::boolean
          AND starts_with(p_path,j.key||'/.parts/')) THEN RETURN 'INVALID_REQUEST'; END IF;
 ELSE
   IF (e->>'same')::boolean OR (e->>'expected') IS DISTINCT FROM p_parent
      OR (e->>'hash') IS DISTINCT FROM p_content OR p_tombstone IS DISTINCT FROM (e->'hash'='null'::jsonb)
   THEN RETURN 'STALE_FORCE_PLAN'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM cc_storage_block WHERE principal_id=p_owner AND operation=p_op AND force_plan IS DISTINCT FROM p_plan)
    OR EXISTS(SELECT 1 FROM cc_storage_block WHERE principal_id=p_owner AND force_plan=p_plan AND path=p_path AND operation<>p_op)
 THEN RETURN 'OPERATION_CONFLICT'; END IF;
 state:=cc_storage_reserve_branch(p_owner,p_op,p_path,'main',p_revision,p_parent,p_hash,p_size,p_order,p_tombstone,p_content,COALESCE((SELECT jsonb_agg(d->>'path') FROM jsonb_array_elements(p_deps) d),'[]'::jsonb),NULL);
 IF state='reserved' THEN UPDATE cc_storage_block SET force_plan=p_plan,force_dependencies=p_deps WHERE principal_id=p_owner AND operation=p_op; END IF;
 RETURN state;
END $$;

CREATE OR REPLACE FUNCTION cc_storage_force_ready(p_owner uuid,p_plan uuid,p_op uuid)
RETURNS boolean LANGUAGE sql AS $$
 WITH u AS (UPDATE cc_storage_block SET force_ready=true WHERE principal_id=p_owner AND force_plan=p_plan
   AND operation=p_op AND state='reserved' AND expires_at>now() RETURNING 1)
 SELECT EXISTS(SELECT 1 FROM u)
$$;

CREATE OR REPLACE FUNCTION cc_storage_force_abort(p_owner uuid,p_plan uuid,p_device text,p_token text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE f cc_storage_force_plan%ROWTYPE;
BEGIN
 PERFORM 1 FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 SELECT * INTO f FROM cc_storage_force_plan WHERE id=p_plan AND principal_id=p_owner FOR UPDATE;
 IF NOT FOUND OR f.device_id<>p_device OR NOT cc_storage_force_device(p_owner,p_device,p_token) THEN RETURN jsonb_build_object('state','DEVICE_UNAUTHORIZED'); END IF;
 IF f.result IS NOT NULL THEN RETURN f.result; END IF;
 UPDATE cc_storage_force_plan SET expires_at=now() WHERE id=p_plan;
 UPDATE cc_storage_block SET expires_at=now() WHERE principal_id=p_owner AND force_plan=p_plan AND state='reserved';
 RETURN jsonb_build_object('state','cancelled');
END $$;

CREATE OR REPLACE FUNCTION cc_storage_force_commit(p_owner uuid,p_plan uuid,p_device text,p_token text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE a cc_storage_account%ROWTYPE; f cc_storage_force_plan%ROWTYPE; b record; e record;
 outcome jsonb; op uuid; seq bigint; keys jsonb; removed bigint; current_removed bigint; pending jsonb; job uuid; pointers jsonb:='{}'::jsonb;
BEGIN
 SELECT * INTO a FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 SELECT * INTO f FROM cc_storage_force_plan WHERE id=p_plan AND principal_id=p_owner FOR UPDATE;
 IF NOT FOUND OR f.device_id<>p_device OR NOT cc_storage_force_device(p_owner,p_device,p_token) THEN RETURN jsonb_build_object('state','DEVICE_UNAUTHORIZED'); END IF;
 IF f.result IS NOT NULL THEN RETURN f.result; END IF;
 IF f.expires_at<=now() OR a.generation<>f.generation OR a.pointer_seq<>f.pointer_seq THEN RETURN jsonb_build_object('state','STALE_FORCE_PLAN'); END IF;
 IF COALESCE(cc_storage_quota(p_owner),0)<=0 THEN RETURN jsonb_build_object('state','QUOTA_UNAVAILABLE'); END IF;
 IF EXISTS(SELECT 1 FROM cc_storage_block WHERE principal_id=p_owner AND state IN ('reserved','deleting')
    AND (force_plan IS NULL OR (force_plan=p_plan AND (NOT force_ready OR expires_at<=now()))))
   OR EXISTS(SELECT 1 FROM jsonb_each(f.entries) j WHERE NOT (j.value->>'same')::boolean
     AND NOT EXISTS(SELECT 1 FROM cc_storage_block s WHERE s.principal_id=p_owner AND s.force_plan=p_plan AND s.path=j.key AND s.state='reserved' AND s.force_ready))
 THEN RETURN jsonb_build_object('state','OPERATION_PENDING'); END IF;
 -- Verify all declared chunk dependencies are available in the verified stage or main.
 IF EXISTS(SELECT 1 FROM cc_storage_block s CROSS JOIN LATERAL jsonb_array_elements(s.force_dependencies) d
   WHERE s.principal_id=p_owner AND s.force_plan=p_plan AND NOT EXISTS(
    SELECT 1 FROM cc_storage_block x WHERE x.principal_id=p_owner AND x.path=d->>'path' AND x.hash=d->>'hash' AND x.size=(d->>'size')::integer AND x.branch_id='main'
     AND ((x.state='reserved' AND x.force_plan=p_plan AND x.force_ready) OR
      (x.state='committed' AND EXISTS(SELECT 1 FROM cc_storage_head h WHERE h.principal_id=p_owner AND h.revision=x.revision)))))
 THEN RETURN jsonb_build_object('state','MISSING_BLOCK'); END IF;
 -- Do not prune anything referenced by retained history or an independent manifest.
 IF EXISTS(SELECT 1 FROM cc_storage_block s WHERE s.principal_id=p_owner AND s.state='committed' AND s.branch_id<>'main'
   AND (NOT(f.entries ? s.path)
    OR EXISTS(SELECT 1 FROM cc_storage_block x WHERE x.principal_id=p_owner AND x.branch_id='main' AND x.parent=s.revision AND x.state='committed')
    OR EXISTS(SELECT 1 FROM cc_storage_head h WHERE h.principal_id=p_owner AND h.revision=s.revision)
    OR EXISTS(SELECT 1 FROM cc_storage_manifest m WHERE m.principal_id=p_owner AND m.state='committed'
      AND m.entries @> jsonb_build_array(jsonb_build_object('hash',s.hash)))))
 THEN RETURN jsonb_build_object('state','REFERENCED_BLOCK'); END IF;
 PERFORM set_config('cc.force_plan',p_plan::text,true);
 FOR b IN SELECT operation FROM cc_storage_block WHERE principal_id=p_owner AND force_plan=p_plan AND state='reserved'
    ORDER BY (position('/.parts/' in path)>0) DESC,path
 LOOP
   outcome:=cc_storage_commit_branch(p_owner,b.operation,NULL,NULL);
   IF outcome->>'state'<>'committed' THEN RAISE EXCEPTION 'Force commit rolled back: %',outcome; END IF;
 END LOOP;
 -- Account intents use the existing sparse reconciliation/ack mechanism.
 FOR e IN SELECT h.path,h.revision FROM cc_storage_head h WHERE h.principal_id=p_owner AND f.entries ? h.path
 LOOP
   UPDATE cc_storage_pointer_op SET state='cancelled' WHERE principal_id=p_owner AND path=e.path AND state IN ('preview','pending_devices');
   UPDATE cc_storage_account SET pointer_seq=pointer_seq+1 WHERE principal_id=p_owner RETURNING pointer_seq INTO seq;
   SELECT COALESCE(jsonb_agg(device_id ORDER BY device_id),'[]'::jsonb) INTO pending FROM cc_storage_device
     WHERE principal_id=p_owner AND revoked_at IS NULL;
   op:=gen_random_uuid();
   INSERT INTO cc_storage_pointer_op(id,principal_id,scope,actor_id,actor_role,path,target_branch,target_revision,
      op_kind,intent_generation,state,pending_devices,expires_at,committed_at)
    VALUES(op,p_owner,'account',p_owner,'user',e.path,'main',e.revision,'select',seq,'pending_devices',pending,f.expires_at,now());
   INSERT INTO cc_storage_account_pointer_intent(principal_id,path,target_branch,target_revision,op_kind,intent_generation,op_id)
     VALUES(p_owner,e.path,'main',e.revision,'select',seq,op)
     ON CONFLICT(principal_id,path) DO UPDATE SET target_branch='main',target_revision=EXCLUDED.target_revision,
       op_kind='select',intent_generation=EXCLUDED.intent_generation,op_id=EXCLUDED.op_id,updated_at=now();
   pointers:=pointers||jsonb_build_object(e.path,jsonb_build_object('revision',e.revision,'generation',seq,'opId',op));
   UPDATE cc_storage_device_pointer SET branch_id='main',head_revision=e.revision,baseline_revision=e.revision,updated_at=now()
      WHERE principal_id=p_owner AND path=e.path;
 END LOOP;
 SELECT COALESCE(sum(s.size),0) INTO current_removed FROM cc_storage_block s JOIN cc_storage_file_branch fb
   ON fb.principal_id=s.principal_id AND fb.head_revision=s.revision
   WHERE s.principal_id=p_owner AND s.branch_id<>'main' AND s.state='committed';
 DELETE FROM cc_storage_file_branch WHERE principal_id=p_owner AND branch_id<>'main';
 job:=gen_random_uuid();
 -- Keep an operation tombstone until the object deletion job has finished
 -- and the normal replay horizon has passed. A replay cannot reuse its key.
 WITH removed_rows AS (UPDATE cc_storage_block SET state='aborted',expires_at=now(),force_gc_job=job
   WHERE principal_id=p_owner AND branch_id<>'main' AND state='committed' RETURNING operation,size)
 SELECT COALESCE(sum(size),0),COALESCE(jsonb_agg('accounts/'||p_owner::text||'/blocks/'||operation::text),'[]'::jsonb)
 INTO removed,keys FROM removed_rows;
 UPDATE cc_storage_account SET used_bytes=GREATEST(0,used_bytes-removed),logical_bytes=GREATEST(0,logical_bytes-removed),
   physical_bytes=GREATEST(0,physical_bytes-removed),current_bytes=GREATEST(0,current_bytes-current_removed),
   history_bytes=GREATEST(0,history_bytes-(removed-current_removed)),generation=generation+1 WHERE principal_id=p_owner;
 IF jsonb_array_length(keys)>0 THEN
   INSERT INTO cc_storage_job(id,principal_id,kind,state,checkpoint) VALUES(job,p_owner,'bulk_delete','queued',jsonb_build_object('deleteKeys',keys,'pendingDevices','[]'::jsonb));
 ELSE job:=NULL; END IF;
 outcome:=jsonb_build_object('state','committed','jobId',job,'purgedBlocks',jsonb_array_length(keys),'pointers',pointers);
 UPDATE cc_storage_force_plan SET result=outcome WHERE id=p_plan;
 RETURN outcome;
END $$;
-- Preserve the existing replay horizon and delay force tombstone pruning
-- until physical deletion is durably completed.
CREATE OR REPLACE FUNCTION cc_storage_prune_aborted(p_horizon_hours integer)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE removed integer:=0;
BEGIN
 DELETE FROM cc_storage_restore_plan WHERE expires_at<now()-make_interval(hours=>p_horizon_hours);
 DELETE FROM cc_storage_delete_plan WHERE expires_at<now()-make_interval(hours=>p_horizon_hours);
 DELETE FROM cc_storage_block b WHERE b.state='aborted'
  AND b.expires_at<now()-make_interval(hours=>p_horizon_hours)
  AND (b.force_gc_job IS NULL OR EXISTS(SELECT 1 FROM cc_storage_job j WHERE j.id=b.force_gc_job
     AND j.state='completed' AND j.updated_at<now()-make_interval(hours=>p_horizon_hours)));
 GET DIAGNOSTICS removed=ROW_COUNT;
 DELETE FROM cc_storage_direct_upload WHERE state='aborted' AND expires_at<now()-make_interval(hours=>p_horizon_hours);
 RETURN removed;
END $$;
COMMIT;
