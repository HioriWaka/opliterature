#!/bin/bash
# 从线上把「仓库缺的资产」拉下来打包，用于本地同步入库
set -uo pipefail
OUT=/tmp/repo-assets
rm -rf "$OUT"; mkdir -p "$OUT/content" "$OUT/covers" "$OUT/ann"

echo "=== 1. 正文（线上 20 部）==="
cp /opt/novel-reader/assets/content/*.json "$OUT/content/" 2>/dev/null
echo "  content: $(ls "$OUT/content" | wc -l) 个 / $(du -sh "$OUT/content" | cut -f1)"
ls "$OUT/content" | sed 's/^/    /'

echo
echo "=== 2. 封面（线上 20 张，已归档 18 张孤儿）==="
cp /opt/novel-reader/assets/covers/* "$OUT/covers/" 2>/dev/null
echo "  covers: $(ls "$OUT/covers" | wc -l) 个 / $(du -sh "$OUT/covers" | cut -f1)"

echo
echo "=== 3. 公告图（线上 13 张）==="
cp /opt/novel-reader/assets/ann/* "$OUT/ann/" 2>/dev/null
echo "  ann: $(ls "$OUT/ann" | wc -l) 个 / $(du -sh "$OUT/ann" | cut -f1)"

echo
echo "=== 4. novel-data.js（线上权威版）==="
cp /opt/novel-reader/assets/novel-data.js "$OUT/"
echo "  大小: $(stat -c %s "$OUT/novel-data.js") 字节"

echo
echo "=== 5. 运行态数据快照（仅供参考，不入库）==="
mkdir -p "$OUT/state"
for f in /var/lib/novel-reader/*.json; do
  cp "$f" "$OUT/state/" 2>/dev/null
done
ls -la "$OUT/state" | sed 's/^/    /'

echo
echo "=== 6. 打包 ==="
cd /tmp && tar czf /tmp/repo-assets.tar.gz repo-assets
ls -la /tmp/repo-assets.tar.gz
echo "文件数: $(tar tzf /tmp/repo-assets.tar.gz | grep -v '/$' | wc -l)"
