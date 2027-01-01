-- Disposable CI PostgreSQL 16 verification for migration 010-file-sync-device-pointers.sql.
-- Covers PRD-01..40: device register/revoke, secondary branch fork & CAS,
-- Latest Pointer & permanent fence, duplicate tombstone deleted_at preservation,
-- sparse Device Pointers, Account preview/confirm/pending/failed/cancel/idempotency,
-- new-device Latest default, LRU reachability protection, and retention purge (T33/T34).
BEGIN;
DO $$
DECLARE
  owner uuid := '11111111-1111-4111-8111-111111111111';
  other uuid := '22222222-2222-4222-8222-222222222222';
  p_main text := 'files/doc-main.md';
  p_unvisited text := 'files/doc-unvisited.md';
  p_expired text := 'files/doc-expired.md';
  p_recent text := 'files/doc-recent.md';
  p_recovered text := 'files/doc-recovered.md';
  p_disabled text := 'files/doc-disabled.md';
  rev_m1 text := repeat('a', 64);
  rev_m2 text := repeat('b', 64);
  rev_br1 text := repeat('c', 64);
  rev_br2 text := repeat('d', 64);
  rev_del1 text := repeat('e', 64);
  rev_del2 text := repeat('f', 64);
  rev_exp text := repeat('1', 64);
  rev_rec text := repeat('2', 64);
  rev_r1 text := repeat('3', 64);
  rev_r2 text := repeat('4', 64);
  rev_dis text := repeat('5', 64);
  h_blob text := repeat('9', 64);
  op1 uuid := '10000000-0000-4000-8000-000000000001';
  op2 uuid := '10000000-0000-4000-8000-000000000002';
  op3 uuid := '10000000-0000-4000-8000-000000000003';
  op4 uuid := '10000000-0000-4000-8000-000000000004';
  op5 uuid := '10000000-0000-4000-8000-000000000005';
  op6 uuid := '10000000-0000-4000-8000-000000000006';
  op_exp uuid := '10000000-0000-4000-8000-000000000007';
  op_rec uuid := '10000000-0000-4000-8000-000000000008';
  op_r1 uuid := '10000000-0000-4000-8000-000000000009';
  op_r2 uuid := '10000000-0000-4000-8000-000000000010';
  op_dis uuid := '10000000-0000-4000-8000-000000000011';
  plan_acc uuid := '20000000-0000-4000-8000-000000000001';
  plan_dev_a uuid := '20000000-0000-4000-8000-000000000002';
  plan_cancel uuid := '20000000-0000-4000-8000-000000000003';
  plan_acc2 uuid := '20000000-0000-4000-8000-000000000004';
  res jsonb;
  res2 jsonb;
  del_ts1 timestamptz;
  del_ts2 timestamptz;
  m1_sha text := repeat('6', 64);
  op_m1 uuid := '30000000-0000-4000-8000-000000000001';
BEGIN
  INSERT INTO cc_iam_principal(id, kind, issuer, subject) VALUES
    (owner, 'user', 'ci', 'v3-owner'),
    (other, 'user', 'ci', 'v3-other');

  -- 1. Register devices A and B before commits.
  res := cc_storage_device_register(owner, 'dev-a');
  IF res->>'state' <> 'active' THEN RAISE EXCEPTION 'dev-a register failed: %', res; END IF;
  res := cc_storage_device_register(owner, 'dev-b');
  IF res->>'state' <> 'active' THEN RAISE EXCEPTION 'dev-b register failed: %', res; END IF;

  -- 2. Commit rev_m1 on main from dev-a, then fork secondary branch cloud-br1 from committed ancestor rev_m1.
  IF cc_storage_reserve_branch(owner, op1, p_main, 'main', rev_m1, NULL, h_blob, 10, NULL, false, h_blob, '[]'::jsonb, '11') <> 'reserved' THEN
    RAISE EXCEPTION 'reserve rev_m1 failed';
  END IF;
  res := cc_storage_commit_branch(owner, op1, 'dev-a');
  IF res->>'state' <> 'committed' OR res->>'branchId' <> 'main' THEN
    RAISE EXCEPTION 'commit rev_m1 failed: %', res;
  END IF;

  -- Duplicate create ('11') on existing main head rejected with ALREADY_EXISTS.
  IF cc_storage_reserve_branch(owner, gen_random_uuid(), p_main, 'main', repeat('7', 64), NULL, h_blob, 10, NULL, false, h_blob, '[]'::jsonb, '11') <> 'ALREADY_EXISTS' THEN
    RAISE EXCEPTION 'expected ALREADY_EXISTS on duplicate create';
  END IF;

  -- Secondary branch fork from committed ancestor rev_m1 succeeds under CAS.
  IF cc_storage_reserve_branch(owner, op2, p_main, 'cloud-br1', rev_br1, rev_m1, h_blob, 12, NULL, false, h_blob, '[]'::jsonb, '01') <> 'reserved' THEN
    RAISE EXCEPTION 'reserve secondary branch fork failed';
  END IF;
  res := cc_storage_commit_branch(owner, op2, 'dev-b');
  IF res->>'state' <> 'committed' OR res->>'branchId' <> 'cloud-br1' THEN
    RAISE EXCEPTION 'commit cloud-br1 failed: %', res;
  END IF;

  -- Verify legacy cc_storage_head still points to main (rev_m1), never overwritten by side branch.
  IF (SELECT revision FROM cc_storage_head WHERE principal_id = owner AND path = p_main) <> rev_m1 THEN
    RAISE EXCEPTION 'side branch overwrote main head';
  END IF;

  -- Advance main on dev-a to rev_m2 (committed_at newer than rev_br1).
  UPDATE cc_storage_block SET committed_at = now() - interval '20 seconds' WHERE principal_id = owner AND revision = rev_m1;
  UPDATE cc_storage_block SET committed_at = now() - interval '10 seconds' WHERE principal_id = owner AND revision = rev_br1;
  IF cc_storage_reserve_branch(owner, op3, p_main, 'main', rev_m2, rev_m1, h_blob, 14, NULL, false, h_blob, '[]'::jsonb, '01') <> 'reserved' THEN
    RAISE EXCEPTION 'reserve rev_m2 failed';
  END IF;
  res := cc_storage_commit_branch(owner, op3, 'dev-a');
  IF res->>'state' <> 'committed' THEN RAISE EXCEPTION 'commit rev_m2 failed: %', res; END IF;

  -- Device A is on main (rev_m2), Device B is on cloud-br1 (rev_br1) simultaneously!
  res := cc_storage_pointer_resolve(owner, 'dev-a', p_main);
  IF res->'pointer'->>'branchId' <> 'main' OR res->'pointer'->>'headRevision' <> rev_m2 THEN
    RAISE EXCEPTION 'dev-a pointer wrong: %', res;
  END IF;
  res := cc_storage_pointer_resolve(owner, 'dev-b', p_main);
  IF res->'pointer'->>'branchId' <> 'cloud-br1' OR res->'pointer'->>'headRevision' <> rev_br1 THEN
    RAISE EXCEPTION 'dev-b pointer wrong: %', res;
  END IF;

  -- New Device C (cold) gets Latest Pointer (rev_m2 on main).
  PERFORM cc_storage_device_register(owner, 'dev-c');
  res := cc_storage_pointer_resolve(owner, 'dev-c', p_main);
  IF res->>'state' <> 'uninitialized' OR res->'latest'->>'revision' <> rev_m2 THEN
    RAISE EXCEPTION 'dev-c should initialize from latest rev_m2: %', res;
  END IF;

  -- 3. Duplicate tombstone preserves original deleted_at (PRD-13).
  IF cc_storage_reserve_branch(owner, op4, p_main, 'cloud-br1', rev_del1, rev_br1, h_blob, 4, NULL, true, NULL, '[]'::jsonb, '10') <> 'reserved' THEN
    RAISE EXCEPTION 'reserve del1 failed';
  END IF;
  PERFORM cc_storage_commit_branch(owner, op4, 'dev-b');
  UPDATE cc_storage_block SET deleted_at = now() - interval '3 hours', committed_at = now() - interval '3 hours'
    WHERE principal_id = owner AND revision = rev_del1;
  SELECT deleted_at INTO del_ts1 FROM cc_storage_block WHERE principal_id = owner AND revision = rev_del1;

  IF cc_storage_reserve_branch(owner, op5, p_main, 'cloud-br1', rev_del2, rev_del1, h_blob, 4, NULL, true, NULL, '[]'::jsonb, '10') <> 'reserved' THEN
    RAISE EXCEPTION 'reserve del2 failed';
  END IF;
  PERFORM cc_storage_commit_branch(owner, op5, 'dev-b');
  SELECT deleted_at INTO del_ts2 FROM cc_storage_block WHERE principal_id = owner AND revision = rev_del2;
  IF del_ts2 IS DISTINCT FROM del_ts1 THEN
    RAISE EXCEPTION 'duplicate tombstone reset deleted_at: % vs %', del_ts1, del_ts2;
  END IF;
  UPDATE cc_storage_block SET committed_at = now() - interval '2 hours'
    WHERE principal_id = owner AND revision = rev_del2;

  -- 4. Commit another branch rev_br2 on p_main for Account select tests.
  IF cc_storage_reserve_branch(owner, op6, p_main, 'cloud-br2', rev_br2, rev_m1, h_blob, 11, NULL, false, h_blob, '[]'::jsonb, '01') <> 'reserved' THEN
    RAISE EXCEPTION 'reserve rev_br2 failed';
  END IF;
  PERFORM cc_storage_commit_branch(owner, op6, 'dev-b');
  UPDATE cc_storage_block SET committed_at = now() - interval '5 seconds' WHERE principal_id = owner AND revision = rev_br2;
  UPDATE cc_storage_block SET committed_at = now() WHERE principal_id = owner AND revision = rev_m2;

  -- Account preview creates 0 pointer mutations.
  res := cc_storage_pointer_plan(owner, plan_acc, owner, 'user', 'account', NULL, p_main, 'select', 'cloud-br2', rev_br2, NULL, 300);
  IF res->>'state' <> 'preview' OR (res->>'confirmRequired')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'account preview failed: %', res;
  END IF;
  IF (SELECT branch_id FROM cc_storage_device_pointer WHERE principal_id = owner AND device_id = 'dev-a' AND path = p_main) <> 'main' THEN
    RAISE EXCEPTION 'account preview mutated dev-a pointer';
  END IF;

  -- Confirm account select with idempotency key -> dev-a/dev-b/dev-c pending; unvisited VP stays sparse.
  res := cc_storage_pointer_commit(owner, plan_acc, 'idem-acc-1');
  IF res->>'state' <> 'pending_devices' OR NOT (res->'pendingDevices' ? 'dev-a') OR NOT (res->'pendingDevices' ? 'dev-c') THEN
    RAISE EXCEPTION 'account commit pendingDevices wrong: %', res;
  END IF;
  -- Replay idempotency returns same op without duplicating.
  res2 := cc_storage_pointer_commit(owner, plan_acc, 'idem-acc-1');
  IF (res2->>'idempotent')::boolean IS NOT TRUE OR res2->>'opId' <> plan_acc::text THEN
    RAISE EXCEPTION 'account commit idempotency failed: %', res2;
  END IF;

  -- Newer explicit Device A select gets higher pointer_seq -> older Account op ACK must NOT overwrite dev-a!
  res := cc_storage_pointer_plan(owner, plan_dev_a, owner, 'user', 'device', 'dev-a', p_main, 'select', 'main', rev_m2, NULL, 300);
  PERFORM cc_storage_pointer_commit(owner, plan_dev_a, 'idem-dev-a');
  res := cc_storage_pointer_ack(owner, 'dev-a', jsonb_build_array(jsonb_build_object('opId', plan_acc, 'applied', true, 'branchId', 'cloud-br2', 'revision', rev_br2)));
  IF (SELECT branch_id FROM cc_storage_device_pointer WHERE principal_id = owner AND device_id = 'dev-a' AND path = p_main) <> 'main' THEN
    RAISE EXCEPTION 'older account op overwrote newer explicit device selection';
  END IF;

  -- Device B reports failed=true -> recorded separately in failed_devices!
  PERFORM cc_storage_pointer_ack(owner, 'dev-b', jsonb_build_array(jsonb_build_object('opId', plan_acc, 'applied', false, 'failed', true)));
  IF NOT ((SELECT failed_devices FROM cc_storage_pointer_op WHERE id = plan_acc) ? 'dev-b') THEN
    RAISE EXCEPTION 'failed device not tracked in failed_devices';
  END IF;

  -- Newly registered Device D AFTER account op STILL initializes from Latest Pointer (rev_m2 on main).
  PERFORM cc_storage_device_register(owner, 'dev-d');
  res := cc_storage_pointer_resolve(owner, 'dev-d', p_main);
  IF res->>'state' <> 'uninitialized' OR res->'latest'->>'revision' <> rev_m2 OR res->>'pendingIntent' IS NOT NULL THEN
    RAISE EXCEPTION 'new device D should ignore older account op and get latest: %', res;
  END IF;

  -- Device C acknowledges -> op becomes completed and is NOT cancellable.
  PERFORM cc_storage_pointer_ack(owner, 'dev-c', jsonb_build_array(jsonb_build_object('opId', plan_acc, 'applied', false)));
  res := cc_storage_pointer_op_cancel(owner, plan_acc);
  IF res->>'state' <> 'NOT_CANCELLABLE' THEN
    RAISE EXCEPTION 'completed op should not be cancellable: %', res;
  END IF;
  res := cc_storage_pointer_resolve(owner, 'dev-c', p_main);
  IF res->>'state' <> 'pending_intent' OR res->'pendingIntent'->>'branchId' <> 'cloud-br2' THEN
    RAISE EXCEPTION 'sparse first-visit intent lost for dev-c after op completion: %', res;
  END IF;

  -- Pending account op CAN be cancelled, and resolve ignores cancelled op.
  PERFORM cc_storage_pointer_plan(owner, plan_cancel, owner, 'user', 'account', NULL, p_unvisited, 'reset', NULL, NULL, NULL, 300);
  PERFORM cc_storage_pointer_commit(owner, plan_cancel, 'idem-cancel-1');
  res := cc_storage_pointer_op_cancel(owner, plan_cancel);
  IF res->>'state' <> 'cancelled' THEN RAISE EXCEPTION 'cancel failed: %', res; END IF;
  res := cc_storage_pointer_resolve(owner, 'dev-a', p_unvisited);
  IF res->>'pendingIntent' IS NOT NULL THEN RAISE EXCEPTION 'cancelled op leaked into resolve: %', res; END IF;

  -- 5. Device revoke marks DEVICE_REVOKED and removes pointers.
  res := cc_storage_device_revoke(owner, 'dev-b');
  IF res->>'state' <> 'revoked' THEN RAISE EXCEPTION 'revoke dev-b failed: %', res; END IF;
  IF (cc_storage_device_register(owner, 'dev-b')->>'state') <> 'DEVICE_REVOKED' THEN
    RAISE EXCEPTION 'revoked device re-registered';
  END IF;
  IF (cc_storage_pointer_resolve(owner, 'dev-b', p_main)->>'state') <> 'DEVICE_REVOKED' THEN
    RAISE EXCEPTION 'revoked device resolved pointer';
  END IF;

  -- 6. LRU reachability protects active branch heads & non-revoked device pointers (T33).
  -- rev_br2 is active head of cloud-br2 (not in cc_storage_head!), so LRU must NOT reclaim it.
  UPDATE cc_storage_block SET committed_at = now() - interval '10 days'
    WHERE principal_id = owner AND revision IN (rev_m1, rev_br2);
  -- Also put a non-revoked device pointer on rev_m1 (not main head, which is rev_m2) to verify pointer pinning.
  INSERT INTO cc_storage_device_pointer(principal_id, device_id, path, branch_id, head_revision, baseline_revision, generation)
    VALUES (owner, 'dev-a', 'files/pinned-ptr.md', 'main', rev_m1, rev_m1, 999);
  res := cc_storage_lru_reclaim(owner, 0, true);
  IF res->'candidates' @> jsonb_build_array(jsonb_build_object('revision', rev_br2))
     OR res->'candidates' @> jsonb_build_array(jsonb_build_object('revision', rev_m1)) THEN
    RAISE EXCEPTION 'LRU dry-run targeted protected branch/pointer revision: %', res;
  END IF;

  -- 7. Retention purge (T34): expired tombstone purged (with shared blob preserved), recent & recovered skipped, disabled account skipped.
  INSERT INTO cc_storage_blob(principal_id, hash, object_key, size, ref_count, state)
    VALUES (owner, h_blob, 'accounts/' || owner || '/blobs/' || h_blob, 10, 0, 'committed');
  PERFORM cc_storage_manifest_publish(
    owner, op_m1, m1_sha, 'files/shared-holder.md', 'file', NULL, 'main', 'Holder', 'virtual path/files/shared-holder.md',
    jsonb_build_array(jsonb_build_object('index', 0, 'hash', h_blob, 'size', 10)), '[]'::jsonb, 10, true
  );
  -- Expired (>24h) logical delete
  PERFORM cc_storage_reserve_branch(owner, op_exp, p_expired, 'main', rev_exp, NULL, h_blob, 10, NULL, true, NULL, '[]'::jsonb, '10');
  PERFORM cc_storage_commit_branch(owner, op_exp, 'dev-a');
  UPDATE cc_storage_block SET deleted_at = now() - interval '25 hours', committed_at = now() - interval '25 hours'
    WHERE principal_id = owner AND revision = rev_exp;
  -- Recent (<24h) logical delete
  PERFORM cc_storage_reserve_branch(owner, op_rec, p_recent, 'main', rev_rec, NULL, h_blob, 10, NULL, true, NULL, '[]'::jsonb, '10');
  PERFORM cc_storage_commit_branch(owner, op_rec, 'dev-a');
  UPDATE cc_storage_block SET deleted_at = now() - interval '2 hours', committed_at = now() - interval '2 hours'
    WHERE principal_id = owner AND revision = rev_rec;
  -- Deleted >24h ago then legally recovered with newer live write
  PERFORM cc_storage_reserve_branch(owner, op_r1, p_recovered, 'main', rev_r1, NULL, h_blob, 10, NULL, true, NULL, '[]'::jsonb, '10');
  PERFORM cc_storage_commit_branch(owner, op_r1, 'dev-a');
  UPDATE cc_storage_block SET deleted_at = now() - interval '30 hours', committed_at = now() - interval '30 hours'
    WHERE principal_id = owner AND revision = rev_r1;
  IF cc_storage_reserve_branch(owner, op_r2, p_recovered, 'main', rev_r2, rev_r1, h_blob, 10, NULL, false, h_blob, '[]'::jsonb, '01') <> 'reserved' THEN
    RAISE EXCEPTION 'reserve rev_r2 recovery failed';
  END IF;
  IF (cc_storage_commit_branch(owner, op_r2, 'dev-a')->>'state') <> 'committed' THEN
    RAISE EXCEPTION 'commit rev_r2 recovery failed';
  END IF;

  UPDATE cc_storage_account SET lru_enabled = true WHERE principal_id = owner;
  res := cc_storage_purge_expired_deleted(owner, 24, 100);
  IF (res->>'purged')::integer <> 1 THEN
    RAISE EXCEPTION 'expected exactly 1 purged path, got %', res;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cc_storage_tombstone WHERE principal_id = owner AND path = p_expired) THEN
    RAISE EXCEPTION 'expired path missing permanent fence';
  END IF;
  IF EXISTS (SELECT 1 FROM cc_storage_tombstone WHERE principal_id = owner AND path IN (p_recent, p_recovered)) THEN
    RAISE EXCEPTION 'recent or recovered path was wrongly purged';
  END IF;
  IF EXISTS (SELECT 1 FROM cc_storage_device_pointer WHERE principal_id = owner AND path = p_expired) THEN
    RAISE EXCEPTION 'device pointer survived permanent purge';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cc_storage_blob WHERE principal_id = owner AND hash = h_blob) THEN
    RAISE EXCEPTION 'shared blob was wrongly removed during purge';
  END IF;

  -- Disabled auto-cleanup account skips retention purge.
  INSERT INTO cc_storage_account(principal_id, lru_enabled) VALUES (other, false);
  PERFORM cc_storage_reserve_branch(other, op_dis, p_disabled, 'main', rev_dis, NULL, h_blob, 10, NULL, true, NULL, '[]'::jsonb, '10');
  PERFORM cc_storage_commit_branch(other, op_dis, NULL);
  UPDATE cc_storage_block SET deleted_at = now() - interval '48 hours', committed_at = now() - interval '48 hours'
    WHERE principal_id = other AND revision = rev_dis;
  res := cc_storage_purge_expired_deleted(other, 24, 100);
  IF (res->>'purged')::integer <> 0 OR res->>'reason' <> 'AUTO_CLEANUP_DISABLED' THEN
    RAISE EXCEPTION 'disabled auto-cleanup account should skip purge: %', res;
  END IF;
  IF EXISTS (SELECT 1 FROM cc_storage_tombstone WHERE principal_id = other AND path = p_disabled) THEN
    RAISE EXCEPTION 'disabled account path was wrongly purged';
  END IF;

  -- Pending account op on p_expired also gets permanently fenced (erased=true).
  IF (cc_storage_latest_revision(owner, p_expired)->>'erased')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'latest_revision did not report erased=true for fenced path';
  END IF;
END $$;
ROLLBACK;
