#!/usr/bin/env python3
# 一次性迁移：把当前 novel-data.js 里内嵌的封面 data URI 抽离成
# assets/covers/<id>.<ext> 静态文件，并把 cover.image 改为可访问路径，
# 使目录（首屏）从 3.2MB 回到 ~25KB。后续保存由 app.py 的 normalize_cover 自动维持。
import os, re, json, base64

BASE = "/opt/novel-reader"
DATA_JS = os.path.join(BASE, "assets", "novel-data.js")
COVERS = os.path.join(BASE, "assets", "covers")
os.makedirs(COVERS, exist_ok=True)


def write_cover(wid, uri):
    hdr, b64 = uri.split(",", 1)
    mime = hdr[len("data:"):].split(";")[0].lower()
    ext = {"image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg",
            "image/webp": "webp", "image/gif": "gif"}.get(mime, "bin")
    raw = base64.b64decode(b64)
    if not raw:
        return None
    p = os.path.join(COVERS, wid + "." + ext)
    tmp = p + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, p)
    return "/assets/covers/" + wid + "." + ext


src = open(DATA_JS, encoding="utf-8").read()
i = src.index("window.NOVEL_DATA = ") + len("window.NOVEL_DATA = ")
body = src[i:].rstrip()
if body.endswith(";"):
    body = body[:-1]
d = json.loads(body)

n = 0
for w in d.get("works", []):
    c = w.get("cover")
    if isinstance(c, dict):
        img = c.get("image")
        if isinstance(img, str) and img.startswith("data:"):
            path = write_cover(w["id"], img)
            if path:
                c["image"] = path
                n += 1

tmp = DATA_JS + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    f.write("window.NOVEL_DATA = ")
    json.dump(d, f, ensure_ascii=False, indent=2)
    f.write(";\n")
os.replace(tmp, DATA_JS)
print("extracted covers:", n)
print("new novel-data.js size:", os.path.getsize(DATA_JS), "bytes")
