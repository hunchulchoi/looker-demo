#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  printf 'Usage: %s --confirm GRAFANA_BACKUP_ARCHIVE\n' "${0##*/}" >&2
  exit 2
}

[[ "${1:-}" == '--confirm' ]] || usage
[[ $# -eq 2 ]] || usage

backup_path="$2"
[[ -f "$backup_path" && -r "$backup_path" && -s "$backup_path" ]] || {
  printf 'Grafana backup must be a readable, non-empty regular file: %s\n' "$backup_path" >&2
  exit 2
}
if [[ -n "$(docker compose ps --status running -q grafana)" ]]; then
  printf 'Grafana must be stopped before restoring its state\n' >&2
  exit 2
fi

docker compose run --rm --no-deps --entrypoint sh -T grafana -c '
  set -eu
  archive=/tmp/grafana-state.tar.gz
  extracted=/tmp/grafana-state
  cat >"$archive"
  tar -tzf "$archive" > /tmp/grafana-state.list
  awk '\''
    /^\// || /(^|\/)\.\.($|\/)/ { exit 1 }
    !($0 ~ /^grafana\.db(-wal|-shm)?$/ || $0 ~ /^(plugins|png|csv|pdf)(\/|$)/) { exit 1 }
    END { if (NR == 0) exit 1 }
  '\'' /tmp/grafana-state.list
  tar -tvzf "$archive" | awk '\''substr($1, 1, 1) == "l" || substr($1, 1, 1) == "h" { exit 1 }'\''
  mkdir "$extracted"
  tar -xzf "$archive" -C "$extracted"
  test -f "$extracted/grafana.db"
  cd /var/lib/grafana
  rm -rf -- grafana.db grafana.db-wal grafana.db-shm plugins png csv pdf
  cp -a "$extracted"/. .
' <"$backup_path"

printf 'Restored Grafana state from %s\n' "$backup_path"
