#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pg_bin="$(pg_config --bindir)"
export PATH="$pg_bin:$PATH"
command -v initdb pg_ctl redis-server >/dev/null

fixture_dir="$(mktemp -d /tmp/zalocrm-authorization.XXXXXX)"
cleanup() {
  if [[ -f "$fixture_dir/data/postmaster.pid" ]]; then
    pg_ctl -D "$fixture_dir/data" -m fast -w stop >/dev/null
  fi
  rm -rf "$fixture_dir"
}
trap cleanup EXIT

initdb -D "$fixture_dir/data" -U postgres -A trust --no-locale -E UTF8 > "$fixture_dir/init.log"
pg_ctl -D "$fixture_dir/data" -l "$fixture_dir/postgres.log" \
  -o "-k $fixture_dir -p 55685 -c listen_addresses='' -c unix_socket_permissions=0700 -c timezone=UTC" -w start

export DATABASE_URL="postgresql://postgres@localhost:55685/postgres?host=$fixture_dir"
export MIGRATION_DATABASE_URL="$DATABASE_URL"
export NODE_ENV=test REDIS_URL='' TENANT_GUARD_MODE=off RLS_SET_CONFIG=false ACCESS_TOKEN_TTL=15m
export AUTHORIZATION_REALTIME_DB_TEST=1 AUTHORIZATION_TENANT_DB_TEST=1
export AUTHORIZATION_MEDIA_DB_TEST=1 AUTHORIZATION_ANALYTICS_DB_TEST=1

cd "$project_dir/backend"
npm exec --offline -- prisma generate
npm exec --offline -- prisma migrate deploy
npm test -- tests/security/authorization- tests/security/auth-flow.test.ts \
  tests/security/refresh-token-service.test.ts tests/security/require-active-user.test.ts \
  tests/security/socket-auth.test.ts tests/security/zalo-socket-subscribe.test.ts \
  tests/security/tenant-context.test.ts tests/security/tenant-guard.test.ts --maxWorkers=3
