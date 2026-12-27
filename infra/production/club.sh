#!/bin/sh
# docker compose for this club's server, from any folder:  sh infra/production/club.sh ps
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec docker compose -f "$here/docker-compose.yml" \
  --env-file "$here/.env" --env-file "$here/.env.admin" "$@"
