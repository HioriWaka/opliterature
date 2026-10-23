import json, urllib.request, urllib.error, os, subprocess

B = "http://localhost:8082"
def get(path):
    return json.load(urllib.request.urlopen(B + path))

print("== novel-data.js 首屏体积（应 ~25KB，非 2.1MB）==")
print("size:", os.path.getsize("/opt/novel-reader/assets/novel-data.js"), "bytes")

print("\n== /api/data（轻量目录，应无 paras）==")
toc = get("/api/data")
print("works:", len(toc["works"]))
w0 = toc["works"][0]
print("first work keys:", sorted(w0.keys()))
c0 = w0["chapters"][0]
print("chapter keys:", sorted(c0.keys()), "| has paras?", "paras" in c0, "| paraCount:", c0.get("paraCount"))
wid = w0["id"]
print("first wid:", wid)

print("\n== /api/content/<wid>（按需正文）==")
ct = get("/api/content/" + wid)
print("type:", type(ct).__name__, "| chapters:", len(ct), "| ch1 paras:", len(ct[0]))
assert isinstance(ct, list) and isinstance(ct[0], list), "content 格式应为 章节paras 的数组"

print("\n== POST /api/work/<wid>（增量改标题，不动其他作品）==")
w = json.loads(json.dumps(w0))
for i, c in enumerate(w["chapters"]):
    c.pop("paraCount", None); c.pop("charCount", None)
    c["paras"] = ct[i]
w["title"] = "__TEST_TITLE__"
req = urllib.request.Request(B + "/api/work/" + wid,
      data=json.dumps({"work": w}).encode(),
      headers={"Content-Type": "application/json", "X-Admin-Token": "000000"}, method="POST")
print("POST status:", urllib.request.urlopen(req).status)

print("\n== 验证：目录 title 变 + 作品总数不变（其他作品不受影响）==")
toc2 = get("/api/data")
print("works:", len(toc2["works"]), "(应仍为 %d)" % len(toc["works"]))
print("first title now:", toc2["works"][0]["title"])
assert toc2["works"][0]["title"] == "__TEST_TITLE__"
assert len(toc2["works"]) == len(toc["works"])

print("\n== 还原（改回原标题）==")
w["title"] = w0["title"]
req = urllib.request.Request(B + "/api/work/" + wid,
      data=json.dumps({"work": w}).encode(),
      headers={"Content-Type": "application/json", "X-Admin-Token": "000000"}, method="POST")
print("restore status:", urllib.request.urlopen(req).status)
toc3 = get("/api/data")
assert toc3["works"][0]["title"] == w0["title"], "还原失败"

print("\n== 无 token 应 403 ==")
try:
    req = urllib.request.Request(B + "/api/work/" + wid,
          data=json.dumps({"work": w}).encode(),
          headers={"Content-Type": "application/json"}, method="POST")
    urllib.request.urlopen(req)
    print("ERROR: 无 token 竟返回 200")
except urllib.error.HTTPError as e:
    print("no-token POST status:", e.code, "(应 403)")

print("\n== 端口 8082 监听 ==")
print(subprocess.run(["ss", "-tlnp"], capture_output=True, text=True).stdout.strip())

print("\nALL GOOD ✓")
