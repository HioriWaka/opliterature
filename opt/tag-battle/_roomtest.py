"""多人房间新规则端到端测试（白盒，直接 import app 模块）。

覆盖：
  1. 点击卡片只产生「预选择」，不计票，其他人可见且 confirmed=False
  2. 点确认后 confirmed=True（前端据此加绿色对勾）
  3. 非平票：不进入揭晓阶段，直接进下一轮
  4. 平票：进入揭晓阶段（有倒计时）
  5. 倒计时结束未确认 → 自动确认
  6. 改选后需重新确认（旧确认被撤销）
"""
import os
import sys
import time
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import app as A  # noqa: E402

# 用临时库，避免污染
tmpdb = os.path.join(tempfile.gettempdir(), "tagbattle_roomtest.db")
if os.path.exists(tmpdb):
    os.remove(tmpdb)
A.DB = tmpdb
A.init_db()
A.VOTE_SECONDS = 3      # 缩短以便测自动确认
A.REVEAL_SECONDS = 1

PASS, FAIL = 0, 0


def check(ok, msg):
    global PASS, FAIL
    if ok:
        PASS += 1
        print("  PASS  " + msg)
    else:
        FAIL += 1
        print("  FAIL  " + msg)


def mkuser(name):
    """返回一个已登录的 test_client"""
    c = A.app.test_client()
    u = name + str(int(time.time() * 1000) % 100000)
    r = c.post("/api/auth/register", json={"username": u, "password": "p123456", "nickname": name})
    assert r.status_code == 200, r.get_json()
    return c, name


def state(c, code, pid):
    return c.get(f"/api/room/{code}/state?player={pid}").get_json()


def pick(c, code, pid, opt_id):
    return c.post(f"/api/room/{code}/pick", json={"player": pid, "chosen": opt_id})


def confirm(c, code, pid):
    return c.post(f"/api/room/{code}/confirm", json={"player": pid})


def setup_room(total=10):
    c1, n1 = mkuser("甲")
    c2, n2 = mkuser("乙")
    code = c1.post("/api/room/create", json={"player_name": n1, "total": total}).get_json()["code"]
    p1 = c1.post("/api/room/create", json={"player_name": n1})  # 已在房间，忽略
    pid1 = None
    # 重新取 pid：create 只返回一次，这里用 join 的思路重开一个房间
    return c1, n1, c2, n2, code


def new_room(c1, n1, c2, n2, total=10):
    code = c1.post("/api/room/create", json={"player_name": n1, "total": total}).get_json()["code"]
    r = c2.post(f"/api/room/{code}/join", json={"player_name": n2}).get_json()
    pid2 = r["player_id"]
    # 房主 pid：从 state 里找 host
    st = state(c1, code, pid2)  # 用 pid2 也能拿到 host_id
    host = st["host_id"]
    pid1 = host
    return code, pid1, pid2


print("\n=== 场景 A：预选择可见性 + 确认 ===")
c1, n1 = mkuser("甲")
c2, n2 = mkuser("乙")
code, pid1, pid2 = new_room(c1, n1, c2, n2, total=10)
c1.post(f"/api/room/{code}/start", json={"player": pid1, "total": 10})
st = state(c1, code, pid1)
opts = st["options"]
L, R = opts[0]["id"], opts[1]["id"]
print(f"  房间 {code} 选项: {opts[0]['name']} vs {opts[1]['name']}")

# 甲只做预选择，不确认
r = pick(c1, code, pid1, L)
check(r.status_code == 200, "预选择请求成功")
st1 = state(c1, code, pid1)
check(st1["you_prepicked"] == L, "甲 you_prepicked 已设置")
check(st1["you_picked"] is None, "甲 未确认（you_picked 为空）")

st2 = state(c2, code, pid2)
voters_L = [v for v in st2["options"] if v["id"] == L][0]["voters"]
check(any(v["name"] == "甲" and v["confirmed"] is False for v in voters_L),
      f"乙能看到甲的预选择且 confirmed=False -> {voters_L}")
check(all(p["name"] != "甲" or not p["picked"] for p in st2["players"]),
      "甲在玩家条上不算已确认")

# 甲确认
confirm(c1, code, pid1)
st2 = state(c2, code, pid2)
voters_L = [v for v in st2["options"] if v["id"] == L][0]["voters"]
check(any(v["name"] == "甲" and v["confirmed"] is True for v in voters_L),
      f"确认后乙看到 confirmed=True（前端加绿色✓）-> {voters_L}")

print("\n=== 场景 B：非平票 → 不进揭晓，直接下一轮 ===")
# 乙选同一边并确认 → 2:0
pick(c2, code, pid2, L)
confirm(c2, code, pid2)
st = state(c1, code, pid1)
check(st["phase"] == "voting", f"非平票未进入揭晓阶段，phase={st['phase']}")
check(st["round"] == 2, f"直接进入第 2 轮，round={st['round']}")

print("\n=== 场景 C：平票 → 进入揭晓阶段 ===")
c3, n3 = mkuser("丙")
c4, n4 = mkuser("丁")
code2, h1, h2 = new_room(c3, n3, c4, n4, total=10)
c3.post(f"/api/room/{code2}/start", json={"player": h1, "total": 10})
st = state(c3, code2, h1)
L2, R2 = st["options"][0]["id"], st["options"][1]["id"]
pick(c3, code2, h1, L2); confirm(c3, code2, h1)
pick(c4, code2, h2, R2); confirm(c4, code2, h2)
st = state(c3, code2, h1)
check(st["phase"] == "reveal", f"平票进入揭晓阶段，phase={st['phase']}")
lr = st.get("last_result")
check(lr is not None and lr.get("tie") is True, "last_result.tie = True")
check(st.get("time_left", 0) > 0, f"揭晓有倒计时 time_left={st.get('time_left')}")
if lr:
    vs = [o["votes"] for o in lr["options"]]
    check(vs[0] == vs[1], f"两侧票数相同 {vs}")

print("\n=== 场景 D：倒计时结束未确认 → 自动确认 ===")
c5, n5 = mkuser("戊")
c6, n6 = mkuser("己")
code3, k1, k2 = new_room(c5, n5, c6, n6, total=10)
c5.post(f"/api/room/{code3}/start", json={"player": k1, "total": 10})
st = state(c5, code3, k1)
L3 = st["options"][0]["id"]
pick(c5, code3, k1, L3)          # 戊只预选，不确认
pick(c6, code3, k2, L3)          # 己也只预选，不确认
st = state(c5, code3, k1)
check(st["phase"] == "voting" and st["round"] == 1, "倒计时内仍处于第 1 轮投票中")
check(st["you_picked"] is None, "戊尚未确认")
time.sleep(3.4)                   # 超过 VOTE_SECONDS=3
st = state(c5, code3, k1)
check(st["round"] == 2, f"倒计时结束后自动确认并进入第 2 轮，round={st['round']}")
check(st["phase"] == "voting", f"2:0 非平票，无揭晓阶段 phase={st['phase']}")

print("\n=== 场景 E：改选后需重新确认 ===")
c7, n7 = mkuser("庚")
c8, n8 = mkuser("辛")
code4, m1, m2 = new_room(c7, n7, c8, n8, total=10)
c7.post(f"/api/room/{code4}/start", json={"player": m1, "total": 10})
st = state(c7, code4, m1)
L4, R4 = st["options"][0]["id"], st["options"][1]["id"]
pick(c7, code4, m1, L4)
confirm(c7, code4, m1)
st = state(c7, code4, m1)
check(st["you_picked"] == L4, "庚已确认选 L")
pick(c7, code4, m1, R4)          # 改选到 R
st = state(c7, code4, m1)
check(st["you_picked"] is None, "改选后旧确认被撤销")
check(st["you_prepicked"] == R4, "改选后进入预选状态")
st8 = state(c8, code4, m2)
vR = [v for v in st8["options"] if v["id"] == R4][0]["voters"]
check(any(v["name"] == "庚" and v["confirmed"] is False for v in vR),
      f"辛看到庚在 R 上为未确认预选 -> {vR}")

print(f"\n通过 {PASS}，失败 {FAIL}")
os.remove(tmpdb)
sys.exit(1 if FAIL else 0)
