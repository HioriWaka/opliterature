#!/bin/bash
# 第 4 批 D：四站切 gunicorn + 补齐 systemd 加固
# 最简形态：只加加固与 gunicorn，不动其余字段（避免覆盖原有 EnvironmentFile 路径等）
set -uo pipefail
TS=$(date +%Y%m%d-%H%M%S)
BK=/opt/backups/wsgi-$TS
mkdir -p "$BK"
for s in novel-reader story-relay tag-battle ai-qa-assistant; do
  cp -p "/etc/systemd/system/$s.service" "$BK/" 2>/dev/null
done
echo "备份: $BK"
echo "--- 各站原 EnvironmentFile"
grep -H 'EnvironmentFile' /etc/systemd/system/{novel-reader,story-relay,tag-battle,ai-qa-assistant}.service

GUNI='/usr/bin/python3 -m gunicorn'
COMMON_ARGS='--workers 1 --threads 8 --graceful-timeout 30 --access-logfile - --error-logfile - --log-level info'

gen() {
  local name="$1" desc="$2" dir="$3" bind="$4" tout="$5" rw="$6" pre="$7"
  cat > "/etc/systemd/system/$name.service" <<UNIT
[Unit]
Description=$desc
After=network.target

[Service]
Type=simple
User=admin
WorkingDirectory=$dir
EnvironmentFile=-/etc/op-secrets/$name.env

# 原来跑的是 Flask 开发服务器（app.run）：没有优雅重启、没有超时控制，
# 改一行代码重启就是「全部 502 几秒」。换成 gunicorn。
# --workers 必须是 1：四个站都有进程内状态（novel-reader 的 LOCK 与整份 JSON
# 读改写、tag-battle 的 games/rooms 字典、ai-qa 的 _ID_CACHE、story-relay 的
# _MAIN_CACHE），多 worker 会直接算错或丢数据。并发靠 threads 承接。
ExecStart=$GUNI \\
    --chdir $dir \\
    --bind $bind \\
    --workers 1 --threads 8 \\
    --timeout $tout --graceful-timeout 30 \\
    --access-logfile - --error-logfile - \\
    --log-level info \\
    app:app
$pre
Restart=always
RestartSec=3

StandardOutput=journal
StandardError=journal

# 基础加固：原来这四个 unit 一条都没有（只有 novel-reader 有）。
# ProtectSystem=full 让 /usr /boot /etc 只读，站点只保留自己的写权限。
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=read-only
ReadWritePaths=$rw

[Install]
WantedBy=multi-user.target
UNIT
  echo "  已写 $name.service"
}

echo
echo "=== novel-reader ==="
gen novel-reader \
  "Novel Reader (static + Flask API, gunicorn 127.0.0.1:8086)" \
  "/opt/novel-reader" "127.0.0.1:8086" 120 \
  "/opt/novel-reader /var/lib/novel-reader" \
  "
# 启动前补一次 UID：这段原来写在 if __name__ == \"__main__\" 里，
# gunicorn 通过 import 加载模块，永远不走 __main__，必须单独跑一次。
ExecStartPre=/usr/bin/python3 -c 'import app; app.ensure_uids()'
"

echo "=== story-relay（APP_BASE 来自 env，DispatcherMiddleware 在模块级已生效）==="
gen story-relay \
  "Story Relay (Flask + SQLite, gunicorn 127.0.0.1:8088)" \
  "/opt/story-relay" "127.0.0.1:8088" 120 \
  "/opt/story-relay" ""

echo "=== tag-battle ==="
gen tag-battle \
  "Tag Battle (Flask + SQLite, gunicorn 127.0.0.1:8087)" \
  "/opt/tag-battle" "127.0.0.1:8087" 120 \
  "/opt/tag-battle" ""

echo "=== ai-qa-assistant（SSE 上游，超时放宽到 300s）==="
gen ai-qa-assistant \
  "AI QA Assistant (Flask + SSE, gunicorn 127.0.0.1:5077)" \
  "/opt/ai-qa-assistant" "127.0.0.1:5077" 300 \
  "/opt/ai-qa-assistant" ""

echo
echo "=== 校验 unit 语法 ==="
systemd-analyze verify /etc/systemd/system/{novel-reader,story-relay,tag-battle,ai-qa-assistant}.service 2>&1 | head -10 || true
systemctl daemon-reload && echo "daemon-reload OK"

echo
echo "=== 逐个切换 ==="
switch_one() {
  local name="$1" port="$2" path="$3"
  echo "--- $name"
  systemctl restart "$name"
  sleep 4
  printf '    is-active: %s\n' "$(systemctl is-active "$name")"
  printf '    bind:      %s\n' "$(ss -lntp 2>/dev/null | grep ":$port " | awk '{print $4}' | head -1)"
  printf '    probe:     %s\n' "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port$path")"
  printf '    gunicorn:  %s 个进程\n' "$(pgrep -af '(gunicorn|python3 -m gunicorn)' | grep -c ":$port" || echo 0)"
  journalctl -u "$name" --since '-1 min' -p warning --no-pager 2>/dev/null | tail -2 | sed 's/^/      /'
}
switch_one novel-reader     8086 /health
switch_one story-relay      8088 /healthz
switch_one tag-battle       8087 /api/health
switch_one ai-qa-assistant  5077 /health

echo
echo "=== 全站探活 ==="
for u in / /stylecheck/ /edit.html /storyrelay/ /qa/ /tagbattle/ /health /api/data /api/data-version; do
  printf '  %-20s ' "$u"; curl -s -o /dev/null -w '%{http_code}\n' "https://www.opliterature.com$u"
done

echo
echo "=== 缓存头仍分四档（gunicorn 下）==="
for u in "/assets/app.js" "/assets/covers/ye-shi-xi-de-tui.jpg" "/assets/content/ye-shi-xi-de-tui.json" "/" "/api/me"; do
  printf '  %-44s ' "$u"
  curl -sI "https://www.opliterature.com$u" | grep -i '^cache-control' | tr -d '\r' | sed 's/.*: //'
done

echo
echo "=== UID 补齐检查 ==="
python3 - <<'PY'
import json
d = json.load(open("/var/lib/novel-reader/accounts.json", encoding="utf-8"))
missing = [u for u, a in d.items() if isinstance(a, dict) and not a.get("uid")]
print("账号数 %d，缺 uid %d" % (len(d), len(missing)))
PY

echo
echo "=== 服务总览 ==="
systemctl is-active novel-reader story-relay tag-battle ai-qa-assistant nginx novel-reader-watchdog.timer
echo
echo "=== 告警 ==="
for s in novel-reader story-relay tag-battle ai-qa-assistant; do
  printf '  %-18s ' "$s"
  journalctl -u "$s" --since '-5 min' -p warning --no-pager 2>/dev/null | grep -v 'No entries' | head -2 || echo "无"
done
echo
echo "=== 磁盘 ==="
df -h / | tail -1
