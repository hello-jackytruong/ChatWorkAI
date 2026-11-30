#!/usr/bin/env bash
set +x
set -euo pipefail

usage() {
  printf '%s\n' 'Dùng: ./scripts/generate-production-env.sh [--app-url https://crm.example.com]'
}

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

app_url=''
case "$#" in
  0) ;;
  1)
    if [[ "$1" == --help || "$1" == -h ]]; then
      usage
      exit 0
    fi
    usage >&2
    exit 2
    ;;
  2)
    [[ "$1" == --app-url ]] || { usage >&2; exit 2; }
    origin='^https://[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?/?$'
    [[ "$2" =~ $origin ]] || die '--app-url cần URL HTTPS của ứng dụng, ví dụ https://crm.example.com.'
    app_url="${2%/}"
    ;;
  *) usage >&2; exit 2 ;;
esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."
target=.env
template=.env.example

[[ ! -e "$target" && ! -L "$target" ]] || die '.env đã tồn tại. Giữ nguyên cấu hình hiện có.'
[[ -r "$template" ]] || die 'Thiếu file mẫu .env.example.'
command -v openssl >/dev/null 2>&1 || die 'Cần cài OpenSSL để sinh secret.'

umask 077
tmp="$(mktemp ".env.tmp.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

jwt_secret="$(openssl rand -hex 32)"
encryption_key="$(openssl rand -hex 32)"
db_password="$(openssl rand -hex 32)"

if ! GENERATED_APP_URL="$app_url" GENERATED_JWT_SECRET="$jwt_secret" \
  GENERATED_ENCRYPTION_KEY="$encryption_key" GENERATED_DB_PASSWORD="$db_password" \
  awk -F '=' '
    $1 ~ /^(APP_URL|JWT_SECRET|ENCRYPTION_KEY|DB_PASSWORD)$/ {
      seen[$1]++
      print $1 "=" ENVIRON["GENERATED_" $1]
      next
    }
    { print }
    END {
      if (seen["APP_URL"] != 1 || seen["JWT_SECRET"] != 1 ||
          seen["ENCRYPTION_KEY"] != 1 || seen["DB_PASSWORD"] != 1) exit 1
    }
  ' "$template" > "$tmp"; then
  die 'Không tạo được .env. Kiểm tra các biến bắt buộc trong .env.example.'
fi

# Công bố file hoàn chỉnh bằng hard link để hai lần chạy không ghi đè nhau.
ln -n "$tmp" "$target" 2>/dev/null || die 'Không tạo được .env. Kiểm tra quyền ghi và file hiện có.'
printf '%s\n' 'Đã tạo .env production với quyền 600.'
