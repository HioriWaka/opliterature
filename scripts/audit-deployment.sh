#!/bin/bash
# 全部优化完成后的最终盘点
set -uo pipefail
echo "############ 磁盘 ############"
df -h / | tail -1
echo "--- /opt 一级目录"
du -sh /opt/* 2>/dev/null | sort -hr | head -14
echo "--- 本站四个目录"
for d in /opt/novel-reader /opt/story-relay /opt/tag-battle /opt/ai-qa-assistant /var/lib/novel-reader; do
  printf '  %-28s %s\n' "$d" "$(du -sh $d 2>/dev/null | cut -f1)"
done
echo "--- 备份与日志"
printf '  %-28s %s\n' "/opt/backups" "$(du -sh /opt/backups | cut -f1)（$(ls -1 /opt/backups | wc -l) 条）"
printf '  %-28s %s\n' "/var/lib/.../content-backups" "$(du -sh /var/lib/novel-reader/content-backups 2>/dev/null | cut -f1)（$(ls /var/lib/novel-reader/content-backups 2>/dev/null | wc -l) 个）"
journalctl --disk-usage | sed 's/^/  /'
printf '  %-28s %s\n' "/var/log/journal" "$(du -sh /var/log/journal 2>/dev/null | cut -f1)"

echo
echo "############ 服务与端口 ############"
systemctl is-active novel-reader story-relay tag-battle ai-qa-assistant nginx novel-reader-watchdog.timer | paste -sd' ' -
echo "--- novel-reader-api（应 disabled/inactive）"
printf '  is-enabled: %s  is-active: %s\n' "$(systemctl is-enabled novel-reader-api 2>&1)" "$(systemctl is-active novel-reader-api 2>&1)"
echo "--- 监听地址"
ss -lntp 2>/dev/null | grep -E ':(80|443|8086|8087|8088|5077|8085)\s' | awk '{print "  " $4 "  " $6}' | sort

echo
echo "############ 公网暴露面（应全部不通，除 80/443）############"
for p in 8085 8086 8087 8088 5077; do
  printf '  %-6s ' "$p"
  curl -s -o /dev/null -w '%{http_code} (000=不通)\n' --max-time 4 "http://121.196.215.246:$p/"
done
echo "  80/443 应通:"
curl -s -o /dev/null -w '    80  -> %{http_code}\n' --max-time 5 http://www.opliterature.com/
curl -s -o /dev/null -w '    443 -> %{http_code}\n' --max-time 5 https://www.opliterature.com/

echo
echo "############ 全站探活 ############"
for u in / /stylecheck/ /edit.html /storyrelay/ /qa/ /tagbattle/ /health /api/data /assets/favicon.svg; do
  printf '  %-22s ' "$u"; curl -s -o /dev/null -w '%{http_code}\n' "https://www.opliterature.com$u"
done

echo
echo "############ 安全头 ############"
curl -sI https://www.opliterature.com/ | grep -iE 'content-security-policy|strict-transport|x-frame|x-content-type|referrer-policy' | tr -d '\r' | sed 's/^/  /'

echo
echo "############ 缓存分档 ############"
for u in "/assets/app.js" "/assets/covers/ye-shi-xi-de-tui.jpg" "/assets/content/ye-shi-xi-de-tui.json" "/" "/api/me"; do
  printf '  %-44s ' "$u"
  curl -sI "https://www.opliterature.com$u" | grep -i '^cache-control' | tr -d '\r' | sed 's/.*: //'
done

echo
echo "############ 限流 ############"
printf '  /api/login 12 连击: '
for i in $(seq 1 12); do curl -s -o /dev/null -w '%{http_code} ' -X POST -H 'Content-Type: application/json' -d '{}' https://www.opliterature.com/api/login; done; echo

echo
echo "############ 站点冗余残留 ############"
echo "  .bak*:      $(find /opt/novel-reader -maxdepth 2 -name '*.bak*' 2>/dev/null | wc -l)"
echo "  .backup*:   $(ls -1d /opt/novel-reader/.backup* 2>/dev/null | wc -l)"
echo "  venv:       $(ls -1d /opt/*/venv 2>/dev/null | wc -l) 个（story-relay/tag-battle/ai-qa 已删）"
echo "  死配置:     sites-available=$(ls -1 /etc/nginx/sites-available | wc -l) 个, conf.d=$(ls -1 /etc/nginx/conf.d | wc -l) 个"
ls -1 /etc/nginx/sites-available /etc/nginx/conf.d | sed 's/^/    /'

echo
echo "############ 告警 ############"
for s in novel-reader story-relay tag-battle ai-qa-assistant nginx; do
  printf '  %-18s ' "$s"
  journalctl -u "$s" --since '-10 min' -p warning --no-pager 2>/dev/null | grep -v 'No entries' | wc -l | sed 's/$/ 条 warning/'
done
