ALTER TABLE ingestion_failures
  ADD COLUMN IF NOT EXISTS store_id TEXT;

ALTER TABLE quarantined_records
  ADD COLUMN IF NOT EXISTS identity_key TEXT;

UPDATE quarantined_records
SET identity_key = CASE
  WHEN source_record_id IS NOT NULL AND btrim(source_record_id) <> ''
    THEN 'id:' || source_record_id
  ELSE 'payload:' || md5(payload::text)
END
WHERE identity_key IS NULL;

WITH duplicate_open AS (
  SELECT id,
    row_number() OVER (
      PARTITION BY source_system, data_type, identity_key
      ORDER BY created_at DESC, id DESC
    ) AS position
  FROM quarantined_records
  WHERE resolved_at IS NULL
)
UPDATE quarantined_records AS quarantine
SET resolved_at = now()
FROM duplicate_open
WHERE quarantine.id = duplicate_open.id
  AND duplicate_open.position > 1;

ALTER TABLE quarantined_records
  ALTER COLUMN identity_key SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS quarantined_records_open_identity_uq
  ON quarantined_records (source_system, data_type, identity_key)
  WHERE resolved_at IS NULL;

ALTER TABLE sync_checkpoints
  DROP COLUMN IF EXISTS cursor;
