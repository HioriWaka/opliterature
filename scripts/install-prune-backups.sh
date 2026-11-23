#!/bin/bash
# 安装备份保留策略：/usr/local/bin/op-prune-backups + weekly timer
set -uo pipefail
cat > /usr/local/bin/op-prune-backups <<'PRUNE'
#!/bin/bash
# 备份保留策略（由 _tmp_test/prune_backups.sh 固化而来）
#   /opt/backups   最近 30 天全留（近期改动的回滚点），更早的每月留最新 1 条
#   content-backups 保留 14 天（每章改写的自动存档，量大）
set -uo pipefail
NOW=$(date +%s); KEEP_DAYS=30; CUT=$((NOW - KEEP_DAYS*86400))
LOG=/var/log/op-prune-backups.log
exec >> "$LOG" 2>&1
echo "=== $(date '+%F %T') ==="

: > /tmp/_all.txt
for n in $(ls -1 /opt/backups 2>/dev/null); do
  p="/opt/backups/$n"; [ -e "$p" ] || continue
  echo "$(stat -c %Y "$p")|$n" >> /tmp/_all.txt
done
sort -t'|' -k1,1nr /tmp/_all.txt -o /tmp/_all.txt

: > /tmp/_del.txt
declare -A seen_month
while IFS='|' read -r m n; do
  if [ "$m" -ge "$CUT" ]; then
    continue
  fi
  mon=$(date -d "@$m" +%Y-%m)
  if [ -z "${seen_month[$mon]:-}" ]; then seen_month[$mon]=1
  else echo "$n" >> /tmp/_del.txt; fi
done < /tmp/_all.txt

n=0
while read -r name; do
  [ -n "$name" ] && rm -rf "/opt/backups/$name" && n=$((n+1)) && echo "  rm backups/$name"
done < /tmp/_del.txt

b=$(du -sm /var/lib/novel-reader/content-backups 2>/dev/null | cut -f1)
d=$(find /var/lib/novel-reader/content-backups -maxdepth 1 -type f -mtime +14 2>/dev/null | wc -l)
find /var/lib/novel-reader/content-backups -maxdepth 1 -type f -mtime +14 -delete 2>/dev/null
a=$(du -sm /var/lib/novel-reader/content-backups 2>/dev/null | cut -f1)
echo "  /opt/backups 删除 $n 条；content-backups 删 $d 个（${b}M -> ${a}M）"
echo "  现在: /opt/backups $(du -sh /opt/backups | cut -f1) / $(ls -1 /opt/backups | wc -l) 条"
PRUNE
chmod 755 /usr/local/bin/op-prune-backups
echo "已装 /usr/local/bin/op-prune-backups"

cat > /etc/systemd/system/op-prune-backups.service <<'UNIT'
[Unit]
Description=OP 站点备份保留策略（/opt/backups + content-backups）
After=network.target

[Service]
Type=oneshot
User=root
ExecStart=/usr/local/bin/op-prune-backups
StandardOutput=journal
StandardError=journal
UNIT

cat > /etc/systemd/system/op-prune-backups.timer <<'UNIT'
[Unit]
Description=每周执行一次 OP 站点备份保留策略

[Timer]
OnCalendar=weekly
Persistent=true
RandomizedDelaySec=1800

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now op-prune-backups.timer
echo "--- timer 状态"
systemctl is-enabled op-prune-backups.timer
systemctl list-timers op-prune-backups.timer --no-pager | head -3

echo
echo "=== 先手动跑一次（会真删 content-backups 里 14 天前的）==="
systemctl start op-prune-backups
sleep 2
journalctl -u op-prune-backups --since '-2 min' --no-pager | tail -8

echo
echo "=== 结果 ==="
printf '  /opt/backups:    %s（%s 条）\n' "$(du -sh /opt/backups | cut -f1)" "$(ls -1 /opt/backups | wc -l)"
printf '  content-backups: %s（%s 个）\n' \
  "$(du -sh /var/lib/novel-reader/content-backups 2>/dev/null | cut -f1)" \
  "$(ls /var/lib/novel-reader/content-backups 2>/dev/null | wc -l)"
df -h / | tail -1
