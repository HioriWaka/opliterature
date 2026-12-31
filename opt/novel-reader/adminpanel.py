#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""后台管理面板（仅初始管理员可访问）。

三块数据，对应需求里的三句话：
  * 所有书籍的评分记录   -> /api/admin-panel/ratings
  * 所有用户的操作记录   -> /api/admin-panel/logs      （audit() 追加写的 JSONL 流水）
  * 所有注册用户的账号和密码 -> /api/admin-panel/users （+ /subusers 收子站账号）

关于「密码」：三个站存的都是 werkzeug 的 scrypt 哈希，**不可逆**，任何人都还原不出明文。
所以这里给的是哈希三段（算法参数 / 盐 / 摘要）+ 一个「重置密码」动作，
而不是明文密码——想要明文只能由管理员重置后当面告知本人。

设计约束（都是被这个站的现状逼出来的）：
  * 面板页面本身也做权限校验：不是 initial 就 403，HTML 不下发（不给「存在一个后台」的信息）；
    admin.html 也不进静态白名单，/admin.html 走静态路由一律 404。
  * 所有写操作要求自定义头 X-Admin-Panel: 1：跨站表单提交带不上这个头，
    配合 session cookie 的 SameSite=Lax 构成 CSRF 双保险。
  * 一切用户可控文本（用户名、评论、书名、笔名）都由前端转义后插入，
    服务端只做 JSON 下发，不拼 HTML。
  * 审计流水只追加、单行 JSON、异常全吞：记不上账绝不能阻断业务。
"""
import csv
import datetime
import io
import json
import os
import re
import secrets
import sqlite3
import threading

from flask import Response, jsonify, request

BASE = os.path.dirname(os.path.abspath(__file__))

# ---------- 审计流水（JSONL，只追加） ----------
# 为什么不用 changelog.json：那份记的是「作品/评分」的内容变更，整份读改写；
# 而登录、注册、评论、改笔名、改权限这些账号侧动作不属于作品变更，
# 后台要的是「所有用户的操作记录」，口径不一样，量也大得多。
# 追加写不会因为并发把文件截成半截，也不会因为文件变大让每次写入退化成 O(n)。
AUDIT_FILE = "/var/lib/novel-reader/audit.log"
# 允许用环境变量改路径：本地冒烟测试不能往 /var/lib 里写，运维也借此把流水挪到别的盘。
AUDIT_FILE = (os.environ.get("NOVEL_AUDIT_FILE") or "").strip() or AUDIT_FILE
AUDIT_ROTATE_BYTES = 8 * 1024 * 1024
AUDIT_MAX_DETAIL = 300
_AUDIT_LOCK = threading.Lock()

# ---------- 找回密码请求 ----------
# 存独立文件而不是塞进 accounts.json：
#   * accounts.json 是登录路径上的热点文件，每个请求都可能读；
#     请求队列有它自己的读写节奏，混进去等于让「谁都能写的队列」去碰「必须原子写的账号表」。
#   * 账号被删时请求自然作废（目标账号不存在），不需要联动清理。
PWREQ_FILE = "/var/lib/novel-reader/pw-requests.json"
PWREQ_MAX = 200                       # 队列最多保留条数（超出丢最旧的已处理项）
PWREQ_TTL_DAYS = 30                   # 请求 30 天后自动失效
_PWREQ_LOCK = threading.Lock()

# 子站用户库（只读打开；主站进程以 admin 身份运行，读得到）
TAGBATTLE_DB = "/opt/tag-battle/tags.db"
STORYRELAY_DB = "/opt/story-relay/story_relay.db"

_DEPS = {}


def bind(**kw):
    """由 app.py 在注册路由时注入它自己的函数，避免本模块反向 import app（循环依赖）。"""
    _DEPS.update(kw)


def _dep(name, default=None):
    return _DEPS.get(name, default)


def _client_ip():
    """取来源 IP。优先用 app.py 注入的那个（它和限流用的是同一套口径），
    没注入时自己从 X-Forwarded-For 取第一段（nginx 已配置）。"""
    fn = _dep("client_ip")
    if callable(fn):
        try:
            return fn() or ""
        except Exception:
            pass
    xff = (request.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
    return xff or (request.remote_addr or "")


def audit(action, detail="", target="", user=None, ok=True):
    """记一条操作流水。任何异常都吞掉——审计失败不应阻断业务。"""
    try:
        if user is None:
            fn = _dep("current_user")
            user = fn() if callable(fn) else None
        try:
            ip = _client_ip()
        except Exception:
            ip = ""
        rec = {
            "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "user": str(user or "匿名"),
            "ip": ip,
            "action": str(action),
            "target": str(target or "")[:120],
            "detail": str(detail or "")[:AUDIT_MAX_DETAIL],
            "ok": bool(ok),
        }
        line = json.dumps(rec, ensure_ascii=False)
        with _AUDIT_LOCK:
            d = os.path.dirname(AUDIT_FILE)
            if d:
                os.makedirs(d, exist_ok=True)
            try:
                if os.path.exists(AUDIT_FILE) and os.path.getsize(AUDIT_FILE) > AUDIT_ROTATE_BYTES:
                    os.replace(AUDIT_FILE, AUDIT_FILE + ".1")
            except Exception:
                pass
            with open(AUDIT_FILE, "a", encoding="utf-8") as f:
                f.write(line + "\n")
    except Exception:
        pass


def _read_audit_file(path):
    out = []
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue          # 坏行跳过，不让整份流水读不出来
                if isinstance(rec, dict):
                    out.append(rec)
    except FileNotFoundError:
        pass
    except Exception:
        pass
    return out


def load_audit(limit=500, offset=0, action="", user="", q=""):
    """读流水，新的在前。返回 {total, matched, entries, actions}。"""
    entries = _read_audit_file(AUDIT_FILE + ".1") + _read_audit_file(AUDIT_FILE)
    total = len(entries)
    entries.reverse()
    actions = sorted({str(e.get("action") or "") for e in entries if e.get("action")})
    if action:
        entries = [e for e in entries if str(e.get("action") or "") == action]
    if user:
        ul = user.lower()
        entries = [e for e in entries if ul in str(e.get("user") or "").lower()]
    if q:
        ql = q.lower()
        entries = [e for e in entries if ql in json.dumps(e, ensure_ascii=False).lower()]
    matched = len(entries)
    try:
        offset = max(0, int(offset))
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = max(1, min(5000, int(limit)))
    except (TypeError, ValueError):
        limit = 500
    return {"total": total, "matched": matched, "actions": actions,
            "entries": entries[offset:offset + limit]}


def audit_backfill_once():
    """把历史 changelog 迁进流水（只在流水缺失或为空时做一次）。

    只能迁「作品/评分」变更：登录、注册这类动作上线前没有留痕，补不回来，
    面板上会如实标注来源（src=changelog）。"""
    try:
        if os.path.exists(AUDIT_FILE) and os.path.getsize(AUDIT_FILE) > 0:
            return 0
        load_changelog = _dep("load_changelog")
        cl = load_changelog() if callable(load_changelog) else {}
    except Exception:
        return 0
    rows = []
    for e in (cl.get("entries") or []):
        if not isinstance(e, dict):
            continue
        rows.append({
            "ts": str(e.get("ts") or ""),
            "user": str(e.get("user") or "匿名"),
            "ip": "",
            "action": str(e.get("action") or ""),
            "target": str(e.get("work_id") or "")[:120],
            "detail": ("《%s》 %s" % (str(e.get("title") or ""), str(e.get("detail") or "")))[:AUDIT_MAX_DETAIL],
            "ok": True,
            "src": "changelog",
        })
    if not rows:
        return 0
    try:
        d = os.path.dirname(AUDIT_FILE)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = AUDIT_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        os.replace(tmp, AUDIT_FILE)
        try:
            os.chmod(AUDIT_FILE, 0o600)
        except Exception:
            pass
    except Exception:
        return 0
    return len(rows)


# ---------- 小工具 ----------
def parse_hash(raw):
    """拆 werkzeug 哈希：'scrypt:32768:8:1$salt$digest' -> 结构化。

    不做校验、不还原明文（做不到），只是把三段分开方便后台展示与复制。"""
    s = str(raw or "")
    if not s:
        return {"scheme": "none", "method": "", "salt": "", "hash": "", "raw": ""}
    parts = s.split("$")
    method = parts[0]
    scheme = method.split(":")[0] if method else ""
    return {
        "scheme": scheme or "unknown",
        "method": method,
        "salt": parts[1] if len(parts) > 1 else "",
        "hash": parts[2] if len(parts) > 2 else "",
        "raw": s,
    }


# ---------- 找回密码请求队列 ----------
def _now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _parse_ts(s):
    try:
        return datetime.datetime.strptime(str(s or ""), "%Y-%m-%d %H:%M:%S")
    except Exception:
        return None


def load_pwrequests():
    try:
        with open(PWREQ_FILE, encoding="utf-8") as f:
            d = json.load(f)
    except FileNotFoundError:
        return {"seq": 0, "requests": []}
    except Exception:
        return {"seq": 0, "requests": []}
    if not isinstance(d, dict) or not isinstance(d.get("requests"), list):
        return {"seq": 0, "requests": []}
    return {"seq": int(d.get("seq") or 0), "requests": d["requests"]}


def save_pwrequests(d):
    os.makedirs(os.path.dirname(PWREQ_FILE), exist_ok=True)
    tmp = PWREQ_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, PWREQ_FILE)
    try:
        os.chmod(PWREQ_FILE, 0o600)
    except Exception:
        pass


def _prune_requests(d):
    """清掉过期请求；再按「保留所有 pending + 最近的已处理」截断。

    为什么不是简单保留最近 N 条：pending 才是要管理员处理的，截断时不能把它们丢在队列外
    让人以为没人提交过。"""
    now = datetime.datetime.now()
    keep = []
    for r in d.get("requests", []):
        if not isinstance(r, dict):
            continue
        ts = _parse_ts(r.get("ts"))
        if ts is not None and (now - ts).days > PWREQ_TTL_DAYS and r.get("status") != "pending":
            continue
        keep.append(r)
    if len(keep) > PWREQ_MAX:
        pending = [r for r in keep if r.get("status") == "pending"]
        done = [r for r in keep if r.get("status") != "pending"]
        done = done[-(max(0, PWREQ_MAX - len(pending))):]
        keep = pending + done
        keep.sort(key=lambda r: (r.get("ts") or "", r.get("id") or 0))
    d["requests"] = keep
    return d


def pwrequest_counts():
    d = load_pwrequests()
    pend = sum(1 for r in d["requests"] if r.get("status") == "pending")
    return {"pending": pend, "total": len(d["requests"])}


def pwrequest_public(r):
    """下发前端的字段（请求里不含任何密码相关数据，只有账号与说明）。"""
    return {
        "id": r.get("id"),
        "username": r.get("username"),
        "uid": r.get("uid"),
        "status": r.get("status"),
        "ts": r.get("ts"),
        "ip": r.get("ip"),
        "note": r.get("note") or "",
        "handled_at": r.get("handled_at") or "",
        "handled_by": r.get("handled_by") or "",
        "reply": r.get("reply") or "",
    }


def create_pwrequest(username, note, ip):
    """提交找回密码请求。返回 (ok, payload, http_status)。

    对外**永远**是同一句话——不管账号存不存在、是不是管理员、有没有重复提交。
    一旦让「重复提交」和「首次提交」返回不同的话，攻击者连发两次就能枚举账号。
    所以不存在的账号也返回成功（只是不入队），重复请求静默去重。"""
    un = str(username or "").strip()
    if not re.match(r"^[A-Za-z0-9_\u4e00-\u9fa5]{3,32}$", un):
        return False, {"ok": False, "error": "用户名格式不对（3-32 位字母/数字/下划线/中文）"}, 400
    note = str(note or "").strip()[:200]
    acc = _accounts()
    a = acc.get(un)
    if not isinstance(a, dict):
        # 不透露账号是否存在：对外统一话术，避免被拿来枚举用户
        return True, {"ok": True, "submitted": True}, 200
    if a.get("role") == "initial":
        # 唯一管理员账号不走自助找回：万一被人冒充提交，管理员会给自己发一次重置
        return True, {"ok": True, "submitted": True}, 200
    with _PWREQ_LOCK:
        d = _prune_requests(load_pwrequests())
        mine = [r for r in d["requests"]
                if r.get("username") == un and r.get("status") == "pending"]
        if mine:
            # 已有未处理请求：静默去重（返回的话与首次完全相同）
            return True, {"ok": True, "submitted": True}, 200
        if len([r for r in d["requests"] if r.get("status") == "pending"]) >= PWREQ_MAX:
            return False, {"ok": False, "error": "请求太多，请稍后再试"}, 429
        d["seq"] = int(d.get("seq") or 0) + 1
        d["requests"].append({
            "id": d["seq"],
            "username": un,
            "uid": str(a.get("uid") or ""),
            "status": "pending",
            "ts": _now(),
            "ip": str(ip or "")[:64],
            "note": note,
        })
        save_pwrequests(d)
    audit("pw-request-submit", "提交找回密码请求%s" % (("（留言：%s）" % note) if note else ""),
          target=un, user=un)
    return True, {"ok": True, "submitted": True}, 200


def gen_temp_password(n=12):
    """一次性临时密码。

    去掉 0/O/1/l/I 这些肉眼分不清的字符——临时密码要靠人工转告（站内没有邮件服务），
    用户照着敲错一位就登不上。12 位约 70 bit 熵，只用一次，够。"""
    alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(n))


def handle_pwrequest(req_id, action, reply, operator):
    """批准 / 拒绝。

    批准时由系统生成一次性临时密码：管理员不替用户挑密码、也不接触用户以后要用的密码。
    临时密码**只出现在这一次响应里**（服务端只存哈希），管理员转告用户后即作废——
    用户首次登录会被要求改成自己的密码（账号上打 must_change_pw 标记）。

    返回 (ok, payload, http_status)。"""
    try:
        rid = int(req_id)
    except (TypeError, ValueError):
        return False, {"ok": False, "error": "bad id"}, 400
    if action not in ("approve", "reject"):
        return False, {"ok": False, "error": "bad action"}, 400
    load_accounts = _dep("load_accounts")
    save_accounts = _dep("save_accounts")
    gen = _dep("generate_password_hash")
    lock = _dep("lock")
    temp = ""
    with _PWREQ_LOCK:
        d = _prune_requests(load_pwrequests())
        r = next((x for x in d["requests"] if int(x.get("id") or 0) == rid), None)
        if r is None:
            return False, {"ok": False, "error": "请求不存在或已过期"}, 404
        if r.get("status") != "pending":
            return False, {"ok": False, "error": "这条请求已经处理过"}, 409
        target = str(r.get("username") or "")
        if action == "approve":
            with lock:
                acc = load_accounts()
                a = acc.get(target)
                if not isinstance(a, dict):
                    r["status"] = "rejected"
                    r["handled_at"] = _now()
                    r["handled_by"] = operator
                    r["reply"] = "账号已不存在"
                    save_pwrequests(d)
                    return False, {"ok": False, "error": "账号已不存在"}, 404
                if a.get("role") == "initial":
                    return False, {"ok": False, "error": "初始管理员账号不走自助找回"}, 400
                temp = gen_temp_password()
                a["pw"] = gen(temp)
                a["must_change_pw"] = True     # 临时密码管理员见过，不能长期用
                acc[target] = a
                save_accounts(acc)
        r["status"] = "approved" if action == "approve" else "rejected"
        r["handled_at"] = _now()
        r["handled_by"] = operator
        r["reply"] = str(reply or "")[:200]
        save_pwrequests(d)
    audit("pw-request-" + action,
          "找回密码请求 #%d %s%s" % (rid, "批准" if action == "approve" else "拒绝",
                                  ("（备注：%s）" % reply) if reply else ""),
          target=target)
    # 临时密码只在这里出现一次：不落盘、不进审计流水，之后任何接口都取不回
    return True, {"ok": True, "id": rid, "status": r["status"], "username": target,
                  "temp_password": temp}, 200


def list_pwrequests(status=""):
    d = _prune_requests(load_pwrequests())
    rows = [pwrequest_public(r) for r in d["requests"]]
    rows.sort(key=lambda r: (r["status"] != "pending", -(int(r["id"] or 0))))
    if status:
        rows = [r for r in rows if r["status"] == status]
    return {"ok": True, "total": len(d["requests"]),
            "pending": sum(1 for r in d["requests"] if r.get("status") == "pending"),
            "requests": rows,
            "generated_at": _now()}


def change_own_password(username, old_password, new_password):
    """用户改自己的密码（登录态下调用）。返回 (ok, payload, http_status)。

    存在意义是「消除临时密码」：管理员批准找回时给的是一次性临时密码，
    用户拿到后必须能自己换成只有他知道的密码，否则管理员就永远知道他的密码。"""
    load_accounts = _dep("load_accounts")
    save_accounts = _dep("save_accounts")
    check = _dep("check_password_hash")
    gen = _dep("generate_password_hash")
    lock = _dep("lock")
    if not isinstance(new_password, str) or not (6 <= len(new_password) <= 128):
        return False, {"ok": False, "error": "新密码需为 6-128 位"}, 400
    if not isinstance(old_password, str) or not old_password:
        return False, {"ok": False, "error": "请输入当前密码"}, 400
    if old_password == new_password:
        return False, {"ok": False, "error": "新密码不能与当前密码相同"}, 400
    with lock:
        acc = load_accounts()
        a = acc.get(username)
        if not isinstance(a, dict):
            return False, {"ok": False, "error": "账号不存在"}, 404
        if not check(a.get("pw", ""), old_password):
            return False, {"ok": False, "error": "当前密码不对"}, 403
        a["pw"] = gen(new_password)
        a.pop("must_change_pw", None)     # 临时密码使命完成，撤掉强制改密标记
        acc[username] = a
        save_accounts(acc)
    audit("password-change", "本人修改密码", target=username, user=username)
    return True, {"ok": True}, 200


def _raters_of(work):
    """一部作品的评分明细：[{key,label,kind,score}]，账号维度优先。"""
    out = []
    raters = (work or {}).get("raters") or {}
    if not isinstance(raters, dict):
        return out
    for k, v in raters.items():
        try:
            score = int(v)
        except (TypeError, ValueError):
            continue
        if not (1 <= score <= 10):
            continue
        k = str(k)
        if k.startswith("u:"):
            out.append({"key": k, "label": k[2:], "kind": "user", "score": score})
        else:
            # 早期按终端 deviceId 记的评分，保留展示但标明来源，避免误认成游客
            out.append({"key": k, "label": "历史终端 " + k[:8], "kind": "guest", "score": score})
    out.sort(key=lambda x: (-x["score"], x["label"]))
    return out


def _catalog():
    fn = _dep("read_novel_data")
    try:
        d = fn() if callable(fn) else {}
    except Exception:
        d = {}
    return [w for w in (d.get("works") or []) if isinstance(w, dict)]


def _comments():
    fn = _dep("load_comments")
    try:
        d = fn() if callable(fn) else {}
    except Exception:
        d = {}
    return d if isinstance(d, dict) else {}


def _accounts():
    fn = _dep("load_accounts")
    try:
        d = fn() if callable(fn) else {}
    except Exception:
        d = {}
    return d if isinstance(d, dict) else {}


def _csv(filename, header, rows):
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(header)
    for r in rows:
        w.writerow(["" if v is None else v for v in r])
    data = "\ufeff" + buf.getvalue()     # BOM：Excel 直接打开不乱码
    resp = Response(data, mimetype="text/csv")
    resp.headers["Content-Type"] = "text/csv; charset=utf-8"
    resp.headers["Content-Disposition"] = 'attachment; filename="%s"' % filename
    resp.headers["Cache-Control"] = "no-store"
    return resp


def _guard():
    """只放初始管理员。返回 None 表示放行，否则返回 (响应, 状态码)。"""
    fn = _dep("current_role")
    role = fn() if callable(fn) else None
    if role != "initial":
        return jsonify({"ok": False, "error": "forbidden"}), 403
    return None


def _guard_write():
    g = _guard()
    if g:
        return g
    # CSRF 双保险之一：自定义头跨站表单带不上来（会先触发 CORS 预检）
    if (request.headers.get("X-Admin-Panel") or "") != "1":
        return jsonify({"ok": False, "error": "bad request header"}), 400
    return None


# ---------- 数据组装 ----------
def build_ratings():
    works = _catalog()
    items, records = [], []
    for w in works:
        lst = _raters_of(w)
        cnt = len(lst)
        sm = sum(x["score"] for x in lst)
        wid = str(w.get("id") or "")
        title = str(w.get("title") or "(无标题)")
        items.append({
            "id": wid,
            "title": title,
            "author": w.get("author"),
            "creator": w.get("creator"),
            "status": w.get("status"),
            "lastModified": w.get("lastModified"),
            "count": cnt,
            "sum": sm,
            "avg": round(sm / cnt, 2) if cnt else 0,
            "raters": lst,
        })
        for r in lst:
            records.append({"work_id": wid, "title": title, "author": w.get("author"),
                            "user": r["label"], "kind": r["kind"], "score": r["score"]})
    items.sort(key=lambda x: (-x["count"], x["title"]))
    records.sort(key=lambda x: (x["title"], -x["score"], x["user"]))
    return {"ok": True, "works": items, "records": records,
            "total_works": len(items),
            "total_records": len(records),
            "rated_works": sum(1 for x in items if x["count"]),
            "avg": round(sum(r["score"] for r in records) / len(records), 2) if records else 0,
            "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_users():
    acc = _accounts()
    works = _catalog()
    cs = _comments()
    # 每账号的「作品数 / 评分数 / 评论数」，一次扫完，不在循环里反复读盘
    work_cnt, rate_cnt, cmt_cnt = {}, {}, {}
    for w in works:
        for who in {str(w.get("creator") or ""), str(w.get("author") or "")}:
            if who:
                work_cnt[who] = work_cnt.get(who, 0) + 1
        for r in _raters_of(w):
            if r["kind"] == "user":
                rate_cnt[r["label"]] = rate_cnt.get(r["label"], 0) + 1
    for lst in cs.values():
        for c in (lst or []):
            if isinstance(c, dict) and c.get("user"):
                u = str(c["user"])
                cmt_cnt[u] = cmt_cnt.get(u, 0) + 1
    ag_ver = ""
    fn = _dep("agreement_version")
    if callable(fn):
        try:
            ag_ver = fn() or ""
        except Exception:
            ag_ver = ""
    rows = []
    for un, a in acc.items():
        if not isinstance(a, dict):
            continue
        pen = a.get("author")
        agm = a.get("agreement") if isinstance(a.get("agreement"), dict) else {}
        rows.append({
            "username": un,
            "uid": str(a.get("uid") or ""),
            "role": a.get("role", "regular"),
            "created_at": a.get("created_at", ""),
            "author": pen,
            "allWorks": bool(a.get("allWorks")),
            "agreement_version": str(agm.get("version") or ""),
            "agreement_at": str(agm.get("accepted_at") or ""),
            "agreement_ok": bool(agm) and str(agm.get("version") or "") == ag_ver,
            "pw": parse_hash(a.get("pw")),
            "works": work_cnt.get(un, 0) + (work_cnt.get(str(pen), 0) if pen else 0),
            "ratings": rate_cnt.get(un, 0),
            "comments": cmt_cnt.get(un, 0),
        })
    order = {"initial": 0, "certified": 1, "regular": 2}
    rows.sort(key=lambda r: (order.get(r["role"], 9), r["created_at"] or "", r["username"]))
    by_role = {}
    for r in rows:
        by_role[r["role"]] = by_role.get(r["role"], 0) + 1
    return {"ok": True, "total": len(rows), "by_role": by_role, "accounts": rows,
            "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def _sqlite_users(path, sql, cols):
    if not os.path.exists(path):
        return None
    out = []
    try:
        db = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=3)
        db.row_factory = sqlite3.Row
        try:
            for r in db.execute(sql).fetchall():
                d = dict(r)
                out.append({k: d.get(k) for k in cols})
        finally:
            db.close()
    except Exception:
        return None
    return out


def build_subusers():
    """子站注册账号（只读）。主站账号体系与子站各自独立，一并列出才叫「所有注册用户」。"""
    sources = []
    tb = _sqlite_users(
        TAGBATTLE_DB,
        "SELECT id, username, nickname, password, created_at, linked_main FROM users ORDER BY id",
        ["id", "username", "nickname", "password", "created_at", "linked_main"])
    sources.append({
        "key": "tagbattle", "name": "小游戏 ACGN Tag 大师", "path": TAGBATTLE_DB,
        "available": tb is not None,
        "users": [{
            "id": r["id"], "username": r["username"], "display": r["nickname"],
            "created_at": r["created_at"], "extra": r["linked_main"],
            "pw": parse_hash(r["password"]),
        } for r in (tb or [])],
    })
    sr = _sqlite_users(
        STORYRELAY_DB,
        "SELECT id, username, display_name, password_hash, created_at, is_admin FROM users ORDER BY id",
        ["id", "username", "display_name", "password_hash", "created_at", "is_admin"])
    sources.append({
        "key": "storyrelay", "name": "写作接龙 Story Relay", "path": STORYRELAY_DB,
        "available": sr is not None,
        "users": [{
            "id": r["id"], "username": r["username"], "display": r["display_name"],
            "created_at": r["created_at"], "extra": ("初始管理员" if r["is_admin"] else ""),
            "pw": parse_hash(r["password_hash"]),
        } for r in (sr or [])],
    })
    for s in sources:
        s["count"] = len(s["users"])
    return {"ok": True, "sources": sources,
            "total": sum(s["count"] for s in sources),
            "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_overview():
    users = build_users()
    ratings = build_ratings()
    logs = load_audit(limit=1)
    cl = {}
    fn = _dep("load_changelog")
    if callable(fn):
        try:
            cl = fn() or {}
        except Exception:
            cl = {}
    cs = _comments()
    sub = build_subusers()
    return {
        "ok": True,
        "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "accounts": {"total": users["total"], "by_role": users["by_role"]},
        "works": ratings["total_works"],
        "rating_records": ratings["total_records"],
        "rated_works": ratings["rated_works"],
        "rating_avg": ratings["avg"],
        "comments": sum(len(v or []) for v in cs.values()),
        "changelog_entries": len((cl or {}).get("entries") or []),
        "audit_total": logs["total"],
        "audit_actions": logs["actions"],
        "subusers": {s["key"]: s["count"] for s in sub["sources"]},
        "pw_requests": pwrequest_counts(),
        "note": "密码以 scrypt 哈希存储，不可还原；面板展示哈希三段并提供重置。",
    }


# ---------- 页面 ----------
_PAGE_CACHE = {"html": None, "mtime": None}
ADMIN_HTML = os.path.join(BASE, "admin.html")


def _page_html():
    try:
        m = os.path.getmtime(ADMIN_HTML)
        if _PAGE_CACHE["html"] is None or _PAGE_CACHE["mtime"] != m:
            with open(ADMIN_HTML, "r", encoding="utf-8") as f:
                _PAGE_CACHE["html"] = f.read()
            _PAGE_CACHE["mtime"] = m
        return _PAGE_CACHE["html"]
    except Exception:
        return None


def register(app):
    """把面板路由挂到主站 app 上（由 app.py 末尾调用一次）。"""

    @app.route("/admin", strict_slashes=False)
    @app.route("/admin/", strict_slashes=False)
    def admin_panel_page():
        fn = _dep("current_role")
        role = fn() if callable(fn) else None
        if role != "initial":
            # 不下发页面本体：非初始管理员连「后台长什么样」都拿不到
            body = ("<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"UTF-8\">"
                    "<meta name=\"robots\" content=\"noindex,nofollow\">"
                    "<title>403</title></head><body style=\"font-family:system-ui,sans-serif;"
                    "padding:48px;color:#555\">403 · 仅初始管理员可访问"
                    "<p><a href=\"/\">返回主站</a></p></body></html>")
            resp = Response(body, status=403, mimetype="text/html; charset=utf-8")
            resp.headers["Cache-Control"] = "no-store"
            resp.headers["X-Robots-Tag"] = "noindex, nofollow"
            return resp
        html = _page_html()
        if html is None:
            return Response("admin.html missing", status=500, mimetype="text/plain")
        resp = Response(html, mimetype="text/html; charset=utf-8")
        resp.headers["Cache-Control"] = "no-store"
        resp.headers["X-Robots-Tag"] = "noindex, nofollow"
        return resp

    @app.route("/api/admin-panel/overview", methods=["GET"])
    def admin_panel_overview():
        g = _guard()
        if g:
            return g
        return jsonify(build_overview())

    @app.route("/api/admin-panel/ratings", methods=["GET"])
    def admin_panel_ratings():
        g = _guard()
        if g:
            return g
        return jsonify(build_ratings())

    @app.route("/api/admin-panel/users", methods=["GET"])
    def admin_panel_users():
        g = _guard()
        if g:
            return g
        return jsonify(build_users())

    @app.route("/api/admin-panel/subusers", methods=["GET"])
    def admin_panel_subusers():
        g = _guard()
        if g:
            return g
        return jsonify(build_subusers())

    @app.route("/api/admin-panel/logs", methods=["GET"])
    def admin_panel_logs():
        g = _guard()
        if g:
            return g
        return jsonify(dict(load_audit(
            limit=request.args.get("limit", 500),
            offset=request.args.get("offset", 0),
            action=(request.args.get("action") or "").strip(),
            user=(request.args.get("user") or "").strip(),
            q=(request.args.get("q") or "").strip(),
        ), ok=True))

    @app.route("/api/admin-panel/reset-password", methods=["POST"])
    def admin_panel_reset_password():
        g = _guard_write()
        if g:
            return g
        body = request.get_json(force=True, silent=True) or {}
        target = str(body.get("target") or "").strip()
        password = body.get("password")
        if not target:
            return jsonify({"ok": False, "error": "缺少目标账号"}), 400
        if not isinstance(password, str) or not (6 <= len(password) <= 128):
            return jsonify({"ok": False, "error": "密码需为 6-128 位"}), 400
        load_accounts = _dep("load_accounts")
        save_accounts = _dep("save_accounts")
        gen = _dep("generate_password_hash")
        lock = _dep("lock")
        with lock:
            acc = load_accounts()
            a = acc.get(target)
            if not isinstance(a, dict):
                return jsonify({"ok": False, "error": "账号不存在"}), 404
            if a.get("role") == "initial":
                # 初始管理员（含本人）的密码不在这里改：避免一次误点把唯一入口锁死
                return jsonify({"ok": False, "error": "初始管理员账号请走服务器侧改密"}), 400
            a["pw"] = gen(password)
            acc[target] = a
            save_accounts(acc)
        audit("admin-reset-password", "后台重置密码", target=target)
        return jsonify({"ok": True, "target": target})

    # ---------- 找回密码请求 ----------
    # 三个接口分三种权限：提交是公开的（未登录也能发），列表与审批只给初始管理员，
    # 改密要求本人登录态。之所以不放在 app.py 里，理由同面板其它接口。
    @app.route("/api/pw-request", methods=["POST"])
    def api_pw_request():
        """公开：提交找回密码请求。对外话术统一，不透露账号是否存在。"""
        fn = _dep("rate_limited")
        if callable(fn):
            wait = fn("pwreq:" + _client_ip())
            if wait:
                return jsonify({"ok": False, "error": "提交太频繁，请 %d 秒后再试" % wait}), 429
        body = request.get_json(force=True, silent=True) or {}
        ok, payload, status = create_pwrequest(body.get("username"),
                                               body.get("note"), _client_ip())
        return jsonify(payload), status

    @app.route("/api/admin-panel/pw-requests", methods=["GET"])
    def admin_panel_pw_requests():
        g = _guard()
        if g:
            return g
        return jsonify(list_pwrequests((request.args.get("status") or "").strip()))

    @app.route("/api/admin-panel/pw-request-handle", methods=["POST"])
    def admin_panel_pw_request_handle():
        g = _guard_write()
        if g:
            return g
        body = request.get_json(force=True, silent=True) or {}
        fn = _dep("current_user")
        operator = fn() if callable(fn) else ""
        ok, payload, status = handle_pwrequest(body.get("id"), body.get("action"),
                                               body.get("reply"), operator)
        return jsonify(payload), status

    @app.route("/api/password-change", methods=["POST"])
    def api_password_change():
        """登录用户改自己的密码（要求当前密码）。用于消除管理员发的一次性临时密码。"""
        fn = _dep("current_user")
        u = fn() if callable(fn) else None
        if not u:
            return jsonify({"ok": False, "error": "请先登录"}), 401
        body = request.get_json(force=True, silent=True) or {}
        ok, payload, status = change_own_password(u, body.get("old_password"),
                                                  body.get("new_password"))
        return jsonify(payload), status

    @app.route("/api/admin-panel/export", methods=["GET"])
    def admin_panel_export():
        g = _guard()
        if g:
            return g
        what = (request.args.get("what") or "").strip()
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        if what == "users":
            d = build_users()
            return _csv("op-users-%s.csv" % stamp,
                        ["用户名", "UID", "角色", "注册时间", "笔名", "全部作品编辑权",
                         "协议版本", "签署时间", "作品数", "评分数", "评论数",
                         "哈希算法", "盐", "摘要"],
                        [[r["username"], r["uid"], r["role"], r["created_at"], r["author"] or "",
                          "是" if r["allWorks"] else "", r["agreement_version"], r["agreement_at"],
                          r["works"], r["ratings"], r["comments"],
                          r["pw"]["method"], r["pw"]["salt"], r["pw"]["hash"]]
                         for r in d["accounts"]])
        if what == "ratings":
            d = build_ratings()
            return _csv("op-ratings-%s.csv" % stamp,
                        ["作品ID", "书名", "作者", "评分账号", "来源", "分数"],
                        [[r["work_id"], r["title"], r["author"] or "", r["user"],
                          "账号" if r["kind"] == "user" else "历史终端", r["score"]]
                         for r in d["records"]])
        if what == "logs":
            d = load_audit(limit=5000, offset=0)
            return _csv("op-logs-%s.csv" % stamp,
                        ["时间", "账号", "IP", "动作", "对象", "详情", "成功", "来源"],
                        [[e.get("ts"), e.get("user"), e.get("ip"), e.get("action"),
                          e.get("target"), e.get("detail"), "是" if e.get("ok", True) else "否",
                          e.get("src") or "audit"]
                         for e in d["entries"]])
        if what == "subusers":
            d = build_subusers()
            rows = []
            for s in d["sources"]:
                for u in s["users"]:
                    rows.append([s["name"], u["id"], u["username"], u["display"] or "",
                                 u["created_at"] or "", u["extra"] or "",
                                 u["pw"]["method"], u["pw"]["salt"], u["pw"]["hash"]])
            return _csv("op-subusers-%s.csv" % stamp,
                        ["站点", "ID", "用户名", "昵称", "注册时间", "备注",
                         "哈希算法", "盐", "摘要"], rows)
        return jsonify({"ok": False, "error": "unknown export"}), 400
