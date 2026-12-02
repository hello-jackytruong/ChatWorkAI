#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(dirname "$0")/../.."
scratch="$(mktemp -d)"
export CRM_IMAGE="${1:?Missing local image}"
export CRM_RELEASE_ID="${2:-ci-smoke}"
export CRM_APP_PORT=0
compose() {
  docker compose --project-name "zalocrm-ci-$$" --project-directory "$scratch" \
    --env-file "$scratch/app.env" -f "$scratch/compose.production.yml" "$@"
}
cleanup() {
  local code=$?
  if [[ -f "$scratch/app.env" ]]; then
    if [[ "$code" -ne 0 ]]; then compose logs --tail=60 app db redis || true; fi
    compose down --volumes --remove-orphans || true
  fi
  rm -f "$scratch/app.env" "$scratch/compose.production.yml" "$scratch/backup.dump"
  rmdir "$scratch"
}
trap cleanup EXIT

cp docker/compose.production.yml "$scratch/"
node --input-type=module > "$scratch/app.env" <<'JS'
import { generateKeyPairSync, randomBytes } from 'node:crypto';
const random = () => randomBytes(32).toString('hex');
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
const values = {
  APP_URL: 'https://crm.example.test',
  JWT_SECRET: random(),
  ENCRYPTION_KEY: random(),
  DB_PASSWORD: random(),
  CRM_INITIAL_ORG: 'CI',
  CRM_INITIAL_OWNER_NAME: 'CI',
  CRM_INITIAL_OWNER_EMAIL: 'ci@example.test',
  CRM_INITIAL_OWNER_PASSWORD: random(),
  MCP_OAUTH_COOKIE_KEY: random(),
  MCP_OAUTH_JWKS_JSON: JSON.stringify({ keys: [{ ...key, kid: 'ci' }] }),
  MCP_OAUTH_CLIENTS_JSON: JSON.stringify([{
    client_id: 'ci', application_type: 'native', token_endpoint_auth_method: 'none',
    redirect_uris: ['http://127.0.0.1:9876/callback'],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  }]),
};
for (const [key, value] of Object.entries(values)) console.log(key + '=' + value);
JS

compose up -d --wait --wait-timeout 100 db redis
compose run --no-deps --rm -T app npm exec --offline -- prisma migrate deploy
compose run --no-deps --rm -T app npm run --silent deploy:bootstrap-owner
compose run --no-deps --rm -T app npm run --silent deploy:bootstrap-owner
# shellcheck disable=SC2016
compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$scratch/backup.dump"
compose exec -T db pg_restore --list < "$scratch/backup.dump" >/dev/null
compose up -d --no-deps --wait --wait-timeout 120 --pull never app
compose exec -T app npm run --silent deploy:smoke
printf '\nMCP_OAUTH_ENABLED=false\n' >> "$scratch/app.env"
compose up -d --no-deps --wait --wait-timeout 120 --pull never app
compose exec -T app npm run --silent deploy:smoke
printf '\nMCP_PAT_ENABLED=false\n' >> "$scratch/app.env"
compose up -d --no-deps --wait --wait-timeout 120 --pull never app
compose exec -T app npm run --silent deploy:smoke
