#!/usr/bin/env bash
set -euo pipefail

domain="${1:?Missing hostname}"
port="${2:?Missing loopback port}"
email="${3:?Missing ACME email}"
[[ "$domain" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z0-9]+$ && ${#domain} -le 200 ]]
[[ "$port" =~ ^[1-9][0-9]{3,4}$ && "$port" -ge 1024 && "$port" -le 65535 ]]
[[ "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ && "$email" != -* ]]

admin=()
if [[ "$(id -u)" != 0 ]]; then admin=(sudo -n); fi
nginx_bin="$(command -v nginx || printf '/usr/sbin/nginx')"
nginx_dir=/etc/nginx/conf.d
vhost="$nginx_dir/zalocrm-production.conf"
marker="# Managed by ZaloCRM deployment for $domain"
webroot=/var/www/zalocrm-acme
cert_name="zalocrm-production-$domain"
cert_dir="/etc/letsencrypt/live/$cert_name"
rendered="$(mktemp)"
previous="$(mktemp)"
trap 'rm -f "$rendered" "$previous"' EXIT

die() { printf '%s\n' "$*" >&2; exit 1; }

if "${admin[@]}" test -e "$vhost" || "${admin[@]}" test -L "$vhost"; then
  if ! "${admin[@]}" test -f "$vhost" || "${admin[@]}" test -L "$vhost"; then
    die 'CRM Nginx path is occupied.'
  fi
  "${admin[@]}" cat "$vhost" > "$previous"
  grep -Fqx "$marker" "$previous" || die 'CRM Nginx path belongs to a different host or deployment.'
fi

install_vhost() {
  local diagnostics
  if cmp -s "$rendered" "$previous"; then return; fi
  "${admin[@]}" install -m 0644 "$rendered" "$vhost"
  if diagnostics="$("${admin[@]}" "$nginx_bin" -t 2>&1)" &&
    ! grep -Fq "conflicting server name \"$domain\"" <<< "$diagnostics" &&
    "${admin[@]}" systemctl reload nginx >/dev/null 2>&1; then
    cp "$rendered" "$previous"
    return
  fi
  if [[ -s "$previous" ]]; then
    "${admin[@]}" install -m 0644 "$previous" "$vhost"
  else
    "${admin[@]}" unlink "$vhost"
  fi
  die 'CRM Nginx configuration could not be activated. Check for a conflicting virtual host and the conf.d include.'
}

render_vhost() {
  local ready="$1"
  cat > "$rendered" <<EOF
$marker
server {
    listen 80;
    listen [::]:80;
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ { root $webroot; }
EOF
  if [[ "$ready" == false ]]; then
    printf '    location / { return 503; }\n}\n' >> "$rendered"
    return
  fi
  cat >> "$rendered" <<EOF
    location / { return 301 https://$domain\$request_uri; }
}
map \$http_upgrade \$zalocrm_connection_upgrade {
    default upgrade;
    '' close;
}
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name $domain;
    ssl_certificate $cert_dir/fullchain.pem;
    ssl_certificate_key $cert_dir/privkey.pem;
    client_max_body_size 512m;
    location / {
        proxy_pass http://127.0.0.1:$port;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Host \$host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$zalocrm_connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_request_buffering off;
        proxy_buffering off;
    }
}
EOF
}

"${admin[@]}" install -d -m 0755 "$webroot"
if ! "${admin[@]}" test -s "$cert_dir/fullchain.pem"; then
  if ! command -v certbot >/dev/null; then
    "${admin[@]}" apt-get update -qq
    "${admin[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq certbot
  fi
  render_vhost false
  install_vhost
  "${admin[@]}" certbot certonly --non-interactive --agree-tos --email "$email" \
    --cert-name "$cert_name" --webroot -w "$webroot" -d "$domain" --keep-until-expiring \
    --deploy-hook 'systemctl reload nginx' >/dev/null 2>&1 ||
    die 'ACME certificate request failed. Check DNS and public access on port 80.'
fi
render_vhost true
install_vhost
