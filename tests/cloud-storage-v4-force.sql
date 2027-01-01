BEGIN;
DO $$
DECLARE
 owner uuid:='11111111-1111-4111-8111-111111111114';
 other uuid:='11111111-1111-4111-8111-111111111115';
 p text:='chat/room/messages/m';
 unknown text:='chat/other/messages/m';
 main_rev text:=repeat('a',64);
 side_rev text:=repeat('b',64);
 new_rev text:=repeat('c',64);
 chunk_rev text:=repeat('d',64);
 old_hash text:=repeat('1',64);
 new_hash text:=repeat('2',64);
 chunk_hash text:=repeat('3',64);
 chunk_path text:=p||'/.parts/'||chunk_hash||'/0';
 plan uuid:=gen_random_uuid();
 stage uuid:=gen_random_uuid();
 chunk_stage uuid:=gen_random_uuid();
 token text:=repeat('e',64);
 generation bigint;
 outcome jsonb;
BEGIN
 INSERT INTO cc_iam_principal(id,kind,issuer,subject) VALUES(owner,'user','ci','force-owner'),(other,'user','ci','force-other');
 PERFORM cc_storage_device_register(owner,'a',token);
 PERFORM cc_storage_device_register(owner,'b',token);
 DECLARE op uuid:=gen_random_uuid(); BEGIN
  PERFORM cc_storage_reserve_branch(owner,op,p,'main',main_rev,NULL,old_hash,10,NULL,false,old_hash);
  PERFORM cc_storage_commit_branch(owner,op,'a',token);
 END;
 DECLARE op uuid:=gen_random_uuid(); BEGIN
  PERFORM cc_storage_reserve_branch(owner,op,p,'side',side_rev,main_rev,old_hash,12,NULL,false,old_hash);
  PERFORM cc_storage_commit_branch(owner,op,'b',token);
 END;
 DECLARE op uuid:=gen_random_uuid(); BEGIN
  PERFORM cc_storage_reserve_branch(owner,op,unknown,'main',repeat('f',64),NULL,old_hash,10,NULL,false,old_hash);
  PERFORM cc_storage_commit_branch(owner,op,'a',token);
 END;
 SELECT a.generation INTO generation FROM cc_storage_account a WHERE principal_id=owner;
 outcome:=cc_storage_force_prepare(owner,gen_random_uuid(),'a',token,generation,jsonb_build_object(unknown,old_hash),300);
 IF outcome->>'state'<>'FORCE_UNLOADED_BRANCHES' THEN RAISE EXCEPTION 'unloaded branch accepted: %',outcome; END IF;
 outcome:=cc_storage_force_prepare(owner,plan,'a',token,generation,jsonb_build_object(p,new_hash),300);
 IF outcome->>'state'<>'preview' OR (outcome->'entries'->p->>'same')::boolean THEN RAISE EXCEPTION 'preview incorrect: %',outcome; END IF;
 IF cc_storage_force_stage(owner,plan,'a',token,chunk_stage,chunk_path,chunk_rev,NULL,chunk_hash,9,NULL,false,NULL,'[]'::jsonb)<>'reserved' THEN RAISE EXCEPTION 'chunk reserve failed'; END IF;
 IF cc_storage_force_stage(owner,plan,'a',token,stage,p,new_rev,main_rev,new_hash,15,NULL,false,new_hash,
  jsonb_build_array(jsonb_build_object('path',chunk_path,'hash',chunk_hash,'size',9)))<>'reserved' THEN RAISE EXCEPTION 'record reserve failed'; END IF;
 IF (SELECT revision FROM cc_storage_head WHERE principal_id=owner AND path=p)<>main_rev THEN RAISE EXCEPTION 'stage visible'; END IF;
 BEGIN
  PERFORM cc_storage_commit_branch(owner,stage,'a',token);
  RAISE EXCEPTION 'guard failed';
 EXCEPTION WHEN raise_exception THEN
  IF SQLERRM='guard failed' THEN RAISE; END IF;
 END;
 PERFORM cc_storage_force_ready(owner,plan,stage);
 outcome:=cc_storage_force_commit(owner,plan,'a',token);
 IF outcome->>'state'<>'OPERATION_PENDING' THEN RAISE EXCEPTION 'incomplete commit accepted: %',outcome; END IF;
 PERFORM cc_storage_force_ready(owner,plan,chunk_stage);
 outcome:=cc_storage_force_commit(other,plan,'a',token);
 IF outcome->>'state'<>'DEVICE_UNAUTHORIZED' THEN RAISE EXCEPTION 'cross-account commit accepted'; END IF;
 outcome:=cc_storage_force_commit(owner,plan,'a',token);
 IF outcome->>'state'<>'committed' OR (outcome->>'purgedBlocks')::integer<>1 THEN RAISE EXCEPTION 'commit failed: %',outcome; END IF;
 IF (SELECT revision FROM cc_storage_head WHERE principal_id=owner AND path=p)<>new_rev OR
    NOT EXISTS(SELECT 1 FROM cc_storage_head WHERE principal_id=owner AND path=unknown) OR
    EXISTS(SELECT 1 FROM cc_storage_block WHERE principal_id=owner AND revision=side_rev AND state<>'aborted') OR
    NOT EXISTS(SELECT 1 FROM cc_storage_job WHERE id=(outcome->>'jobId')::uuid AND kind='bulk_delete') OR
    NOT EXISTS(SELECT 1 FROM cc_storage_account_pointer_intent WHERE principal_id=owner AND path=p AND target_revision=new_rev)
 THEN RAISE EXCEPTION 'atomic metadata incorrect'; END IF;
 IF cc_storage_force_commit(owner,plan,'a',token) IS DISTINCT FROM outcome THEN RAISE EXCEPTION 'replay not idempotent'; END IF;
 IF cc_storage_force_abort(owner,plan,'a',token) IS DISTINCT FROM outcome THEN RAISE EXCEPTION 'abort lost committed outcome'; END IF;
 SELECT a.generation INTO generation FROM cc_storage_account a WHERE principal_id=owner;
 outcome:=cc_storage_force_prepare(owner,gen_random_uuid(),'a',token,generation-1,jsonb_build_object(p,new_hash),300);
 IF outcome->>'state'<>'STALE_FORCE_PLAN' THEN RAISE EXCEPTION 'stale preview accepted'; END IF;
END $$;
ROLLBACK;
