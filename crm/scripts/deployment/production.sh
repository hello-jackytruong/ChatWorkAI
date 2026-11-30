#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

id="${1:?Missing release ID}"
image="${2:?Missing image digest}"
actor="${3:?Missing GHCR user}"
incoming="${4:?Missing incoming release directory}"
[[ "$id" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]]
[[ "$image" =~ ^ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+/zalocrm@sha256:[0-9a-f]{64}$ ]]
[[ "$actor" =~ ^[a-zA-Z0-9_-]+$ ]]

root="$HOME/.local/share/zalocrm-production"
release="$root/releases/$id"
install -d -m 700 "$root" "$root/releases" "$root/backups"
exec 9>"$root/deploy.lock"
flock 9

die() { printf '%s\n' "$*" >&2; exit 1; }

compose() {
  local directory="$1" image_ref
  shift
  image_ref="$(cat "$directory/image")" || return
  env -i PATH="$PATH" HOME="$HOME" DOCKER_CONFIG="$incoming/docker-config" \
    CRM_IMAGE="$image_ref" CRM_RELEASE_ID="${directory##*/}" \
    docker compose --project-name zalocrm-production --project-directory "$directory" \
      --env-file "$directory/app.env" -f "$directory/compose.production.yml" "$@"
}

previous=''
if [[ -L "$root/current" ]]; then
  previous="$(readlink "$root/current")"
  [[ "$previous" == "$root/releases/"* && -d "$previous" ]] || die 'Invalid current release pointer.'
fi
mkdir "$release"
for file in app.env compose.production.yml configure-nginx.sh validate-config.py; do
  install -m 600 "$incoming/$file" "$release/$file"
done
printf '%s\n' "$image" > "$release/image"

switched=false
committed=false
rollback() {
  local code=$?
  if [[ "$code" -ne 0 && "$switched" == true && "$committed" == false ]]; then
    if [[ -n "$previous" ]]; then
      if compose "$previous" up -d --no-deps --wait --wait-timeout 120 --pull never app &&
        compose "$previous" exec -T app npm run --silent deploy:smoke; then
        printf '%s\n' 'Previous CRM app and environment restored.'
      else
        printf '%s\n' 'CRM rollback failed. The verified database backup has been retained.' >&2
      fi
    else
      compose "$release" stop app || true
    fi
  fi
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

settings="$(compose "$release" config --format json 2>/dev/null | python3 "$release/validate-config.py")" ||
  die 'CRM production configuration failed validation.'
mapfile -t config <<< "$settings"
domain="${config[0]}"
port="${config[1]}"
identity="${config[2]}"
manage_nginx="${config[3]}"
email="${config[4]:-}"
route="$domain:$port:$manage_nginx"
printf '%s\n' "$route" > "$release/route"
if [[ -n "$previous" && "$route" != "$(cat "$previous/route")" ]]; then
  die 'Changing the CRM domain, loopback port or Nginx owner requires a separate cutover.'
fi
if [[ -f "$root/database-identity" && "$identity" != "$(cat "$root/database-identity")" ]]; then
  die 'Database credentials or the encryption key changed. Use the original values or perform a separate data migration.'
fi
printf '%s\n' "$identity" > "$root/database-identity"

install -d -m 700 "$incoming/docker-config"
docker --config "$incoming/docker-config" login ghcr.io --username "$actor" --password-stdin < "$incoming/github-token" >/dev/null
compose "$release" pull app
compose "$release" up -d --no-recreate --wait --wait-timeout 120 db redis

backup="$root/backups/$id.dump"
# Expand PostgreSQL settings inside the database container.
# shellcheck disable=SC2016
if compose "$release" exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$backup.partial" &&
  compose "$release" exec -T db pg_restore --list < "$backup.partial" >/dev/null; then
  mv "$backup.partial" "$backup"
else
  die 'Database backup could not be created and verified.'
fi

compose "$release" run --no-deps --rm -T app npm exec --offline -- prisma migrate deploy
compose "$release" run --no-deps --rm -T app npm run --silent deploy:bootstrap-owner

switched=true
compose "$release" up -d --no-deps --wait --wait-timeout 120 --pull never app
compose "$release" exec -T app npm run --silent deploy:smoke
if [[ "$manage_nginx" == true ]]; then
  bash "$release/configure-nginx.sh" "$domain" "$port" "$email"
fi

verified=false
for attempt in 1 2 3 4 5 6; do
  if compose "$release" exec -T app npm run --silent deploy:smoke -- --public >/dev/null 2>&1; then
    verified=true
    break
  fi
  printf 'Waiting for CRM HTTPS verification (%s/6).\n' "$attempt"
  sleep 5
done
[[ "$verified" == true ]] || die 'Public HTTPS verification failed for the expected CRM release.'
ln -s "$release" "$root/current-$id"
mv -Tf "$root/current-$id" "$root/current"
committed=true
printf 'CRM deployment %s passed.\n' "$id"
