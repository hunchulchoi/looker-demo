#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  printf 'Usage: %s --confirm BACKUP_FILE NEW_DATABASE\n' "${0##*/}" >&2
  exit 2
}

[[ "${1:-}" == '--confirm' ]] || usage
[[ $# -eq 3 ]] || usage

backup_path="$2"
target_database="$3"

[[ -f "$backup_path" && -r "$backup_path" && -s "$backup_path" ]] || {
  printf 'Backup file must be a readable, non-empty regular file: %s\n' "$backup_path" >&2
  exit 2
}
[[ "$target_database" =~ ^[a-z][a-z0-9_]{0,62}$ ]] || {
  printf 'Target database name is invalid: %s\n' "$target_database" >&2
  exit 2
}
case "$target_database" in
  postgres|template0|template1)
    printf 'Refusing to restore into a PostgreSQL system database\n' >&2
    exit 2
    ;;
esac

docker compose exec -T postgres pg_restore --list <"$backup_path" >/dev/null

exists="$(docker compose exec -T postgres psql \
  --username postgres --dbname postgres --no-align --tuples-only \
  --set ON_ERROR_STOP=1 \
  --command "select exists(select 1 from pg_database where datname = '$target_database')" | tr -d '[:space:]')"
[[ "$exists" == 'f' ]] || {
  printf 'Target database already exists; choose a new empty target: %s\n' "$target_database" >&2
  exit 2
}

docker compose exec -T postgres createdb \
  --username postgres --owner pos_scm "$target_database"
if ! docker compose exec -T postgres pg_restore \
  --username postgres --dbname "$target_database" --no-owner --role pos_scm \
  --exit-on-error <"$backup_path"; then
  docker compose exec -T postgres dropdb \
    --username postgres --if-exists "$target_database" >/dev/null
  printf 'Restore failed; incomplete target database was removed\n' >&2
  exit 1
fi

printf 'Restored %s into %s\n' "$backup_path" "$target_database"
