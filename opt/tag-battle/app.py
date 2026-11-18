# -*- coding: utf-8 -*-
"""ACGN Tag 大师 —— 从标签库两两对决，50 轮后决出你心中的 No.1。
本地 Flask 服务：python app.py  ->  http://127.0.0.1:5000
"""
import json
import logging
import os
import random
import re
import secrets
import sqlite3
import threading
import time
import uuid
import urllib.request
from functools import wraps

from flask import Flask, render_template, request, jsonify, g, session
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash

from logutil import setup_logging, get_logger, log_path, ev

BASE = os.path.dirname(os.path.abspath(__file__))
# 允许用环境变量把数据库挪到仓库外（部署时放 /var/lib/tag-battle/tags.db 更安全，
# 且不会让 *.db 落进代码目录被误提交）
DB = os.environ.get("TAGBATTLE_DB") or os.path.join(BASE, "tags.db")

app = Flask(__name__)

# ---------- 会话密钥 ----------
# 旧实现是 os.environ.get("SECRET_KEY", "tag-battle-dev-secret")：
# 默认值公开写在源码里，任何人都能离线签一个 {"admin": true} 的
# session cookie 直接接管后台。现在改成：有环境变量就用，没有就
# 现场随机生成（重启后旧会话失效，这是可接受的代价）。
_SECRET = (os.environ.get("SECRET_KEY") or "").strip()
_SECRET_GENERATED = not _SECRET
if not _SECRET:
    _SECRET = secrets.token_hex(32)
app.secret_key = _SECRET

# ---------- 管理员口令 ----------
# 支持两种形式，优先用哈希：
#   ADMIN_PASSWORD_HASH = pbkdf2:sha256:...   （python -c "from werkzeug.security import generate_password_hash as g; print(g('你的密码'))"）
#   ADMIN_PASSWORD      = 明文（兼容旧部署，比较时用常数时间）
# 两者都没配 => 后台登录被彻底关闭，而不是回退到 "admin"。
ADMIN_PASSWORD_HASH = (os.environ.get("ADMIN_PASSWORD_HASH") or "").strip()
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD") or ""

# 关键：把本游戏的 session cookie 名从默认的「session」改成独立名称，
# 否则会与同域同路径下的主站（novel-reader）「session」cookie 互相覆盖，
# 导致主站与小游戏无法同时登录、也无法在关联时读到主站登录态。
app.config["SESSION_COOKIE_NAME"] = "tagbattle_session"
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
# 站点经 HTTPS 暴露时置 1；本机 http 调试时可设 COOKIE_SECURE=0 否则登录态不生效
if (os.environ.get("COOKIE_SECURE") or "1") == "1":
    app.config["SESSION_COOKIE_SECURE"] = True

# 子路径部署：由 Nginx 在 /tagbattle/ 前缀下反代时设 APP_BASE=/tagbattle。
# 模板用它给静态资源、页面链接、接口地址统一加前缀（与 /qa 的 OP娘 同一套约定）。
# 留空则按站点根路径部署，本地开发不受影响。
APP_BASE = os.environ.get("APP_BASE", "").rstrip("/")

# 同时把应用挂载到 APP_BASE 前缀下，这样：
#   https://www.opliterature.com/tagbattle/xxx  （Nginx 剥掉前缀后转发，走根挂载）
#   http://<IP>:8087/tagbattle/xxx               （直连时由这里的前缀挂载处理）
#   http://<IP>:8087/xxx                         （原来的直连方式，继续可用）
# DispatcherMiddleware 会把前缀写进 SCRIPT_NAME、从 PATH_INFO 剥掉，路由照常命中。
if APP_BASE:
    from werkzeug.middleware.dispatcher import DispatcherMiddleware
    app.wsgi_app = DispatcherMiddleware(app.wsgi_app, {APP_BASE: app.wsgi_app})


@app.context_processor
def _inject_app_base():
    """让所有模板都能拿到 app_base，无需逐个 render_template 传参。"""
    return {"app_base": APP_BASE}

# ── 日志：控制台 + logs/app.log（按天轮转） ──
setup_logging()
log_app = get_logger("app")      # 启动 / 请求 / 错误
log_auth = get_logger("auth")    # 账号相关
log_tag = get_logger("tag")      # 标签库 CRUD
log_room = get_logger("room")    # 多人房间
log_game = get_logger("game")    # 单人对局


# 允许跨域 + 静态资源禁用缓存
# 跨域：即便页面被当作静态文件在别的端口/来源打开（例如预览面板），
#       也能正常调用本机 5000 端口的 API，避免出现空白页面。
#       注意：只回显同源/配置的白名单，不再无条件回 "*"（配合 Cookie 认证会变成
#       任意站点都能替访客发请求）。本地端口预览用 TAGBATTLE_CORS_ORIGINS 白名单控制。
# 禁缓存：改完 JS/CSS 刷新即可生效，不必手动清浏览器缓存。
_CORS_ALLOW = [
    o.strip().rstrip("/")
    for o in (os.environ.get("TAGBATTLE_CORS_ORIGINS") or "").split(",")
    if o.strip()
]


@app.after_request
def _cors_and_nocache(resp):
    origin = (request.headers.get("Origin") or "").rstrip("/")
    if origin and origin in _CORS_ALLOW:
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Vary"] = "Origin"
        resp.headers["Access-Control-Allow-Credentials"] = "true"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
    if request.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-store, must-revalidate"
    return resp


# ───────────────────────── 日志：请求 / 响应 / 异常 ─────────────────────────
# 静态资源与轮询接口太频繁，只在 DEBUG 级别记录，避免把日志刷爆。
_NOISY_PREFIXES = ("/static/", "/favicon.ico")


def _is_noisy(path):
    if any(path.startswith(p) for p in _NOISY_PREFIXES):
        return True
    return path in ("/api/health",) or (
        path.startswith("/api/room/") and path.endswith("/state")
    )


@app.before_request
def _log_request_start():
    g._t0 = time.time()
    if not _is_noisy(request.path):
        log_app.info(ev("请求", method=request.method, path=request.path,
                        ip=request.headers.get("X-Real-IP") or request.remote_addr))


@app.after_request
def _log_request_end(resp):
    cost = (time.time() - getattr(g, "_t0", time.time())) * 1000
    if _is_noisy(request.path):
        log_app.debug(ev("请求完成", method=request.method, path=request.path,
                         status=resp.status_code, ms=round(cost, 1)))
    else:
        lvl = logging.WARNING if resp.status_code >= 400 else logging.INFO
        log_app.log(lvl, ev("请求完成", method=request.method, path=request.path,
                            status=resp.status_code, ms=round(cost, 1)))
    return resp


@app.errorhandler(Exception)
def _log_unhandled(e):
    """未捕获异常：记下堆栈，同时返回统一 JSON，方便前端提示。
    404/405 这类 HTTPException 属于正常响应，按原样返回，只记一行警告。"""
    if isinstance(e, HTTPException):
        log_app.warning(ev("HTTP异常", code=e.code, method=request.method, path=request.path))
        return e.get_response()
    log_app.exception(ev("未处理异常", method=request.method, path=request.path,
                         err=type(e).__name__, detail=str(e)))
    return jsonify(error=f"服务器内部错误：{type(e).__name__}"), 500


# 内存中的进行中对局（重启即清空，符合"本地小工具"定位）
# 这两个 dict 会被多个请求线程同时读写，所有访问都必须持有 _ROOM_LOCK；
# 原先没有任何锁，两人同时确认/踢人时会出现「同一回合双计票」和丢成员。
games = {}
rooms = {}  # 房间号 -> room dict（同样重启清空）
_ROOM_LOCK = threading.RLock()

# 房间存活时间：超过这个秒数没有任何活动就在下次访问时被回收。
# 原实现只有「最后一人离开」才 pop，玩家直接关浏览器会让 rooms 永驻内存。
ROOM_IDLE_TTL = int(os.environ.get("ROOM_IDLE_TTL") or 6 * 3600)
ROOM_MAX_MEMBERS = int(os.environ.get("ROOM_MAX_MEMBERS") or 12)
GAME_IDLE_TTL = int(os.environ.get("GAME_IDLE_TTL") or 6 * 3600)
GAME_MAX = int(os.environ.get("GAME_MAX") or 500)

# 多人模式计时（秒）
VOTE_SECONDS = 30
REVEAL_SECONDS = 6
_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

# 分类 -> 前端展示用配色 / 图标（与 CSS 变量呼应；同时决定游戏设置里的分类勾选项）
CATEGORY_META = {
    "性格": {"color": "#f09199", "emoji": "🧠"},
    "外貌": {"color": "#5b8def", "emoji": "👁️"},
    "身份": {"color": "#9b6dff", "emoji": "🎭"},
    "背景": {"color": "#e9a23b", "emoji": "📜"},
    "能力": {"color": "#1fa85a", "emoji": "✨"},
    "关系": {"color": "#e0344a", "emoji": "🔗"},
    "性向": {"color": "#12b3a8", "emoji": "🌈"},
    "萌点": {"color": "#ff7eb6", "emoji": "💗"},
    "缺陷": {"color": "#8e8ea0", "emoji": "⚠️"},
}
CATEGORIES = list(CATEGORY_META.keys())


# ───────────────────────── 数据库 ─────────────────────────
DB_TIMEOUT = float(os.environ.get("DB_TIMEOUT") or 10.0)


def get_db():
    db = getattr(g, "_db", None)
    if db is None:
        # 原实现只有 sqlite3.connect(DB)：并发写直接 "database is locked"（默认 5 秒超时）
        # 然后被 errorhandler 包成 500。这里加忙等超时 + WAL，让读写互不阻塞。
        db = g._db = sqlite3.connect(DB, timeout=DB_TIMEOUT)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA busy_timeout = %d" % int(DB_TIMEOUT * 1000))
            db.execute("PRAGMA journal_mode = WAL")
            db.execute("PRAGMA synchronous = NORMAL")
        except sqlite3.Error:
            log_app.debug(ev("SQLite PRAGMA 设置失败", db=DB))
    return db


@app.teardown_appcontext
def close_db(exc):
    db = getattr(g, "_db", None)
    if db is not None:
        db.close()


def init_db():
    db = sqlite3.connect(DB)
    db.execute(
        """CREATE TABLE IF NOT EXISTS tags (
            id INTEGER PRIMARY KEY,
            name TEXT UNIQUE,
            category TEXT,
            description TEXT,
            examples TEXT
        )"""
    )
    # 账号表：昵称与账号关联，多人游戏需登录
    db.execute(
        """CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY,
            username TEXT UNIQUE,
            password TEXT,
            nickname TEXT,
            created_at TEXT,
            linked_main TEXT
        )"""
    )
    # 兼容旧库：补加 linked_main 列（关联主站账号用）；列已存在则忽略
    try:
        db.execute("ALTER TABLE users ADD COLUMN linked_main TEXT")
    except sqlite3.OperationalError:
        pass
    from tags_data import TAGS

    INSERT_SQL = "INSERT INTO tags (name, category, description, examples) VALUES (?, ?, ?, ?)"
    n = db.execute("SELECT COUNT(*) FROM tags").fetchone()[0]
    if n == 0:
        # 空库：全量播种
        db.executemany(INSERT_SQL, TAGS)
        db.commit()
        log_tag.info(ev("标签库首次播种", count=len(TAGS)))
    else:
        # 增量补种：只插入数据集里新增、库中没有的标签。
        # 已存在的标签不会被覆盖，因此后台的编辑、以及账号数据都不受影响。
        exist = {r[0] for r in db.execute("SELECT name FROM tags")}
        todo = [t for t in TAGS if t[0] not in exist]
        if todo:
            db.executemany(INSERT_SQL, todo)
            db.commit()
            log_tag.info(ev("标签库增量补充", added=len(todo),
                            names=",".join(t[0] for t in todo), total=n + len(todo)))
        else:
            log_tag.info(ev("标签库已就绪", count=n))
    db.close()


# ───────────────────────── 工具 ─────────────────────────
def _opt(tag, state):
    return {
        "id": tag["id"],
        "name": tag["name"],
        "category": tag["category"],
        "description": tag["description"],
        "examples": tag.get("examples") or "",
        "is_champion": state["champion"] is not None
        and tag["id"] == state["champion"],
    }


def _build_state(state, finished=False, reveal=None):
    left, right = state["pair"]
    return {
        "round": state["round"],
        "total": state["total"],
        "pool_size": len(state["pool"]),
        "champion_streak": state["streak"],
        "options": [_opt(left, state), _opt(right, state)],
        "finished": finished,
        "final": reveal,
    }


# ───────────────────────── 路由 ─────────────────────────
@app.route("/")
def page_main():
    """主界面：选择单人 / 多人模式"""
    return render_template("main.html")


@app.route("/single")
def page_single():
    """单人模式：独自两两对决"""
    return render_template("single.html")


@app.route("/multi")
def page_multi():
    """多人模式：创建 / 加入房间与房间设置"""
    return render_template("multi.html")


@app.route("/play")
def page_play():
    """多人模式：游戏进行页（房间信息从 localStorage 读取）"""
    return render_template("play.html")


# ───────────────────────── 管理员后台 ─────────────────────────
# 管理员登录失败计数：同一 IP 连续失败 _ADMIN_MAX_FAIL 次后锁 _ADMIN_LOCK_SEC 秒。
_ADMIN_FAILS = {}
_ADMIN_FAIL_LOCK = threading.Lock()
_ADMIN_MAX_FAIL = 5
_ADMIN_LOCK_SEC = 300


def _admin_locked(ip):
    now = time.time()
    with _ADMIN_FAIL_LOCK:
        hits = [t for t in _ADMIN_FAILS.get(ip, []) if now - t < _ADMIN_LOCK_SEC]
        _ADMIN_FAILS[ip] = hits
        return len(hits) >= _ADMIN_MAX_FAIL


def _admin_fail(ip):
    with _ADMIN_FAIL_LOCK:
        _ADMIN_FAILS.setdefault(ip, []).append(time.time())


def _admin_clear(ip):
    with _ADMIN_FAIL_LOCK:
        _ADMIN_FAILS.pop(ip, None)


def _admin_password_ok(pw):
    """优先比 hash；没配 hash 才退回明文比较（常数时间）。两者都没配 => 一律拒绝。"""
    if ADMIN_PASSWORD_HASH:
        try:
            return check_password_hash(ADMIN_PASSWORD_HASH, pw)
        except Exception:
            return False
    if ADMIN_PASSWORD:
        return secrets.compare_digest(pw, ADMIN_PASSWORD)
    return False


def admin_required(f):
    @wraps(f)
    def dec(*args, **kwargs):
        if not session.get("admin"):
            return jsonify(error="未登录或权限不足"), 401
        return f(*args, **kwargs)

    return dec


@app.route("/admin")
def admin_page():
    if not session.get("admin"):
        return render_template("admin_login.html")
    return render_template("admin.html", categories=CATEGORIES)


@app.route("/admin/login", methods=["POST"])
def admin_login():
    data = request.get_json(silent=True) or {}
    pw = data.get("password") or request.form.get("password", "")
    ip = request.headers.get("X-Real-IP") or request.remote_addr or "-"
    if _admin_locked(ip):
        log_auth.warning(ev("管理员登录被锁定", ip=ip))
        return jsonify(error="尝试次数过多，请 %d 分钟后再试" % (_ADMIN_LOCK_SEC // 60)), 429
    # 原实现是 pw == ADMIN_PASSWORD（明文、非常数时间、默认口令 "admin"）
    if _admin_password_ok(pw):
        _admin_clear(ip)
        session["admin"] = True
        log_auth.info(ev("管理员登录成功", ip=ip))
        return jsonify(ok=True)
    _admin_fail(ip)
    log_auth.warning(ev("管理员登录失败", ip=ip))
    return jsonify(error="密码错误"), 401


@app.route("/admin/logout", methods=["POST"])
def admin_logout():
    session.pop("admin", None)
    log_auth.info(ev("管理员退出"))
    return jsonify(ok=True)


@app.route("/api/tags", methods=["GET"])
@admin_required
def list_tags():
    db = get_db()
    rows = db.execute(
        "SELECT id, name, category, description, examples FROM tags ORDER BY category, name"
    ).fetchall()
    return jsonify([dict(r) for r in rows])


@app.route("/api/tags", methods=["POST"])
@admin_required
def create_tag():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    category = data.get("category") or ""
    desc = (data.get("description") or "").strip()
    examples = (data.get("examples") or "").strip()
    if not name or category not in CATEGORY_META:
        return jsonify(error="名称或分类无效"), 400
    db = get_db()
    try:
        cur = db.execute(
            "INSERT INTO tags (name, category, description, examples) VALUES (?, ?, ?, ?)",
            (name, category, desc, examples),
        )
        db.commit()
    except sqlite3.IntegrityError:
        log_tag.warning(ev("新建标签失败：重名", name=name))
        return jsonify(error="标签名已存在"), 409
    log_tag.info(ev("新建标签", id=cur.lastrowid, name=name, category=category))
    return jsonify(id=cur.lastrowid, ok=True), 201


@app.route("/api/tags/<int:tid>", methods=["PUT"])
@admin_required
def update_tag(tid):
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    category = data.get("category") or ""
    desc = (data.get("description") or "").strip()
    examples = (data.get("examples") or "").strip()
    if not name or category not in CATEGORY_META:
        return jsonify(error="名称或分类无效"), 400
    db = get_db()
    cur = db.execute(
        "UPDATE tags SET name=?, category=?, description=?, examples=? WHERE id=?",
        (name, category, desc, examples, tid),
    )
    db.commit()
    if cur.rowcount == 0:
        log_tag.warning(ev("编辑标签失败：不存在", id=tid))
        return jsonify(error="标签不存在"), 404
    log_tag.info(ev("编辑标签", id=tid, name=name, category=category))
    return jsonify(ok=True)


@app.route("/api/tags/<int:tid>", methods=["DELETE"])
@admin_required
def delete_tag(tid):
    db = get_db()
    row = db.execute("SELECT name FROM tags WHERE id=?", (tid,)).fetchone()
    cur = db.execute("DELETE FROM tags WHERE id=?", (tid,))
    db.commit()
    if cur.rowcount == 0:
        log_tag.warning(ev("删除标签失败：不存在", id=tid))
        return jsonify(error="标签不存在"), 404
    log_tag.info(ev("删除标签", id=tid, name=(row["name"] if row else "-")))
    return jsonify(ok=True)


@app.route("/api/new", methods=["POST"])
def new_game():
    data = request.get_json(silent=True) or {}
    total = int(data.get("total", 50))
    total = max(5, min(200, total))
    cats = data.get("categories") or []

    db = get_db()
    if cats:
        ph = ",".join("?" * len(cats))
        rows = db.execute(
            f"SELECT id, name, category, description, examples FROM tags WHERE category IN ({ph})",
            cats,
        ).fetchall()
    else:
        rows = db.execute(
            "SELECT id, name, category, description, examples FROM tags"
        ).fetchall()

    pool = [dict(r) for r in rows]
    if len(pool) < 2:
        log_game.warning(ev("开局失败：标签池太小", pool=len(pool), categories=cats))
        return jsonify(error="标签池太小，无法开始"), 400

    a, b = random.sample(pool, 2)
    gid = uuid.uuid4().hex
    with _ROOM_LOCK:
        _sweep_games()
        games[gid] = {
            "pool": pool,
            "champion": None,
            "used": set(),
            "seen": {a["id"], b["id"]},
            "round": 0,
            "total": total,
            "streak": 0,
            "pair": [a, b],
            "history": [],
            "picks": {},
            "touched": time.time(),
        }
        state = _build_state(games[gid])
    log_game.info(ev("单人开局", game=gid, total=total, pool=len(pool),
                     categories=",".join(cats) if cats else "全部"))
    return jsonify({"game_id": gid, **state})


@app.route("/api/pick", methods=["POST"])
def pick():
    # 单人对局状态也是共享可变 dict；包进同一把锁，避免两个标签页同时 -> 计票丢失
    with _ROOM_LOCK:
        _sweep_games()
        return _pick_locked()


def _pick_locked():
    data = request.get_json(silent=True) or {}
    gid = data.get("game_id")
    chosen_id = data.get("chosen")
    state = games.get(gid)
    if not state:
        return jsonify(error="对局不存在或已过期"), 404
    _touch(state)

    left, right = state["pair"]
    if chosen_id not in (left["id"], right["id"]):
        return jsonify(error="非法选择"), 400

    winner = left if left["id"] == chosen_id else right
    loser = right if winner is left else left

    state["picks"][chosen_id] = state["picks"].get(chosen_id, 0) + 1
    state["seen"].update((left["id"], right["id"]))
    state["used"].add(loser["id"])

    # 卫冕 / 加冕逻辑：被选择的保留，未选择的被替换
    if state["champion"] is None:
        state["champion"] = winner["id"]
        state["streak"] = 1
    elif winner["id"] == state["champion"]:
        state["streak"] += 1
    else:
        state["champion"] = winner["id"]
        state["streak"] = 1

    state["history"].append(
        {"round": state["round"] + 1, "winner": winner["name"], "loser": loser["name"]}
    )
    state["round"] += 1

    # 达到总轮数 -> 决出最终答案
    if state["round"] >= state["total"]:
        champ = next(t for t in state["pool"] if t["id"] == state["champion"])
        name_of = {t["id"]: t["name"] for t in state["pool"]}
        top = sorted(state["picks"].items(), key=lambda x: -x[1])[:5]
        reveal = {
            "name": champ["name"],
            "category": champ["category"],
            "description": champ["description"],
            "examples": champ.get("examples") or "",
            "streak": state["streak"],
            "defeated": len(state["history"]),
            "top_picks": [{"name": name_of[i], "count": c} for i, c in top],
        }
        log_game.info(ev("单人结束", game=gid, champion=champ["name"],
                         rounds=state["total"], streak=state["streak"]))
        return jsonify(_build_state(state, finished=True, reveal=reveal))

    # 抽取新挑战者（排除当前卫冕者与已出现过的标签）
    candidates = [
        t for t in state["pool"] if t["id"] != state["champion"] and t["id"] not in state["seen"]
    ]
    if not candidates:  # 池子快耗尽时的兜底
        candidates = [t for t in state["pool"] if t["id"] != state["champion"]]
    challenger = random.choice(candidates)
    state["seen"].add(challenger["id"])
    champ_t = next(t for t in state["pool"] if t["id"] == state["champion"])
    state["pair"] = [champ_t, challenger]
    return jsonify(_build_state(state))


# ───────────────────────── 账号（多人游戏需登录） ─────────────────────────
# 认证限流：原先注册/登录可以无限次尝试，配合 generate_password_hash 的
# pbkdf2 成本，既能撞库也能把 CPU 打满。这里按「账号+IP」做滑动窗口。
_AUTH_LOCK = threading.Lock()
_AUTH_HITS = {}
_AUTH_WINDOW = 300.0
_AUTH_MAX = 10


def _client_ip():
    fwd = (request.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
    return fwd or request.remote_addr or "-"


def _auth_rate_limited(key):
    """返回 0 表示放行，>0 表示需要等待的秒数。"""
    now = time.time()
    with _AUTH_LOCK:
        hits = [t for t in _AUTH_HITS.get(key, []) if now - t < _AUTH_WINDOW]
        if len(_AUTH_HITS) > 2000:
            for k in [k for k, v in _AUTH_HITS.items() if not v or now - v[-1] > _AUTH_WINDOW]:
                _AUTH_HITS.pop(k, None)
        if len(hits) >= _AUTH_MAX:
            _AUTH_HITS[key] = hits
            return int(_AUTH_WINDOW - (now - hits[0])) + 1
        hits.append(now)
        _AUTH_HITS[key] = hits
        return 0


def _current_user():
    """返回当前登录用户（Row）或 None"""
    uid = session.get("uid")
    if not uid:
        return None
    return get_db().execute(
        "SELECT id, username, nickname, linked_main FROM users WHERE id=?", (uid,)
    ).fetchone()


def _user_json(u):
    return {"id": u["id"], "username": u["username"], "nickname": u["nickname"],
            "linked": bool(u["linked_main"])}


@app.route("/api/auth/me")
def auth_me():
    u = _current_user()
    if not u:
        return jsonify(logged_in=False)
    return jsonify(logged_in=True, user=_user_json(u))


@app.route("/api/auth/register", methods=["POST"])
def auth_register():
    wait = _auth_rate_limited("reg:" + _client_ip())
    if wait:
        log_auth.warning(ev("注册被限流", ip=_client_ip()))
        return jsonify(error="注册太频繁，请 %d 秒后再试" % wait), 429
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    nickname = (data.get("nickname") or "").strip() or username
    if len(username) < 2 or len(username) > 20:
        return jsonify(error="账号长度需为 2-20 个字符"), 400
    if len(password) < 4:
        return jsonify(error="密码至少 4 位"), 400
    if len(nickname) > 16:
        return jsonify(error="昵称最多 16 个字符"), 400
    db = get_db()
    if db.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
        log_auth.warning(ev("注册失败：账号已存在", user=username))
        return jsonify(error="该账号已存在"), 409
    cur = db.execute(
        "INSERT INTO users (username, password, nickname, created_at) VALUES (?, ?, ?, ?)",
        (username, generate_password_hash(password), nickname, time.strftime("%Y-%m-%d %H:%M:%S")),
    )
    db.commit()
    session["uid"] = cur.lastrowid
    log_auth.info(ev("注册成功", user=username, nickname=nickname, id=cur.lastrowid))
    u = db.execute(
        "SELECT id, username, nickname, linked_main FROM users WHERE id=?", (cur.lastrowid,)
    ).fetchone()
    return jsonify(logged_in=True, user=_user_json(u))


@app.route("/api/auth/login", methods=["POST"])
def auth_login():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    key = "login:%s@%s" % (username, _client_ip())
    wait = _auth_rate_limited(key)
    if wait:
        log_auth.warning(ev("登录被限流", user=username, ip=_client_ip()))
        return jsonify(error="尝试太频繁，请 %d 秒后再试" % wait), 429
    db = get_db()
    row = db.execute(
        "SELECT id, username, nickname, password, linked_main FROM users WHERE username=?", (username,)
    ).fetchone()
    if not row or not check_password_hash(row["password"], password):
        log_auth.warning(ev("登录失败", user=username, ip=request.remote_addr))
        return jsonify(error="账号或密码错误"), 401
    with _AUTH_LOCK:
        _AUTH_HITS.pop(key, None)      # 成功即清零，避免正常用户被历史失败拖累
    session["uid"] = row["id"]
    log_auth.info(ev("登录成功", user=username, id=row["id"], ip=request.remote_addr))
    return jsonify(logged_in=True, user=_user_json(row))


@app.route("/api/auth/logout", methods=["POST"])
def auth_logout():
    u = _current_user()
    session.pop("uid", None)
    log_auth.info(ev("退出登录", user=(u["username"] if u else "-")))
    return jsonify(ok=True)


# 主站（novel-reader）地址：本机 Flask 在 127.0.0.1:8086；也可用环境变量覆盖。
MAIN_SITE_URL = os.environ.get("MAIN_SITE_URL", "http://127.0.0.1:8086")


@app.route("/api/auth/link-main", methods=["POST"])
def auth_link_main():
    """关联主站账号：以小游戏同域下浏览器自动带上的主站 session cookie 为凭证。

    浏览器访问 /tagbattle/ 时，会把主站（opliterature.com）的 session cookie 一并发送；
    本接口将该 Cookie 转发给主站 /api/me 核验真实登录态。核验通过则以该主站账号直接
    登录小游戏（新建/复用同名账号），无需在小游戏里再输一次密码，也不信任客户端自报的用户名。
    若主站未登录，返回 401 并提示先登录主站——前端据此给出提示。
    """
    cookie = request.headers.get("Cookie", "")
    main_user = None
    try:
        req = urllib.request.Request(
            MAIN_SITE_URL.rstrip("/") + "/api/me",
            headers={"Cookie": cookie, "User-Agent": "tagbattle-link-main"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        main_user = data.get("username") or None
    except Exception as e:  # noqa: BLE001
        log_auth.warning(ev("关联主站：主站接口调用失败", err=str(e)))
        return jsonify(error="无法连接主站，请稍后重试"), 502

    if not main_user:
        return jsonify(
            error="请先登录 OP文学社主站账号，再回来点击「关联主站账号」。",
            need_main_login=True,
        ), 401

    db = get_db()
    row = db.execute(
        "SELECT id, username, nickname, linked_main FROM users WHERE username=?", (main_user,)
    ).fetchone()
    if not row:
        cur = db.execute(
            "INSERT INTO users (username, password, nickname, created_at, linked_main) "
            "VALUES (?, ?, ?, ?, ?)",
            (main_user, generate_password_hash(""), main_user,
             time.strftime("%Y-%m-%d %H:%M:%S"), main_user),
        )
        db.commit()
        uid = cur.lastrowid
        nickname = main_user
    else:
        uid = row["id"]
        nickname = row["nickname"] or main_user
        if not row["linked_main"]:
            db.execute("UPDATE users SET linked_main=? WHERE id=?", (main_user, uid))
            db.commit()
    session["uid"] = uid
    log_auth.info(ev("关联主站登录成功", user=main_user, id=uid))
    u = db.execute(
        "SELECT id, username, nickname, linked_main FROM users WHERE id=?", (uid,)
    ).fetchone()
    return jsonify(logged_in=True, user=_user_json(u), linked=True)


@app.route("/api/auth/nickname", methods=["POST"])
def auth_nickname():
    """修改昵称（与账号关联，下次进入房间自动带出）"""
    u = _current_user()
    if not u:
        return jsonify(error="请先登录"), 401
    nickname = ((request.get_json(silent=True) or {}).get("nickname") or "").strip()
    if not nickname:
        return jsonify(error="昵称不能为空"), 400
    if len(nickname) > 16:
        return jsonify(error="昵称最多 16 个字符"), 400
    db = get_db()
    db.execute("UPDATE users SET nickname=? WHERE id=?", (nickname, u["id"]))
    db.commit()
    log_auth.info(ev("修改昵称", user=u["username"], old=u["nickname"], new=nickname))
    return jsonify(ok=True, nickname=nickname)


# ───────────────────────── 多人模式（房间） ─────────────────────────
def _gen_code():
    for _ in range(200):
        code = "".join(random.choices(_CODE_CHARS, k=4))
        if code not in rooms:
            return code
    raise RuntimeError("房间号已用尽")


def _sweep_rooms():
    """回收长期无人活动的房间（调用方必须已持有 _ROOM_LOCK）。

    原实现只有「最后一人离开 / 被踢光」才 rooms.pop()：玩家直接闭标签页，
    房间会永远留在内存里，进程不重启就不会消失。
    """
    now = time.time()
    for code in [c for c, r in rooms.items() if now - r.get("touched", now) > ROOM_IDLE_TTL]:
        rooms.pop(code, None)
        log_room.info(ev("回收空闲房间", code=code))


def _sweep_games():
    """回收长期无人操作的单人对局（调用方必须已持有 _ROOM_LOCK）。"""
    now = time.time()
    for gid in [k for k, v in games.items() if now - v.get("touched", now) > GAME_IDLE_TTL]:
        games.pop(gid, None)
    # 兜底：单人对局是匿名可建的，防止被刷爆内存
    if len(games) > GAME_MAX:
        for gid in sorted(games, key=lambda k: games[k].get("touched", 0))[: len(games) - GAME_MAX]:
            games.pop(gid, None)


def _touch(obj):
    obj["touched"] = time.time()


# ───────────── 房间玩家身份与会话绑定 ─────────────
# 原实现的每个 /api/room/<code>/* 接口都只信请求体里的 "player" 字段：
# 知道别人的 8 位 player_id 就能替他投票、把他踢出房间。现在把
# 「账号 → 该房间里的 player_id」记在服务端会话里，接口一律以会话为准，
# 请求体里的 player 只作为兼容保留（并校验一致）。
def _bind_player(code, pid):
    binding = session.get("room_players") or {}
    binding[code] = pid
    session["room_players"] = binding


def _bound_player(code):
    return (session.get("room_players") or {}).get(code)


def _resolve_player(code, room, data=None):
    """返回 (pid, error_response)。玩家身份只认服务端会话。

    这里刻意**不接受**请求体或 query 里的 player 作为身份来源：那等于
    「知道别人的 8 位 id 就能冒充他投票/踢人」。pid 只在 create/join 时由
    服务端签发并写进会话。老前端在 create/join 之后仍带 player 参数，
    只是被忽略，不影响功能。
    """
    pid = _bound_player(code)
    if not pid:
        return None, (jsonify(error="房间身份已失效，请重新加入房间"), 403)
    if not any(p["id"] == pid for p in room["players"]):
        return None, (jsonify(error="你已离开该房间"), 403)
    return pid, None


def _room_opt(tag, champion_id, voters=None):
    return {
        "id": tag["id"],
        "name": tag["name"],
        "category": tag["category"],
        "description": tag["description"],
        "examples": tag.get("examples") or "",
        "is_champion": champion_id is not None and tag["id"] == champion_id,
        # 已选该选项的成员名单，形如 [{"name": "小明", "confirmed": True}]
        # confirmed=False 表示只是「预选择」，尚未点确认，不计入票数
        "voters": voters or [],
    }


def _room_voters(room):
    """按玩家加入顺序汇总每个选项上的名单，区分「预选择」与「已确认」。"""
    left, right = room["pair"]
    voters = {left["id"]: [], right["id"]: []}
    for p in room["players"]:
        if p["id"] in room["picks"]:
            pick = room["picks"][p["id"]]
            if pick in voters:
                voters[pick].append({"name": p["name"], "confirmed": True})
        elif p["id"] in room["prepicks"]:
            pick = room["prepicks"][p["id"]]
            if pick in voters:
                voters[pick].append({"name": p["name"], "confirmed": False})
    return voters


def _room_start_round(room):
    pool = room["pool"]
    if room["champion"] is None:
        a, b = random.sample(pool, 2)
        room["pair"] = [a, b]
    else:
        champ = next(t for t in pool if t["id"] == room["champion"])
        candidates = [t for t in pool if t["id"] != room["champion"] and t["id"] not in room["seen"]]
        if not candidates:
            candidates = [t for t in pool if t["id"] != room["champion"]]
        challenger = random.choice(candidates)
        room["seen"].add(challenger["id"])
        room["pair"] = [champ, challenger]
    room["picks"] = {}
    room["prepicks"] = {}
    room["phase"] = "voting"
    room["voting_deadline"] = time.time() + VOTE_SECONDS
    room["round"] += 1
    a, b = room["pair"][0]["id"], room["pair"][1]["id"]
    room["display_order"] = [a, b] if random.random() < 0.5 else [b, a]


def _room_tally(room):
    left, right = room["pair"]
    votes = {left["id"]: 0, right["id"]: 0}
    for pick in room["picks"].values():
        if pick in votes:
            votes[pick] += 1
    votes_left, votes_right = votes[left["id"]], votes[right["id"]]
    champ_id = room["champion"]

    # 各选项的投票人名单（按玩家列表顺序，保证展示稳定；含预选/已确认标记）
    voters = _room_voters(room)

    if votes_left > votes_right:
        winner, loser = left, right
    elif votes_right > votes_left:
        winner, loser = right, left
    else:
        # 平票（两侧票数一致）：随机决定
        winner = random.choice([left, right])
        loser = right if winner is left else left

    if champ_id is None:
        room["champion"] = winner["id"]
        room["streak"] = 1
    elif winner["id"] == champ_id:
        room["streak"] += 1
    else:
        room["champion"] = winner["id"]
        room["streak"] = 1

    room["seen"].update((left["id"], right["id"]))
    room["used"].add(loser["id"])
    room["history"].append({"round": room["round"], "winner": winner["name"], "loser": loser["name"]})
    for opt_id, cnt in votes.items():
        room["score"][opt_id] = room["score"].get(opt_id, 0) + cnt

    room["last_result"] = {
        "options": [
            {"id": left["id"], "name": left["name"], "category": left["category"],
             "description": left["description"], "examples": left.get("examples") or "",
             "is_champion": champ_id == left["id"], "votes": votes_left,
             "won": winner["id"] == left["id"], "voters": voters[left["id"]]},
            {"id": right["id"], "name": right["name"], "category": right["category"],
             "description": right["description"], "examples": right.get("examples") or "",
             "is_champion": champ_id == right["id"], "votes": votes_right,
             "won": winner["id"] == right["id"], "voters": voters[right["id"]]},
        ],
        "picked_count": len(room["picks"]),
        "total_players": len(room["players"]),
        "tie": votes_left == votes_right,  # 平票由随机决定，前端据此提示
        "champion_kept": champ_id is not None and winner["id"] == champ_id,
    }


def _room_final(room):
    champ = next(t for t in room["pool"] if t["id"] == room["champion"])
    name_of = {t["id"]: t["name"] for t in room["pool"]}
    top = sorted(room["score"].items(), key=lambda x: -x[1])[:5]
    return {
        "name": champ["name"], "category": champ["category"],
        "description": champ["description"], "examples": champ.get("examples") or "",
        "streak": room["streak"], "defeated": len(room["history"]),
        "top_picks": [{"name": name_of[i], "count": c} for i, c in top],
    }


def _room_next(room):
    """揭晓之后的去向：还有轮次就开下一轮，否则结算。"""
    if room["round"] >= room["total"]:
        room["phase"] = "finished"
        # 结算后清掉本轮残留的选择，避免大厅里还显示上一轮的勾选状态
        room["picks"] = {}
        room["prepicks"] = {}
        room["final"] = _room_final(room)
        log_room.info(ev("对局结束", code=room["code"],
                         champion=room["final"]["name"],
                         rounds=room["total"], streak=room["final"]["streak"]))
    else:
        _room_start_round(room)


def _room_tick(room):
    now = time.time()
    if room["phase"] == "voting":
        # 回合结束条件：全员「确认」 或 倒计时结束（未确认的按预选择自动确认）
        all_confirmed = all(p["id"] in room["picks"] for p in room["players"])
        deadline_hit = now >= room["voting_deadline"]
        if not (all_confirmed or deadline_hit):
            return

        auto = []
        if deadline_hit:
            for p in room["players"]:
                if p["id"] not in room["picks"] and p["id"] in room["prepicks"]:
                    room["picks"][p["id"]] = room["prepicks"][p["id"]]
                    auto.append(p["name"])
            if auto:
                log_room.info(ev("倒计时结束自动确认", code=room["code"],
                                 round=room["round"], players=",".join(auto)))

        _room_tally(room)
        lr = room["last_result"]
        log_room.info(ev("回合揭晓", code=room["code"], round=room["round"],
                         winner=next(o["name"] for o in lr["options"] if o["won"]),
                         votes=f'{lr["options"][0]["votes"]}:{lr["options"][1]["votes"]}',
                         tie=lr["tie"],
                         reason="全员确认" if all_confirmed else "倒计时结束"))

        if lr["tie"]:
            # 只有平票才需要揭晓倒计时：结果由随机决定，必须明确告知玩家
            room["phase"] = "reveal"
            room["reveal_deadline"] = now + REVEAL_SECONDS
        else:
            # 非平票：胜负在投票过程中已通过名单实时可见，直接进入下一轮
            _room_next(room)
    elif room["phase"] == "reveal":
        if now >= room["reveal_deadline"]:
            _room_next(room)


def _room_state(room, pid):
    now = time.time()
    _room_tick(room)
    players = [
        {"id": p["id"], "name": p["name"], "host": p["id"] == room["host_id"],
         "picked": p["id"] in room["picks"],        # 已确认（计入票数）
         "prepicked": p["id"] in room["prepicks"]}  # 仅预选择（等待确认）
        for p in room["players"]
    ]
    resp = {
        "code": room["code"], "phase": room["phase"], "round": room["round"],
        "total": room["total"], "players": players, "host_id": room["host_id"],
        "you_picked": room["picks"].get(pid),
        "you_prepicked": room["prepicks"].get(pid),
        "time_left": 0,
    }
    if room["phase"] == "voting":
        champ = room["champion"]
        voters = _room_voters(room)   # 含预选/已确认标记，改选后实时变化
        left, right = room["pair"]
        id_map = {left["id"]: _room_opt(left, champ, voters[left["id"]]),
                  right["id"]: _room_opt(right, champ, voters[right["id"]])}
        resp["options"] = [id_map[i] for i in room["display_order"]]
        resp["time_left"] = max(0, room["voting_deadline"] - now)
    elif room["phase"] == "reveal":
        resp["last_result"] = room["last_result"]
        resp["time_left"] = max(0, room["reveal_deadline"] - now)
    elif room["phase"] == "finished":
        resp["final"] = room["final"]
    return resp


def _build_pool(cats):
    db = get_db()
    if cats:
        ph = ",".join("?" * len(cats))
        rows = db.execute(
            f"SELECT id, name, category, description, examples FROM tags WHERE category IN ({ph})", cats
        ).fetchall()
    else:
        rows = db.execute("SELECT id, name, category, description, examples FROM tags").fetchall()
    return [dict(r) for r in rows]


@app.route("/api/room/create", methods=["POST"])
def room_create():
    u = _current_user()
    if not u:
        log_room.warning(ev("多人操作被拒：未登录", path=request.path, ip=request.remote_addr))
        return jsonify(error="请先登录后再进行多人游戏"), 401
    data = request.get_json(silent=True) or {}
    # 昵称自动取自账号；若玩家改了昵称则同步写回账号，保持关联
    name = (data.get("player_name") or "").strip()[:16] or u["nickname"]
    if name != u["nickname"]:
        db = get_db()
        db.execute("UPDATE users SET nickname=? WHERE id=?", (name, u["id"]))
        db.commit()
    total = int(data.get("total", 50))
    total = max(5, min(200, total))
    cats = data.get("categories") or []
    pid = uuid.uuid4().hex[:8]
    with _ROOM_LOCK:
        _sweep_rooms()
        code = _gen_code()
        rooms[code] = {
            "code": code, "host_id": pid, "players": [{"id": pid, "name": name}],
            "phase": "lobby", "total": total, "categories": cats, "pool": [],
            "champion": None, "seen": set(), "used": set(), "round": 0, "streak": 0,
            # picks = 已「确认」的选择（计入票数）；prepicks = 预选择（可见但不计票）
            "pair": [], "picks": {}, "prepicks": {}, "history": [], "score": {},
            "voting_deadline": 0, "reveal_deadline": 0,
            "display_order": [], "last_result": None, "final": None,
            "touched": time.time(),
        }
    _bind_player(code, pid)
    log_room.info(ev("房间创建", code=code, host=name, account=u["username"],
                     total=total,
                     categories=",".join(cats) if cats else "全部"))
    return jsonify(code=code, player_id=pid)


@app.route("/api/room/<code>/join", methods=["POST"])
def room_join(code):
    u = _current_user()
    if not u:
        log_room.warning(ev("多人操作被拒：未登录", path=request.path, ip=request.remote_addr))
        return jsonify(error="请先登录后再进行多人游戏"), 401
    data = request.get_json(silent=True) or {}
    name = (data.get("player_name") or "").strip()[:16] or u["nickname"]
    if name != u["nickname"]:
        db = get_db()
        db.execute("UPDATE users SET nickname=? WHERE id=?", (name, u["id"]))
        db.commit()
    with _ROOM_LOCK:
        _sweep_rooms()
        room = rooms.get(code.upper())
        if not room:
            log_room.warning(ev("加入房间失败：不存在", code=code, name=name))
            return jsonify(error="房间不存在"), 404
        if room["phase"] == "finished":
            log_room.warning(ev("加入房间失败：已结束", code=code, name=name))
            return jsonify(error="该房间已结束"), 410
        # 投票/揭晓中途加入会让「全票确认」永远等不到，从而每回合都拖满 30 秒；
        # 原实现只拦 finished。这里改成只能在大厅加入。
        if room["phase"] != "lobby":
            log_room.warning(ev("加入房间失败：已在游戏中", code=code, name=name,
                                phase=room["phase"]))
            return jsonify(error="游戏已经开始，等这一局结束后再加入"), 409
        if len(room["players"]) >= ROOM_MAX_MEMBERS:
            log_room.warning(ev("加入房间失败：人数已满", code=code, name=name,
                                members=len(room["players"])))
            return jsonify(error="房间人数已满（最多 %d 人）" % ROOM_MAX_MEMBERS), 409
        names = {p["name"] for p in room["players"]}
        base = name
        n = 2
        while name in names:
            name = f"{base}#{n}"
            n += 1
        pid = uuid.uuid4().hex[:8]
        room["players"].append({"id": pid, "name": name})
        _touch(room)
    _bind_player(room["code"], pid)
    log_room.info(ev("加入房间", code=room["code"], name=name, account=u["username"],
                     members=len(room["players"])))
    return jsonify(code=room["code"], player_id=pid)


@app.route("/api/room/<code>/state", methods=["GET"])
def room_state_route(code):
    with _ROOM_LOCK:
        _sweep_rooms()
        room = rooms.get(code.upper())
        if not room:
            return jsonify(error="房间不存在"), 404
        pid, err = _resolve_player(code.upper(), room)
        if err:
            return err
        _touch(room)
        return jsonify(_room_state(room, pid))


@app.route("/api/room/<code>/start", methods=["POST"])
def room_start_route(code):
    data = request.get_json(silent=True) or {}
    with _ROOM_LOCK:
        _sweep_rooms()
        room = rooms.get(code.upper())
        if not room:
            return jsonify(error="房间不存在"), 404
        pid, err = _resolve_player(code.upper(), room, data)
        if err:
            return err
        if pid != room["host_id"]:
            return jsonify(error="只有房主可以开始"), 403
        if room["phase"] not in ("lobby", "finished"):
            return jsonify(error="游戏已经开始"), 409
        total = int(data.get("total", room["total"]))
        total = max(5, min(200, total))
        cats = data.get("categories") or []
        pool = _build_pool(cats)
        if len(pool) < 2:
            log_room.warning(ev("开始游戏失败：标签池太小", code=code, pool=len(pool)))
            return jsonify(error="标签池太小，无法开始"), 400
        room["total"] = total
        room["categories"] = cats
        room["pool"] = pool
        room["champion"] = None
        room["seen"] = set()
        room["used"] = set()
        room["round"] = 0
        room["streak"] = 0
        room["history"] = []
        room["score"] = {}
        room["picks"] = {}
        room["prepicks"] = {}
        room["last_result"] = None
        room["final"] = None
        _room_start_round(room)
        _touch(room)
        log_room.info(ev("开始游戏", code=code, total=total, members=len(room["players"]),
                         pool=len(pool), categories=",".join(cats) if cats else "全部"))
        return jsonify(_room_state(room, pid))


@app.route("/api/room/<code>/restart", methods=["POST"])
def room_restart_route(code):
    """再来一局：沿用上一局的轮数 / 分类直接重开，仅房主可操作。

    房间结束后 phase 会停在 finished，前端不能靠回到大厅来重开
    （finished 不是 lobby，会被 /multi 反复弹回 /play），所以提供这个专用入口。
    """
    data = request.get_json(silent=True) or {}
    with _ROOM_LOCK:
        _sweep_rooms()
        room = rooms.get(code.upper())
        if not room:
            return jsonify(error="房间不存在"), 404
        pid, err = _resolve_player(code.upper(), room, data)
        if err:
            return err
        if pid != room["host_id"]:
            log_room.warning(ev("再来一局被拒：非房主", code=code, player=pid))
            return jsonify(error="只有房主可以再来一局"), 403
        total = int(data.get("total") or room["total"])
        total = max(5, min(200, total))
        cats = data.get("categories") or room["categories"] or []
        pool = _build_pool(cats)
        if len(pool) < 2:
            log_room.warning(ev("再来一局失败：标签池太小", code=code, pool=len(pool)))
            return jsonify(error="标签池太小，无法开始"), 400
        room["total"] = total
        room["categories"] = cats
        room["pool"] = pool
        room["champion"] = None
        room["seen"] = set()
        room["used"] = set()
        room["round"] = 0
        room["streak"] = 0
        room["history"] = []
        room["score"] = {}
        room["picks"] = {}
        room["prepicks"] = {}
        room["last_result"] = None
        room["final"] = None
        _room_start_round(room)
        _touch(room)
        log_room.info(ev("再来一局", code=code, total=total, members=len(room["players"]),
                         pool=len(pool), categories=",".join(cats) if cats else "全部"))
        return jsonify(_room_state(room, pid))


@app.route("/api/room/<code>/pick", methods=["POST"])
def room_pick_route(code):
    data = request.get_json(silent=True) or {}
    chosen = data.get("chosen")
    with _ROOM_LOCK:
        room = rooms.get(code.upper())
        if not room:
            return jsonify(error="房间不存在"), 404
        pid, err = _resolve_player(code.upper(), room, data)
        if err:
            return err
        if room["phase"] != "voting":
            return jsonify(error="当前不在投票阶段"), 409
        if chosen not in {room["pair"][0]["id"], room["pair"][1]["id"]}:
            log_room.warning(ev("预选择失败：非法选项", code=code, player=pid))
            return jsonify(error="非法选择"), 400
        # 预选择：同一回合内可反复点击改选；只有点「确认」后才计入票数
        changed = pid in room["prepicks"] and room["prepicks"][pid] != chosen
        was_confirmed = pid in room["picks"]
        room["prepicks"][pid] = chosen
        room["picks"].pop(pid, None)   # 改选后必须重新确认
        _touch(room)
        who = next((p["name"] for p in room["players"] if p["id"] == pid), pid)
        log_room.info(ev("改预选" if changed else "预选择", code=code, player=who,
                         round=room["round"], prepicked=len(room["prepicks"]),
                         confirmed=len(room["picks"]), total=len(room["players"]),
                         withdrawn=was_confirmed))
        return jsonify(_room_state(room, pid))


@app.route("/api/room/<code>/confirm", methods=["POST"])
def room_confirm_route(code):
    """确认预选择 —— 确认后才计入票数；未确认的会在倒计时结束时被自动确认。"""
    data = request.get_json(silent=True) or {}
    with _ROOM_LOCK:
        room = rooms.get(code.upper())
        if not room:
            return jsonify(error="房间不存在"), 404
        pid, err = _resolve_player(code.upper(), room, data)
        if err:
            return err
        if room["phase"] != "voting":
            return jsonify(error="当前不在投票阶段"), 409
        if pid in room["picks"]:
            return jsonify(_room_state(room, pid))   # 已确认过，幂等
        chosen = room["prepicks"].get(pid)
        if chosen not in {room["pair"][0]["id"], room["pair"][1]["id"]}:
            return jsonify(error="请先选择一个选项"), 400
        room["picks"][pid] = chosen
        _touch(room)
        who = next((p["name"] for p in room["players"] if p["id"] == pid), pid)
        log_room.info(ev("确认选择", code=code, player=who, round=room["round"],
                         confirmed=len(room["picks"]), total=len(room["players"])))
        return jsonify(_room_state(room, pid))


@app.route("/api/room/<code>/leave", methods=["POST"])
def room_leave_route(code):
    data = request.get_json(silent=True) or {}
    with _ROOM_LOCK:
        room = rooms.get(code.upper())
        if not room:
            return jsonify(ok=True)
        pid, err = _resolve_player(code.upper(), room, data)
        if err:
            return jsonify(ok=True)      # 本来就不在房间里
        who = next((p["name"] for p in room["players"] if p["id"] == pid), pid)
        was_host = pid == room["host_id"]
        room["players"] = [p for p in room["players"] if p["id"] != pid]
        room["picks"].pop(pid, None)
        room["prepicks"].pop(pid, None)
        binding = session.get("room_players") or {}
        binding.pop(code.upper(), None)
        session["room_players"] = binding
        if not room["players"]:
            rooms.pop(code.upper(), None)
            log_room.info(ev("房间解散（最后一人离开）", code=code, player=who))
        elif was_host:
            room["host_id"] = room["players"][0]["id"]
            new_host = room["players"][0]["name"]
            _touch(room)
            log_room.info(ev("离开房间并转让房主", code=code, player=who,
                             new_host=new_host, members=len(room["players"])))
        else:
            _touch(room)
            log_room.info(ev("离开房间", code=code, player=who, members=len(room["players"])))
        return jsonify(ok=True)


@app.route("/api/room/<code>/kick", methods=["POST"])
def room_kick_route(code):
    """房主移除成员（准备阶段与游戏进行中都可用）"""
    data = request.get_json(silent=True) or {}
    target = data.get("target")
    with _ROOM_LOCK:
        room = rooms.get(code.upper())
        if not room:
            return jsonify(error="房间不存在"), 404
        pid, err = _resolve_player(code.upper(), room, data)
        if err:
            return err
        if pid != room["host_id"]:
            log_room.warning(ev("移除成员被拒：非房主", code=code, player=pid))
            return jsonify(error="只有房主可以移除成员"), 403
        if not target or target == pid:
            log_room.warning(ev("移除成员被拒：不能移除自己", code=code))
            return jsonify(error="不能移除自己"), 400
        if not any(p["id"] == target for p in room["players"]):
            log_room.warning(ev("移除成员被拒：目标不在房间", code=code, target=target))
            return jsonify(error="该成员不在房间内"), 404

        kicked = next(p["name"] for p in room["players"] if p["id"] == target)
        room["players"] = [p for p in room["players"] if p["id"] != target]
        room["picks"].pop(target, None)
        room["prepicks"].pop(target, None)
        if not room["players"]:
            rooms.pop(code.upper(), None)
            log_room.info(ev("移除成员后房间解散", code=code, kicked=kicked))
            return jsonify(ok=True, kicked=kicked, room_closed=True)
        _touch(room)
        log_room.info(ev("移除成员", code=code, kicked=kicked, phase=room["phase"],
                         members=len(room["players"])))
        resp = _room_state(room, pid)
        resp["kicked"] = kicked
        resp["room_closed"] = False
        return jsonify(resp)


@app.route("/api/health")
def health():
    """探活端点。统一返回 {status, service}，与其它四个应用一致，
    这样 watchdog / 部署脚本可以用同一套判定；`ok` 保留给旧调用方。
    内存里的房间与对局数量也一并给出，便于排查「房间是不是被清空了」。"""
    return jsonify({"status": "ok", "service": "tag-battle",
                    "ok": True, "games": len(games), "rooms": len(rooms)})


# 启动时确保表结构存在（幂等，兼容 `flask run` / `python app.py` 两种启动方式）
init_db()

HOST = os.environ.get("HOST", "127.0.0.1")
# 默认端口与 nginx 的 /tagbattle/ 反代目标保持一致（原来默认 5000，而 nginx 反代
# 8087：只要环境变量漏配，整站就是一个 502，且错误在 nginx 侧、日志在对侧，很难查）。
PORT = int(os.environ.get("PORT") or 8087)

log_app.info(ev("应用初始化完成", db=DB, log=log_path(),
                vote_seconds=VOTE_SECONDS, reveal_seconds=REVEAL_SECONDS))

if __name__ == "__main__":
    log_app.info(ev("服务启动", url=f"http://{HOST}:{PORT}", admin="/admin"))
    app.run(host=HOST, port=PORT, debug=False)
