-- Disposable CI database only. Test quota reservation/commit and isolation;
-- leave no test account or configuration data behind.
BEGIN;
DO $$
DECLARE
 owner uuid:='11111111-1111-4111-8111-111111111111';
 other uuid:='22222222-2222-4222-8222-222222222222';
 member_id uuid:='33333333-3333-4333-8333-333333333333';
 visitor_id uuid:='44444444-4444-4444-8444-444444444444';
 op uuid:='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 op2 uuid:='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 rev text:=repeat('a',64);
 rev2 text:=repeat('b',64);
 h text:=repeat('c',64);
 path text:='chat/room/blocks/1';
BEGIN
 INSERT INTO cc_iam_principal(id,kind,issuer,subject,member_level) VALUES
 (owner,'user','ci','storage-owner',NULL),(other,'user','ci','storage-other',NULL),(member_id,'user','ci','storage-member',1);
 INSERT INTO cc_iam_principal(id,kind,visitor_hash,expires_at) VALUES(visitor_id,'visitor',repeat('v',43),now()+interval '1 day');
 IF cc_storage_quota(owner)<>5000000000 OR cc_storage_quota(member_id)<>10000000000 OR cc_storage_quota(visitor_id)<>0 THEN RAISE EXCEPTION 'invalid quota policy'; END IF;
 IF cc_storage_reserve(owner,op,path,rev,NULL,h,7)<>'reserved' THEN RAISE EXCEPTION 'reservation failed'; END IF;
 IF cc_storage_reserve(owner,op,path,rev,NULL,h,7)<>'OPERATION_PENDING' THEN RAISE EXCEPTION 'duplicate reservation admitted'; END IF;
 IF cc_storage_commit(owner,op)<>'committed' THEN RAISE EXCEPTION 'commit failed'; END IF;
 IF cc_storage_reserve(owner,op,path,rev,NULL,h,7)<>'committed' THEN RAISE EXCEPTION 'idempotency failed'; END IF;
 IF cc_storage_reserve(owner,op2,path,rev2,NULL,h,9)<>'REVISION_CONFLICT' THEN RAISE EXCEPTION 'stale revision admitted'; END IF;
 IF cc_storage_reserve(owner,op2,path,rev2,rev,h,9)<>'reserved' THEN RAISE EXCEPTION 'reservation 2 failed'; END IF;
 IF NOT cc_storage_cancel(owner,op2) OR NOT cc_storage_release(owner,op2) THEN RAISE EXCEPTION 'release failed'; END IF;
 IF cc_storage_cancel(owner,op) THEN RAISE EXCEPTION 'committed data was deletable via staging'; END IF;
 IF cc_storage_reserve(owner,op2,path,rev2,rev,h,9)<>'OPERATION_EXPIRED' THEN RAISE EXCEPTION 'reused expired operation'; END IF;
 IF NOT EXISTS(SELECT 1 FROM cc_storage_account WHERE principal_id=owner AND used_bytes=7 AND reserved_bytes=0) THEN RAISE EXCEPTION 'incorrect accounting'; END IF;
 IF EXISTS(SELECT 1 FROM cc_storage_head WHERE principal_id=other) THEN RAISE EXCEPTION 'principal leak'; END IF;
 UPDATE cc_runtime_policy SET settings=settings||'{"storageUserQuotaGB":0}'::jsonb WHERE singleton;
 IF cc_storage_reserve(owner,gen_random_uuid(),path,repeat('d',64),rev,h,1)<>'QUOTA_UNAVAILABLE' THEN RAISE EXCEPTION 'quota change ignored'; END IF;
END $$;
ROLLBACK;
