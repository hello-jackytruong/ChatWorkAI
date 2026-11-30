#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }

settings="${ZALO_TUNNEL_SETTINGS:-$HOME/.config/zalocrm/tunnel.conf}"
if [[ -r "$settings" ]]; then
  # This private file contains shell assignments maintained by the local user.
  # shellcheck disable=SC1090
  source "$settings"
fi

tunnel_name=${ZALO_TUNNEL_NAME:?Set ZALO_TUNNEL_NAME in the private tunnel configuration}
tunnel_id=${ZALO_TUNNEL_ID:?Set ZALO_TUNNEL_ID in the private tunnel configuration}
hostname=${ZALO_TUNNEL_HOST:?Set ZALO_TUNNEL_HOST in the private tunnel configuration}
label=${ZALO_TUNNEL_LABEL:-com.zalocrm.$tunnel_name-tunnel}
origin_port=${ZALO_TUNNEL_ORIGIN_PORT:-3080}
[[ "$tunnel_name" =~ ^[a-zA-Z0-9_-]+$ && "$tunnel_id" =~ ^[a-fA-F0-9-]{36}$ &&
  "$hostname" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ && "$label" =~ ^[a-zA-Z0-9.-]+$ &&
  "$origin_port" =~ ^[1-9][0-9]{0,4}$ ]] || fail 'Cấu hình tunnel không hợp lệ.'
state_dir="$HOME/.cloudflared/$tunnel_name"
config="$state_dir/tunnel.yml"
credentials="$HOME/.cloudflared/$tunnel_id.json"
agents_dir="$HOME/Library/LaunchAgents"
plist="$agents_dir/$label.plist"
metrics_port=49181
domain="gui/$(id -u)"
service="$domain/$label"

loaded() { launchctl print "$service" >/dev/null 2>&1; }
service_pid() {
  launchctl print "$service" 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3; exit }'
}
ready() {
  local pid
  pid=$(service_pid) || return 1
  [[ -n "$pid" ]] || return 1
  lsof -a -p "$pid" -nP -iTCP:"$metrics_port" -sTCP:LISTEN -t >/dev/null 2>&1 &&
    curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$metrics_port/ready" >/dev/null 2>&1
}

unload() {
  local attempt
  if loaded; then
    launchctl bootout "$service" || fail "Không dừng được $tunnel_name qua launchd."
  fi
  for ((attempt=0; attempt<10; attempt++)); do
    if ! loaded; then return; fi
    sleep 1
  done
  fail "launchd vẫn đang dừng $tunnel_name. Hãy thử lại."
}

bootstrap() {
  local attempt
  # launchd can briefly reject bootstrap while releasing a previous job.
  for ((attempt=0; attempt<5; attempt++)); do
    if loaded || launchctl bootstrap "$domain" "$plist" 2>/dev/null; then return; fi
    sleep 1
  done
  launchctl bootstrap "$domain" "$plist" || fail "Không nạp được LaunchAgent $plist."
}

find_cloudflared() {
  cloudflared=$(command -v cloudflared || true)
  if [[ -z "$cloudflared" ]]; then
    local brew
    brew=$(command -v brew || true)
    [[ -n "$brew" ]] || fail 'Thiếu cloudflared và Homebrew. Cài một trong hai rồi chạy lại.'
    "$brew" install cloudflared
    cloudflared="$("$brew" --prefix)/bin/cloudflared"
  fi
  [[ -x "$cloudflared" ]] || fail 'Không tìm thấy cloudflared có thể chạy.'
}

write_config() {
  cat > "$1" <<EOF
tunnel: $tunnel_id
credentials-file: '${credentials//\'/\'\'}'
ingress:
  - hostname: $hostname
    path: '^/internal(/|$)'
    service: http_status:404
  - hostname: $hostname
    service: http://127.0.0.1:$origin_port
  - service: http_status:404
EOF
}

xml() { printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }

write_plist() {
  cat > "$1" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$cloudflared")</string><string>tunnel</string><string>--no-autoupdate</string>
    <string>--config</string><string>$(xml "$config")</string>
    <string>--metrics</string><string>127.0.0.1:$metrics_port</string>
    <string>run</string><string>$tunnel_id</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>$(xml "$state_dir/tunnel.stdout.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$state_dir/tunnel.stderr.log")</string>
</dict>
</plist>
EOF
}

valid_credentials() {
  local stored_id
  stored_id=$(plutil -extract TunnelID raw -o - -- "$1" 2>/dev/null) || return 1
  [[ "$stored_id" == "$tunnel_id" ]]
}

start() (
  find_cloudflared
  mkdir -p "$state_dir" "$agents_dir"
  local work changed=0 listener
  if [[ "${1:-}" == restart ]]; then changed=1; fi
  work=$(mktemp -d "$state_dir/setup.XXXXXXXX")
  trap 'rm -f -- "$work/tunnel.yml" "$work/agent.plist" "$work/tunnel.json"; rmdir "$work"' EXIT
  write_config "$work/tunnel.yml"
  write_plist "$work/agent.plist"
  "$cloudflared" tunnel --config "$work/tunnel.yml" ingress validate >/dev/null
  plutil -lint "$work/agent.plist" >/dev/null
  if ! valid_credentials "$credentials"; then
    "$cloudflared" tunnel --config "$work/tunnel.yml" token --cred-file "$work/tunnel.json" "$tunnel_id" >/dev/null ||
      fail 'Không khôi phục được thông tin tunnel. Chạy cloudflared tunnel login với tài khoản Cloudflare quản lý tunnel rồi thử lại.'
    valid_credentials "$work/tunnel.json" || fail 'Cloudflare không trả về thông tin kết nối hợp lệ.'
    chmod 600 "$work/tunnel.json"
    mv -f "$work/tunnel.json" "$credentials"
    changed=1
  fi
  listener=$(lsof -nP -iTCP:"$metrics_port" -sTCP:LISTEN -t 2>/dev/null | sort -u || true)
  [[ -z "$listener" || "$listener" == "$(service_pid || true)" ]] ||
    fail "Cổng kiểm tra $metrics_port đang được tiến trình khác sử dụng."
  if ! cmp -s "$work/tunnel.yml" "$config"; then
    mv -f "$work/tunnel.yml" "$config"
    changed=1
  fi
  if ! cmp -s "$work/agent.plist" "$plist"; then
    mv -f "$work/agent.plist" "$plist"
    changed=1
  fi
  launchctl enable "$service"
  if [[ "$changed" == 1 ]]; then unload; fi
  if ! loaded; then
    bootstrap
  elif ! ready; then
    launchctl kickstart -k "$service"
  fi
  local attempt
  for ((attempt=0; attempt<30; attempt++)); do
    if ready; then
      printf '%s đã kết nối Cloudflare. HTTPS https://%s\n' "$tunnel_name" "$hostname"
      return
    fi
    sleep 1
  done
  fail "$tunnel_name chưa kết nối Cloudflare. Xem log: $state_dir/tunnel.stderr.log"
)

stop() {
  launchctl disable "$service"
  unload
  printf '%s đã dừng trên máy này.\n' "$tunnel_name"
}

[[ "$(uname -s)" == Darwin ]] || fail 'Script này dùng launchd trên macOS.'
launchctl print "$domain" >/dev/null 2>&1 || fail 'Hãy chạy script từ tài khoản đang đăng nhập macOS.'
case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) start restart ;;
  status)
    if ready; then
      printf '%s đã kết nối Cloudflare. HTTPS https://%s\n' "$tunnel_name" "$hostname"
    elif loaded; then
      fail "$tunnel_name đã nạp trong launchd nhưng chưa xác nhận kết nối. Chạy start để kiểm tra và khôi phục."
    else
      fail "$tunnel_name đang tắt."
    fi
    ;;
  *) fail "Cách dùng: $0 {start|stop|restart|status}" ;;
esac
