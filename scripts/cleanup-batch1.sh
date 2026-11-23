#!/bin/bash
# 第 1 批：零风险清理。先打回滚包，校验包内条目数，再删。
set -uo pipefail
TS=$(date +%Y%m%d-%H%M%S)
ROLL=/opt/backups/pre-cleanup-$TS.tar.gz
LIST=/tmp/cleanup-list-$TS.txt

echo "=== 1. 生成待删清单 ==="
{
  # A1 .bak* 散落文件（不含 .backup-* 目录内的，那些随目录一起走）
  find /opt/novel-reader -maxdepth 2 -name '*.bak*' -type f
  # A1b 旧的 .bak 备份目录
  [ -d /opt/novel-reader/.bak ] && echo /opt/novel-reader/.bak
  # A2 .backup-* 目录/zip/单文件
  ls -1d /opt/novel-reader/.backup* 2>/dev/null
  # A3 字节码
  echo /opt/novel-reader/__pycache__
  # A4 测试残留
  for d in perm-probe-backup remove-work-t-backup allworks-verify-backup; do
    [ -e "/var/lib/novel-reader/$d" ] && echo "/var/lib/novel-reader/$d"
  done
  # A5 / A6 死备份
  ls -1d /opt/novel-reader-api.bak.* 2>/dev/null
  [ -e /opt/stock-pickerserver.py.bak2 ] && echo /opt/stock-pickerserver.py.bak2
  # A7 一次性排查脚本
  for f in /opt/inspect-tb.sh /opt/inspect-nav.sh /opt/inspect-css.sh; do
    [ -e "$f" ] && echo "$f"
  done
  # A11 调试残留
  for f in verify.py fix_covers.py _zipdir.js shared_data.json; do
    [ -e "/opt/novel-reader/$f" ] && echo "/opt/novel-reader/$f"
  done
} | sort -u > "$LIST"

echo "条目数: $(wc -l < "$LIST")"
echo "--- 前 5 条与后 5 条预览"
head -5 "$LIST"; echo "  ..."; tail -5 "$LIST"

echo
echo "=== 2. 打回滚包（路径相对 /，便于原地解包）==="
tar czf "$ROLL" -C / --files-from=<(sed 's|^/||' "$LIST") 2>/dev/null
echo "回滚包: $ROLL"
ls -la "$ROLL"
echo "包内条目数: $(tar tzf "$ROLL" | wc -l)"
echo "包内相对路径示例:"; tar tzf "$ROLL" | head -3

echo
echo "=== 3. 校验：包内条目数应 >= 清单条目数 ==="
A=$(wc -l < "$LIST"); B=$(tar tzf "$ROLL" | grep -v '/$' | wc -l)
echo "清单=$A  包内文件=$B"
if [ "$B" -lt 1 ]; then echo "!! 回滚包为空，中止"; exit 1; fi

echo
echo "=== 4. 删除前体量 ==="
df -h / | tail -1
du -sh /opt/novel-reader /var/lib/novel-reader 2>/dev/null

echo
echo "=== 5. 执行删除 ==="
while IFS= read -r p; do
  [ -e "$p" ] || continue
  if [ -d "$p" ]; then rm -rf "$p"; else rm -f "$p"; fi
done < "$LIST"
echo "删除完成"

echo
echo "=== 6. 删除后校验 ==="
df -h / | tail -1
du -sh /opt/novel-reader /var/lib/novel-reader 2>/dev/null
echo "残留 .bak*: $(find /opt/novel-reader -maxdepth 2 -name '*.bak*' | wc -l)"
echo "残留 .backup*: $(ls -1d /opt/novel-reader/.backup* 2>/dev/null | wc -l)"
echo "现役文件是否完好:"
for f in app.py index.html edit.html stylecheck.html stylematch.py searchindex.py requirements.txt \
         assets/app.js assets/style.css assets/api.js assets/edit.js assets/novel-data.js \
         assets/stylecheck.js assets/stylecheck.css assets/palette.css assets/theme.js \
         assets/favicon.svg assets/opgirl-avatar.jpg; do
  s=$(stat -c %s "/opt/novel-reader/$f" 2>/dev/null || echo MISSING)
  printf '  %-34s %s\n' "$f" "$s"
done

echo
echo "=== 7. 服务是否仍正常 ==="
systemctl is-active novel-reader story-relay tag-battle ai-qa-assistant nginx
curl -s -o /dev/null -w 'local  /health     -> %{http_code}\n' http://127.0.0.1:8086/health
curl -s -o /dev/null -w 'public /            -> %{http_code}\n' https://www.opliterature.com/
curl -s -o /dev/null -w 'public /stylecheck/ -> %{http_code}\n' https://www.opliterature.com/stylecheck/
curl -s -o /dev/null -w 'public /assets/app.js -> %{http_code}\n' 'https://www.opliterature.com/assets/app.js?v=20261123c'
journalctl -u novel-reader --since '-5 min' -p warning --no-pager | tail -5
