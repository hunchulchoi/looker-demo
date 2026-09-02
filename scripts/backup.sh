#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

backup_dir="${BACKUP_DIR:-./backups}"
retention_days="${BACKUP_RETENTION_DAYS:-30}"

[[ "$retention_days" =~ ^[0-9]+$ ]] || {
  printf 'BACKUP_RETENTION_DAYS must be a non-negative integer\n' >&2
  exit 2
}

mkdir -p "$backup_dir"
backup_dir="$(cd "$backup_dir" && pwd -P)"
[[ "$backup_dir" != '/' ]] || {
  printf 'Refusing to use the filesystem root as BACKUP_DIR\n' >&2
  exit 2
}

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_path="$backup_dir/pos_scm_${timestamp}_$$.dump"
temporary_path="${backup_path}.partial"

cleanup_partial() {
  rm -f "$temporary_path"
}
trap cleanup_partial EXIT

docker compose exec -T postgres sh -c \
  'exec pg_dump --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --format=custom --compress=6' \
  >"$temporary_path"
mv "$temporary_path" "$backup_path"
find "$backup_dir" -maxdepth 1 -type f -name 'pos_scm_*.dump' -mtime "+$retention_days" -delete

printf '%s\n' "$backup_path"
