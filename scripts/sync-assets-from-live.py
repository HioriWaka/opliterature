import io, os, shutil, json

ROOT = r"C:\AA-User-flies\Info_新建文件夹\vibe\op文学社\opliterature-deploy"
LIVE = os.path.join(ROOT, r"_tmp_test\truth\repo-assets")
REPO = os.path.join(ROOT, "opt", "novel-reader", "assets")

# 线上是唯一真相：逐个覆盖，不再「只补缺失」。
# 之前只补缺失，导致 user-mrq1isp6.json 停留在 19 章的旧版，
# 而线上目录早就是 22 章 —— 仓库与线上对不上，本地跑测试也漏了后 3 篇。
def overwrite(sub, exts=None):
    src = os.path.join(LIVE, sub)
    dst = os.path.join(REPO, sub)
    os.makedirs(dst, exist_ok=True)
    same, changed, added = [], [], []
    for name in sorted(os.listdir(src)):
        if exts and not name.lower().endswith(exts):
            continue
        s, d = os.path.join(src, name), os.path.join(dst, name)
        if not os.path.exists(d):
            shutil.copy2(s, d); added.append(name)
        elif open(s, "rb").read() == open(d, "rb").read():
            same.append(name)
        else:
            shutil.copy2(s, d); changed.append(name)
    return same, changed, added

for sub, exts in (("content", (".json",)),
                  ("covers", (".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif")),
                  ("ann", (".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"))):
    same, changed, added = overwrite(sub, exts)
    print("=== %s ===" % sub)
    print("  未变 %d  更新 %d  新增 %d" % (len(same), len(changed), len(added)))
    for n in changed:
        print("    更新", n)
    for n in added:
        print("    新增", n)

print()
print("=== 校验：目录里每部作品都有正文、章数一致 ===")
raw = io.open(os.path.join(REPO, "novel-data.js"), encoding="utf-8").read()
data = json.loads(raw[raw.index("=") + 1:].strip().rstrip(";"))
bad = []
for w in data.get("works") or []:
    wid = w.get("id")
    p = os.path.join(REPO, "content", wid + ".json")
    if not os.path.exists(p):
        bad.append((wid, "缺正文")); continue
    n_content = len(json.load(io.open(p, encoding="utf-8")))
    n_toc = len(w.get("chapters") or [])
    if n_content != n_toc:
        bad.append((wid, "正文 %d 章 vs 目录 %d 章" % (n_content, n_toc)))
print("  作品数:", len(data.get("works") or []))
print("  总章数:", sum(len(w.get("chapters") or []) for w in data.get("works") or []))
print("  不一致:", bad or "无")
