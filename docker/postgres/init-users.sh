#!/usr/bin/env bash
set -Eeuo pipefail

: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is required}"
: "${GRAFANA_READER_PASSWORD:?GRAFANA_READER_PASSWORD is required}"

psql --set ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set db_name="$POSTGRES_DB" \
  --set app_password="$APP_DB_PASSWORD" \
  --set reader_password="$GRAFANA_READER_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE pos_scm LOGIN PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_scm') \gexec
SELECT format('CREATE ROLE grafanareader LOGIN PASSWORD %L', :'reader_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafanareader') \gexec

ALTER DATABASE :"db_name" OWNER TO pos_scm;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO pos_scm;
GRANT CONNECT ON DATABASE :"db_name" TO pos_scm, grafanareader;
SQL
