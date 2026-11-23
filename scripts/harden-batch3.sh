#!/bin/bash
# 第 3 批：风险修复
#  R1 8086 只听 127.0.0.1
#  R3 删掉线上那份「等于历史泄漏值」的回退密钥文件
#  R4 journald 加上限
#  R5 watchdog 补全三站 + 日志轮转
set -uo pipefail
TS=$(date +%Y%m%d-%H%M%S)
BK=/opt/backups/sysharden-$TS
mkdir -p "$BK"
cp -p /etc/systemd/system/novel-reader.service "$BK/"
cp -p /etc/systemd/journald.conf                "$BK/"
cp -p /usr/local/bin/novel-reader-watchdog.sh   "$BK/"
cp -p /opt/novel-reader/.secret_key             "$BK/.secret_key.removed"
echo "备份: $BK"

echo
echo "############ R1：8086 改绑 127.0.0.1 ############"
python3 - <<'PY'
import io
p = "/etc/systemd/system/novel-reader.service"
s = io.open(p, encoding="utf-8").read()
anchor = "EnvironmentFile=-/etc/op-secrets/novel-reader.env\n"
add = anchor + """
# 只监听本机回环。原来默认 0.0.0.0，公网可直接访问 8086 并绕过 nginx：
# 丢掉全部安全头（CSP/HSTS/X-Frame-Options），访问也不进 nginx 访问日志。
Environment=HOST=127.0.0.1
"""
if "Environment=HOST=127.0.0.1" in s:
    print("已存在 HOST=127.0.0.1，跳过")
elif anchor not in s:
    raise SystemExit("!! 未找到 EnvironmentFile 行")
else:
    s = s.replace(anchor, add, 1)
    io.open(p, "w", encoding="utf-8").write(s)
    print("已加入 Environment=HOST=127.0.0.1")
PY
grep -n 'HOST' /etc/systemd/system/novel-reader.service

echo
echo "############ R3：删除等于历史泄漏值的回退密钥文件 ############"
echo "删除前内容前 8 位: $(head -c8 /opt/novel-reader/.secret_key)"
rm -f /opt/novel-reader/.secret_key
echo "已删除（备份在 $BK/.secret_key.removed）"
ls -la /opt/novel-reader/.secret_key 2>&1 || echo "确认已不存在"

echo
echo "############ R4：journald 加上限 ############"
python3 - <<'PY'
import io
p = "/etc/systemd/journald.conf"
s = io.open(p, encoding="utf-8").read()
if "SystemMaxUse=200M" in s:
    print("已设置，跳过")
else:
    # 在 [Journal] 段后插入
    marker = "[Journal]\n"
    if marker not in s:
        raise SystemExit("!! 未找到 [Journal]")
    add = marker + """# 站点服务全部 StandardOutput=journal，原来没有任何上限，
# 实测已累积 553 MB。给一个明确上限，超出的旧日志由 journald 自动滚掉。
SystemMaxUse=200M
SystemKeepFree=2G
MaxRetentionSec=30day
"""
    s = s.replace(marker, add, 1)
    io.open(p, "w", encoding="utf-8").write(s)
    print("已加入 SystemMaxUse=200M / SystemKeepFree=2G / MaxRetentionSec=30day")
PY
grep -vE '^\s*#|^\s*$' /etc/systemd/journald.conf

echo
echo "############ R5：watchdog 补全三站 + 轮转 ############"
cat > /usr/local/bin/novel-reader-watchdog.sh <<'WATCHDOG'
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
WATCHDOG
chmod 755 /usr/local/bin/novel-reader-watchdog.sh
bash -n /usr/local/bin/novel-reader-watchdog.sh && echo "watchdog 语法 OK"

cat > /etc/logrotate.d/novel-reader-watchdog <<'LR'
/var/log/novel-reader-watchdog.log {
    weekly
    rotate 8
    compress
    delaycompress
    missingok
    notifempty
    create 0644 root root
}
LR
logrotate -d /etc/logrotate.d/novel-reader-watchdog 2>&1 | tail -3

echo
echo "############ 应用变更 ############"
systemctl daemon-reload && echo "daemon-reload OK"
systemctl restart systemd-journald && echo "journald restarted"
systemctl restart novel-reader && echo "novel-reader restarted"
sleep 3
systemctl is-active novel-reader

echo
echo "############ 验证 ############"
echo "--- 绑定地址（应为 127.0.0.1:8086）"
ss -lntp 2>/dev/null | grep ':8086 '
echo "--- 本机仍可访问"
curl -s -o /dev/null -w '  127.0.0.1:8086/health -> %{http_code}\n' http://127.0.0.1:8086/health
curl -s -o /dev/null -w '  127.0.0.1:8086/        -> %{http_code}\n' http://127.0.0.1:8086/
echo "--- 公网 8086 应不通"
curl -s -o /dev/null -w '  公网 8086 -> %{http_code} (expect 000)\n' --max-time 6 http://121.196.215.246:8086/
echo "--- 经 nginx 仍正常"
for u in / /stylecheck/ /edit.html /storyrelay/ /qa/ /tagbattle/ /health; do
  printf '  %-16s ' "$u"; curl -s -o /dev/null -w '%{http_code}\n' "https://www.opliterature.com$u"
done
echo "--- 回退密钥文件已删，且服务仍用 env（会话仍可签发）"
ls /opt/novel-reader/.secret_key 2>&1 || echo "  文件不存在 ✓"
echo "--- journal 上限"
systemctl restart systemd-journald
journalctl --disk-usage
echo "--- watchdog 手动跑一次"
bash /usr/local/bin/novel-reader-watchdog.sh; echo "watchdog 退出码: $?"
tail -3 /var/log/novel-reader-watchdog.log 2>/dev/null || echo "(日志无新条目 = 全部健康)"
echo "--- 服务状态"
systemctl is-active novel-reader story-relay tag-battle ai-qa-assistant nginx
echo "--- 告警"
journalctl -u novel-reader --since '-5 min' -p warning --no-pager | tail -5
