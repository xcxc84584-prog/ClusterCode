BEGIN;
-- Additive DB02 migration for PRD-01..40:
-- File-level immutable versions & branch heads, sparse Device Pointers,
-- Diagnosis Device/Account pointer operations, GC reachability protection,
-- and retention-aware logical delete purging.

ALTER TABLE cc_storage_account
  ADD COLUMN IF NOT EXISTS pointer_seq bigint NOT NULL DEFAULT 0;

ALTER TABLE cc_storage_device
  ADD COLUMN IF NOT EXISTS registered_seq bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz,
  ADD COLUMN IF NOT EXISTS token_hash text;

ALTER TABLE cc_storage_block
  ADD COLUMN IF NOT EXISTS branch_id text NOT NULL DEFAULT 'main',
  ADD COLUMN IF NOT EXISTS tombstone boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS content_hash text,
  ADD COLUMN IF NOT EXISTS dependency_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS crud_op text CHECK (crud_op IS NULL OR crud_op IN ('00','01','10','11')),
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

CREATE INDEX IF NOT EXISTS cc_storage_block_branch_idx
  ON cc_storage_block(principal_id, path, branch_id, committed_at DESC, revision DESC)
  WHERE state = 'committed';

CREATE INDEX IF NOT EXISTS cc_storage_block_latest_idx
  ON cc_storage_block(principal_id, path, committed_at DESC, revision DESC)
  WHERE state = 'committed';

CREATE TABLE IF NOT EXISTS cc_storage_file_branch (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  path text NOT NULL,
  branch_id text NOT NULL CHECK (length(branch_id) BETWEEN 1 AND 128),
  head_revision text NOT NULL CHECK (head_revision ~ '^[a-f0-9]{64}$'),
  base_revision text CHECK (base_revision IS NULL OR base_revision ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  committed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, path, branch_id)
);

-- P0-07: Idempotent backfill of pre-existing committed heads into cc_storage_file_branch.
INSERT INTO cc_storage_file_branch(
  principal_id, path, branch_id, head_revision, base_revision, state, committed_at, updated_at
)
SELECT h.principal_id, h.path, COALESCE(b.branch_id, 'main'), h.revision, b.parent, 'active',
       COALESCE(b.committed_at, now()), now()
FROM cc_storage_head h
JOIN cc_storage_block b
  ON b.principal_id = h.principal_id AND b.revision = h.revision AND b.state = 'committed'
ON CONFLICT (principal_id, path, branch_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS cc_storage_device_pointer (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  device_id text NOT NULL CHECK (length(device_id) BETWEEN 1 AND 128),
  path text NOT NULL,
  branch_id text NOT NULL DEFAULT 'main' CHECK (length(branch_id) BETWEEN 1 AND 128),
  head_revision text CHECK (head_revision IS NULL OR head_revision ~ '^[a-f0-9]{64}$'),
  baseline_revision text CHECK (baseline_revision IS NULL OR baseline_revision ~ '^[a-f0-9]{64}$'),
  generation bigint NOT NULL DEFAULT 0,
  account_intent_generation bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, device_id, path)
);

CREATE TABLE IF NOT EXISTS cc_storage_account_pointer_intent (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  path text NOT NULL,
  target_branch text CHECK (target_branch IS NULL OR length(target_branch) BETWEEN 1 AND 128),
  target_revision text CHECK (target_revision IS NULL OR target_revision ~ '^[a-f0-9]{64}$'),
  op_kind text NOT NULL CHECK (op_kind IN ('select', 'reset')),
  intent_generation bigint NOT NULL,
  op_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, path)
);

CREATE TABLE IF NOT EXISTS cc_storage_pointer_op (
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  scope text NOT NULL CHECK (scope IN ('device', 'account')),
  actor_id uuid NOT NULL,
  actor_role text NOT NULL,
  device_id text,
  path text NOT NULL,
  target_branch text,
  target_revision text,
  op_kind text NOT NULL CHECK (op_kind IN ('select', 'reset')),
  expected_generation bigint NOT NULL DEFAULT 0,
  intent_generation bigint,
  idempotency_key text,
  state text NOT NULL CHECK (state IN ('preview', 'committed', 'pending_devices', 'completed', 'cancelled')),
  preview jsonb NOT NULL DEFAULT '{}'::jsonb,
  pending_devices jsonb NOT NULL DEFAULT '[]'::jsonb,
  confirmed_devices jsonb NOT NULL DEFAULT '[]'::jsonb,
  failed_devices jsonb NOT NULL DEFAULT '[]'::jsonb,
  result jsonb,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS cc_storage_pointer_op_idem_idx
  ON cc_storage_pointer_op(principal_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS cc_storage_pointer_op_pending_idx
  ON cc_storage_pointer_op(principal_id, state, created_at DESC)
  WHERE state IN ('pending_devices', 'preview');

DO $$
DECLARE c_name text;
BEGIN
  SELECT con.conname INTO c_name
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  WHERE rel.relname = 'cc_storage_job'
    AND con.contype = 'c'
    AND pg_get_constraintdef(con.oid) LIKE '%kind%'
    AND pg_get_constraintdef(con.oid) LIKE '%orphan_reconcile%';
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE cc_storage_job DROP CONSTRAINT %I', c_name);
  END IF;
END $$;

ALTER TABLE cc_storage_job
  ADD CONSTRAINT cc_storage_job_kind_check
  CHECK (kind IN ('bulk_delete', 'bulk_recover', 'lru_reclaim', 'staging_sweep', 'orphan_reconcile', 'retention_purge'));

CREATE OR REPLACE FUNCTION cc_storage_device_register(
  p_owner uuid,
  p_device_id text,
  p_token_hash text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  d cc_storage_device%ROWTYPE;
BEGIN
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  SELECT * INTO d FROM cc_storage_device WHERE principal_id = p_owner AND device_id = p_device_id;
  IF FOUND THEN
    IF d.revoked_at IS NOT NULL THEN
      RETURN jsonb_build_object('state', 'DEVICE_REVOKED', 'deviceId', p_device_id, 'revokedAt', d.revoked_at);
    END IF;
    IF d.token_hash IS NOT NULL AND p_token_hash IS DISTINCT FROM d.token_hash THEN
      RETURN jsonb_build_object('state', 'DEVICE_UNAUTHORIZED', 'deviceId', p_device_id);
    END IF;
    UPDATE cc_storage_device
      SET token_hash = COALESCE(token_hash, p_token_hash),
          last_seen_at = now()
      WHERE principal_id = p_owner AND device_id = p_device_id;
    RETURN jsonb_build_object(
      'state', 'active',
      'deviceId', d.device_id,
      'registeredSeq', d.registered_seq,
      'generation', d.generation
    );
  END IF;
  INSERT INTO cc_storage_device(principal_id, device_id, registered_seq, token_hash, last_seen_at)
    VALUES (p_owner, p_device_id, a.pointer_seq, p_token_hash, now());
  RETURN jsonb_build_object(
    'state', 'active',
    'deviceId', p_device_id,
    'registeredSeq', a.pointer_seq,
    'generation', 0
  );
END $$;

CREATE OR REPLACE FUNCTION cc_storage_device_revoke(p_owner uuid, p_device_id text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  removed_ptrs integer := 0;
  d cc_storage_device%ROWTYPE;
BEGIN
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  SELECT * INTO d FROM cc_storage_device WHERE principal_id = p_owner AND device_id = p_device_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', 'NOT_FOUND', 'deviceId', p_device_id);
  END IF;
  UPDATE cc_storage_device SET revoked_at = COALESCE(revoked_at, now())
    WHERE principal_id = p_owner AND device_id = p_device_id;
  DELETE FROM cc_storage_device_pointer
    WHERE principal_id = p_owner AND device_id = p_device_id;
  GET DIAGNOSTICS removed_ptrs = ROW_COUNT;

  UPDATE cc_storage_tombstone t
    SET pending_devices = COALESCE((
      SELECT jsonb_agg(val) FROM jsonb_array_elements_text(t.pending_devices) AS val WHERE val <> p_device_id
    ), '[]'::jsonb),
    state = CASE WHEN NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(t.pending_devices) AS val WHERE val <> p_device_id
    ) THEN 'completed' ELSE t.state END
    WHERE t.principal_id = p_owner AND t.pending_devices ? p_device_id;

  UPDATE cc_storage_pointer_op op
    SET pending_devices = COALESCE((
      SELECT jsonb_agg(val) FROM jsonb_array_elements_text(op.pending_devices) AS val WHERE val <> p_device_id
    ), '[]'::jsonb),
    state = CASE WHEN NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(op.pending_devices) AS val WHERE val <> p_device_id
    ) AND op.state = 'pending_devices' THEN 'completed' ELSE op.state END
    WHERE op.principal_id = p_owner AND op.pending_devices ? p_device_id;

  RETURN jsonb_build_object('state', 'revoked', 'deviceId', p_device_id, 'removedPointers', removed_ptrs);
END $$;

CREATE OR REPLACE FUNCTION cc_storage_latest_revision(p_owner uuid, p_path text)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH fenced AS (
    SELECT 1 AS hit FROM cc_storage_tombstone t
    WHERE t.principal_id = p_owner AND cc_storage_path_matches(p_path, t.path)
    LIMIT 1
  ),
  latest AS (
    SELECT b.revision, b.branch_id, b.parent, b.hash, b.size, b.tombstone, b.content_hash,
           b.dependency_refs, b.crud_op, b.committed_at, b.deleted_at, b.record_order
    FROM cc_storage_block b
    LEFT JOIN cc_storage_file_branch fb
      ON fb.principal_id = b.principal_id AND fb.path = b.path AND fb.branch_id = b.branch_id
    WHERE b.principal_id = p_owner
      AND b.path = p_path
      AND b.state = 'committed'
      AND (fb.state IS NULL OR fb.state = 'active')
    ORDER BY b.committed_at DESC, b.revision DESC
    LIMIT 1
  )
  SELECT CASE
    WHEN EXISTS(SELECT 1 FROM fenced) THEN
      jsonb_build_object('erased', true, 'latest', NULL)
    WHEN EXISTS(SELECT 1 FROM latest) THEN
      (SELECT jsonb_build_object(
        'erased', false,
        'latest', jsonb_build_object(
          'revision', revision,
          'branchId', branch_id,
          'parent', parent,
          'hash', hash,
          'size', size,
          'tombstone', tombstone,
          'contentHash', content_hash,
          'dependencyRefs', dependency_refs,
          'crudOp', crud_op,
          'committedAt', committed_at,
          'deletedAt', deleted_at,
          'recordOrder', record_order
        )
      ) FROM latest)
    ELSE
      jsonb_build_object('erased', false, 'latest', NULL)
  END
$$;

-- Extend legacy cc_storage_commit so main branch head is always recorded.
CREATE OR REPLACE FUNCTION cc_storage_commit(p_owner uuid, p_op uuid)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  b cc_storage_block%ROWTYPE;
  h text;
  old_size bigint := 0;
  q bigint;
  ts timestamptz := now();
BEGIN
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  SELECT * INTO b FROM cc_storage_block WHERE principal_id = p_owner AND operation = p_op;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  IF b.state = 'committed' THEN RETURN 'committed'; END IF;
  IF b.state <> 'reserved' OR b.expires_at <= now() THEN RETURN 'OPERATION_EXPIRED'; END IF;
  q := cc_storage_quota(p_owner);
  IF q IS NULL OR q <= 0 OR a.used_bytes + a.reserved_bytes > q THEN RETURN 'QUOTA_EXCEEDED'; END IF;
  SELECT revision INTO h FROM cc_storage_head WHERE principal_id = p_owner AND path = b.path;
  IF h IS DISTINCT FROM b.parent THEN RETURN 'REVISION_CONFLICT'; END IF;
  IF h IS NOT NULL THEN
    SELECT size INTO old_size FROM cc_storage_block WHERE principal_id = p_owner AND revision = h;
  END IF;
  UPDATE cc_storage_block SET state = 'committed', committed_at = ts
    WHERE principal_id = p_owner AND operation = p_op;
  INSERT INTO cc_storage_head(principal_id, path, revision)
    VALUES (p_owner, b.path, b.revision)
    ON CONFLICT (principal_id, path) DO UPDATE SET revision = EXCLUDED.revision;
  INSERT INTO cc_storage_file_branch(principal_id, path, branch_id, head_revision, base_revision, state, committed_at, updated_at)
    VALUES (p_owner, b.path, COALESCE(b.branch_id, 'main'), b.revision, b.parent, 'active', ts, ts)
    ON CONFLICT (principal_id, path, branch_id) DO UPDATE
      SET head_revision = EXCLUDED.head_revision,
          committed_at = EXCLUDED.committed_at,
          updated_at = EXCLUDED.updated_at;
  UPDATE cc_storage_account
    SET reserved_bytes = reserved_bytes - b.size,
        used_bytes = used_bytes + b.size,
        logical_bytes = logical_bytes + b.size,
        physical_bytes = physical_bytes + b.size,
        current_bytes = current_bytes + b.size - COALESCE(old_size, 0),
        history_bytes = history_bytes + COALESCE(old_size, 0),
        generation = generation + 1
    WHERE principal_id = p_owner;
  RETURN 'committed';
END $$;

CREATE OR REPLACE FUNCTION cc_storage_reserve_branch(
  p_owner uuid,
  p_op uuid,
  p_path text,
  p_branch_id text,
  p_rev text,
  p_parent text,
  p_hash text,
  p_size integer,
  p_order bigint DEFAULT NULL,
  p_tombstone boolean DEFAULT false,
  p_content_hash text DEFAULT NULL,
  p_deps jsonb DEFAULT '[]'::jsonb,
  p_crud_op text DEFAULT NULL
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  b cc_storage_block%ROWTYPE;
  branch_head text;
  existing_deleted_at timestamptz;
  q bigint;
BEGIN
  q := cc_storage_quota(p_owner);
  IF q IS NULL OR q <= 0 THEN RETURN 'QUOTA_UNAVAILABLE'; END IF;
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM cc_storage_tombstone t
    WHERE t.principal_id = p_owner AND cc_storage_path_matches(p_path, t.path)
  ) THEN
    RETURN 'PATH_ERASED';
  END IF;
  SELECT * INTO b FROM cc_storage_block WHERE principal_id = p_owner AND operation = p_op;
  IF FOUND THEN
    IF b.revision <> p_rev OR b.path <> p_path OR b.hash <> p_hash OR b.size <> p_size OR b.parent IS DISTINCT FROM p_parent THEN
      RETURN 'OPERATION_CONFLICT';
    END IF;
    IF b.state = 'committed' THEN RETURN 'committed'; END IF;
    RETURN CASE WHEN b.state = 'reserved' AND b.expires_at > now() THEN 'OPERATION_PENDING' ELSE 'OPERATION_EXPIRED' END;
  END IF;
  SELECT head_revision INTO branch_head
    FROM cc_storage_file_branch
    WHERE principal_id = p_owner AND path = p_path AND branch_id = p_branch_id;
  IF branch_head IS NULL AND p_branch_id = 'main' THEN
    SELECT revision INTO branch_head
      FROM cc_storage_head WHERE principal_id = p_owner AND path = p_path;
  END IF;
  IF p_crud_op = '11' AND branch_head IS NOT NULL THEN
    RETURN 'ALREADY_EXISTS';
  END IF;
  IF p_crud_op = '01' AND branch_head IS NULL AND NOT (
    p_branch_id <> 'main' AND p_parent IS NOT NULL AND EXISTS (
      SELECT 1 FROM cc_storage_block
      WHERE principal_id = p_owner AND path = p_path AND revision = p_parent AND state = 'committed'
    )
  ) THEN
    RETURN 'NOT_FOUND';
  END IF;
  IF branch_head IS NULL AND p_branch_id <> 'main' AND p_parent IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM cc_storage_block
      WHERE principal_id = p_owner AND path = p_path AND revision = p_parent AND state = 'committed'
    ) THEN
      RETURN 'REVISION_CONFLICT';
    END IF;
  ELSIF branch_head IS DISTINCT FROM p_parent THEN
    RETURN 'REVISION_CONFLICT';
  END IF;
  IF a.used_bytes + a.reserved_bytes + p_size > q THEN RETURN 'QUOTA_EXCEEDED'; END IF;
  IF p_tombstone AND branch_head IS NOT NULL THEN
    SELECT COALESCE(deleted_at, committed_at) INTO existing_deleted_at
      FROM cc_storage_block
      WHERE principal_id = p_owner AND revision = branch_head AND tombstone = true;
  END IF;
  INSERT INTO cc_storage_block(
    principal_id, operation, path, revision, parent, hash, size, state, record_order,
    branch_id, tombstone, content_hash, dependency_refs, crud_op, deleted_at
  ) VALUES (
    p_owner, p_op, p_path, p_rev, p_parent, p_hash, p_size, 'reserved', p_order,
    COALESCE(p_branch_id, 'main'), COALESCE(p_tombstone, false), p_content_hash,
    COALESCE(p_deps, '[]'::jsonb), p_crud_op,
    CASE WHEN COALESCE(p_tombstone, false) THEN existing_deleted_at ELSE NULL END
  );
  UPDATE cc_storage_account SET reserved_bytes = reserved_bytes + p_size WHERE principal_id = p_owner;
  RETURN 'reserved';
END $$;

CREATE OR REPLACE FUNCTION cc_storage_commit_branch(
  p_owner uuid,
  p_op uuid,
  p_device_id text DEFAULT NULL,
  p_token_hash text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  b cc_storage_block%ROWTYPE;
  d cc_storage_device%ROWTYPE;
  branch_head text;
  old_size bigint := 0;
  q bigint;
  ts timestamptz := now();
  del_ts timestamptz;
  next_seq bigint;
BEGIN
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  SELECT * INTO b FROM cc_storage_block WHERE principal_id = p_owner AND operation = p_op;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'NOT_FOUND'); END IF;
  IF p_device_id IS NOT NULL THEN
    SELECT * INTO d FROM cc_storage_device WHERE principal_id = p_owner AND device_id = p_device_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('state', 'DEVICE_UNREGISTERED');
    END IF;
    IF d.revoked_at IS NOT NULL THEN
      RETURN jsonb_build_object('state', 'DEVICE_REVOKED');
    END IF;
    IF d.token_hash IS NOT NULL AND p_token_hash IS DISTINCT FROM d.token_hash THEN
      RETURN jsonb_build_object('state', 'DEVICE_UNAUTHORIZED');
    END IF;
  END IF;
  IF b.state = 'committed' THEN
    RETURN jsonb_build_object(
      'state', 'committed', 'revision', b.revision, 'branchId', b.branch_id,
      'committedAt', b.committed_at, 'tombstone', b.tombstone
    );
  END IF;
  IF b.state <> 'reserved' OR b.expires_at <= now() THEN
    RETURN jsonb_build_object('state', 'OPERATION_EXPIRED');
  END IF;
  IF EXISTS (
    SELECT 1 FROM cc_storage_tombstone t
    WHERE t.principal_id = p_owner AND cc_storage_path_matches(b.path, t.path)
  ) THEN
    RETURN jsonb_build_object('state', 'PATH_ERASED');
  END IF;
  q := cc_storage_quota(p_owner);
  IF q IS NULL OR q <= 0 OR a.used_bytes + a.reserved_bytes > q THEN
    RETURN jsonb_build_object('state', 'QUOTA_EXCEEDED');
  END IF;
  SELECT head_revision INTO branch_head
    FROM cc_storage_file_branch
    WHERE principal_id = p_owner AND path = b.path AND branch_id = b.branch_id;
  IF branch_head IS NULL AND b.branch_id = 'main' THEN
    SELECT revision INTO branch_head FROM cc_storage_head WHERE principal_id = p_owner AND path = b.path;
  END IF;
  IF branch_head IS NULL AND b.branch_id <> 'main' AND b.parent IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM cc_storage_block
      WHERE principal_id = p_owner AND path = b.path AND revision = b.parent AND state = 'committed'
    ) THEN
      RETURN jsonb_build_object('state', 'REVISION_CONFLICT');
    END IF;
  ELSIF branch_head IS DISTINCT FROM b.parent THEN
    RETURN jsonb_build_object('state', 'REVISION_CONFLICT');
  END IF;
  IF branch_head IS NOT NULL THEN
    SELECT size INTO old_size FROM cc_storage_block WHERE principal_id = p_owner AND revision = branch_head;
  END IF;
  -- Duplicate logical delete preserves original deleted_at so retention never resets (PRD-13).
  del_ts := CASE WHEN b.tombstone THEN COALESCE(b.deleted_at, ts) ELSE NULL END;
  UPDATE cc_storage_block SET state = 'committed', committed_at = ts, deleted_at = del_ts
    WHERE principal_id = p_owner AND operation = p_op;
  INSERT INTO cc_storage_file_branch(principal_id, path, branch_id, head_revision, base_revision, state, committed_at, updated_at)
    VALUES (p_owner, b.path, b.branch_id, b.revision, b.parent, 'active', ts, ts)
    ON CONFLICT (principal_id, path, branch_id) DO UPDATE
      SET head_revision = EXCLUDED.head_revision,
          committed_at = EXCLUDED.committed_at,
          updated_at = EXCLUDED.updated_at;
  -- Update legacy cc_storage_head only when writing main (never overwrite main head with a side branch).
  IF b.branch_id = 'main' THEN
    INSERT INTO cc_storage_head(principal_id, path, revision)
      VALUES (p_owner, b.path, b.revision)
      ON CONFLICT (principal_id, path) DO UPDATE SET revision = EXCLUDED.revision;
  END IF;
  UPDATE cc_storage_account
    SET reserved_bytes = reserved_bytes - b.size,
        used_bytes = used_bytes + b.size,
        logical_bytes = logical_bytes + b.size,
        physical_bytes = physical_bytes + b.size,
        current_bytes = current_bytes + b.size - COALESCE(old_size, 0),
        history_bytes = history_bytes + COALESCE(old_size, 0),
        generation = generation + 1,
        pointer_seq = pointer_seq + 1
    WHERE principal_id = p_owner
    RETURNING pointer_seq INTO next_seq;
  IF p_device_id IS NOT NULL THEN
    UPDATE cc_storage_device SET last_seen_at = ts
      WHERE principal_id = p_owner AND device_id = p_device_id;
    INSERT INTO cc_storage_device_pointer(
      principal_id, device_id, path, branch_id, head_revision, baseline_revision, generation, updated_at
    ) VALUES (
      p_owner, p_device_id, b.path, b.branch_id, b.revision, b.revision, next_seq, ts
    )
    ON CONFLICT (principal_id, device_id, path) DO UPDATE
      SET branch_id = EXCLUDED.branch_id,
          head_revision = EXCLUDED.head_revision,
          baseline_revision = EXCLUDED.baseline_revision,
          generation = EXCLUDED.generation,
          updated_at = ts;
  END IF;
  RETURN jsonb_build_object(
    'state', 'committed', 'revision', b.revision, 'branchId', b.branch_id,
    'committedAt', ts, 'deletedAt', del_ts, 'tombstone', b.tombstone,
    'pointerGeneration', next_seq
  );
END $$;

CREATE OR REPLACE FUNCTION cc_storage_pointer_resolve(
  p_owner uuid,
  p_device_id text,
  p_path text,
  p_token_hash text DEFAULT NULL,
  p_actor_role text DEFAULT 'user'
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  d cc_storage_device%ROWTYPE;
  ptr cc_storage_device_pointer%ROWTYPE;
  intent cc_storage_account_pointer_intent%ROWTYPE;
  latest jsonb;
  has_ptr boolean := false;
  has_intent boolean := false;
  apply_intent boolean := false;
  target_branch text;
  target_rev text;
BEGIN
  SELECT * INTO d FROM cc_storage_device WHERE principal_id = p_owner AND device_id = p_device_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', 'DEVICE_UNREGISTERED');
  END IF;
  IF d.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'DEVICE_REVOKED');
  END IF;
  IF COALESCE(p_actor_role, 'user') <> 'admin' AND d.token_hash IS NOT NULL AND p_token_hash IS DISTINCT FROM d.token_hash THEN
    RETURN jsonb_build_object('state', 'DEVICE_UNAUTHORIZED');
  END IF;
  latest := cc_storage_latest_revision(p_owner, p_path);
  IF (latest->>'erased')::boolean THEN
    RETURN jsonb_build_object('state', 'PATH_ERASED', 'erased', true, 'pointer', NULL, 'latest', NULL, 'pendingIntent', NULL);
  END IF;
  SELECT * INTO ptr FROM cc_storage_device_pointer
    WHERE principal_id = p_owner AND device_id = p_device_id AND path = p_path;
  has_ptr := FOUND;
  SELECT * INTO intent FROM cc_storage_account_pointer_intent
    WHERE principal_id = p_owner AND path = p_path;
  has_intent := FOUND;
  IF has_intent AND (
    (d.device_id IS NOT NULL AND d.registered_seq < intent.intent_generation)
    AND intent.intent_generation > COALESCE(ptr.generation, 0)
    AND EXISTS (
      SELECT 1 FROM cc_storage_pointer_op o
      WHERE o.id = intent.op_id
        AND o.state IN ('committed', 'pending_devices', 'completed')
    )
  ) THEN
    apply_intent := true;
  END IF;
  IF NOT has_ptr THEN
    IF apply_intent THEN
      IF intent.op_kind = 'reset' THEN
        target_branch := COALESCE(latest->'latest'->>'branchId', 'main');
        target_rev := latest->'latest'->>'revision';
      ELSE
        target_branch := intent.target_branch;
        target_rev := intent.target_revision;
      END IF;
      RETURN jsonb_build_object(
        'state', 'pending_intent',
        'erased', false,
        'pointer', NULL,
        'latest', latest->'latest',
        'pendingIntent', jsonb_build_object(
          'opId', intent.op_id, 'opKind', intent.op_kind,
          'branchId', target_branch, 'revision', target_rev,
          'intentGeneration', intent.intent_generation
        )
      );
    END IF;
    -- Sparse new-device rule: initialize from Latest Pointer (never altered by older Account ops).
    RETURN jsonb_build_object(
      'state', 'uninitialized',
      'erased', false,
      'pointer', NULL,
      'latest', latest->'latest',
      'pendingIntent', NULL
    );
  END IF;
  RETURN jsonb_build_object(
    'state', 'ok',
    'erased', false,
    'pointer', jsonb_build_object(
      'deviceId', ptr.device_id,
      'path', ptr.path,
      'branchId', ptr.branch_id,
      'headRevision', ptr.head_revision,
      'baselineRevision', ptr.baseline_revision,
      'generation', ptr.generation,
      'accountIntentGeneration', ptr.account_intent_generation,
      'updatedAt', ptr.updated_at
    ),
    'latest', latest->'latest',
    'pendingIntent', CASE WHEN apply_intent THEN jsonb_build_object(
      'opId', intent.op_id, 'opKind', intent.op_kind,
      'branchId', CASE WHEN intent.op_kind = 'reset' THEN COALESCE(latest->'latest'->>'branchId', 'main') ELSE intent.target_branch END,
      'revision', CASE WHEN intent.op_kind = 'reset' THEN latest->'latest'->>'revision' ELSE intent.target_revision END,
      'intentGeneration', intent.intent_generation
    ) ELSE NULL END
  );
END $$;

CREATE OR REPLACE FUNCTION cc_storage_pointer_plan(
  p_owner uuid,
  p_plan_id uuid,
  p_actor_id uuid,
  p_actor_role text,
  p_scope text,
  p_device_id text,
  p_path text,
  p_op_kind text,
  p_branch_id text,
  p_revision text,
  p_idem_key text,
  p_ttl_seconds integer,
  p_token_hash text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  d cc_storage_device%ROWTYPE;
  fb cc_storage_file_branch%ROWTYPE;
  ptr cc_storage_device_pointer%ROWTYPE;
  intent cc_storage_account_pointer_intent%ROWTYPE;
  latest jsonb;
  target_branch text;
  target_rev text;
  expected_gen bigint := 0;
  devices jsonb := '[]'::jsonb;
  preview jsonb;
BEGIN
  IF p_scope NOT IN ('device', 'account') OR p_op_kind NOT IN ('select', 'reset') THEN
    RETURN jsonb_build_object('state', 'INVALID_REQUEST');
  END IF;
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM cc_storage_tombstone t
    WHERE t.principal_id = p_owner AND cc_storage_path_matches(p_path, t.path)
  ) THEN
    RETURN jsonb_build_object('state', 'PATH_ERASED');
  END IF;
  IF p_scope = 'device' THEN
    IF p_device_id IS NULL THEN RETURN jsonb_build_object('state', 'INVALID_REQUEST'); END IF;
    SELECT * INTO d FROM cc_storage_device WHERE principal_id = p_owner AND device_id = p_device_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('state', 'DEVICE_UNREGISTERED'); END IF;
    IF d.revoked_at IS NOT NULL THEN RETURN jsonb_build_object('state', 'DEVICE_REVOKED'); END IF;
    IF p_actor_role <> 'admin' AND d.token_hash IS NOT NULL AND p_token_hash IS DISTINCT FROM d.token_hash THEN
      RETURN jsonb_build_object('state', 'DEVICE_UNAUTHORIZED');
    END IF;
    SELECT * INTO ptr FROM cc_storage_device_pointer WHERE principal_id = p_owner AND device_id = p_device_id AND path = p_path;
    expected_gen := COALESCE(ptr.generation, 0);
    devices := jsonb_build_array(p_device_id);
  ELSE
    SELECT * INTO intent FROM cc_storage_account_pointer_intent WHERE principal_id = p_owner AND path = p_path;
    expected_gen := COALESCE(intent.intent_generation, 0);
    SELECT COALESCE(jsonb_agg(device_id ORDER BY device_id), '[]'::jsonb) INTO devices
      FROM cc_storage_device WHERE principal_id = p_owner AND revoked_at IS NULL;
  END IF;
  IF p_op_kind = 'reset' THEN
    latest := cc_storage_latest_revision(p_owner, p_path);
    target_branch := COALESCE(latest->'latest'->>'branchId', 'main');
    target_rev := latest->'latest'->>'revision';
  ELSE
    SELECT * INTO fb FROM cc_storage_file_branch
      WHERE principal_id = p_owner AND path = p_path AND branch_id = p_branch_id AND state = 'active';
    IF NOT FOUND THEN RETURN jsonb_build_object('state', 'INVALID_BRANCH'); END IF;
    target_branch := fb.branch_id;
    target_rev := COALESCE(p_revision, fb.head_revision);
    IF NOT EXISTS (
      SELECT 1 FROM cc_storage_block b
      WHERE b.principal_id = p_owner AND b.path = p_path AND b.revision = target_rev AND b.state = 'committed'
    ) THEN
      RETURN jsonb_build_object('state', 'INVALID_REVISION');
    END IF;
  END IF;
  preview := jsonb_build_object(
    'scope', p_scope, 'opKind', p_op_kind, 'path', p_path,
    'targetBranch', target_branch, 'targetRevision', target_rev,
    'expectedGeneration', expected_gen, 'devices', devices,
    'newDeviceRule', 'latest'
  );
  INSERT INTO cc_storage_pointer_op(
    id, principal_id, scope, actor_id, actor_role, device_id, path,
    target_branch, target_revision, op_kind, expected_generation, idempotency_key,
    state, preview, expires_at
  ) VALUES (
    p_plan_id, p_owner, p_scope, p_actor_id, p_actor_role, p_device_id, p_path,
    target_branch, target_rev, p_op_kind, expected_gen, NULL,
    'preview', preview, now() + GREATEST(30, p_ttl_seconds) * interval '1 second'
  );
  RETURN jsonb_build_object(
    'state', 'preview', 'planId', p_plan_id, 'confirmRequired', true,
    'expiresAt', now() + GREATEST(30, p_ttl_seconds) * interval '1 second',
    'preview', preview
  );
END $$;

CREATE OR REPLACE FUNCTION cc_storage_pointer_commit(
  p_owner uuid,
  p_plan_id uuid,
  p_idem_key text DEFAULT NULL,
  p_actor_id uuid DEFAULT NULL,
  p_actor_role text DEFAULT NULL,
  p_scope text DEFAULT NULL,
  p_op_kind text DEFAULT NULL,
  p_path text DEFAULT NULL,
  p_device_id text DEFAULT NULL,
  p_branch_id text DEFAULT NULL,
  p_revision text DEFAULT NULL,
  p_token_hash text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  op cc_storage_pointer_op%ROWTYPE;
  prev_op cc_storage_pointer_op%ROWTYPE;
  ptr cc_storage_device_pointer%ROWTYPE;
  intent cc_storage_account_pointer_intent%ROWTYPE;
  fb cc_storage_file_branch%ROWTYPE;
  d cc_storage_device%ROWTYPE;
  latest jsonb;
  curr_gen bigint := 0;
  next_seq bigint;
  pending_devs jsonb := '[]'::jsonb;
  ts timestamptz := now();
  answer jsonb;
BEGIN
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'NOT_FOUND'); END IF;
  IF p_idem_key IS NOT NULL THEN
    SELECT * INTO prev_op FROM cc_storage_pointer_op
      WHERE principal_id = p_owner AND idempotency_key = p_idem_key AND state IN ('committed','pending_devices','completed');
    IF FOUND THEN
      IF (p_actor_id IS NOT NULL AND prev_op.actor_id <> p_actor_id)
         OR (p_scope IS NOT NULL AND prev_op.scope <> p_scope)
         OR (p_op_kind IS NOT NULL AND prev_op.op_kind <> p_op_kind)
         OR (p_path IS NOT NULL AND prev_op.path <> p_path)
         OR (p_device_id IS NOT NULL AND prev_op.device_id IS DISTINCT FROM p_device_id)
         OR (p_branch_id IS NOT NULL AND prev_op.target_branch IS DISTINCT FROM p_branch_id) THEN
        RETURN jsonb_build_object('state', 'OPERATION_CONFLICT');
      END IF;
      RETURN jsonb_build_object('state', prev_op.state, 'idempotent', true, 'opId', prev_op.id, 'result', prev_op.result);
    END IF;
  END IF;
  SELECT * INTO op FROM cc_storage_pointer_op WHERE id = p_plan_id AND principal_id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'UNKNOWN_POINTER_PLAN'); END IF;
  IF p_actor_id IS NOT NULL AND op.actor_id <> p_actor_id THEN
    RETURN jsonb_build_object('state', 'PERMISSION_DENIED');
  END IF;
  IF (p_scope IS NOT NULL AND op.scope <> p_scope)
     OR (p_op_kind IS NOT NULL AND op.op_kind <> p_op_kind)
     OR (p_path IS NOT NULL AND op.path <> p_path)
     OR (p_device_id IS NOT NULL AND op.device_id IS DISTINCT FROM p_device_id) THEN
    RETURN jsonb_build_object('state', 'STALE_POINTER_PLAN', 'reason', 'PREVIEW_MISMATCH');
  END IF;
  IF op.state IN ('committed', 'pending_devices', 'completed') THEN
    RETURN jsonb_build_object('state', op.state, 'idempotent', true, 'opId', op.id, 'result', op.result);
  END IF;
  IF op.state = 'cancelled' OR op.expires_at <= ts THEN
    RETURN jsonb_build_object('state', 'STALE_POINTER_PLAN');
  END IF;
  IF EXISTS (
    SELECT 1 FROM cc_storage_tombstone t
    WHERE t.principal_id = p_owner AND cc_storage_path_matches(op.path, t.path)
  ) THEN
    RETURN jsonb_build_object('state', 'PATH_ERASED');
  END IF;
  IF op.op_kind = 'select' THEN
    IF (p_branch_id IS NOT NULL AND op.target_branch IS DISTINCT FROM p_branch_id)
       OR (p_revision IS NOT NULL AND op.target_revision IS DISTINCT FROM p_revision) THEN
      RETURN jsonb_build_object('state', 'STALE_POINTER_PLAN', 'reason', 'PREVIEW_TARGET_MISMATCH');
    END IF;
    SELECT * INTO fb FROM cc_storage_file_branch
      WHERE principal_id = p_owner AND path = op.path AND branch_id = op.target_branch AND state = 'active';
    IF NOT FOUND THEN
      RETURN jsonb_build_object('state', 'STALE_POINTER_PLAN');
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM cc_storage_block b
      WHERE b.principal_id = p_owner AND b.path = op.path AND b.revision = op.target_revision AND b.state = 'committed'
    ) THEN
      RETURN jsonb_build_object('state', 'STALE_POINTER_PLAN');
    END IF;
    IF p_revision IS NULL AND fb.head_revision IS DISTINCT FROM op.target_revision THEN
      RETURN jsonb_build_object(
        'state', 'STALE_POINTER_PLAN', 'reason', 'BRANCH_HEAD_CHANGED',
        'expectedRevision', op.target_revision, 'currentRevision', fb.head_revision
      );
    END IF;
  ELSIF op.op_kind = 'reset' THEN
    latest := cc_storage_latest_revision(p_owner, op.path);
    IF (latest->'latest'->>'revision') IS DISTINCT FROM op.target_revision THEN
      RETURN jsonb_build_object(
        'state', 'STALE_POINTER_PLAN', 'reason', 'LATEST_CHANGED',
        'expectedRevision', op.target_revision, 'currentRevision', latest->'latest'->>'revision'
      );
    END IF;
  END IF;

  IF op.scope = 'device' THEN
    SELECT * INTO d FROM cc_storage_device WHERE principal_id = p_owner AND device_id = op.device_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('state', 'DEVICE_UNREGISTERED'); END IF;
    IF d.revoked_at IS NOT NULL THEN RETURN jsonb_build_object('state', 'DEVICE_REVOKED'); END IF;
    IF COALESCE(p_actor_role, op.actor_role) <> 'admin' AND d.token_hash IS NOT NULL AND p_token_hash IS DISTINCT FROM d.token_hash THEN
      RETURN jsonb_build_object('state', 'DEVICE_UNAUTHORIZED');
    END IF;
    SELECT * INTO ptr FROM cc_storage_device_pointer WHERE principal_id = p_owner AND device_id = op.device_id AND path = op.path;
    curr_gen := COALESCE(ptr.generation, 0);
    IF curr_gen <> op.expected_generation THEN
      RETURN jsonb_build_object('state', 'STALE_POINTER_PLAN');
    END IF;
    UPDATE cc_storage_account SET pointer_seq = pointer_seq + 1 WHERE principal_id = p_owner RETURNING pointer_seq INTO next_seq;
    UPDATE cc_storage_device SET last_seen_at = ts
      WHERE principal_id = p_owner AND device_id = op.device_id;
    INSERT INTO cc_storage_device_pointer(
      principal_id, device_id, path, branch_id, head_revision, baseline_revision, generation, updated_at
    ) VALUES (
      p_owner, op.device_id, op.path, op.target_branch, op.target_revision, op.target_revision, next_seq, ts
    )
    ON CONFLICT (principal_id, device_id, path) DO UPDATE
      SET branch_id = EXCLUDED.branch_id,
          head_revision = EXCLUDED.head_revision,
          baseline_revision = EXCLUDED.baseline_revision,
          generation = EXCLUDED.generation,
          updated_at = ts;
    answer := jsonb_build_object(
      'opId', op.id, 'scope', 'device', 'deviceId', op.device_id, 'path', op.path,
      'branchId', op.target_branch, 'revision', op.target_revision,
      'generation', next_seq, 'state', 'completed'
    );
    UPDATE cc_storage_pointer_op
      SET state = 'completed', intent_generation = next_seq, idempotency_key = p_idem_key,
          confirmed_devices = jsonb_build_array(op.device_id), result = answer, committed_at = ts
      WHERE id = op.id;
    RETURN answer;
  END IF;

  -- Account scope: atomic intent update affecting existing registered devices only.
  -- Never pre-creates device pointers for unvisited VPs and never changes new-device Latest default.
  SELECT * INTO intent FROM cc_storage_account_pointer_intent WHERE principal_id = p_owner AND path = op.path;
  curr_gen := COALESCE(intent.intent_generation, 0);
  IF curr_gen <> op.expected_generation THEN
    RETURN jsonb_build_object('state', 'STALE_POINTER_PLAN');
  END IF;
  UPDATE cc_storage_account SET pointer_seq = pointer_seq + 1 WHERE principal_id = p_owner RETURNING pointer_seq INTO next_seq;
  SELECT COALESCE(jsonb_agg(device_id ORDER BY device_id), '[]'::jsonb) INTO pending_devs
    FROM cc_storage_device
    WHERE principal_id = p_owner AND revoked_at IS NULL AND registered_seq < next_seq;
  INSERT INTO cc_storage_account_pointer_intent(
    principal_id, path, target_branch, target_revision, op_kind, intent_generation, op_id, updated_at
  ) VALUES (
    p_owner, op.path, op.target_branch, op.target_revision, op.op_kind, next_seq, op.id, ts
  )
  ON CONFLICT (principal_id, path) DO UPDATE
    SET target_branch = EXCLUDED.target_branch,
        target_revision = EXCLUDED.target_revision,
        op_kind = EXCLUDED.op_kind,
        intent_generation = EXCLUDED.intent_generation,
        op_id = EXCLUDED.op_id,
        updated_at = ts;
  answer := jsonb_build_object(
    'opId', op.id, 'scope', 'account', 'path', op.path,
    'branchId', op.target_branch, 'revision', op.target_revision,
    'intentGeneration', next_seq, 'pendingDevices', pending_devs,
    'confirmedDevices', '[]'::jsonb, 'failedDevices', '[]'::jsonb,
    'newDeviceRule', 'latest',
    'state', CASE WHEN jsonb_array_length(pending_devs) = 0 THEN 'completed' ELSE 'pending_devices' END
  );
  UPDATE cc_storage_pointer_op
    SET state = CASE WHEN jsonb_array_length(pending_devs) = 0 THEN 'completed' ELSE 'pending_devices' END,
        intent_generation = next_seq,
        idempotency_key = p_idem_key,
        pending_devices = pending_devs,
        result = answer,
        committed_at = ts
    WHERE id = op.id;
  RETURN answer;
END $$;

CREATE OR REPLACE FUNCTION cc_storage_pointer_ack(
  p_owner uuid,
  p_device_id text,
  p_ops jsonb DEFAULT '[]'::jsonb,
  p_token_hash text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  d cc_storage_device%ROWTYPE;
  item jsonb;
  op cc_storage_pointer_op%ROWTYPE;
  ptr cc_storage_device_pointer%ROWTYPE;
  pending jsonb;
  confirmed jsonb;
  failed jsonb;
  op_uuid uuid;
  remaining_ops jsonb;
BEGIN
  SELECT * INTO d FROM cc_storage_device WHERE principal_id = p_owner AND device_id = p_device_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', 'DEVICE_UNREGISTERED');
  END IF;
  IF d.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'DEVICE_REVOKED');
  END IF;
  IF d.token_hash IS NOT NULL AND p_token_hash IS DISTINCT FROM d.token_hash THEN
    RETURN jsonb_build_object('state', 'DEVICE_UNAUTHORIZED');
  END IF;
  IF jsonb_typeof(p_ops) = 'array' THEN
    FOR item IN SELECT * FROM jsonb_array_elements(p_ops) LOOP
      op_uuid := (item->>'opId')::uuid;
      SELECT * INTO op FROM cc_storage_pointer_op WHERE id = op_uuid AND principal_id = p_owner FOR UPDATE;
      IF NOT FOUND OR op.scope <> 'account' OR op.state <> 'pending_devices' OR NOT (op.pending_devices ? p_device_id) THEN
        CONTINUE;
      END IF;
      IF (item->>'applied') = 'true' THEN
        IF (item ? 'branchId' AND item->>'branchId' IS DISTINCT FROM op.target_branch)
           OR (item ? 'revision' AND item->>'revision' IS DISTINCT FROM op.target_revision) THEN
          RETURN jsonb_build_object('state', 'INVALID_REQUEST', 'reason', 'ACK_TARGET_MISMATCH');
        END IF;
      END IF;
      SELECT COALESCE(jsonb_agg(v), '[]'::jsonb) INTO pending
        FROM jsonb_array_elements_text(op.pending_devices) AS v WHERE v <> p_device_id;
      IF (item->>'failed') = 'true' THEN
        confirmed := op.confirmed_devices;
        failed := op.failed_devices || CASE WHEN op.failed_devices ? p_device_id THEN '[]'::jsonb ELSE jsonb_build_array(p_device_id) END;
      ELSE
        failed := op.failed_devices;
        confirmed := op.confirmed_devices || CASE WHEN op.confirmed_devices ? p_device_id THEN '[]'::jsonb ELSE jsonb_build_array(p_device_id) END;
        -- Older account op must never overwrite a newer explicit device selection (PRD-32).
        SELECT * INTO ptr FROM cc_storage_device_pointer
          WHERE principal_id = p_owner AND device_id = p_device_id AND path = op.path;
        IF (item->>'applied') = 'true'
           AND op.intent_generation > COALESCE(ptr.generation, 0)
           AND (op.target_revision IS NULL OR EXISTS (
             SELECT 1 FROM cc_storage_block b
             WHERE b.principal_id = p_owner AND b.path = op.path
               AND b.revision = op.target_revision AND b.state = 'committed'
           )) THEN
          INSERT INTO cc_storage_device_pointer(
            principal_id, device_id, path, branch_id, head_revision, baseline_revision,
            generation, account_intent_generation, updated_at
          ) VALUES (
            p_owner, p_device_id, op.path,
            COALESCE(op.target_branch, 'main'),
            op.target_revision,
            op.target_revision,
            op.intent_generation, op.intent_generation, now()
          )
          ON CONFLICT (principal_id, device_id, path) DO UPDATE
            SET branch_id = EXCLUDED.branch_id,
                head_revision = EXCLUDED.head_revision,
                baseline_revision = EXCLUDED.baseline_revision,
                generation = GREATEST(cc_storage_device_pointer.generation, EXCLUDED.generation),
                account_intent_generation = GREATEST(cc_storage_device_pointer.account_intent_generation, EXCLUDED.account_intent_generation),
                updated_at = now()
            WHERE cc_storage_device_pointer.generation < EXCLUDED.generation;
        END IF;
      END IF;
      UPDATE cc_storage_pointer_op
        SET pending_devices = pending,
            confirmed_devices = confirmed,
            failed_devices = failed,
            state = CASE WHEN jsonb_array_length(pending) = 0 THEN 'completed' ELSE state END
        WHERE id = op.id;
    END LOOP;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'opId', id, 'path', path, 'opKind', op_kind,
    'branchId', target_branch, 'revision', target_revision,
    'intentGeneration', intent_generation
  ) ORDER BY intent_generation ASC), '[]'::jsonb) INTO remaining_ops
  FROM cc_storage_pointer_op
  WHERE principal_id = p_owner AND state = 'pending_devices' AND pending_devices ? p_device_id;
  RETURN jsonb_build_object('state', 'ok', 'pendingOps', remaining_ops);
END $$;

CREATE OR REPLACE FUNCTION cc_storage_pointer_op_cancel(p_owner uuid, p_op_id uuid)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE op cc_storage_pointer_op%ROWTYPE;
BEGIN
  SELECT * INTO op FROM cc_storage_pointer_op WHERE id = p_op_id AND principal_id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'NOT_FOUND'); END IF;
  IF op.state IN ('completed', 'committed') THEN
    RETURN jsonb_build_object('state', 'NOT_CANCELLABLE', 'currentState', op.state);
  END IF;
  UPDATE cc_storage_pointer_op SET state = 'cancelled' WHERE id = p_op_id;
  DELETE FROM cc_storage_account_pointer_intent
    WHERE principal_id = p_owner AND op_id = p_op_id;
  RETURN jsonb_build_object('state', 'cancelled', 'opId', p_op_id);
END $$;

-- Protect active file branch heads, non-revoked device pointers, and pending
-- account intents from LRU reclamation (PRD-36).
CREATE OR REPLACE FUNCTION cc_storage_lru_reclaim(
  p_owner uuid,
  p_needed_bytes bigint,
  p_dry_run boolean DEFAULT true
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  cand RECORD;
  bcand RECORD;
  reclaimed bigint := 0;
  candidates jsonb := '[]'::jsonb;
  unreferenced_keys jsonb := '[]'::jsonb;
  entry_hash text;
  removed_key text;
  removed_size bigint;
BEGIN
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  IF NOT p_dry_run AND NOT a.lru_enabled THEN
    RETURN jsonb_build_object('reclaimedBytes',0,'candidates','[]'::jsonb,'deleteKeys','[]'::jsonb);
  END IF;

  FOR cand IN
    SELECT m.manifest_id, m.path, m.logical_bytes, m.last_accessed_at, m.entries,
      (SELECT COALESCE(sum(b.size),0) FROM cc_storage_blob b WHERE b.principal_id=m.principal_id AND b.ref_count=1 AND NOT b.pinned AND m.entries @> jsonb_build_array(jsonb_build_object('hash',b.hash))) AS physical_bytes
    FROM cc_storage_manifest m
    LEFT JOIN cc_storage_manifest_head h
      ON h.principal_id = m.principal_id AND h.manifest_id = m.manifest_id
    WHERE m.principal_id = p_owner
      AND m.state = 'committed'
      AND m.pinned = false
      AND m.replica_confirmed = true
      AND h.manifest_id IS NULL
    ORDER BY m.last_accessed_at ASC, m.committed_at ASC
    LIMIT 200
  LOOP
    EXIT WHEN p_needed_bytes > 0 AND reclaimed >= p_needed_bytes;
    CONTINUE WHEN cand.physical_bytes=0;
    candidates := candidates || jsonb_build_array(jsonb_build_object(
      'kind', 'manifest', 'manifestId', cand.manifest_id, 'path', cand.path,
      'logicalBytes', cand.logical_bytes, 'lastAccessedAt', cand.last_accessed_at
    ));
    reclaimed := reclaimed + cand.physical_bytes;
    IF NOT p_dry_run THEN
      UPDATE cc_storage_manifest SET state = 'reclaimed'
        WHERE principal_id = p_owner AND manifest_id = cand.manifest_id;
      DELETE FROM cc_storage_manifest_head
        WHERE principal_id = p_owner AND manifest_id = cand.manifest_id;
      FOR entry_hash IN SELECT DISTINCT e->>'hash' FROM jsonb_array_elements(cand.entries) e LOOP
        UPDATE cc_storage_blob SET ref_count = GREATEST(0, ref_count - 1)
          WHERE principal_id = p_owner AND hash = entry_hash AND state = 'committed';
        DELETE FROM cc_storage_blob
          WHERE principal_id = p_owner AND hash = entry_hash AND ref_count = 0 AND pinned = false
          RETURNING object_key, size INTO removed_key, removed_size;
        IF FOUND THEN
          unreferenced_keys := unreferenced_keys || jsonb_build_array(removed_key);
          UPDATE cc_storage_account
            SET physical_bytes = GREATEST(0, physical_bytes - removed_size),
                used_bytes = GREATEST(0, used_bytes - removed_size)
            WHERE principal_id = p_owner;
        END IF;
      END LOOP;
      UPDATE cc_storage_account
        SET history_bytes = GREATEST(0, history_bytes - cand.logical_bytes),
            logical_bytes = GREATEST(0, logical_bytes - cand.logical_bytes),
            generation = generation + 1
        WHERE principal_id = p_owner;
    END IF;
  END LOOP;

  IF p_needed_bytes = 0 OR reclaimed < p_needed_bytes THEN
    FOR bcand IN
      SELECT b.operation, b.path, b.revision, b.size, b.committed_at
      FROM cc_storage_block b
      LEFT JOIN cc_storage_head h
        ON h.principal_id = b.principal_id AND h.revision = b.revision
      WHERE b.principal_id = p_owner
        AND b.state = 'committed'
        AND h.revision IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM cc_storage_file_branch fb
          WHERE fb.principal_id = b.principal_id AND fb.head_revision = b.revision AND fb.state = 'active'
        )
        AND NOT EXISTS (
          SELECT 1 FROM cc_storage_device_pointer dp
          JOIN cc_storage_device dev ON dev.principal_id = dp.principal_id AND dev.device_id = dp.device_id AND dev.revoked_at IS NULL
          WHERE dp.principal_id = b.principal_id
            AND (dp.head_revision = b.revision OR dp.baseline_revision = b.revision)
        )
        AND NOT EXISTS (
          SELECT 1 FROM cc_storage_account_pointer_intent pi
          WHERE pi.principal_id = b.principal_id AND pi.target_revision = b.revision
        )
        AND NOT EXISTS (
          SELECT 1 FROM cc_storage_manifest m
          WHERE m.principal_id=b.principal_id AND m.state='committed'
            AND m.entries @> jsonb_build_array(jsonb_build_object('hash',b.hash))
        )
      ORDER BY b.committed_at ASC
      LIMIT 200
    LOOP
      EXIT WHEN p_needed_bytes > 0 AND reclaimed >= p_needed_bytes;
      candidates := candidates || jsonb_build_array(jsonb_build_object(
        'kind', 'block', 'revision', bcand.revision, 'path', bcand.path,
        'logicalBytes', bcand.size, 'lastAccessedAt', bcand.committed_at
      ));
      reclaimed := reclaimed + bcand.size;
      IF NOT p_dry_run THEN
        DELETE FROM cc_storage_block
          WHERE principal_id = p_owner AND operation = bcand.operation;
        unreferenced_keys := unreferenced_keys || jsonb_build_array('accounts/' || p_owner::text || '/blocks/' || bcand.operation::text);
        UPDATE cc_storage_account
          SET used_bytes = GREATEST(0, used_bytes - bcand.size),
              physical_bytes = GREATEST(0, physical_bytes - bcand.size),
              history_bytes = GREATEST(0, history_bytes - bcand.size),
              logical_bytes = GREATEST(0, logical_bytes - bcand.size),
              generation = generation + 1
          WHERE principal_id = p_owner;
      END IF;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'dryRun', p_dry_run, 'reclaimedBytes', reclaimed,
    'candidates', candidates, 'deleteKeys', unreferenced_keys
  );
END $$;

-- Update cc_storage_delete_commit to atomically revoke affected file branches,
-- sparse Device Pointers, and Account pointer intents, and exclude revoked devices.
CREATE OR REPLACE FUNCTION cc_storage_delete_commit(
  p_owner uuid,
  p_plan_id uuid,
  p_job_id uuid,
  p_actor_device text,
  p_paths jsonb
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  plan cc_storage_delete_plan%ROWTYPE;
  target text;
  m RECORD;
  b RECORD;
  entry_hash text;
  pending_devs jsonb;
  unreferenced_keys jsonb := '[]'::jsonb;
  removed_key text;
  removed_size bigint;
  erased_manifests integer := 0;
  erased_blocks integer := 0;
BEGIN
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  SELECT * INTO plan FROM cc_storage_delete_plan WHERE id = p_plan_id AND principal_id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'UNKNOWN_DELETE_PLAN'); END IF;
  IF plan.paths IS DISTINCT FROM p_paths THEN RETURN jsonb_build_object('state', 'STALE_DELETE_PLAN'); END IF;
  IF plan.committed_at IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'already_committed', 'jobId', plan.job_id);
  END IF;
  IF plan.expires_at <= now() OR plan.generation <> a.generation THEN
    RETURN jsonb_build_object('state', 'STALE_DELETE_PLAN');
  END IF;

  IF EXISTS (
    SELECT 1 FROM cc_storage_block selected_block JOIN cc_storage_manifest dependent_manifest ON dependent_manifest.principal_id=selected_block.principal_id
      AND dependent_manifest.state='committed' AND dependent_manifest.entries @> jsonb_build_array(jsonb_build_object('hash',selected_block.hash))
    WHERE selected_block.principal_id=p_owner AND selected_block.state='committed'
      AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(plan.paths) t(path) WHERE cc_storage_path_matches(selected_block.path,t.path))
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(plan.paths) t(path) WHERE cc_storage_path_matches(dependent_manifest.path,t.path))
      AND NOT EXISTS(SELECT 1 FROM cc_storage_blob z WHERE z.principal_id=p_owner AND z.hash=selected_block.hash AND z.state='committed')
  ) THEN RETURN jsonb_build_object('state','REFERENCED_BLOCK'); END IF;

  SELECT COALESCE(jsonb_agg(device_id), '[]'::jsonb) INTO pending_devs
    FROM cc_storage_device
    WHERE principal_id = p_owner AND revoked_at IS NULL;

  FOR target IN SELECT jsonb_array_elements_text(plan.paths) LOOP
    INSERT INTO cc_storage_tombstone(
      principal_id, path, fence_generation, job_id, erased_at,
      pending_devices, confirmed_devices, state
    ) VALUES (
      p_owner, target, a.generation + 1, p_job_id, now(),
      pending_devs, '[]'::jsonb,
      CASE WHEN jsonb_array_length(pending_devs) = 0 THEN 'completed' ELSE 'pending_devices' END
    )
    ON CONFLICT (principal_id, path) DO UPDATE
      SET fence_generation = EXCLUDED.fence_generation,
          job_id = EXCLUDED.job_id,
          erased_at = now(),
          pending_devices = EXCLUDED.pending_devices,
          confirmed_devices = EXCLUDED.confirmed_devices,
          state = EXCLUDED.state;

    DELETE FROM cc_storage_device_pointer
      WHERE principal_id = p_owner AND cc_storage_path_matches(path, target);
    DELETE FROM cc_storage_account_pointer_intent
      WHERE principal_id = p_owner AND cc_storage_path_matches(path, target);
    DELETE FROM cc_storage_file_branch
      WHERE principal_id = p_owner AND cc_storage_path_matches(path, target);
    UPDATE cc_storage_pointer_op
      SET state = 'cancelled'
      WHERE principal_id = p_owner AND state IN ('preview','pending_devices') AND cc_storage_path_matches(path, target);

    DELETE FROM cc_storage_manifest_head
      WHERE principal_id = p_owner AND cc_storage_path_matches(path, target);

    FOR m IN
      DELETE FROM cc_storage_manifest
        WHERE principal_id = p_owner AND cc_storage_path_matches(path, target)
        RETURNING entries, logical_bytes, state
    LOOP
      erased_manifests := erased_manifests + 1;
      IF m.state = 'committed' THEN
        FOR entry_hash IN SELECT DISTINCT e->>'hash' FROM jsonb_array_elements(m.entries) e LOOP
          UPDATE cc_storage_blob SET ref_count = GREATEST(0, ref_count - 1)
            WHERE principal_id = p_owner AND hash = entry_hash;
          DELETE FROM cc_storage_blob
            WHERE principal_id = p_owner AND hash = entry_hash AND ref_count = 0
            RETURNING object_key, size INTO removed_key, removed_size;
          IF FOUND THEN
            unreferenced_keys := unreferenced_keys || jsonb_build_array(removed_key);
            UPDATE cc_storage_account
              SET physical_bytes = GREATEST(0, physical_bytes - removed_size),
                  used_bytes = GREATEST(0, used_bytes - removed_size)
              WHERE principal_id = p_owner;
          END IF;
        END LOOP;
      END IF;
    END LOOP;

    FOR b IN DELETE FROM cc_storage_direct_upload
      WHERE principal_id=p_owner AND cc_storage_path_matches(path,target)
      RETURNING object_key,hash,size,state
    LOOP
      IF b.state='reserved' THEN
        UPDATE cc_storage_account SET reserved_bytes=GREATEST(0,reserved_bytes-b.size) WHERE principal_id=p_owner;
        unreferenced_keys:=unreferenced_keys||jsonb_build_array(b.object_key);
      ELSIF b.state='committed' THEN
        DELETE FROM cc_storage_blob WHERE principal_id=p_owner AND hash=b.hash AND ref_count=0
          RETURNING object_key,size INTO removed_key,removed_size;
        IF FOUND THEN
          unreferenced_keys:=unreferenced_keys||jsonb_build_array(removed_key);
          UPDATE cc_storage_account SET used_bytes=GREATEST(0,used_bytes-removed_size),physical_bytes=GREATEST(0,physical_bytes-removed_size) WHERE principal_id=p_owner;
        END IF;
      END IF;
    END LOOP;

    DELETE FROM cc_storage_head
      WHERE principal_id = p_owner AND cc_storage_path_matches(path, target);

    FOR b IN
      DELETE FROM cc_storage_block
        WHERE principal_id = p_owner AND cc_storage_path_matches(path, target)
        RETURNING operation, size, state
    LOOP
      erased_blocks := erased_blocks + 1;
      IF b.state = 'committed' THEN
        UPDATE cc_storage_account
          SET used_bytes = GREATEST(0, used_bytes - b.size),
              physical_bytes = GREATEST(0, physical_bytes - b.size),
              logical_bytes = GREATEST(0, logical_bytes - b.size)
          WHERE principal_id = p_owner;
      ELSIF b.state IN ('reserved', 'deleting') THEN
        UPDATE cc_storage_account
          SET reserved_bytes = GREATEST(0, reserved_bytes - b.size)
          WHERE principal_id = p_owner;
      END IF;
      unreferenced_keys := unreferenced_keys || jsonb_build_array('accounts/' || p_owner::text || '/blocks/' || b.operation::text);
    END LOOP;
  END LOOP;

  UPDATE cc_storage_account SET generation = generation + 1 WHERE principal_id = p_owner;
  UPDATE cc_storage_delete_plan SET committed_at = now(), job_id = p_job_id WHERE id = p_plan_id;
  INSERT INTO cc_storage_job(id,principal_id,kind,state,checkpoint)
  VALUES(p_job_id,p_owner,'bulk_delete','queued',jsonb_build_object('deleteKeys',unreferenced_keys,'pendingDevices',pending_devs));

  RETURN jsonb_build_object(
    'state', CASE WHEN jsonb_array_length(pending_devs) = 0 THEN 'completed' ELSE 'pending_devices' END,
    'erasedManifests', erased_manifests,
    'erasedBlocks', erased_blocks,
    'deleteKeys', unreferenced_keys,
    'pendingDevices', pending_devs
  );
END $$;

-- P0-05 & P1-05: Branch-aware retention purge filtering ALL active branches
-- (and child chat/ branches for agents/<room>) BEFORE applying LIMIT.
CREATE OR REPLACE FUNCTION cc_storage_purge_expired_deleted(
  p_owner uuid,
  p_retention_hours integer,
  p_limit integer DEFAULT 100
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  cand RECORD;
  targets jsonb;
  plan_id uuid;
  job_id uuid;
  res jsonb;
  purged integer := 0;
  ret_hours integer := GREATEST(1, LEAST(720, COALESCE(p_retention_hours, 24)));
  jobs jsonb := '[]'::jsonb;
  deleted_hash text := '8ee4f0df3ee75f6bc9365eb02a064c1231dda04b8dc89d62d00bcc1d7d6f1b18';
BEGIN
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  IF NOT FOUND OR NOT a.lru_enabled THEN
    RETURN jsonb_build_object('purged', 0, 'reason', CASE WHEN NOT FOUND THEN 'NO_ACCOUNT' ELSE 'AUTO_CLEANUP_DISABLED' END, 'jobs', '[]'::jsonb);
  END IF;
  FOR cand IN
    WITH active_heads AS (
      SELECT fb.principal_id, fb.path, fb.branch_id, b.tombstone, b.hash,
             COALESCE(b.deleted_at, b.committed_at) AS del_at
      FROM cc_storage_file_branch fb
      JOIN cc_storage_block b
        ON b.principal_id = fb.principal_id AND b.path = fb.path AND b.revision = fb.head_revision AND b.state = 'committed'
      WHERE fb.principal_id = p_owner AND fb.state = 'active'
      UNION ALL
      SELECT h.principal_id, h.path, COALESCE(b.branch_id, 'main') AS branch_id, b.tombstone, b.hash,
             COALESCE(b.deleted_at, b.committed_at) AS del_at
      FROM cc_storage_head h
      JOIN cc_storage_block b
        ON b.principal_id = h.principal_id AND b.path = h.path AND b.revision = h.revision AND b.state = 'committed'
      WHERE h.principal_id = p_owner
        AND NOT EXISTS (
          SELECT 1 FROM cc_storage_file_branch fb
          WHERE fb.principal_id = h.principal_id AND fb.path = h.path AND fb.state = 'active'
        )
    )
    SELECT path, MAX(del_at) AS latest_del_at
    FROM active_heads ah
    WHERE (ah.path ~ '^agents/[^/]+$' OR ah.path ~ '^chat/[^/]+/(messages|files)/[^/]+$' OR ah.path ~ '^files/.+$')
    GROUP BY path
    HAVING bool_and(ah.tombstone OR ah.hash = deleted_hash)
       AND MAX(ah.del_at) <= now() - make_interval(hours => ret_hours)
       AND (NOT starts_with(ah.path, 'agents/') OR NOT EXISTS (
         SELECT 1 FROM cc_storage_file_branch cb
         JOIN cc_storage_block cbl
           ON cbl.principal_id = cb.principal_id AND cbl.path = cb.path AND cbl.revision = cb.head_revision AND cbl.state = 'committed'
         WHERE cb.principal_id = p_owner
           AND cb.state = 'active'
           AND starts_with(cb.path, 'chat/' || split_part(ah.path, '/', 2) || '/')
           AND NOT (cbl.tombstone OR cbl.hash = deleted_hash)
       ))
    ORDER BY MAX(del_at) ASC, path ASC
    LIMIT GREATEST(1, LEAST(200, p_limit))
  LOOP
    IF EXISTS (
      SELECT 1 FROM cc_storage_tombstone t
      WHERE t.principal_id = p_owner AND cc_storage_path_matches(cand.path, t.path)
    ) THEN CONTINUE; END IF;
    targets := jsonb_build_array(cand.path, cand.path || '/.parts/');
    IF starts_with(cand.path, 'agents/') THEN
      targets := targets || jsonb_build_array('chat/' || split_part(cand.path, '/', 2) || '/');
    END IF;
    plan_id := gen_random_uuid();
    job_id := gen_random_uuid();
    INSERT INTO cc_storage_delete_plan(id, principal_id, generation, paths, preview, expires_at)
      VALUES (plan_id, p_owner, (SELECT generation FROM cc_storage_account WHERE principal_id = p_owner), targets, '{}'::jsonb, now() + interval '1 minute');
    res := cc_storage_delete_commit(p_owner, plan_id, job_id, NULL, targets);
    IF res->>'state' IN ('completed', 'pending_devices') THEN
      purged := purged + 1;
      jobs := jobs || jsonb_build_array(job_id);
    ELSE
      DELETE FROM cc_storage_delete_plan WHERE id = plan_id;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('purged', purged, 'retentionHours', ret_hours, 'jobs', jobs);
END $$;

-- Override PR #51 cc_storage_purge_due so scheduled purges never delete a path
-- with any live active secondary branch (P0-05) and filter before LIMIT (P1-05).
CREATE OR REPLACE FUNCTION cc_storage_purge_due(p_limit integer)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  candidate RECORD;
  account_row cc_storage_account%ROWTYPE;
  targets jsonb;
  plan_id uuid;
  job_id uuid;
  result jsonb;
  count_purged integer := 0;
  retention_hours integer;
  deleted_hash text := '8ee4f0df3ee75f6bc9365eb02a064c1231dda04b8dc89d62d00bcc1d7d6f1b18';
BEGIN
  SELECT COALESCE((settings->>'storageDeletedRetentionHours')::integer, 24)
    INTO retention_hours FROM cc_runtime_policy WHERE singleton;
  retention_hours := GREATEST(1, LEAST(720, COALESCE(retention_hours, 24)));
  FOR candidate IN
    WITH active_heads AS (
      SELECT fb.principal_id, fb.path, b.tombstone, b.hash,
             COALESCE(b.deleted_at, b.committed_at) AS del_at
      FROM cc_storage_file_branch fb
      JOIN cc_storage_block b
        ON b.principal_id = fb.principal_id AND b.path = fb.path AND b.revision = fb.head_revision AND b.state = 'committed'
      JOIN cc_storage_account a ON a.principal_id = fb.principal_id AND a.lru_enabled
      WHERE fb.state = 'active'
      UNION ALL
      SELECT h.principal_id, h.path, b.tombstone, b.hash,
             COALESCE(b.deleted_at, b.committed_at) AS del_at
      FROM cc_storage_head h
      JOIN cc_storage_block b
        ON b.principal_id = h.principal_id AND b.path = h.path AND b.revision = h.revision AND b.state = 'committed'
      JOIN cc_storage_account a ON a.principal_id = h.principal_id AND a.lru_enabled
      WHERE NOT EXISTS (
        SELECT 1 FROM cc_storage_file_branch fb
        WHERE fb.principal_id = h.principal_id AND fb.path = h.path AND fb.state = 'active'
      )
    )
    SELECT principal_id, path, MAX(del_at) AS latest_del_at
    FROM active_heads ah
    WHERE (ah.path ~ '^agents/[^/]+$' OR ah.path ~ '^chat/[^/]+/(messages|files)/[^/]+$' OR ah.path ~ '^files/.+$')
    GROUP BY principal_id, path
    HAVING bool_and(ah.tombstone OR ah.hash = deleted_hash)
       AND MAX(ah.del_at) <= now() - make_interval(hours => retention_hours)
       AND (NOT starts_with(ah.path, 'agents/') OR NOT EXISTS (
         SELECT 1 FROM cc_storage_file_branch cb
         JOIN cc_storage_block cbl
           ON cbl.principal_id = cb.principal_id AND cbl.path = cb.path AND cbl.revision = cb.head_revision AND cbl.state = 'committed'
         WHERE cb.principal_id = ah.principal_id
           AND cb.state = 'active'
           AND starts_with(cb.path, 'chat/' || split_part(ah.path, '/', 2) || '/')
           AND NOT (cbl.tombstone OR cbl.hash = deleted_hash)
       ))
    ORDER BY MAX(del_at) ASC, principal_id, path
    LIMIT GREATEST(1, LEAST(200, p_limit))
  LOOP
    SELECT * INTO account_row FROM cc_storage_account WHERE principal_id = candidate.principal_id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND OR NOT account_row.lru_enabled THEN CONTINUE; END IF;
    IF EXISTS (
      SELECT 1 FROM cc_storage_tombstone t
      WHERE t.principal_id = candidate.principal_id AND cc_storage_path_matches(candidate.path, t.path)
    ) THEN CONTINUE; END IF;
    -- Re-verify under account lock that no active branch revived this path.
    IF EXISTS (
      SELECT 1 FROM cc_storage_file_branch fb
      JOIN cc_storage_block b
        ON b.principal_id = fb.principal_id AND b.path = fb.path AND b.revision = fb.head_revision AND b.state = 'committed'
      WHERE fb.principal_id = candidate.principal_id AND fb.path = candidate.path AND fb.state = 'active'
        AND NOT (b.tombstone OR b.hash = deleted_hash)
    ) THEN CONTINUE; END IF;
    IF starts_with(candidate.path, 'agents/') AND EXISTS (
      SELECT 1 FROM cc_storage_file_branch cb
      JOIN cc_storage_block cbl
        ON cbl.principal_id = cb.principal_id AND cbl.path = cb.path AND cbl.revision = cb.head_revision AND cbl.state = 'committed'
      WHERE cb.principal_id = candidate.principal_id AND cb.state = 'active'
        AND starts_with(cb.path, 'chat/' || split_part(candidate.path, '/', 2) || '/')
        AND NOT (cbl.tombstone OR cbl.hash = deleted_hash)
    ) THEN CONTINUE; END IF;
    targets := jsonb_build_array(candidate.path, candidate.path || '/.parts/');
    IF starts_with(candidate.path, 'agents/') THEN
      targets := targets || jsonb_build_array('chat/' || split_part(candidate.path, '/', 2) || '/');
    END IF;
    plan_id := gen_random_uuid();
    job_id := gen_random_uuid();
    INSERT INTO cc_storage_delete_plan(id, principal_id, generation, paths, preview, expires_at)
      VALUES (plan_id, candidate.principal_id, account_row.generation, targets, '{}'::jsonb, now() + interval '1 minute');
    result := cc_storage_delete_commit(candidate.principal_id, plan_id, job_id, NULL, targets);
    IF result->>'state' IN ('completed', 'pending_devices') THEN
      count_purged := count_purged + 1;
    ELSE
      DELETE FROM cc_storage_delete_plan WHERE id = plan_id;
    END IF;
  END LOOP;
  RETURN count_purged;
END $$;

-- P0-07: Keep cc_storage_file_branch populated when restoring portable archives.
CREATE OR REPLACE FUNCTION cc_storage_restore_archive(p_owner uuid,p_id uuid,p_digest text,p_archive jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE a cc_storage_account%ROWTYPE; plan cc_storage_restore_plan%ROWTYPE;
 r jsonb; physical bigint := 0; logical bigint := 0; current_size bigint := 0;
 outcome jsonb; q bigint;
BEGIN
 INSERT INTO cc_storage_account(principal_id) VALUES(p_owner) ON CONFLICT DO NOTHING;
 SELECT * INTO a FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 SELECT * INTO plan FROM cc_storage_restore_plan WHERE id=p_id AND principal_id=p_owner FOR UPDATE;
 IF NOT FOUND OR plan.digest<>p_digest THEN RETURN jsonb_build_object('state','STALE_RESTORE_PLAN'); END IF;
 IF plan.result IS NOT NULL THEN RETURN plan.result; END IF;
 IF plan.expires_at<=now() OR plan.generation<>a.generation THEN RETURN jsonb_build_object('state','STALE_RESTORE_PLAN'); END IF;
 FOR r IN SELECT * FROM jsonb_array_elements((p_archive->'blocks')||(p_archive->'manifests')) LOOP
   IF EXISTS(SELECT 1 FROM cc_storage_block WHERE principal_id=p_owner AND path=r->>'path')
      OR EXISTS(SELECT 1 FROM cc_storage_manifest WHERE principal_id=p_owner AND path=r->>'path')
      OR EXISTS(SELECT 1 FROM cc_storage_tombstone t WHERE t.principal_id=p_owner AND t.state='pending_devices' AND cc_storage_path_matches(r->>'path',t.path))
   THEN RETURN jsonb_build_object('state','REVISION_CONFLICT'); END IF;
 END LOOP;
 SELECT COALESCE(sum((x->>'size')::bigint),0) INTO physical FROM jsonb_array_elements(p_archive->'blocks') x;
 FOR r IN SELECT * FROM jsonb_array_elements(p_archive->'blobs') LOOP
   IF EXISTS(SELECT 1 FROM cc_storage_blob WHERE principal_id=p_owner AND hash=r->>'hash') THEN
     RETURN jsonb_build_object('state','REVISION_CONFLICT');
   END IF;
   physical:=physical+(r->>'size')::bigint;
 END LOOP;
 q:=cc_storage_quota(p_owner);
 IF q IS NULL OR q<=0 OR a.used_bytes+a.reserved_bytes+physical>q THEN RETURN jsonb_build_object('state','QUOTA_EXCEEDED'); END IF;
 FOR r IN SELECT * FROM jsonb_array_elements(p_archive->'blocks') LOOP
   INSERT INTO cc_storage_block(principal_id,operation,path,revision,parent,hash,size,state,committed_at,record_order)
   VALUES(p_owner,(r->>'operation')::uuid,r->>'path',r->>'revision',r->>'parent',r->>'hash',(r->>'size')::integer,'committed',(r->>'committedAt')::timestamptz,(r->>'recordOrder')::bigint);
   logical:=logical+(r->>'size')::bigint;
   IF (r->>'head')::boolean THEN
     INSERT INTO cc_storage_head(principal_id,path,revision) VALUES(p_owner,r->>'path',r->>'revision');
     INSERT INTO cc_storage_file_branch(principal_id,path,branch_id,head_revision,base_revision,state,committed_at,updated_at)
       VALUES(p_owner,r->>'path','main',r->>'revision',r->>'parent','active',COALESCE((r->>'committedAt')::timestamptz,now()),now())
       ON CONFLICT (principal_id,path,branch_id) DO UPDATE
         SET head_revision=EXCLUDED.head_revision,state='active',committed_at=EXCLUDED.committed_at,updated_at=now();
     current_size:=current_size+(r->>'size')::bigint;
   END IF;
 END LOOP;
 FOR r IN SELECT * FROM jsonb_array_elements(p_archive->'blobs') LOOP
   INSERT INTO cc_storage_blob(principal_id,hash,object_key,size,ref_count)
   VALUES(p_owner,r->>'hash',r->>'objectKey',(r->>'size')::bigint,0);
 END LOOP;
 FOR r IN SELECT * FROM jsonb_array_elements(p_archive->'manifests') LOOP
   INSERT INTO cc_storage_manifest(principal_id,manifest_id,path,domain,parent,branch,operation,display_name,entries,dependencies,logical_bytes,pinned,committed_at)
   VALUES(p_owner,r->>'manifestId',r->>'path',r->>'domain',r->>'parent',r->>'branch',(r->>'operation')::uuid,r->>'displayName',r->'entries',r->'dependencies',(r->>'logicalBytes')::bigint,(r->>'pinned')::boolean,(r->>'committedAt')::timestamptz);
   UPDATE cc_storage_blob SET ref_count=ref_count+1,pinned=pinned OR (r->>'pinned')::boolean
   WHERE principal_id=p_owner AND hash IN (SELECT e->>'hash' FROM jsonb_array_elements(r->'entries') e);
   logical:=logical+(r->>'logicalBytes')::bigint;
   IF (r->>'head')::boolean THEN
     INSERT INTO cc_storage_manifest_head(principal_id,path,domain,manifest_id) VALUES(p_owner,r->>'path',r->>'domain',r->>'manifestId');
     current_size:=current_size+(r->>'logicalBytes')::bigint;
   END IF;
 END LOOP;
 UPDATE cc_storage_account SET used_bytes=used_bytes+physical,physical_bytes=physical_bytes+physical,
 logical_bytes=logical_bytes+logical,current_bytes=current_bytes+current_size,history_bytes=history_bytes+logical-current_size,generation=generation+1
 WHERE principal_id=p_owner;
 outcome:=jsonb_build_object('state','committed','committed',true,'restoredManifests',jsonb_array_length(p_archive->'manifests'),'restoredBlocks',jsonb_array_length(p_archive->'blocks'));
 UPDATE cc_storage_restore_plan SET result=outcome WHERE id=p_id;
 RETURN outcome;
END $$;

COMMIT;
