#!/usr/bin/env bash
set -Eeuo pipefail

# Looker Studio 전용 PostgreSQL 읽기 계정 설정 스크립트

LOOKER_USER="${LOOKER_USER:-looker_reader}"
POSTGRES_DB="${POSTGRES_DB:-pos_scm}"

echo "=================================================="
echo " Looker Studio PostgreSQL 계정 및 권한 설정"
echo "=================================================="

# 비밀번호 입력 (입력되지 않은 경우 난수 생성)
if [ -z "${LOOKER_PASSWORD:-}" ]; then
  if [ -t 0 ]; then
    read -rsp "Looker Studio 전용 DB 비밀번호 입력 (엔터 시 난수 생성): " INPUT_PW && echo
    LOOKER_PASSWORD="${INPUT_PW:-}"
  fi
fi

if [ -z "${LOOKER_PASSWORD:-}" ]; then
  LOOKER_PASSWORD=$(head -c 32 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 24)
  echo ">> 생성된 무작위 비밀번호: ${LOOKER_PASSWORD}"
fi

docker compose exec -T postgres psql -U postgres -d "${POSTGRES_DB}" \
  -v ON_ERROR_STOP=1 \
  -v looker_user="${LOOKER_USER}" \
  -v looker_pw="${LOOKER_PASSWORD}" \
  -v db_name="${POSTGRES_DB}" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'looker_user', :'looker_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'looker_user') \gexec

SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', :'looker_user', :'looker_pw')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'looker_user') \gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db_name', :'looker_user') \gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'looker_user') \gexec

-- 기본 테이블 권한 회수 (최소 권한 원칙)
SELECT format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', :'looker_user') \gexec

-- 분석 뷰에만 SELECT 권한 부여
SELECT format('GRANT SELECT ON v_overview_daily, v_sales_daily, v_production_daily, v_discounts_daily, v_dashboard_stores, v_dashboard_categories, v_ingestion_health_snapshot, v_ingestion_runs_history, v_ingestion_failures_open, v_quarantined_records_dashboard, v_reconciliation_mismatches, v_reprocessing_jobs_status TO %I', :'looker_user') \gexec
SQL

echo "=================================================="
echo "✅ Looker Studio 전용 계정 설정 완료!"
echo "--------------------------------------------------"
echo " 데이터베이스 : ${POSTGRES_DB}"
echo " 사용자 이름   : ${LOOKER_USER}"
echo " 비밀번호     : ${LOOKER_PASSWORD}"
echo "=================================================="
