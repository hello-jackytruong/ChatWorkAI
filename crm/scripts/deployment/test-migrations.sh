#!/usr/bin/env bash
set -euo pipefail
umask 077

image="${1:?Pass the local CRM image tag}"
backup="$(mktemp)"
db=''
cleanup() {
  if [[ -n "$db" ]]; then docker rm -fv "$db" >/dev/null; fi
  rm -f "$backup"
}
trap cleanup EXIT

# No published ports or access to any existing database. Only the migration
# container shares this isolated loopback.
db="$(docker run -d --network none --label chatworkai.test=migrations \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine)"
for ((attempt = 0; attempt < 25; attempt++)); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -q; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres
docker exec "$db" pg_dump -U postgres -Fc postgres > "$backup"
docker exec -i "$db" pg_restore --list < "$backup" >/dev/null

url=postgresql://postgres@127.0.0.1:5432/postgres
docker run --rm --network "container:$db" \
  -e DATABASE_URL="$url" -e MIGRATION_DATABASE_URL="$url" \
  "$image" npm exec --offline -- prisma migrate deploy
