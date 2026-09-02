#!/usr/bin/env bash
set -Eeuo pipefail

inherited_project_name="${COMPOSE_PROJECT_NAME:-}"
if [[ -n "$inherited_project_name" ]]; then
  printf 'Unsafe COMPOSE_PROJECT_NAME inherited value refused: %s\n' "$inherited_project_name" >&2
  exit 2
fi
project_name="${SMOKE_PROJECT_NAME:-pos_scm_smoke_$$}"
if [[ ! "$project_name" =~ ^pos_scm_smoke_[a-z0-9][a-z0-9_-]{0,39}$ ]]; then
  printf 'Unsafe SMOKE_PROJECT_NAME refused: %s\n' "$project_name" >&2
  exit 2
fi
evidence_dir="${SMOKE_EVIDENCE_DIR:-/tmp/pos-scm-smoke-evidence}"
backup_dir="${SMOKE_BACKUP_DIR:-/tmp/pos-scm-smoke-backups-$$}"
grafana_backup_dir="$(mktemp -d /tmp/pos-scm-smoke-grafana-backups.XXXXXX)"
restore_database="pos_scm_restore_smoke_$$"
login_headers=""
grafana_backup_db=""
admin_hash_env=""

free_port() {
  node -e 'const server=require("node:net").createServer(); server.listen(0,"127.0.0.1",()=>{process.stdout.write(String(server.address().port)); server.close()})'
}

export COMPOSE_PROJECT_NAME="$project_name"
export POSTGRES_DB="${POSTGRES_DB:-pos_scm_smoke}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-smoke-postgres-password}"
export APP_DB_PASSWORD="${APP_DB_PASSWORD:-smoke-app:p@ss/word?#%}"
export GRAFANA_READER_PASSWORD="${GRAFANA_READER_PASSWORD:-smoke-reader:p@ss/word?#%}"
export GRAFANA_ADMIN_USER="${GRAFANA_ADMIN_USER:-smoke-admin}"
export GRAFANA_ADMIN_PASSWORD="${GRAFANA_ADMIN_PASSWORD:-smoke-grafana-password}"
grafana_original_admin_password="$GRAFANA_ADMIN_PASSWORD"
grafana_restored_admin_password="${GRAFANA_RESTORED_ADMIN_PASSWORD:-smoke-restored-grafana-password}"
export ADMIN_PASSWORD="${ADMIN_PASSWORD:-smoke-admin-password}"
admin_hash_assignment="$(ADMIN_PASSWORD="$ADMIN_PASSWORD" node scripts/admin-password-hash.mjs)"
generated_admin_hash="${admin_hash_assignment#ADMIN_PASSWORD_HASH=\'}"
generated_admin_hash="${generated_admin_hash%\'}"
export ADMIN_PASSWORD_HASH="${ADMIN_PASSWORD_HASH:-$generated_admin_hash}"
export ADMIN_SECURE_COOKIES=false
export GENERATION_INTERVAL_MS="${GENERATION_INTERVAL_MS:-5000}"
export MOCK_CLOCK_OFFSET_MS=0
export APP_HOST_PORT="${APP_HOST_PORT:-$(free_port)}"
export GRAFANA_HOST_PORT="${GRAFANA_HOST_PORT:-$(free_port)}"
app_url="http://localhost:${APP_HOST_PORT}"
grafana_url="http://localhost:${GRAFANA_HOST_PORT}"

compose() {
  docker compose -p "$project_name" "$@"
}

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  return 1
}

[[ "$grafana_restored_admin_password" != "$grafana_original_admin_password" ]] || fail 'Grafana restored credential must differ from the backup credential'

pass() {
  printf 'PASS: %s\n' "$*"
}

sql() {
  compose exec -T postgres psql \
    --username postgres --dbname "$POSTGRES_DB" --no-align --tuples-only \
    --set ON_ERROR_STOP=1 --command "$1" | tr -d '[:space:]'
}

wait_for_sql() {
  local query="$1"
  local expected="$2"
  local attempts="${3:-60}"
  local actual=""
  for ((attempt = 1; attempt <= attempts; attempt += 1)); do
    actual="$(sql "$query" 2>/dev/null || true)"
    if [[ "$actual" == "$expected" ]]; then
      return 0
    fi
    sleep 2
  done
  fail "SQL condition did not reach ${expected}; last value: ${actual}"
}

wait_for_http() {
  local url="$1"
  local attempts="${2:-60}"
  for ((attempt = 1; attempt <= attempts; attempt += 1)); do
    if curl --fail --silent --show-error "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  fail "HTTP endpoint did not become ready: ${url}"
}

capture_evidence_and_cleanup() {
  local exit_code=$?
  mkdir -p "$evidence_dir"
  compose ps --all >"$evidence_dir/compose-ps.txt" 2>&1 || true
  compose logs --no-color >"$evidence_dir/compose.log" 2>&1 || true
  compose exec -T postgres dropdb --username postgres --if-exists "$restore_database" >/dev/null 2>&1 || true
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  [[ -z "$login_headers" ]] || rm -f "$login_headers"
  [[ -z "$grafana_backup_db" ]] || rm -f "$grafana_backup_db"
  [[ -z "$admin_hash_env" ]] || rm -f "$admin_hash_env"
  rm -rf -- "$grafana_backup_dir"
  if (( exit_code != 0 )); then
    printf 'Smoke evidence: %s\n' "$evidence_dir" >&2
  fi
  exit "$exit_code"
}
trap capture_evidence_and_cleanup EXIT

for required in Dockerfile docker-compose.yml scripts/backup.sh scripts/restore.sh \
  scripts/grafana-backup.sh scripts/grafana-restore.sh scripts/grafana-reset-admin.sh; do
  [[ -f "$required" ]] || fail "required deployment file is missing: ${required}"
done

admin_hash_env="$(mktemp)"
printf '%s\n' "$admin_hash_assignment" >"$admin_hash_env"
configured_admin_hash="$(
  env -u ADMIN_PASSWORD_HASH docker compose -p "$project_name" --env-file "$admin_hash_env" \
    config --format json | node -e '
      let body = "";
      process.stdin.on("data", chunk => body += chunk).on("end", () => {
        process.stdout.write(JSON.parse(body).services.app.environment.ADMIN_PASSWORD_HASH || "");
      });
    '
)"
serialized_admin_hash="${generated_admin_hash//\$/\$\$}"
[[ "$configured_admin_hash" == "$serialized_admin_hash" ]] || fail 'quoted ADMIN_PASSWORD_HASH was not safely escaped in canonical Compose config'
pass 'Compose config safely escapes the generated quoted admin password hash'

compose config --quiet
compose up --detach --build --wait --wait-timeout 240

[[ "$(compose exec -T app id -u | tr -d '[:space:]')" != "0" ]] || fail 'app runs as root'
pass 'application container runs as a non-root user'

wait_for_http "$app_url/health"
wait_for_http "$app_url/admin"
wait_for_http "$grafana_url/api/health"
compose exec -T postgres pg_isready --username postgres --dbname "$POSTGRES_DB" >/dev/null
pass 'application, admin, PostgreSQL, and Grafana health checks respond'

wait_for_sql "select case when count(*) > 0 then 'ready' else 'waiting' end from sales" ready
coverage_days="$(sql "select extract(day from max(occurred_at) - min(occurred_at))::int from sales")"
(( coverage_days >= 89 )) || fail "initial sales coverage is ${coverage_days} days, expected at least 89"
[[ "$(sql "select count(*) from production")" -gt 0 ]] || fail 'initial production data is empty'
[[ "$(sql "select count(*) from discounts")" -gt 0 ]] || fail 'initial discount data is empty'
[[ "$(sql "select count(*) from v_overview_daily")" -gt 0 ]] || fail 'analytics views have no rows'
pass 'initial load contains 90-day source coverage and populated analytics views'

wait_for_sql "select case when count(*) >= 4 then 'ready' else 'waiting' end from ingestion_runs where data_type = 'sales'" ready 30
scheduler_gap_seconds="$(sql "with recent as (select started_at from ingestion_runs where data_type = 'sales' order by started_at desc limit 3), ordered as (select started_at, lag(started_at) over (order by started_at) as previous_at from recent) select ceil(max(extract(epoch from started_at - previous_at)))::int from ordered")"
(( scheduler_gap_seconds <= 8 )) || fail "configured 5-second scheduler interval was not applied (observed ${scheduler_gap_seconds}s)"
pass "configured generation interval drives the scheduler (${scheduler_gap_seconds}s maximum observed gap)"

sales_before="$(sql 'select count(*) from sales')"
sleep 20
sales_after="$(sql 'select count(*) from sales')"
(( sales_after > sales_before )) || fail "sales did not grow in 20 seconds (${sales_before} -> ${sales_after})"
pass "incremental generation increased sales (${sales_before} -> ${sales_after})"

role_state="$(sql "select rolname || ':' || rolsuper || ':' || rolcreatedb || ':' || rolcreaterole from pg_roles where rolname in ('pos_scm', 'grafanareader') order by rolname")"
[[ "$role_state" == *'grafanareader:false:false:false'* ]] || fail 'grafanareader has elevated role attributes'
[[ "$role_state" == *'pos_scm:false:false:false'* ]] || fail 'application writer has elevated role attributes'
if compose exec -T postgres sh -c 'PGPASSWORD="$GRAFANA_READER_PASSWORD" psql --username grafanareader --dbname "$POSTGRES_DB" --command "select 1 from sales limit 1"' >/dev/null 2>&1; then
  fail 'grafanareader can query a source table'
fi
compose exec -T postgres sh -c 'PGPASSWORD="$GRAFANA_READER_PASSWORD" psql --username grafanareader --dbname "$POSTGRES_DB" --command "select 1 from v_overview_daily limit 1"' >/dev/null
pass 'Grafana reader is restricted to analytics views'

datasource_count="$(curl --fail --silent --show-error --user "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" "$grafana_url/api/datasources" | node -e 'let body=""; process.stdin.on("data", chunk => body += chunk).on("end", () => process.stdout.write(String(JSON.parse(body).length)))')"
[[ "$datasource_count" == '1' ]] || fail "Grafana exposed ${datasource_count} datasources, expected 1"
datasource_database="$(curl --fail --silent --show-error --user "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" "$grafana_url/api/datasources/uid/pos-scm-postgres" | node -e 'let body=""; process.stdin.on("data", chunk => body += chunk).on("end", () => process.stdout.write(JSON.parse(body).jsonData.database || ""))')"
[[ "$datasource_database" == "$POSTGRES_DB" ]] || fail "Grafana datasource database is ${datasource_database}, expected ${POSTGRES_DB}"
dashboard_count="$(curl --fail --silent --show-error --user "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" "$grafana_url/api/search?type=dash-db" | node -e 'let body=""; process.stdin.on("data", chunk => body += chunk).on("end", () => process.stdout.write(String(JSON.parse(body).length)))')"
[[ "$dashboard_count" == '5' ]] || fail "Grafana exposed ${dashboard_count} dashboards, expected 5"
datasource_health="$(curl --fail --silent --show-error --user "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" "$grafana_url/api/datasources/uid/pos-scm-postgres/health" | node -e 'let body=""; process.stdin.on("data", chunk => body += chunk).on("end", () => process.stdout.write(JSON.parse(body).status || ""))')"
[[ "$datasource_health" == 'OK' ]] || fail "Grafana datasource health is ${datasource_health}"
pass 'Grafana exposes one healthy datasource and five dashboards'

grafana_user_response="$(curl --fail --silent --show-error \
  --user "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" \
  --header 'content-type: application/json' \
  --data '{"name":"DR Smoke User","email":"dr-smoke@example.test","login":"dr-smoke-user","password":"dr-smoke-password"}' \
  "$grafana_url/api/admin/users")"
grafana_user_id="$(printf '%s' "$grafana_user_response" | node -e 'let body="";process.stdin.on("data",c=>body+=c).on("end",()=>process.stdout.write(String(JSON.parse(body).id)))')"
[[ "$grafana_user_id" =~ ^[0-9]+$ ]] || fail 'Grafana DR fixture user was not created'
compose stop grafana >/dev/null
grafana_backup_path="$(GRAFANA_BACKUP_DIR="$grafana_backup_dir" scripts/grafana-backup.sh)"
[[ -s "$grafana_backup_path" ]] || fail 'Grafana state backup archive was not created'
grafana_backup_db="$(mktemp)"
tar -xOzf "$grafana_backup_path" grafana.db >"$grafana_backup_db"
grep --text --fixed-strings --quiet 'dr-smoke-user' "$grafana_backup_db" || fail 'Grafana backup did not capture the fixture account'
compose start grafana >/dev/null
wait_for_http "$grafana_url/api/health"
curl --fail --silent --show-error --request DELETE \
  --user "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" \
  "$grafana_url/api/admin/users/$grafana_user_id" >/dev/null
compose stop grafana >/dev/null
if scripts/grafana-restore.sh "$grafana_backup_path" >/dev/null 2>&1; then
  fail 'Grafana restore ran without the explicit --confirm flag'
fi
scripts/grafana-restore.sh --confirm "$grafana_backup_path"
GRAFANA_NEW_ADMIN_PASSWORD="$grafana_restored_admin_password" scripts/grafana-reset-admin.sh
export GRAFANA_ADMIN_PASSWORD="$grafana_restored_admin_password"
compose start grafana >/dev/null
wait_for_http "$grafana_url/api/health"
if curl --fail --silent --show-error \
  --user "$GRAFANA_ADMIN_USER:$grafana_original_admin_password" \
  "$grafana_url/api/user" >/dev/null 2>&1; then
  fail 'Grafana restore still accepts the backed-up admin credential after reset'
fi
restored_grafana_login="$(curl --fail --silent --show-error \
  --user "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" \
  "$grafana_url/api/users/$grafana_user_id" | node -e 'let body="";process.stdin.on("data",c=>body+=c).on("end",()=>process.stdout.write(String(JSON.parse(body).login)))')"
[[ "$restored_grafana_login" == 'dr-smoke-user' ]] || fail 'Grafana state restore did not recover the fixture account'
pass 'Grafana state backup restores persisted accounts and resets the administrator credential'

login_headers="$(mktemp)"
curl --fail --silent --show-error --dump-header "$login_headers" \
  --header 'content-type: application/json' \
  --data "{\"password\":\"${ADMIN_PASSWORD}\"}" \
  "$app_url/admin/login" >/dev/null
admin_cookie="$(tr -d '\r' <"$login_headers" | sed -n 's/^set-cookie: \([^;]*\).*/\1/ip' | head -1)"
[[ -n "$admin_cookie" ]] || fail 'admin login did not return a session cookie'

range_json="$(node -e 'const to=new Date(Date.now()-24*60*60*1000); const from=new Date(to.getTime()-24*60*60*1000); process.stdout.write(JSON.stringify({type:"all",from:from.toISOString(),to:to.toISOString(),storeId:"all"}))')"
job_response="$(curl --fail --silent --show-error \
  --header 'content-type: application/json' --header "cookie: ${admin_cookie}" \
  --data "$range_json" "$app_url/admin/api/reprocessing")"
job_ids="$(printf '%s' "$job_response" | node -e 'let body=""; process.stdin.on("data", chunk => body += chunk).on("end", () => process.stdout.write(JSON.parse(body).jobIds.join(",")))')"
[[ -n "$job_ids" ]] || fail 'manual reprocessing did not create jobs'

for ((attempt = 1; attempt <= 60; attempt += 1)); do
  job_statuses="$(curl --fail --silent --show-error --header "cookie: ${admin_cookie}" "$app_url/admin/api/reprocessing?limit=10" | node -e 'let body=""; process.stdin.on("data", chunk => body += chunk).on("end", () => process.stdout.write(JSON.parse(body).jobs.map(job => job.status).join(",")))')"
  if [[ "$job_statuses" != *PENDING* && "$job_statuses" != *RUNNING* ]]; then
    break
  fi
  sleep 1
done
[[ "$job_statuses" == 'SUCCEEDED,SUCCEEDED,SUCCEEDED' ]] || fail "manual reprocessing statuses: ${job_statuses}"
duplicate_groups="$(sql "select sum(duplicates) from (select count(*) - count(distinct (source_system, source_record_id)) as duplicates from sales union all select count(*) - count(distinct (source_system, source_record_id)) from production union all select count(*) - count(distinct (source_system, source_record_id)) from discounts) as checks")"
[[ "$duplicate_groups" == '0' ]] || fail "found ${duplicate_groups} duplicate source keys after reprocessing"
pass 'manual overlapping reprocessing succeeds without duplicate source keys'

latest_before_restart="$(sql "select extract(epoch from max(source_updated_at))::bigint from sales")"
sales_before_restart="$(sql 'select count(*) from sales')"
pid_one_command="$(compose exec -T app sh -c 'tr "\000" " " </proc/1/cmdline')"
[[ "$pid_one_command" == *'node dist/server.js'* ]] || fail "app PID 1 is not the Node server: ${pid_one_command}"
app_container_id="$(compose ps --all --quiet app)"
[[ -n "$app_container_id" ]] || fail 'application container ID was not found before graceful stop'
compose stop --timeout 30 app >/dev/null
app_exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$app_container_id")"
[[ "$app_exit_code" == '0' ]] || fail "SIGTERM shutdown exit code was ${app_exit_code}, expected 0"
unfinished_after_stop="$(sql "
  select
    (select count(*) from ingestion_runs where status = 'RUNNING')
    + (select count(*) from reprocessing_jobs where status in ('RUNNING', 'CANCEL_REQUESTED'))
")"
[[ "$unfinished_after_stop" == '0' ]] || fail "graceful shutdown left ${unfinished_after_stop} running database jobs"
pass 'app runs as Node PID 1 and SIGTERM drains schedulers/workers with exit code 0'
sleep 2
export MOCK_CLOCK_OFFSET_MS=86400000
compose up --detach --no-deps --force-recreate app >/dev/null
wait_for_http "$app_url/health"
wait_for_sql "select case when extract(epoch from max(source_updated_at))::bigint > ${latest_before_restart} then 'advanced' else 'waiting' end from sales" advanced 90
sales_after_restart="$(sql 'select count(*) from sales')"
(( sales_after_restart > sales_before_restart )) || fail "restart backfill did not add source records (${sales_before_restart} -> ${sales_after_restart})"
pass "restart backfilled source time advanced during downtime (${sales_before_restart} -> ${sales_after_restart})"

mkdir -p "$backup_dir"
if scripts/restore.sh "$backup_dir/missing.dump" "$restore_database" >/dev/null 2>&1; then
  fail 'restore ran without the explicit --confirm flag'
fi
stale_backup="$backup_dir/pos_scm_20000101T000000Z_stale.dump"
touch -d '31 days ago' "$stale_backup"
compose stop app >/dev/null
sales_at_backup="$(sql 'select count(*) from sales')"
backup_path="$(BACKUP_DIR="$backup_dir" BACKUP_RETENTION_DAYS=30 scripts/backup.sh)"
[[ -s "$backup_path" ]] || fail "backup file was not created: ${backup_path}"
[[ ! -e "$stale_backup" ]] || fail 'backup retention did not remove a file older than 30 days'
invalid_backup="$backup_dir/invalid.dump"
printf 'not a PostgreSQL archive\n' >"$invalid_backup"
if scripts/restore.sh --confirm "$invalid_backup" "$restore_database" >/dev/null 2>&1; then
  fail 'restore accepted an invalid archive'
fi
scripts/restore.sh --confirm "$backup_path" "$restore_database"
restored_sales="$(compose exec -T postgres psql --username postgres --dbname "$restore_database" --no-align --tuples-only --command 'select count(*) from sales' | tr -d '[:space:]')"
[[ "$restored_sales" == "$sales_at_backup" ]] || fail "restore row count differs (${restored_sales} != ${sales_at_backup})"
pass 'custom-format backup restored into a temporary database with matching data'

printf 'ALL SMOKE CHECKS PASSED\n'
