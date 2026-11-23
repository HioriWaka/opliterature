#!/bin/bash
# 把线上「唯一真相」导出成本地可入库的快照（O3 修漂移 + O2 部署脚本入库）
set -uo pipefail
OUT=/tmp/repo-sync
rm -rf "$OUT"; mkdir -p "$OUT"

echo "=== 1. systemd unit（四个，全部改成了 gunicorn）==="
mkdir -p "$OUT/etc/systemd/system"
for s in novel-reader story-relay tag-battle ai-qa-assistant; do
  cp /etc/systemd/system/$s.service "$OUT/etc/systemd/system/"
  echo "  $s.service $(wc -l < /etc/systemd/system/$s.service) 行"
done
echo "--- 已停用的 novel-reader-api（保留 unit 文件本身，标注 disabled）"
cp /etc/systemd/system/novel-reader-api.service "$OUT/etc/systemd/system/" 2>/dev/null && echo "  已复制"

echo
echo "=== 2. watchdog（新增文件）==="
mkdir -p "$OUT/usr/local/bin"
cp /usr/local/bin/novel-reader-watchdog.sh "$OUT/usr/local/bin/"
cp /etc/systemd/system/novel-reader-watchdog.service "$OUT/etc/systemd/system/" 2>/dev/null
cp /etc/systemd/system/novel-reader-watchdog.timer   "$OUT/etc/systemd/system/" 2>/dev/null
cp /etc/logrotate.d/novel-reader-watchdog "$OUT/etc/logrotate.d/novel-reader-watchdog" 2>/dev/null \
  || { mkdir -p "$OUT/etc/logrotate.d"; cp /etc/logrotate.d/novel-reader-watchdog "$OUT/etc/logrotate.d/"; }
ls -la "$OUT/usr/local/bin/" "$OUT/etc/systemd/system/" "$OUT/etc/logrotate.d/"

echo
echo "=== 3. nginx（现役配置 + 限流块 + 片段 + 日志轮转）==="
mkdir -p "$OUT/etc/nginx/sites-available" "$OUT/etc/nginx/conf.d" "$OUT/etc/nginx/snippets"
cp /etc/nginx/sites-available/novel-reader "$OUT/etc/nginx/sites-available/"
cp /etc/nginx/conf.d/op-limit.conf            "$OUT/etc/nginx/conf.d/"
cp /etc/nginx/snippets/op-proxy.conf          "$OUT/etc/nginx/snippets/" 2>/dev/null
echo "  sites-available/novel-reader: $(wc -l < /etc/nginx/sites-available/novel-reader) 行"
echo "  conf.d/op-limit.conf:        $(wc -l < /etc/nginx/conf.d/op-limit.conf) 行（已删 op_page）"
echo "  snippets/op-proxy.conf:      $(wc -l < /etc/nginx/snippets/op-proxy.conf) 行"

echo
echo "=== 4. 站点代码（现役 10 个文件）==="
mkdir -p "$OUT/opt/novel-reader/assets"
for f in app.py index.html edit.html stylecheck.html stylematch.py searchindex.py requirements.txt; do
  cp "/opt/novel-reader/$f" "$OUT/opt/novel-reader/"
done
for f in app.js style.css api.js edit.js edit.css novel-data.js stylecheck.js stylecheck.css \
         palette.css theme.js sitenav.js sitenav.css favicon.svg opgirl-avatar.jpg; do
  [ -f "/opt/novel-reader/assets/$f" ] && cp "/opt/novel-reader/assets/$f" "$OUT/opt/novel-reader/assets/"
done
echo "  $(find "$OUT/opt/novel-reader" -maxdepth 2 -type f | wc -l) 个文件"

echo
echo "=== 5. 运行态数据（只作线上快照参考，不入库）==="
ls -la /var/lib/novel-reader/*.json | sed 's/^/  /'

echo
echo "=== 6. 打包 ==="
cd /tmp && tar czf /tmp/repo-sync.tar.gz repo-sync
ls -la /tmp/repo-sync.tar.gz
echo "包内文件数: $(tar tzf /tmp/repo-sync.tar.gz | grep -v '/$' | wc -l)"
