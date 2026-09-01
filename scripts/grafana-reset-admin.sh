#!/usr/bin/env bash
set -Eeuo pipefail

new_password="${GRAFANA_NEW_ADMIN_PASSWORD:-}"
[[ ${#new_password} -ge 12 ]] || {
  printf 'GRAFANA_NEW_ADMIN_PASSWORD must contain at least 12 characters\n' >&2
  exit 2
}
[[ "$new_password" != *$'\n'* && "$new_password" != *$'\r'* ]] || {
  printf 'GRAFANA_NEW_ADMIN_PASSWORD must not contain newline characters\n' >&2
  exit 2
}
if [[ -n "$(docker compose ps --status running -q grafana)" ]]; then
  printf 'Grafana must be stopped before resetting the restored administrator password\n' >&2
  exit 2
fi

docker compose run --rm --no-deps \
  --env GRAFANA_NEW_ADMIN_PASSWORD \
  --entrypoint sh grafana -c '
    set -eu
    exec grafana cli \
      --homepath /usr/share/grafana \
      --config /etc/grafana/grafana.ini \
      --configOverrides cfg:default.paths.data=/var/lib/grafana \
      admin reset-admin-password "$GRAFANA_NEW_ADMIN_PASSWORD"
  '

printf 'Grafana administrator password reset completed\n'
