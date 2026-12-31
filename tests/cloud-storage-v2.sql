-- Disposable CI PostgreSQL 16 verification for migration 009-cloud-storage-v2.sql.
-- Runs inside BEGIN ... ROLLBACK so no test records remain behind.
BEGIN;
DO $$
DECLARE
  owner uuid := '11111111-1111-4111-8111-111111111111';
  other uuid := '22222222-2222-4222-8222-222222222222';
  member1 uuid := '33333333-3333-4333-8333-333333333333';
  member2 uuid := '44444444-4444-4444-8444-444444444444';
  op_a uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  op_b uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  op_m1 uuid := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  op_m2 uuid := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
  op_m3 uuid := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
  plan_del uuid := 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  job_del uuid := 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
  up_id uuid := 'ffffffff-ffff-4fff-8fff-fffffffffff1';
  reset_plan uuid := '99999999-9999-4999-8999-999999999991';
  h_shared text := repeat('1', 64);
  h_unique text := repeat('2', 64);
  h_missing text := repeat('9', 64);
  h_direct text := repeat('d', 64);
  m1 text := repeat('a', 64);
  m2 text := repeat('b', 64);
  m3 text := repeat('c', 64);
  res jsonb;
  acct cc_storage_account%ROWTYPE;
  snap jsonb;
  rplan jsonb;
BEGIN
  INSERT INTO cc_iam_principal(id, kind, issuer, subject, member_level) VALUES
    (owner, 'user', 'ci', 'v2-owner', NULL),
    (other, 'user', 'ci', 'v2-other', NULL),
    (member1, 'user', 'ci', 'v2-member1', 1),
    (member2, 'user', 'ci', 'v2-member2', 2);

  -- Unconfigured member level must remain NULL (fail closed, not unlimited).
  IF cc_storage_quota(member1) <> 10000000000 OR cc_storage_quota(member2) IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected member quota behavior';
  END IF;

  INSERT INTO cc_storage_account(principal_id) VALUES (owner), (other);
  INSERT INTO cc_storage_blob(principal_id, hash, object_key, size, ref_count, state) VALUES
    (owner, h_shared, 'accounts/' || owner || '/blobs/' || h_shared, 100, 0, 'committed'),
    (owner, h_unique, 'accounts/' || owner || '/blobs/' || h_unique, 200, 0, 'committed');
  UPDATE cc_storage_account SET used_bytes = 300, physical_bytes = 300 WHERE principal_id = owner;

  -- Missing referenced block rejected cleanly.
  res := cc_storage_manifest_publish(
    owner, op_m1, m1, 'chat/room/m1', 'chat', NULL, 'main', 'Room', 'virtual path/chat/Room/m1',
    jsonb_build_array(jsonb_build_object('index', 0, 'hash', h_missing, 'size', 50)), '[]'::jsonb, 50, false
  );
  IF res->>'state' <> 'MISSING_BLOCK' THEN
    RAISE EXCEPTION 'expected MISSING_BLOCK, got %', res;
  END IF;

  -- Publish m1 (references shared + unique) and m2 (supersedes m1 on same path, keeps shared).
  res := cc_storage_manifest_publish(
    owner, op_m1, m1, 'chat/room/m1', 'chat', NULL, 'main', 'Room', 'virtual path/chat/Room/m1',
    jsonb_build_array(
      jsonb_build_object('index', 0, 'hash', h_shared, 'size', 100),
      jsonb_build_object('index', 1, 'hash', h_unique, 'size', 200)
    ), '[]'::jsonb, 300, false
  );
  IF res->>'state' <> 'committed' THEN
    RAISE EXCEPTION 'manifest m1 publish failed: %', res;
  END IF;

  -- Publish unrelated path m3 referencing h_shared so shared blob stays ref_count > 0 after deleting chat/room/m1.
  res := cc_storage_manifest_publish(
    owner, op_m3, m3, 'files/keep', 'file', NULL, 'main', 'Keep', 'virtual path/files/keep',
    jsonb_build_array(jsonb_build_object('index', 0, 'hash', h_shared, 'size', 100)), '[]'::jsonb, 100, true
  );
  IF res->>'state' <> 'committed' THEN
    RAISE EXCEPTION 'manifest m3 publish failed: %', res;
  END IF;

  -- CAS conflict on m2 with wrong expected parent.
  res := cc_storage_manifest_publish(
    owner, op_m2, m2, 'chat/room/m1', 'chat', NULL, 'main', 'Room', 'virtual path/chat/Room/m1',
    jsonb_build_array(jsonb_build_object('index', 0, 'hash', h_shared, 'size', 100)), '[]'::jsonb, 100, false
  );
  IF res->>'state' <> 'REVISION_CONFLICT' THEN
    RAISE EXCEPTION 'expected REVISION_CONFLICT on m2, got %', res;
  END IF;

  -- Valid CAS publish m2 superseding m1.
  res := cc_storage_manifest_publish(
    owner, op_m2, m2, 'chat/room/m1', 'chat', m1, 'main', 'Room', 'virtual path/chat/Room/m1',
    jsonb_build_array(jsonb_build_object('index', 0, 'hash', h_shared, 'size', 100)), '[]'::jsonb, 100, false
  );
  IF res->>'state' <> 'committed' THEN
    RAISE EXCEPTION 'manifest m2 publish failed: %', res;
  END IF;

  UPDATE cc_storage_manifest SET replica_confirmed=true WHERE principal_id=owner AND manifest_id=m1;
  -- LRU dry-run should pick non-head historical m1, never pinned m3 or current head m2.
  res := cc_storage_lru_reclaim(owner, 100, true);
  IF jsonb_array_length(res->'candidates') <> 1 OR (res->'candidates'->0->>'manifestId') <> m1 THEN
    RAISE EXCEPTION 'unexpected LRU dry-run candidates: %', res;
  END IF;

  -- Execute LRU reclaim: m1 reclaimed, h_unique deleted (ref_count=0), h_shared preserved!
  res := cc_storage_lru_reclaim(owner, 100, false);
  IF NOT (res->'deleteKeys' ? ('accounts/' || owner || '/blobs/' || h_unique)) THEN
    RAISE EXCEPTION 'expected h_unique in LRU deleteKeys: %', res;
  END IF;
  IF (res->'deleteKeys' ? ('accounts/' || owner || '/blobs/' || h_shared)) THEN
    RAISE EXCEPTION 'shared blob was incorrectly evicted by LRU: %', res;
  END IF;

  -- Also verify block-level historical reclaim & account generation tracking.
  IF cc_storage_reserve(owner, op_a, 'chat/blk/0', repeat('3', 64), NULL, repeat('e',64), 10) <> 'reserved' THEN
    RAISE EXCEPTION 'block reserve failed';
  END IF;
  IF cc_storage_commit(owner, op_a) <> 'committed' THEN
    RAISE EXCEPTION 'block commit failed';
  END IF;
  IF cc_storage_reserve(owner, op_b, 'chat/blk/0', repeat('4', 64), repeat('3', 64), repeat('f',64), 12) <> 'reserved' THEN
    RAISE EXCEPTION 'block 2 reserve failed';
  END IF;
  IF cc_storage_commit(owner, op_b) <> 'committed' THEN
    RAISE EXCEPTION 'block 2 commit failed';
  END IF;
  res := cc_storage_lru_reclaim(owner, 10, false);
  IF NOT (res->'deleteKeys' ? ('accounts/' || owner || '/blocks/' || op_a)) THEN
    RAISE EXCEPTION 'expected historical block op_a reclaimed: %', res;
  END IF;

  -- Register two devices (dev-1 online, dev-2 offline), delete chat/room/m1, verify tombstone fence survives generation bump.
  INSERT INTO cc_storage_device(principal_id, device_id) VALUES (owner, 'dev-1'), (owner, 'dev-2');
  SELECT * INTO acct FROM cc_storage_account WHERE principal_id = owner;
  INSERT INTO cc_storage_delete_plan(id, principal_id, generation, paths, preview, expires_at)
    VALUES (plan_del, owner, acct.generation, '["chat/room/m1"]'::jsonb, '{}'::jsonb, now() + interval '5 minutes');
  res := cc_storage_delete_commit(owner, plan_del, job_del, 'dev-1','["chat/other"]'::jsonb);
  IF res->>'state' <> 'STALE_DELETE_PLAN' THEN RAISE EXCEPTION 'mismatched delete scope accepted'; END IF;
  IF cc_storage_path_matches('chat/roomA1/x','chat/room_1/') OR cc_storage_path_matches('chat/foo/bar','chat/foo') THEN
    RAISE EXCEPTION 'nonliteral selector';
  END IF;
  res := cc_storage_delete_commit(owner, plan_del, job_del, 'dev-1','["chat/room/m1"]'::jsonb);
  IF res->>'state' <> 'pending_devices' OR NOT (res->'pendingDevices' ? 'dev-2') THEN
    RAISE EXCEPTION 'expected pending_devices with dev-2: %', res;
  END IF;
  IF (res->'deleteKeys' ? ('accounts/' || owner || '/blobs/' || h_shared)) THEN
    RAISE EXCEPTION 'shared blob must not be deleted while files/keep references it: %', res;
  END IF;

  -- Bump generation with an unrelated write, then ensure tombstoned path STILL rejects resurrection!
  PERFORM cc_storage_reserve(owner, gen_random_uuid(), 'chat/other/0', repeat('5', 64), NULL, h_shared, 5);
  UPDATE cc_storage_account SET generation = generation + 5 WHERE principal_id = owner;
  IF cc_storage_reserve(owner, gen_random_uuid(), 'chat/room/m1', repeat('6', 64), NULL, h_shared, 5) <> 'PATH_ERASED' THEN
    RAISE EXCEPTION 'tombstone resurrection fence failed after generation bump';
  END IF;

  -- Offline device dev-2 acknowledges erasure -> tombstone completes.
  PERFORM cc_storage_delete_ack(owner, 'dev-1', ARRAY['chat/room/m1']);
  res := cc_storage_delete_ack(owner, 'dev-2', ARRAY['chat/room/m1']);
  IF EXISTS (SELECT 1 FROM cc_storage_tombstone WHERE principal_id = owner AND path = 'chat/room/m1' AND state <> 'completed') THEN
    RAISE EXCEPTION 'tombstone did not complete after dev-2 ack';
  END IF;

  IF cc_storage_reserve(owner,gen_random_uuid(),'chat/room/m1',repeat('7',64),NULL,h_shared,5)<>'PATH_ERASED' THEN
    RAISE EXCEPTION 'completed tombstone allowed stale recreation';
  END IF;
  -- Confirmed, generation-bound restore publishes a complete new block once.
  INSERT INTO cc_storage_account(principal_id) VALUES(other) ON CONFLICT DO NOTHING;
  INSERT INTO cc_storage_restore_plan(id,principal_id,digest,generation,expires_at)
    VALUES('99999999-9999-4999-8999-999999999992',other,repeat('8',64),0,now()+interval '5 minutes');
  res:=cc_storage_restore_archive(other,'99999999-9999-4999-8999-999999999992',repeat('8',64),
    jsonb_build_object('blocks',jsonb_build_array(jsonb_build_object(
      'path','files/recovered','operation','99999999-9999-4999-8999-999999999993',
      'revision',repeat('8',64),'parent',NULL,'hash',h_shared,'size',4,'head',true,'recordOrder',12,
      'committedAt','2026-12-01T00:00:00Z')),'blobs','[]'::jsonb,'manifests','[]'::jsonb));
  IF res->>'state'<>'committed' OR NOT EXISTS(SELECT 1 FROM cc_storage_block WHERE principal_id=other AND path='files/recovered' AND record_order=12) THEN
    RAISE EXCEPTION 'archive restore did not publish %',res;
  END IF;
  res:=cc_storage_restore_archive(other,'99999999-9999-4999-8999-999999999992',repeat('8',64),'{}'::jsonb);
  IF res->>'restoredBlocks'<>'1' THEN RAISE EXCEPTION 'restore idempotency failed %',res; END IF;

  -- Direct upload authorize and finalize.
  IF cc_storage_direct_authorize(owner, up_id, 'files/big.bin', h_direct, 2048, 'accounts/' || owner || '/direct/' || up_id, 900) <> 'reserved' THEN
    RAISE EXCEPTION 'direct authorize failed';
  END IF;
  IF cc_storage_direct_finalize(owner, up_id) <> 'committed' THEN
    RAISE EXCEPTION 'direct finalize failed';
  END IF;

  -- Verify cc_control_apply_reset resets storage providers without touching password.verify.
  UPDATE cc_control_state SET
    disabled = '{"storage.objects": true, "password.verify.secondary": true}'::jsonb,
    selected = '{"storage.objects": "alt-r2", "password.verify": "secondary"}'::jsonb
  WHERE singleton;
  snap := cc_control_snapshot();
  rplan := jsonb_build_object(
    'version', 1, 'scope', 'partial', 'selectors', '["storage"]'::jsonb,
    'targets', '["storage.provider.storage.objects"]'::jsonb,
    'revision', (snap->>'revision')::integer,
    'snapshot', snap, 'runtime', '{}'::jsonb, 'iam', '{}'::jsonb,
    'resetIdentities', false, 'resetProviders', false,
    'providers', '["storage.objects", "password.verify"]'::jsonb
  );
  INSERT INTO cc_control_reset(id, owner, plan, expires_at)
    VALUES (reset_plan, owner, rplan, now() + interval '5 minutes');
  res := cc_control_apply_reset(reset_plan, owner, (snap->>'revision')::integer, 'partial', '["storage"]'::jsonb);
  IF res IS NULL THEN
    RAISE EXCEPTION 'control reset returned null';
  END IF;
  IF (res->'desired'->'disabled' ? 'storage.objects') OR (res->'desired'->'selected' ? 'storage.objects') THEN
    RAISE EXCEPTION 'storage.objects was not reset: %', res;
  END IF;
  IF NOT (res->'desired'->'disabled' ? 'password.verify.secondary') OR (res->'desired'->'selected'->>'password.verify') <> 'secondary' THEN
    RAISE EXCEPTION 'password.verify state was altered by reset: %', res;
  END IF;
END $$;
ROLLBACK;
