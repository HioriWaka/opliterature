#!/bin/bash
# OP文学社站点自愈探针（每 3 分钟由 novel-reader-watchdog.timer 触发）
#
# 覆盖范围：主站(8086) + story-relay(8088) + tag-battle(8087) + ai-qa(5077) + nginx。
# 原来只探主站与 nginx，另外三个站挂了没有任何人知道。
set -u
LOG=/var/log/novel-reader-watchdog.log
TS="$(date +'%Y-%m-%d %H:%M:%S')"

port_open() {
  timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null
}

http_ok() {
  local code
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 6 "$@" 2>/dev/null || echo 000)
  # 2xx 与 3xx 视为存活；4xx/5xx/000 视为异常
  case "${code:0:1}" in 2|3) return 0 ;; *) return 1 ;; esac
}

alert_restart() {
  local svc="$1" reason="$2"
  echo "$TS [WATCHDOG] $svc 异常($reason)，执行重启" >> "$LOG"
  logger -t novel-watchdog "$svc 异常($reason)，执行重启"
  systemctl restart "$svc"
  sleep 4
}

probe_site() {
  # $1=服务名 $2=端口 $3=探活路径
  local svc="$1" port="$2" path="$3"
  if ! port_open 127.0.0.1 "$port"; then
    alert_restart "$svc" "${port}未监听"
  elif ! http_ok "http://127.0.0.1:${port}${path}"; then
    alert_restart "$svc" "${port}${path} 非2xx"
  fi
}

# 主站：/health 是专门的探活端点，比 / 更轻也更准确
probe_site novel-reader.service     8086 /health
# 另外三站各自的健康端点
probe_site story-relay.service      8088 /healthz
probe_site tag-battle.service       8087 /api/health
probe_site ai-qa-assistant.service  5077 /health

# nginx：进程存活 + 80 端口
if ! systemctl is-active --quiet nginx; then
  alert_restart nginx "nginx 非 active"
elif ! port_open 127.0.0.1 80; then
  alert_restart nginx "80未监听"
fi

# 443 只记录不重启：重启 nginx 会掐掉 WebSocket
if port_open 127.0.0.1 443; then
  if ! http_ok -k https://127.0.0.1/; then
    echo "$TS [WATCHDOG] nginx 443 probe not 2xx (log only, do NOT restart: it kills WebSocket)" >> "$LOG"
  fi
fi
