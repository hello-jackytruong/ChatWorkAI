#!/usr/bin/env bash
# A private PostgreSQL socket and a disposable Chromium session. No application migrations.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch=$(mktemp -d "${TMPDIR:-/tmp}/javis-browser.XXXXXX")
cleanup() {
  pg_ctl -D "$scratch/db" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
initdb -D "$scratch/db" -A trust -U chatwork_agentos >"$scratch/init.log"
pg_ctl -D "$scratch/db" -l "$scratch/postgres.log" -o "-k '$scratch' -c listen_addresses=''" -w start >/dev/null
createdb -h "$scratch" -U chatwork_agentos chatwork_agentos
export AGENTOS_TEST_POSTGRES=1 AGENTOS_TEST_BROWSER=1 AGENTOS_DB_HOST="$scratch" AGENTOS_DB_PORT=5432 AGENTOS_DB_PASSWORD=disposable
uv run --frozen pytest -q tests/test_workspace_browser.py
