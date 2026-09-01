CREATE OR REPLACE VIEW v_quarantined_records_dashboard AS
SELECT
  quarantine.created_at,
  quarantine.source_system,
  quarantine.data_type,
  quarantine.source_record_id,
  quarantine.reason,
  CASE jsonb_typeof(quarantine.payload)
    WHEN 'object' THEN '객체 · ' || (
      SELECT COUNT(*) FROM jsonb_object_keys(quarantine.payload)
    ) || '개 필드'
    WHEN 'array' THEN '배열 · ' || jsonb_array_length(quarantine.payload) || '개 항목'
    WHEN 'string' THEN CASE
      WHEN length(quarantine.payload #>> '{}') >= 256 THEN '문자열 · 256자 이상'
      ELSE '문자열 · ' || length(quarantine.payload #>> '{}') || '자'
    END
    WHEN 'number' THEN '숫자'
    WHEN 'boolean' THEN '불리언'
    WHEN 'null' THEN 'null'
    ELSE '알 수 없음'
  END AS payload_summary
FROM quarantined_records AS quarantine
WHERE quarantine.resolved_at IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafanareader') THEN
    REVOKE ALL ON v_quarantined_records_open FROM grafanareader;
    GRANT SELECT ON v_quarantined_records_dashboard TO grafanareader;
  END IF;
END;
$$;
