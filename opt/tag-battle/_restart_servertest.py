"""对已部署服务器验证「再来一局」真实链路（含 5 轮完整对局）。"""
import urllib.request, urllib.error, json, http.cookiejar, uuid, sys, time

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://121.196.215.246:8087"
PASS = FAIL = 0


def check(ok, msg):
    global PASS, FAIL
    print(("  PASS  " if ok else "  FAIL  ") + msg)
    if ok: PASS += 1
    else: FAIL += 1


def mk():
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                    urllib.request.HTTPCookieProcessor(cj))
    def call(path, data=None, method=None):
        body = json.dumps(data).encode() if data is not None else None
        m = method or ("POST" if data is not None else "GET")
        r = urllib.request.Request(BASE + path, data=body, method=m,
                                   headers={"Content-Type": "application/json"})
        try:
            with op.open(r, timeout=20) as x:
                return x.status, json.loads(x.read().decode())
        except urllib.error.HTTPError as e:
            try: return e.code, json.loads(e.read().decode())
            except Exception: return e.code, {}
    return call


A, B = mk(), mk()
ua, ub = "r" + uuid.uuid4().hex[:8], "s" + uuid.uuid4().hex[:8]
A("/api/auth/register", {"username": ua, "password": "p123456", "nickname": "主公"})
B("/api/auth/register", {"username": ub, "password": "p123456", "nickname": "随从"})
c, r = A("/api/room/create", {"player_name": "主公", "total": 5})
code, pid1 = r["code"], r["player_id"]
c, r = B(f"/api/room/{code}/join", {"player_name": "随从"})
pid2 = r["player_id"]
print(f"房间 {code}")

A(f"/api/room/{code}/start", {"player": pid1, "total": 5})
TOTAL = 5
for rd in range(1, TOTAL + 1):
    c, st = A(f"/api/room/{code}/state?player={pid1}")
    assert st["round"] == rd, (st["round"], rd, st["phase"])
    L = st["options"][0]["id"]
    A(f"/api/room/{code}/pick", {"player": pid1, "chosen": L})
    A(f"/api/room/{code}/confirm", {"player": pid1})
    B(f"/api/room/{code}/pick", {"player": pid2, "chosen": L})
    B(f"/api/room/{code}/confirm", {"player": pid2})

c, st = A(f"/api/room/{code}/state?player={pid1}")
check(st["phase"] == "finished", f"[1] 整局结束 phase={st['phase']}")
check(all(not p["picked"] for p in st["players"]), "[2] 结算后无残留勾选")

c, j = B(f"/api/room/{code}/restart", {"player": pid2})
check(c == 403, f"[3] 非房主 restart -> {c}")
c, j = A(f"/api/room/{code}/restart", {"player": pid1})
check(c == 200, f"[4] 房主 restart -> {c}")
check(j.get("phase") == "voting" and j.get("round") == 1,
      f"[4] 重开后 phase={j.get('phase')} round={j.get('round')}")

# 重开后成员还能正常玩
c, st = B(f"/api/room/{code}/state?player={pid2}")
L = st["options"][0]["id"]
B(f"/api/room/{code}/pick", {"player": pid2, "chosen": L})
B(f"/api/room/{code}/confirm", {"player": pid2})
A(f"/api/room/{code}/pick", {"player": pid1, "chosen": L})
A(f"/api/room/{code}/confirm", {"player": pid1})
c, st = A(f"/api/room/{code}/state?player={pid1}")
check(st["round"] == 2, f"[5] 重开后回合推进到 {st['round']}")

# 静态资源：确认前端修复已上线
def raw(p):
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with op.open(BASE + p, timeout=20) as x:
        return x.status, x.read().decode("utf-8", "replace")
c, mjs = raw("/static/multi.js")
check('st.phase === "voting" || st.phase === "reveal"' in mjs,
      "[6] multi.js 只在 voting/reveal 时跳转（不再被 finished 弹回）")
c, pjs = raw("/static/play.js")
check("/restart" in pjs and "hideFinal" in pjs, "[6] play.js 含再来一局与关闭弹窗逻辑")
c, cjs = raw("/static/core.js")
check("hideFinal" in cjs, "[6] core.js 导出 hideFinal")
c, html = raw("/play")
check("core.js?v=12" in html, "[6] play.html 引用 v=12")

A(f"/api/room/{code}/leave", {"player": pid1})
B(f"/api/room/{code}/leave", {"player": pid2})
print(f"\n通过 {PASS}，失败 {FAIL}")
sys.exit(1 if FAIL else 0)
