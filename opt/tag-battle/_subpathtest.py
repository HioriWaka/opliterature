"""子路径部署（APP_BASE=/tagbattle）验证。

断言：
  - /tagbattle/ 与 /tagbattle/single|multi|play|admin 均可访问
  - 页面里的静态资源、页面链接都带 /tagbattle 前缀
  - <meta name="api-base" content="/tagbattle"> 已注入
  - /tagbattle/static/* 与 /tagbattle/api/* 可访问
  - 根路径挂载仍然可用（直连 IP:8087 的老方式不失效）
"""
import os
import sys
import time
import tempfile

os.environ["APP_BASE"] = "/tagbattle"          # 必须在 import app 之前
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import app as A  # noqa: E402

tmpdb = os.path.join(tempfile.gettempdir(), "tagbattle_subpath.db")
if os.path.exists(tmpdb):
    os.remove(tmpdb)
A.DB = tmpdb
A.init_db()

PASS = FAIL = 0


def check(ok, msg):
    global PASS, FAIL
    print(("  PASS  " if ok else "  FAIL  ") + msg)
    if ok: PASS += 1
    else: FAIL += 1


c = A.app.test_client()
B = "/tagbattle"

print("=== 子路径页面 ===")
for p in ["/", "/single", "/multi", "/play", "/admin"]:
    r = c.get(B + p)
    check(r.status_code == 200, f"GET {B}{p} -> {r.status_code}")

print("\n=== 页面内容前缀 ===")
r = c.get(B + "/single")
html = r.get_data(as_text=True)
check(f'content="{B}"' in html, f"注入 <meta name=api-base content={B}>")
check(f'href="{B}/static/style.css?v=13"' in html, "CSS 带前缀")
check(f'src="{B}/static/core.js?v=13"' in html, "core.js 带前缀")
check(f'href="{B}/admin"' in html, "返回主页/管理链接带前缀" if f'href="{B}/"' in html or f'href="{B}/admin"' in html else "链接带前缀")
check('href="/static/' not in html and 'src="/static/' not in html, "没有遗漏的裸 /static 路径")

print("\n=== 子路径静态资源与接口 ===")
for p in ["/static/core.js", "/static/style.css", "/static/single.js", "/api/health"]:
    r = c.get(B + p)
    check(r.status_code == 200, f"GET {B}{p} -> {r.status_code}")

print("\n=== 接口业务（走前缀） ===")
r = c.post(B + "/api/new", json={"total": 5})
check(r.status_code == 200, f"POST {B}/api/new -> {r.status_code}")

print("\n=== 根路径挂载仍可用（直连 IP:8087 老方式） ===")
for p in ["/", "/single", "/api/health"]:
    r = c.get(p)
    check(r.status_code == 200, f"GET {p} -> {r.status_code}")

print("\n=== 无前缀模式（APP_BASE 为空，本地开发） ===")
os.environ["APP_BASE"] = ""
import importlib
importlib.reload(A)
A.DB = tmpdb
c2 = A.app.test_client()
r = c2.get("/single")
html = r.get_data(as_text=True)
check(r.status_code == 200, "GET /single -> 200")
check('content=""' in html, "api-base 为空（同源）")
check('src="/static/core.js?v=13"' in html and 'href="/static/style.css?v=13"' in html,
      "静态资源回到根路径")

print(f"\n通过 {PASS}，失败 {FAIL}")
os.remove(tmpdb)
sys.exit(1 if FAIL else 0)
