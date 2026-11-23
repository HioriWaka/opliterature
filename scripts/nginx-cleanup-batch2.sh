#!/bin/bash
# 第 2 批：nginx 配置清理。全部先归档到 /etc/nginx/archive/<TS>/，再删。
set -uo pipefail
TS=$(date +%Y%m%d-%H%M%S)
ARC=/etc/nginx/archive/$TS
mkdir -p "$ARC/sites-available" "$ARC/conf.d"

echo "=== 1. 归档待删配置 ==="
for f in /etc/nginx/sites-available/novel-reader.bak.* \
         /etc/nginx/sites-available/novel-reader.bak-qa-* \
         /etc/nginx/sites-available/gaokao.bak.* \
         /etc/nginx/sites-available/opliterature \
         /etc/nginx/conf.d/8084.conf.bak \
         /etc/nginx/conf.d/8084.conf.bak.* \
         /etc/nginx/conf.d/8084.conf.disabled \
         /etc/nginx/conf.d/valuation.conf; do
  [ -e "$f" ] || continue
  case "$f" in
    */sites-available/*) cp -p "$f" "$ARC/sites-available/" ;;
    */conf.d/*)          cp -p "$f" "$ARC/conf.d/" ;;
  esac
done
# 同时归档现役两份配置（改之前的原样）
cp -p /etc/nginx/sites-available/novel-reader "$ARC/sites-available/novel-reader.orig"
cp -p /etc/nginx/conf.d/op-limit.conf          "$ARC/conf.d/op-limit.conf.orig"
echo "归档目录: $ARC"
find "$ARC" -type f | sed 's/^/  /'

echo
echo "=== 2. 删除 sites-available 里的 4 份 bak + 未启用的 opliterature + gaokao.bak ==="
rm -f /etc/nginx/sites-available/novel-reader.bak.* \
      /etc/nginx/sites-available/novel-reader.bak-qa-* \
      /etc/nginx/sites-available/gaokao.bak.* \
      /etc/nginx/sites-available/opliterature
ls -la /etc/nginx/sites-available/

echo
echo "=== 3. 删除 conf.d 里 8084 三份残留 + 空的 valuation.conf ==="
rm -f /etc/nginx/conf.d/8084.conf.bak \
      /etc/nginx/conf.d/8084.conf.bak.20260715-220354 \
      /etc/nginx/conf.d/8084.conf.disabled \
      /etc/nginx/conf.d/valuation.conf
ls -la /etc/nginx/conf.d/

echo
echo "=== 4. 删掉 op-limit.conf 里从未被引用的 op_page zone（第 12-13 行）==="
python3 - <<'PY'
import io
p = "/etc/nginx/conf.d/op-limit.conf"
s = io.open(p, encoding="utf-8").read()
old = """# 普通页面与静态资源：给一个宽松的突发上限，防止被单个 IP 拖死
limit_req_zone $binary_remote_addr zone=op_page:10m rate=30r/s;

"""
if old not in s:
    raise SystemExit("!! op_page 块未匹配，中止")
s = s.replace(old, "")
io.open(p, "w", encoding="utf-8").write(s)
print("op-limit.conf 已移除 op_page 定义")
PY
grep -c 'op_page' /etc/nginx/conf.d/op-limit.conf || echo "op_page 引用数: 0"
echo "--- 现内容"
cat -n /etc/nginx/conf.d/op-limit.conf

echo
echo "=== 5. 删掉 novel-reader 里的 /dtc 注释块（101-111 行）==="
python3 - <<'PY'
import io
p = "/etc/nginx/sites-available/novel-reader"
lines = io.open(p, encoding="utf-8").read().split("\n")
# 定位：从含 "DTC game" 的注释行开始，到 "X-Forwarded-Prefix \"/dtc\"" 那行结束，
# 再吃掉其后一个空行
start = next(i for i, l in enumerate(lines) if "DTC game" in l)
end = next(i for i, l in enumerate(lines) if '/dtc"' in l and "X-Forwarded-Prefix" in l)
# 吃掉紧跟的 "}" 注释行
if lines[end + 1].strip().startswith("# }"):
    end += 1
# 吃掉后面的空行
while end + 1 < len(lines) and lines[end + 1].strip() == "":
    end += 1
print("删除行范围: %d..%d（1-based）" % (start + 1, end + 1))
print("首行:", lines[start])
print("末行:", lines[end])
del lines[start:end + 1]
io.open(p, "w", encoding="utf-8").write("\n".join(lines))
PY
echo "--- 删后 /dtc 引用数: $(grep -c 'dtc' /etc/nginx/sites-available/novel-reader || echo 0)"
echo "--- 现役配置行数: $(wc -l < /etc/nginx/sites-available/novel-reader)"

echo
echo "=== 6. nginx -t ==="
nginx -t 2>&1

echo
echo "=== 7. reload ==="
systemctl reload nginx && echo "reload OK"
systemctl is-active nginx

echo
echo "=== 8. 全站探活（清理后）==="
for u in / /stylecheck/ /edit.html /storyrelay/ /qa/ /tagbattle/ /health /assets/app.js /api/data-version; do
  printf '  %-24s ' "$u"
  curl -s -o /dev/null -w '%{http_code}\n' "https://www.opliterature.com$u"
done
echo "--- 已删的 /dtc 应 404"
curl -s -o /dev/null -w '  /dtc/ -> %{http_code}\n' https://www.opliterature.com/dtc/
echo "--- 限流仍生效（打 12 次 /api/login 应出现 429）"
for i in $(seq 1 12); do
  printf '%s ' "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' https://www.opliterature.com/api/login)"
done; echo
echo "--- 安全头仍在"
curl -sI https://www.opliterature.com/ | grep -iE 'content-security-policy|strict-transport|x-frame|x-content-type|referrer-policy' | tr -d '\r'

echo
echo "=== 9. 错误日志 ==="
tail -5 /var/log/nginx/error.log
