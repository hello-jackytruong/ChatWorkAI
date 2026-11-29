#!/usr/bin/env bash
# Exercise the deployable runtime image, a disposable PostgreSQL, and Builder's approval code.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
cd "$root"
name="chatwork-agentos-test-$$"
network="$name"
containers=()
derived_env=""
cleanup() {
  if [[ -n "$derived_env" ]]; then rm -f "$derived_env"; fi
  for container in "${containers[@]}"; do docker rm -fv "$container" >/dev/null 2>&1 || true; done
  docker network rm "$network" >/dev/null 2>&1 || true
}
image="chatworkai-agentos:pilot-local"
docker build -t "$image" -f apps/agentos/docker/Dockerfile .
docker network create "$network" >/dev/null
trap cleanup EXIT
trap 'exit 1' INT TERM
containers+=("$name-pg")
docker run -d --name "$name-pg" --network "$network" --network-alias postgres \
  --tmpfs /var/lib/postgresql -e POSTGRES_PASSWORD=synthetic-ephemeral postgres:18-alpine >/dev/null
for _ in {1..60}; do
  if docker exec "$name-pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
derived_env=$(mktemp)
python3 scripts/deployment/derive-agentos-env.py "$derived_env" <<'JSON'
{"services":{"postgres":{"environment":{"POSTGRES_PASSWORD":"synthetic-ephemeral"}},"builder":{"environment":{"BETTER_AUTH_SECRET":"synthetic-only-local-builder-auth-secret"}}}}
JSON
# The release helper emits only the two fixed assignments with hex values.
# shellcheck disable=SC1090
source "$derived_env"
export AGENTOS_DB_PASSWORD="$CHATWORK_DERIVED_AGENTOS_DB_PASSWORD"
export AGENTOS_BUILDER_TEST_SECRET="$CHATWORK_DERIVED_AGENTOS_INTERNAL_SECRET"
docker exec -i -e AGENTOS_DB_PASSWORD "$name-pg" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres < scripts/deployment/provision-agentos.sql
containers+=("$name-model")
docker run -d --name "$name-model" --network "$network" --network-alias local-model \
  --mount "type=bind,src=$root/apps/agentos/tests/fixture_model.py,dst=/tmp/model.py,readonly" \
  -e AGENTOS_INTERNAL_SECRET="$AGENTOS_BUILDER_TEST_SECRET" "$image" python /tmp/model.py >/dev/null
export AGENTOS_BUILDER_TEST_WORKSPACE_ID=11
containers+=("$name-api")
docker run -d --name "$name-api" --network "$network" -p 127.0.0.1::7777 \
  -e AGENTOS_WORKSPACE_IDS="$AGENTOS_BUILDER_TEST_WORKSPACE_ID" -e AGENTOS_INTERNAL_SECRET="$AGENTOS_BUILDER_TEST_SECRET" \
  -e AGENTOS_DB_PASSWORD -e AGENTOS_BUILDER_URL=http://local-model:8080 \
  --mount "type=bind,src=$root/apps/agentos/tests/fixture_model.py,dst=/srv/agentos/fixture.py,readonly" \
  "$image" /opt/agentos/bin/uvicorn fixture:runtime --factory --host 0.0.0.0 --port 7777 --no-access-log >/dev/null
port=$(docker port "$name-api" 7777/tcp)
export AGENTOS_BUILDER_TEST_URL="http://$port"
for _ in {1..45}; do
  if curl -fsS "$AGENTOS_BUILDER_TEST_URL/readyz" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "$AGENTOS_BUILDER_TEST_URL/readyz" >/dev/null
VITEST_MAX_WORKERS=1 pnpm --filter builder exec vitest run __tests__/agentos-runtime-integration.test.ts
# The ephemeral DB now contains real durable job/session payloads. Provider
# credentials must never be serialized into those records or their backups.
docker exec "$name-pg" pg_dump --data-only -U postgres chatwork_agentos | python3 -c '
import sys
data = sys.stdin.buffer.read()
if b"gpt-4o-mini" not in data or b"scoped-local-test-key" in data:
    sys.exit("Unexpected credential or missing model in AgentOS storage")
'
