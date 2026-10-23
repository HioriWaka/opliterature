"""「再来一局」回归测试（白盒）。

背景 bug：房间打完后 phase 停在 finished，而 /multi 的判断是
`phase !== "lobby" → 跳 /play`，于是被反复弹回结算页，表现为「点按钮没反应」。

覆盖：
  1. 打完整局后 phase = finished 且保留在该状态
  2. 结算后残留的选择被清空（大厅不会显示上一轮勾选）
  3. 房主 POST /restart → 直接重开（round 回到 1，phase = voting）
  4. 非房主 POST /restart → 403
  5. 重开后仍可正常走「预选 → 确认 → 推进回合」
"""
import os
import sys
import time
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import app as A  # noqa: E402

tmpdb = os.path.join(tempfile.gettempdir(), "tagbattle_restarttest.db")
if os.path.exists(tmpdb):
    os.remove(tmpdb)
A.DB = tmpdb
A.init_db()
A.VOTE_SECONDS = 30
A.REVEAL_SECONDS = 6

PASS = FAIL = 0


def check(ok, msg):
    global PASS, FAIL
    if ok: PASS += 1
    else: FAIL += 1
    print(("  PASS  " if ok else "  FAIL  ") + msg)


def mkuser(name):
    c = A.app.test_client()
    u = name + str(int(time.time() * 1000) % 1000000)
    r = c.post("/api/auth/register", json={"username": u, "password": "p123456", "nickname": name})
    assert r.status_code == 200, r.get_json()
    return c, name


def state(c, code, pid):
    return c.get(f"/api/room/{code}/state?player={pid}").get_json()


TOTAL = 5
c1, n1 = mkuser("甲")
c2, n2 = mkuser("乙")
code = c1.post("/api/room/create", json={"player_name": n1, "total": TOTAL}).get_json()["code"]
pid1 = c1.post("/api/room/create", json={"player_name": n1}) and None  # 占位，下面从 state 取
r = c2.post(f"/api/room/{code}/join", json={"player_name": n2}).get_json()
pid2 = r["player_id"]
st = state(c2, code, pid2)
pid1 = st["host_id"]
print(f"房间 {code}，共 {TOTAL} 轮")

c1.post(f"/api/room/{code}/start", json={"player": pid1, "total": TOTAL})

for rd in range(1, TOTAL + 1):
    st = state(c1, code, pid1)
    assert st["round"] == rd, (st["round"], rd)
    L = st["options"][0]["id"]
    c1.post(f"/api/room/{code}/pick", json={"player": pid1, "chosen": L})
    c1.post(f"/api/room/{code}/confirm", json={"player": pid1})
    c2.post(f"/api/room/{code}/pick", json={"player": pid2, "chosen": L})
    c2.post(f"/api/room/{code}/confirm", json={"player": pid2})

print("\n[1] 打完整局")
st = state(c1, code, pid1)
check(st["phase"] == "finished", f"phase = {st['phase']}（应为 finished）")
check(st.get("final") is not None, "给出了最终结果")
check(st["round"] == TOTAL, f"停在第 {st['round']} 轮")

print("\n[2] 结算后残留选择已清空")
check(all(not p["picked"] and not p["prepicked"] for p in st["players"]),
      f"大厅里没人还是「已选」状态 -> {[(p['name'], p['picked'], p['prepicked']) for p in st['players']]}")

print("\n[3] 非房主不能重开")
r = c2.post(f"/api/room/{code}/restart", json={"player": pid2})
check(r.status_code == 403, f"非房主 restart -> {r.status_code} {r.get_json()}")

print("\n[4] 房主「再来一局」")
r = c1.post(f"/api/room/{code}/restart", json={"player": pid1})
check(r.status_code == 200, f"房主 restart -> {r.status_code}")
st = r.get_json()
check(st["phase"] == "voting", f"重开后 phase = {st['phase']}（应为 voting）")
check(st["round"] == 1, f"重开后回到第 {st['round']} 轮")
check(len(st.get("options", [])) == 2, "重新发了两个选项")
check(st["total"] == TOTAL, f"沿用上一局轮数 total={st['total']}")

print("\n[5] 重开后流程仍正常")
st = state(c1, code, pid1)
L = st["options"][0]["id"]
c1.post(f"/api/room/{code}/pick", json={"player": pid1, "chosen": L})
st = state(c2, code, pid2)
vL = [o for o in st["options"] if o["id"] == L][0]["voters"]
check(any(v["name"] == "甲" and v["confirmed"] is False for v in vL), f"预选可见 -> {vL}")
c1.post(f"/api/room/{code}/confirm", json={"player": pid1})
c2.post(f"/api/room/{code}/pick", json={"player": pid2, "chosen": L})
c2.post(f"/api/room/{code}/confirm", json={"player": pid2})
st = state(c1, code, pid1)
check(st["round"] == 2, f"回合推进到 {st['round']}")

print(f"\n通过 {PASS}，失败 {FAIL}")
os.remove(tmpdb)
sys.exit(1 if FAIL else 0)
