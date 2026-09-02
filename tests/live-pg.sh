#!/usr/bin/env bash
set -Eeuo pipefail

if [[ -n "${COMPOSE_PROJECT_NAME:-}" ]]; then
  printf 'Unsafe inherited COMPOSE_PROJECT_NAME refused: %s\n' "$COMPOSE_PROJECT_NAME" >&2
  exit 2
fi

project_name="pos_scm_live_test_$$"
override_file="$(mktemp)"
host_port="$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})')"

export COMPOSE_PROJECT_NAME="$project_name"
export POSTGRES_DB="pos_scm_live_test"
export POSTGRES_PASSWORD="live-test-postgres-password"
export APP_DB_PASSWORD="live-test-app-password"
export GRAFANA_READER_PASSWORD="live-test-reader-password"
export GRAFANA_ADMIN_USER="live-test-admin"
export GRAFANA_ADMIN_PASSWORD="live-test-grafana-password"
export ADMIN_PASSWORD_HASH="live-test-unused"

printf 'services:\n  postgres:\n    ports:\n      - "127.0.0.1:%s:5432"\n' "$host_port" >"$override_file"

cleanup() {
  local exit_code=$?
  docker compose -f docker-compose.yml -f "$override_file" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -f "$override_file"
  exit "$exit_code"
}
trap cleanup EXIT

docker compose -f docker-compose.yml -f "$override_file" up -d postgres --wait
export TEST_DATABASE_URL="postgres://postgres:${POSTGRES_PASSWORD}@127.0.0.1:${host_port}/${POSTGRES_DB}"
npm test -- "$@"
