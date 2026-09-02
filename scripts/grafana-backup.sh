#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

backup_dir="${GRAFANA_BACKUP_DIR:-./backups/grafana}"
retention_days="${GRAFANA_BACKUP_RETENTION_DAYS:-30}"

[[ "$retention_days" =~ ^[0-9]+$ ]] || {
  printf 'GRAFANA_BACKUP_RETENTION_DAYS must be a non-negative integer\n' >&2
  exit 2
}
if [[ -n "$(docker compose ps --status running -q grafana)" ]]; then
  printf 'Grafana must be stopped before a consistent state backup\n' >&2
  exit 2
fi

mkdir -p "$backup_dir"
backup_dir="$(cd "$backup_dir" && pwd -P)"
[[ "$backup_dir" != '/' ]] || {
  printf 'Refusing to use the filesystem root as GRAFANA_BACKUP_DIR\n' >&2
  exit 2
}

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_path="$backup_dir/grafana_${timestamp}_$$.tar.gz"
temporary_path="${backup_path}.partial"

cleanup_partial() {
  rm -f "$temporary_path"
}
trap cleanup_partial EXIT

docker compose run --rm --no-deps --entrypoint sh grafana \
  -c '
    set -eu
    cd /var/lib/grafana
    test -f grafana.db
    set -- grafana.db
    for path in grafana.db-wal grafana.db-shm; do
      if [ -e "$path" ]; then
        set -- "$@" "$path"
      fi
    done
    for path in plugins png csv pdf; do
      if [ -e "$path" ]; then
        set -- "$@" "$path"
      fi
    done
    tar -czf - "$@"
  ' >"$temporary_path"
[[ -s "$temporary_path" ]] || {
  printf 'Grafana state backup archive is empty\n' >&2
  exit 1
}
mv "$temporary_path" "$backup_path"
find "$backup_dir" -maxdepth 1 -type f -name 'grafana_*.tar.gz' -mtime "+$retention_days" -delete

printf '%s\n' "$backup_path"
