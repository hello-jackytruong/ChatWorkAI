#!/usr/bin/env bash
# Local-only workspace integration with a disposable database and controlled peers.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
scratch=$(mktemp -d /tmp/javis-workspace.XXXXXXXX)
cleanup() {
  pg_ctl -D "$scratch/db" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
initdb -D "$scratch/db" -A trust -U chatwork_agentos >"$scratch/init.log"
pg_ctl -D "$scratch/db" -l "$scratch/postgres.log" -o "-k $scratch -c listen_addresses=''" -w start >/dev/null
createdb -h "$scratch" -U chatwork_agentos chatwork_agentos
AGENTOS_DB_HOST="$scratch" AGENTOS_DB_PASSWORD=fixture AGENTOS_LOCAL_WORKSPACE_E2E=1 VITEST_MAX_WORKERS=1 pnpm --filter builder exec vitest run __tests__/agentos-workspace-flow.test.ts
