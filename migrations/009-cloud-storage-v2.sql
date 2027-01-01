-- Additive ClusterCode DB02 migration (v2 cloud storage foundation).
-- Preserves all 008 tables and functions; adds manifests, refcounted blobs,
-- safe LRU reclamation, durable delete plans/tombstones with resurrection
-- fencing, direct upload authorizations, durable jobs, and storage provider
-- reset rules (password.verify stays strictly excluded from reset).
BEGIN;

ALTER TABLE cc_storage_account
  ADD COLUMN IF NOT EXISTS logical_bytes bigint NOT NULL DEFAULT 0 CHECK (logical_bytes >= 0),
  ADD COLUMN IF NOT EXISTS current_bytes bigint NOT NULL DEFAULT 0 CHECK (current_bytes >= 0),
  ADD COLUMN IF NOT EXISTS history_bytes bigint NOT NULL DEFAULT 0 CHECK (history_bytes >= 0),
  ADD COLUMN IF NOT EXISTS physical_bytes bigint NOT NULL DEFAULT 0 CHECK (physical_bytes >= 0),
  ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0);

UPDATE cc_storage_account
SET logical_bytes = GREATEST(logical_bytes, used_bytes),
    current_bytes = GREATEST(current_bytes, used_bytes),
    physical_bytes = GREATEST(physical_bytes, used_bytes)
WHERE logical_bytes = 0 AND used_bytes > 0;

CREATE TABLE IF NOT EXISTS cc_storage_blob (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  hash text NOT NULL CHECK (hash ~ '^[a-f0-9]{64}$'),
  object_key text NOT NULL,
  size bigint NOT NULL CHECK (size >= 0),
  ref_count integer NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
  pinned boolean NOT NULL DEFAULT false,
  replica_confirmed boolean NOT NULL DEFAULT false,
  last_accessed_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'committed' CHECK (state IN ('reserved', 'committed', 'reclaimed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, hash)
);

CREATE TABLE IF NOT EXISTS cc_storage_manifest (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  manifest_id text NOT NULL CHECK (manifest_id ~ '^[a-f0-9]{64}$'),
  path text NOT NULL,
  domain text NOT NULL CHECK (domain IN ('chat', 'agent', 'file', 'draft')),
  parent text,
  branch text NOT NULL DEFAULT 'main',
  operation uuid NOT NULL,
  display_name text,
  entries jsonb NOT NULL,
  dependencies jsonb NOT NULL DEFAULT '[]'::jsonb,
  logical_bytes bigint NOT NULL DEFAULT 0 CHECK (logical_bytes >= 0),
  pinned boolean NOT NULL DEFAULT false,
  replica_confirmed boolean NOT NULL DEFAULT false,
  last_accessed_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'committed' CHECK (state IN ('committed', 'reclaimed')),
  committed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, manifest_id),
  UNIQUE (principal_id, operation)
);

CREATE INDEX IF NOT EXISTS cc_storage_manifest_path_idx
  ON cc_storage_manifest(principal_id, path, committed_at DESC);

CREATE TABLE IF NOT EXISTS cc_storage_manifest_head (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  path text NOT NULL,
  display_path text,
  domain text NOT NULL CHECK (domain IN ('chat', 'agent', 'file', 'draft')),
  manifest_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, path),
  FOREIGN KEY (principal_id, manifest_id) REFERENCES cc_storage_manifest(principal_id, manifest_id)
);

CREATE TABLE IF NOT EXISTS cc_storage_device (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  device_id text NOT NULL CHECK (length(device_id) BETWEEN 1 AND 128),
  generation bigint NOT NULL DEFAULT 0,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, device_id)
);

CREATE TABLE IF NOT EXISTS cc_storage_delete_plan (
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  generation bigint NOT NULL,
  paths jsonb NOT NULL,
  preview jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  committed_at timestamptz,
  job_id uuid
);

CREATE TABLE IF NOT EXISTS cc_storage_tombstone (
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  path text NOT NULL,
  fence_generation bigint NOT NULL,
  job_id uuid,
  erased_at timestamptz NOT NULL DEFAULT now(),
  pending_devices jsonb NOT NULL DEFAULT '[]'::jsonb,
  confirmed_devices jsonb NOT NULL DEFAULT '[]'::jsonb,
  state text NOT NULL DEFAULT 'pending_devices' CHECK (state IN ('pending_devices', 'completed')),
  PRIMARY KEY (principal_id, path)
);

CREATE TABLE IF NOT EXISTS cc_storage_direct_upload (
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL REFERENCES cc_storage_account(principal_id),
  path text NOT NULL,
  hash text NOT NULL CHECK (hash ~ '^[a-f0-9]{64}$'),
  size bigint NOT NULL CHECK (size > 0),
  object_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('reserved', 'committed', 'aborted')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cc_storage_direct_expiring_idx
  ON cc_storage_direct_upload(expires_at) WHERE state = 'reserved';

CREATE TABLE IF NOT EXISTS cc_storage_job (
  id uuid PRIMARY KEY,
  principal_id uuid REFERENCES cc_storage_account(principal_id),
  kind text NOT NULL CHECK (kind IN ('bulk_delete', 'bulk_recover', 'lru_reclaim', 'staging_sweep', 'orphan_reconcile')),
  state text NOT NULL CHECK (state IN ('queued', 'running', 'paused', 'pending_devices', 'completed', 'failed', 'cancelled')),
  revision integer NOT NULL DEFAULT 0,
  lease_id uuid,
  lease_until timestamptz,
  checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cc_storage_job_claim_idx
  ON cc_storage_job(state, lease_until, created_at)
  WHERE state IN ('queued', 'paused', 'running');

CREATE UNIQUE INDEX IF NOT EXISTS cc_storage_orphan_active_idx
 ON cc_storage_job(kind) WHERE principal_id IS NULL AND kind='orphan_reconcile' AND state IN ('queued','running','paused');

-- One literal selector for every storage operation. A trailing slash is
-- explicitly a directory; %, _ and other characters remain literal.
CREATE OR REPLACE FUNCTION cc_storage_path_matches(p_path text, p_target text)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT p_path = p_target OR (right(p_target,1) = '/' AND starts_with(p_path,p_target))
$$;

ALTER TABLE cc_storage_block ADD COLUMN IF NOT EXISTS record_order bigint CHECK(record_order>=0);
CREATE INDEX IF NOT EXISTS cc_storage_block_record_order_idx ON cc_storage_block(principal_id,record_order DESC,path) WHERE record_order IS NOT NULL;
DROP FUNCTION IF EXISTS cc_storage_reserve(uuid,uuid,text,text,text,text,integer);

-- Update block reserve/commit to respect erasure tombstones and update v2 accounting.
CREATE OR REPLACE FUNCTION cc_storage_reserve(
  p_owner uuid,
  p_op uuid,
  p_path text,
  p_rev text,
  p_parent text,
  p_hash text,
  p_size integer,
  p_order bigint DEFAULT NULL
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  b cc_storage_block%ROWTYPE;
  h text;
  q bigint;
BEGIN
  q := cc_storage_quota(p_owner);
  IF q IS NULL OR q <= 0 THEN RETURN 'QUOTA_UNAVAILABLE'; END IF;
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM cc_storage_tombstone t
    WHERE t.principal_id = p_owner
      AND cc_storage_path_matches(p_path,t.path)
      AND p_parent IS NULL
  ) THEN
    RETURN 'PATH_ERASED';
  END IF;
  SELECT * INTO b FROM cc_storage_block WHERE principal_id = p_owner AND operation = p_op;
  IF FOUND THEN
    IF b.revision <> p_rev OR b.path <> p_path OR b.hash <> p_hash OR b.size <> p_size OR b.parent IS DISTINCT FROM p_parent OR b.record_order IS DISTINCT FROM p_order THEN
      RETURN 'OPERATION_CONFLICT';
    END IF;
    IF b.state = 'committed' THEN RETURN 'committed'; END IF;
    RETURN CASE WHEN b.state = 'reserved' AND b.expires_at > now() THEN 'OPERATION_PENDING' ELSE 'OPERATION_EXPIRED' END;
  END IF;
  SELECT revision INTO h FROM cc_storage_head WHERE principal_id = p_owner AND path = p_path;
  IF h IS DISTINCT FROM p_parent THEN RETURN 'REVISION_CONFLICT'; END IF;
  IF a.used_bytes + a.reserved_bytes + p_size > q THEN RETURN 'QUOTA_EXCEEDED'; END IF;
  INSERT INTO cc_storage_block(principal_id, operation, path, revision, parent, hash, size, state, record_order)
  VALUES (p_owner, p_op, p_path, p_rev, p_parent, p_hash, p_size, 'reserved', p_order);
  UPDATE cc_storage_account SET reserved_bytes = reserved_bytes + p_size WHERE principal_id = p_owner;
  RETURN 'reserved';
END $$;

CREATE OR REPLACE FUNCTION cc_storage_commit(p_owner uuid, p_op uuid)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  b cc_storage_block%ROWTYPE;
  h text;
  old_size bigint := 0;
  q bigint;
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
  UPDATE cc_storage_block SET state = 'committed', committed_at = now()
    WHERE principal_id = p_owner AND operation = p_op;
  INSERT INTO cc_storage_head(principal_id, path, revision)
    VALUES (p_owner, b.path, b.revision)
    ON CONFLICT (principal_id, path) DO UPDATE SET revision = EXCLUDED.revision;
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

CREATE OR REPLACE FUNCTION cc_storage_manifest_publish(
  p_owner uuid,
  p_op uuid,
  p_manifest_id text,
  p_path text,
  p_domain text,
  p_parent text,
  p_branch text,
  p_display_name text,
  p_display_path text,
  p_entries jsonb,
  p_dependencies jsonb,
  p_logical_bytes bigint,
  p_pinned boolean
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  existing cc_storage_manifest%ROWTYPE;
  head_id text;
  entry jsonb;
  blob_hash text;
  blob_size bigint;
  q bigint;
  old_logical bigint := 0;
BEGIN
  q := cc_storage_quota(p_owner);
  IF q IS NULL OR q <= 0 THEN
    RETURN jsonb_build_object('state', 'QUOTA_UNAVAILABLE');
  END IF;
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM cc_storage_tombstone t
    WHERE t.principal_id = p_owner
      AND cc_storage_path_matches(p_path,t.path)
      AND p_parent IS NULL
  ) THEN
    RETURN jsonb_build_object('state', 'PATH_ERASED');
  END IF;

  IF a.used_bytes + a.reserved_bytes > q THEN
    RETURN jsonb_build_object('state', 'QUOTA_EXCEEDED');
  END IF;

  SELECT * INTO existing FROM cc_storage_manifest WHERE principal_id = p_owner AND operation = p_op;
  IF FOUND THEN
    IF existing.manifest_id <> p_manifest_id OR existing.path <> p_path THEN
      RETURN jsonb_build_object('state', 'OPERATION_CONFLICT');
    END IF;
    RETURN jsonb_build_object('state', 'committed', 'manifestId', existing.manifest_id, 'generation', a.generation);
  END IF;

  SELECT manifest_id INTO head_id FROM cc_storage_manifest_head WHERE principal_id = p_owner AND path = p_path;
  IF head_id IS DISTINCT FROM p_parent THEN
    RETURN jsonb_build_object('state', 'REVISION_CONFLICT');
  END IF;

  -- Verify all referenced entries exist as committed blobs or blocks.
  FOR entry IN SELECT * FROM jsonb_array_elements(p_entries) LOOP
    blob_hash := entry->>'hash';
    blob_size := COALESCE((entry->>'size')::bigint, 0);
    IF NOT EXISTS (
      SELECT 1 FROM cc_storage_blob WHERE principal_id = p_owner AND hash = blob_hash AND size=blob_size AND state = 'committed'
    ) AND NOT EXISTS (
      SELECT 1 FROM cc_storage_block WHERE principal_id = p_owner AND hash = blob_hash AND size=blob_size AND state = 'committed'
    ) THEN
      RETURN jsonb_build_object('state', 'MISSING_BLOCK', 'hash', blob_hash);
    END IF;
  END LOOP;

  IF head_id IS NOT NULL THEN
    SELECT logical_bytes INTO old_logical FROM cc_storage_manifest WHERE principal_id = p_owner AND manifest_id = head_id;
  END IF;

  INSERT INTO cc_storage_manifest(
    principal_id, manifest_id, path, domain, parent, branch, operation,
    display_name, entries, dependencies, logical_bytes, pinned, state
  ) VALUES (
    p_owner, p_manifest_id, p_path, p_domain, p_parent, COALESCE(p_branch, 'main'), p_op,
    p_display_name, p_entries, COALESCE(p_dependencies, '[]'::jsonb), p_logical_bytes, COALESCE(p_pinned, false), 'committed'
  );

  -- Increment ref counts on unique referenced blobs inside this manifest.
  FOR blob_hash IN SELECT DISTINCT e->>'hash' FROM jsonb_array_elements(p_entries) e LOOP
    UPDATE cc_storage_blob
      SET ref_count = ref_count + 1,
          last_accessed_at = now(),
          pinned = pinned OR COALESCE(p_pinned, false)
      WHERE principal_id = p_owner AND hash = blob_hash AND state = 'committed';
  END LOOP;

  INSERT INTO cc_storage_manifest_head(principal_id, path, display_path, domain, manifest_id, updated_at)
    VALUES (p_owner, p_path, p_display_path, p_domain, p_manifest_id, now())
    ON CONFLICT (principal_id, path) DO UPDATE
      SET manifest_id = EXCLUDED.manifest_id,
          display_path = EXCLUDED.display_path,
          updated_at = now();

  UPDATE cc_storage_account
    SET logical_bytes = logical_bytes + p_logical_bytes,
        current_bytes = current_bytes + p_logical_bytes - COALESCE(old_logical, 0),
        history_bytes = history_bytes + COALESCE(old_logical, 0),
        generation = generation + 1
    WHERE principal_id = p_owner
    RETURNING generation INTO a.generation;

  RETURN jsonb_build_object('state', 'committed', 'manifestId', p_manifest_id, 'generation', a.generation);
END $$;

CREATE OR REPLACE FUNCTION cc_storage_lru_touch(p_owner uuid, p_paths text[])
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE updated integer := 0;
BEGIN
  UPDATE cc_storage_manifest
    SET last_accessed_at = now()
    WHERE principal_id = p_owner AND path = ANY(p_paths) AND state = 'committed';
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated;
END $$;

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
      'kind', 'manifest',
      'manifestId', cand.manifest_id,
      'path', cand.path,
      'logicalBytes', cand.logical_bytes,
      'lastAccessedAt', cand.last_accessed_at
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

  -- Also safely reclaim non-head historical blocks when needed bytes remain
  -- (or during an open-ended plan/reclaim where p_needed_bytes = 0).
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
          SELECT 1 FROM cc_storage_manifest m
          WHERE m.principal_id=b.principal_id AND m.state='committed'
            AND m.entries @> jsonb_build_array(jsonb_build_object('hash',b.hash))
        )
      ORDER BY b.committed_at ASC
      LIMIT 200
    LOOP
      EXIT WHEN p_needed_bytes > 0 AND reclaimed >= p_needed_bytes;
      candidates := candidates || jsonb_build_array(jsonb_build_object(
        'kind', 'block',
        'revision', bcand.revision,
        'path', bcand.path,
        'logicalBytes', bcand.size,
        'lastAccessedAt', bcand.committed_at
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
    'dryRun', p_dry_run,
    'reclaimedBytes', reclaimed,
    'candidates', candidates,
    'deleteKeys', unreferenced_keys
  );
END $$;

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
    WHERE principal_id = p_owner
;

  -- 1. Write durable tombstones FIRST to fence resurrection from stale/offline writes.
  FOR target IN SELECT jsonb_array_elements_text(plan.paths) LOOP
    INSERT INTO cc_storage_tombstone(
      principal_id, path, fence_generation, job_id, erased_at,
      pending_devices, confirmed_devices, state
    ) VALUES (
      p_owner, target, a.generation + 1, p_job_id, now(),
      pending_devs,
      '[]'::jsonb,
      CASE WHEN jsonb_array_length(pending_devs) = 0 THEN 'completed' ELSE 'pending_devices' END
    )
    ON CONFLICT (principal_id, path) DO UPDATE
      SET fence_generation = EXCLUDED.fence_generation,
          job_id = EXCLUDED.job_id,
          erased_at = now(),
          pending_devices = EXCLUDED.pending_devices,
          confirmed_devices = EXCLUDED.confirmed_devices,
          state = EXCLUDED.state;

    -- 2. Remove manifest heads and manifests matching target (prefix if trailing slash).
    DELETE FROM cc_storage_manifest_head
      WHERE principal_id = p_owner
        AND cc_storage_path_matches(path,target);

    FOR m IN
      DELETE FROM cc_storage_manifest
        WHERE principal_id = p_owner
          AND cc_storage_path_matches(path,target)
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

    -- Revoke all direct reservations in the selected paths. A late PUT
    -- cannot finalize across the tombstone and is collected by orphan sweep.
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

    -- 3. Remove block heads and immutable block history matching target.
    DELETE FROM cc_storage_head
      WHERE principal_id = p_owner
        AND cc_storage_path_matches(path,target);

    FOR b IN
      DELETE FROM cc_storage_block
        WHERE principal_id = p_owner
          AND cc_storage_path_matches(path,target)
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

-- Current canonical tombstone descriptors only. A newer restored head cancels
-- eligibility automatically. The account lock serializes opt-out/restore/purge.
CREATE INDEX IF NOT EXISTS cc_storage_deleted_descriptor_due
  ON cc_storage_block(committed_at,principal_id,path)
  WHERE state='committed' AND hash='8ee4f0df3ee75f6bc9365eb02a064c1231dda04b8dc89d62d00bcc1d7d6f1b18';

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
BEGIN
  SELECT COALESCE((settings->>'storageDeletedRetentionHours')::integer,24)
    INTO retention_hours FROM cc_runtime_policy WHERE singleton;
  retention_hours := GREATEST(1,LEAST(720,COALESCE(retention_hours,24)));
  FOR candidate IN
    SELECT b.principal_id,b.path,b.revision
    FROM cc_storage_block b
    JOIN cc_storage_head h ON h.principal_id=b.principal_id AND h.path=b.path AND h.revision=b.revision
    JOIN cc_storage_account a ON a.principal_id=b.principal_id
    WHERE b.state='committed' AND b.hash='8ee4f0df3ee75f6bc9365eb02a064c1231dda04b8dc89d62d00bcc1d7d6f1b18'
      AND b.committed_at<=now()-make_interval(hours=>retention_hours)
      AND a.lru_enabled
      AND (b.path ~ '^agents/[^/]+$' OR b.path ~ '^chat/[^/]+/(messages|files)/[^/]+$')
    ORDER BY b.committed_at,b.principal_id,b.path
    LIMIT GREATEST(1,LEAST(200,p_limit))
  LOOP
    SELECT * INTO account_row FROM cc_storage_account WHERE principal_id=candidate.principal_id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND OR NOT account_row.lru_enabled THEN CONTINUE; END IF;
    IF NOT EXISTS(SELECT 1 FROM cc_storage_head WHERE principal_id=candidate.principal_id AND path=candidate.path AND revision=candidate.revision) THEN CONTINUE; END IF;
    -- Match exact paths, never a sibling or a user-supplied wildcard.
    targets := jsonb_build_array(candidate.path,candidate.path||'/.parts/');
    IF starts_with(candidate.path,'agents/') THEN
      targets := targets||jsonb_build_array('chat/'||split_part(candidate.path,'/',2)||'/');
    END IF;
    plan_id := gen_random_uuid(); job_id := gen_random_uuid();
    INSERT INTO cc_storage_delete_plan(id,principal_id,generation,paths,preview,expires_at)
      VALUES(plan_id,candidate.principal_id,account_row.generation,targets,'{}'::jsonb,now()+interval '1 minute');
    result := cc_storage_delete_commit(candidate.principal_id,plan_id,job_id,NULL,targets);
    IF result->>'state' IN ('completed','pending_devices') THEN count_purged := count_purged+1;
    ELSE DELETE FROM cc_storage_delete_plan WHERE id=plan_id; END IF;
  END LOOP;
  RETURN count_purged;
END $$;

CREATE OR REPLACE FUNCTION cc_storage_delete_ack(
  p_owner uuid,
  p_device_id text,
  p_paths text[]
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  t RECORD;
  new_pending jsonb;
  new_confirmed jsonb;
  remaining jsonb := '[]'::jsonb;
BEGIN
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  INSERT INTO cc_storage_device(principal_id, device_id, last_seen_at)
    VALUES (p_owner, p_device_id, now())
    ON CONFLICT (principal_id, device_id) DO UPDATE SET last_seen_at = now();

  IF p_paths IS NOT NULL AND array_length(p_paths, 1) > 0 THEN
    FOR t IN
      SELECT * FROM cc_storage_tombstone
      WHERE principal_id = p_owner AND path = ANY(p_paths)
      FOR UPDATE
    LOOP
      SELECT COALESCE(jsonb_agg(v), '[]'::jsonb) INTO new_pending
        FROM jsonb_array_elements_text(t.pending_devices) v WHERE v <> p_device_id;
      IF t.confirmed_devices ? p_device_id THEN
        new_confirmed := t.confirmed_devices;
      ELSE
        new_confirmed := t.confirmed_devices || jsonb_build_array(p_device_id);
      END IF;
      UPDATE cc_storage_tombstone
        SET pending_devices = new_pending,
            confirmed_devices = new_confirmed,
            state = CASE WHEN jsonb_array_length(new_pending) = 0 THEN 'completed' ELSE 'pending_devices' END
        WHERE principal_id = p_owner AND path = t.path;
    END LOOP;
  END IF;

  UPDATE cc_storage_job j SET state='completed',updated_at=now()
    WHERE j.principal_id=p_owner AND j.kind='bulk_delete' AND j.state='pending_devices'
      AND NOT EXISTS(SELECT 1 FROM cc_storage_tombstone pending_tombstone WHERE pending_tombstone.job_id=j.id AND pending_tombstone.state='pending_devices');
  SELECT COALESCE(jsonb_agg(path), '[]'::jsonb) INTO remaining
    FROM cc_storage_tombstone
    WHERE principal_id = p_owner AND pending_devices ? p_device_id;

  RETURN jsonb_build_object('deviceId', p_device_id, 'pendingPaths', remaining);
END $$;

CREATE OR REPLACE FUNCTION cc_storage_direct_authorize(
  p_owner uuid,
  p_id uuid,
  p_path text,
  p_hash text,
  p_size bigint,
  p_object_key text,
  p_ttl_seconds integer
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  q bigint;
BEGIN
  q := cc_storage_quota(p_owner);
  IF q IS NULL OR q <= 0 THEN RETURN 'QUOTA_UNAVAILABLE'; END IF;
  INSERT INTO cc_storage_account(principal_id) VALUES (p_owner) ON CONFLICT DO NOTHING;
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  IF EXISTS (SELECT 1 FROM cc_storage_tombstone t WHERE t.principal_id=p_owner AND cc_storage_path_matches(p_path,t.path)) THEN
    RETURN 'PATH_ERASED';
  END IF;
  IF EXISTS (SELECT 1 FROM cc_storage_blob b WHERE b.principal_id=p_owner AND b.hash=p_hash AND b.state='committed') THEN
    RETURN 'DUPLICATE_BLOCK';
  END IF;
  IF a.used_bytes + a.reserved_bytes + p_size > q THEN RETURN 'QUOTA_EXCEEDED'; END IF;
  INSERT INTO cc_storage_direct_upload(id, principal_id, path, hash, size, object_key, state, expires_at)
  VALUES (p_id, p_owner, p_path, p_hash, p_size, p_object_key, 'reserved', now() + p_ttl_seconds * interval '1 second');
  UPDATE cc_storage_account SET reserved_bytes = reserved_bytes + p_size WHERE principal_id = p_owner;
  RETURN 'reserved';
END $$;

CREATE OR REPLACE FUNCTION cc_storage_direct_finalize(
  p_owner uuid,
  p_id uuid
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  a cc_storage_account%ROWTYPE;
  u cc_storage_direct_upload%ROWTYPE;
  q bigint;
BEGIN
  SELECT * INTO a FROM cc_storage_account WHERE principal_id = p_owner FOR UPDATE;
  SELECT * INTO u FROM cc_storage_direct_upload WHERE id = p_id AND principal_id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  IF u.state = 'committed' THEN RETURN 'committed'; END IF;
  IF u.state <> 'reserved' OR u.expires_at <= now() THEN RETURN 'OPERATION_EXPIRED'; END IF;
  IF EXISTS (SELECT 1 FROM cc_storage_tombstone t WHERE t.principal_id=p_owner AND cc_storage_path_matches(u.path,t.path)) THEN
    RETURN 'PATH_ERASED';
  END IF;
  IF EXISTS (SELECT 1 FROM cc_storage_blob b WHERE b.principal_id=p_owner AND b.hash=u.hash AND b.state='committed') THEN
    RETURN 'DUPLICATE_BLOCK';
  END IF;
  q := cc_storage_quota(p_owner);
  IF q IS NULL OR q <= 0 OR a.used_bytes + a.reserved_bytes > q THEN RETURN 'QUOTA_EXCEEDED'; END IF;
  INSERT INTO cc_storage_blob(principal_id, hash, object_key, size, ref_count, state)
    VALUES (p_owner, u.hash, u.object_key, u.size, 0, 'committed')
    ON CONFLICT (principal_id, hash) DO NOTHING;
  UPDATE cc_storage_direct_upload SET state = 'committed' WHERE id = p_id;
  UPDATE cc_storage_account
    SET reserved_bytes = GREATEST(0, reserved_bytes - u.size),
        used_bytes = used_bytes + u.size,
        physical_bytes = physical_bytes + u.size,
        generation = generation + 1
    WHERE principal_id = p_owner;
  RETURN 'committed';
END $$;

-- Single-use release under the same account lock order as finalize.
CREATE OR REPLACE FUNCTION cc_storage_direct_abort(p_owner uuid,p_id uuid)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE released bigint;
BEGIN
 PERFORM 1 FROM cc_storage_account WHERE principal_id=p_owner FOR UPDATE;
 UPDATE cc_storage_direct_upload SET state='aborted'
 WHERE principal_id=p_owner AND id=p_id AND state='reserved' RETURNING size INTO released;
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE cc_storage_account SET reserved_bytes=GREATEST(0,reserved_bytes-released) WHERE principal_id=p_owner;
 RETURN true;
END $$;

-- A bounded portable archive is staged in unique object keys, then made visible
-- in one account-locked transaction. Confirmation cannot change the generation.
CREATE TABLE IF NOT EXISTS cc_storage_restore_plan (
 id uuid PRIMARY KEY, principal_id uuid NOT NULL REFERENCES cc_iam_principal(id),
 digest text NOT NULL, generation bigint NOT NULL, expires_at timestamptz NOT NULL, result jsonb
);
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
 -- Restore only into unused paths; existing destinations must be backed up and
 -- intentionally moved/deleted first. No hidden overwrite or partial replay.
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

CREATE OR REPLACE FUNCTION cc_storage_prune_aborted(p_horizon_hours integer)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE removed integer := 0;
BEGIN
  DELETE FROM cc_storage_restore_plan WHERE expires_at < now() - make_interval(hours => p_horizon_hours);
  DELETE FROM cc_storage_delete_plan WHERE expires_at < now() - make_interval(hours => p_horizon_hours);
  DELETE FROM cc_storage_block
    WHERE state = 'aborted'
      AND expires_at < now() - make_interval(hours => p_horizon_hours);
  GET DIAGNOSTICS removed = ROW_COUNT;
  DELETE FROM cc_storage_direct_upload
    WHERE state = 'aborted'
      AND expires_at < now() - make_interval(hours => p_horizon_hours);
  RETURN removed;
END $$;

-- Update cc_control_apply_reset to support resetting storage provider flags while
-- strictly preserving password.verify selection and disabled password providers.
CREATE OR REPLACE FUNCTION cc_control_apply_reset(
  p_id uuid,
  p_owner uuid,
  p_revision integer,
  p_scope text,
  p_targets jsonb
) RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  job cc_control_reset%ROWTYPE;
  snapshot jsonb;
  p jsonb;
  answer jsonb;
BEGIN
  PERFORM 1 FROM cc_runtime_policy WHERE singleton FOR UPDATE;
  PERFORM 1 FROM cc_iam_policy WHERE singleton FOR UPDATE;
  PERFORM 1 FROM cc_control_state WHERE singleton FOR UPDATE;
  SELECT * INTO job FROM cc_control_reset WHERE id = p_id AND owner = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  p := job.plan;
  IF p->>'version' <> '1' OR p->>'scope' <> p_scope OR p->'selectors' <> p_targets OR (p->>'revision')::integer <> p_revision THEN
    RETURN NULL;
  END IF;
  IF job.committed_at IS NOT NULL THEN RETURN job.result; END IF;
  snapshot := cc_control_snapshot();
  IF job.expires_at <= now() OR p->'snapshot' <> snapshot THEN RETURN NULL; END IF;
  IF p->'runtime' <> '{}'::jsonb THEN
    UPDATE cc_runtime_policy SET settings = settings || (p->'runtime'), revision = revision + 1 WHERE singleton;
  END IF;
  IF p->'iam' <> '{}'::jsonb THEN
    UPDATE cc_iam_policy SET
      visitor_days = COALESCE((p->'iam'->>'visitorDays')::integer, visitor_days),
      visitor_touch_min = COALESCE((p->'iam'->>'visitorTouchMin')::integer, visitor_touch_min),
      session_minutes = COALESCE((p->'iam'->>'sessionMinutes')::integer, session_minutes),
      oauth_seconds = COALESCE((p->'iam'->>'oauthSeconds')::integer, oauth_seconds),
      timeout_ms = COALESCE((p->'iam'->>'timeoutMs')::integer, timeout_ms),
      revision = revision + 1
      WHERE singleton;
  END IF;
  UPDATE cc_control_state SET
    revision = revision + 1,
    identities = CASE WHEN (p->>'resetIdentities')::boolean THEN '{}'::jsonb ELSE identities END,
    disabled = CASE
      WHEN jsonb_typeof(p->'providers') = 'array' THEN
        disabled - ARRAY(
          SELECT value FROM jsonb_array_elements_text(p->'providers') AS item(value)
          WHERE value ~ '^[a-z][a-z0-9-]*\.oauth$' OR value ~ '^storage\.(objects|metadata)$'
        )
      WHEN (p->>'resetProviders')::boolean THEN disabled - 'google.oauth'
      ELSE disabled
    END,
    selected = CASE
      WHEN jsonb_typeof(p->'providers') = 'array' THEN
        selected - ARRAY(
          SELECT value FROM jsonb_array_elements_text(p->'providers') AS item(value)
          WHERE value ~ '^storage\.(objects|metadata)$'
        )
      ELSE selected
    END
    WHERE singleton;
  answer := jsonb_build_object(
    'id', p_id,
    'status', 'committed',
    'scope', p_scope,
    'targets', p->'targets',
    'desired', cc_control_snapshot(),
    'convergence', 'on-next-authoritative-read'
  );
  UPDATE cc_control_reset SET committed_at = now(), result = answer WHERE id = p_id;
  INSERT INTO cc_iam_audit(principal_id, principal_type, event, outcome, target_id, operation, trace_id)
  VALUES (p_owner, 'admin', 'system.reset', 'ok', p_id, 'system.reset.' || p_scope, p_id);
  RETURN answer;
END;
$$;

COMMIT;
