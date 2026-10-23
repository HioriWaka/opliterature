"""对已部署服务器做真实 HTTP 双人验证（不 mock）。

覆盖新规则：预选可见(confirmed=False) → 确认(confirmed=True) → 非平票直接进下一轮 → 平票进揭晓
"""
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
ua, ub = "x" + uuid.uuid4().hex[:8], "y" + uuid.uuid4().hex[:8]
A("/api/auth/register", {"username": ua, "password": "p123456", "nickname": "阿甲"})
B("/api/auth/register", {"username": ub, "password": "p123456", "nickname": "阿乙"})

c, r = A("/api/room/create", {"player_name": "阿甲", "total": 10})
code = r["code"]
pid1 = r["player_id"]
c, r = B(f"/api/room/{code}/join", {"player_name": "阿乙"})
pid2 = r["player_id"]
print(f"房间 {code}")

A(f"/api/room/{code}/start", {"player": pid1, "total": 10})
c, st = A(f"/api/room/{code}/state?player={pid1}")
opts = st["options"]
L, R = opts[0]["id"], opts[1]["id"]
print(f"第 {st['round']} 轮: {opts[0]['name']} vs {opts[1]['name']}")

print("\n[1] 预选择")
A(f"/api/room/{code}/pick", {"player": pid1, "chosen": L})
c, st = A(f"/api/room/{code}/state?player={pid1}")
check(st["you_prepicked"] == L and st["you_picked"] is None, "甲：预选已记录且未确认")
c, stB = B(f"/api/room/{code}/state?player={pid2}")
vL = [o for o in stB["options"] if o["id"] == L][0]["voters"]
check(any(v["name"] == "阿甲" and v["confirmed"] is False for v in vL),
      f"乙看到甲的预选 confirmed=False -> {vL}")

print("\n[2] 确认")
A(f"/api/room/{code}/confirm", {"player": pid1})
c, stB = B(f"/api/room/{code}/state?player={pid2}")
vL = [o for o in stB["options"] if o["id"] == L][0]["voters"]
check(any(v["name"] == "阿甲" and v["confirmed"] is True for v in vL),
      f"乙看到甲已确认 confirmed=True（前端加绿色✓）-> {vL}")

print("\n[3] 非平票（两边都选 L）→ 应直接进下一轮，无揭晓")
B(f"/api/room/{code}/pick", {"player": pid2, "chosen": L})
B(f"/api/room/{code}/confirm", {"player": pid2})
c, st = A(f"/api/room/{code}/state?player={pid1}")
check(st["round"] == 2, f"回合推进到第 2 轮，round={st['round']}")
check(st["phase"] == "voting", f"未进入揭晓阶段，phase={st['phase']}")

print("\n[4] 平票（各选一边）→ 应进入揭晓阶段")
c, st = A(f"/api/room/{code}/state?player={pid1}")
o2 = st["options"]
L2, R2 = o2[0]["id"], o2[1]["id"]
A(f"/api/room/{code}/pick", {"player": pid1, "chosen": L2})
A(f"/api/room/{code}/confirm", {"player": pid1})
B(f"/api/room/{code}/pick", {"player": pid2, "chosen": R2})
B(f"/api/room/{code}/confirm", {"player": pid2})
c, st = A(f"/api/room/{code}/state?player={pid1}")
check(st["phase"] == "reveal", f"平票进入揭晓，phase={st['phase']}")
lr = st.get("last_result") or {}
check(lr.get("tie") is True, "last_result.tie = True")
check(st.get("time_left", 0) > 0, f"揭晓倒计时存在 time_left={st.get('time_left')}")
if lr.get("options"):
    vs = [o["votes"] for o in lr["options"]]
    check(vs[0] == vs[1], f"两侧票数相同 {vs}")

print("\n[5] 静态资源")
def raw(p):
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with op.open(BASE + p, timeout=20) as x:
        return x.status, x.read().decode("utf-8", "replace")
c, js = raw("/static/core.js")
check("待确认" in js and "confirmed" in js, "core.js 含预选/确认渲染逻辑")
c, html = raw("/play")
check("confirm-bar" in html and "btn-confirm" in html, "play.html 含确认条")
check("core.js?v=11" in html, "play.html 引用 v=11")

A(f"/api/room/{code}/leave", {"player": pid1})
B(f"/api/room/{code}/leave", {"player": pid2})
print(f"\n通过 {PASS}，失败 {FAIL}")
sys.exit(1 if FAIL else 0)
