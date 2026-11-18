# -*- coding: utf-8 -*-
"""
故事接龙 · Story Relay
多人按顺序接力写故事的网站 —— 发起人创建接龙（帖子），每人可在任意节点续写，
最终拼接成完整故事，支持多分支剧情、评论、点赞、关注、私信与富文本编辑器。

技术栈：Flask + SQLite（无外部依赖，纯标准库 + Flask/werkzeug）。
"""
import os
import sqlite3
import secrets
import html as html_module
import re
import json
import threading
import time
from datetime import datetime, timezone

from flask import Flask, request, jsonify, g, send_from_directory, Response, render_template
from werkzeug.security import generate_password_hash, check_password_hash
from html.parser import HTMLParser

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# 允许用环境变量把数据库挪到仓库外（部署时放 /var/lib/story-relay/ 更安全，
# 也不会让 *.db 落进代码目录被误提交）
DB_PATH = os.environ.get("STORYRELAY_DB") or os.path.join(BASE_DIR, "story_relay.db")
COVER_DIR = os.path.join(BASE_DIR, "static", "uploads", "covers")
IMG_EXT = {"png": "png", "jpg": "jpg", "jpeg": "jpg", "webp": "webp", "gif": "gif"}
COVER_MAX_BYTES = 6 * 1024 * 1024

app = Flask(__name__, static_folder="static", template_folder="templates")
# 原实现 secrets.token_hex(24) 作为默认值意味着每次重启所有登录态失效；
# 现在要求显式配置，缺失时生成一次并写进文件，重启后继续沿用。
_SR_SECRET = (os.environ.get("SR_SECRET") or "").strip()
if not _SR_SECRET:
    _secret_file = os.path.join(BASE_DIR, ".sr_secret")
    try:
        with open(_secret_file, "r", encoding="utf-8") as _fh:
            _SR_SECRET = _fh.read().strip()
    except OSError:
        _SR_SECRET = ""
    if not _SR_SECRET:
        _SR_SECRET = secrets.token_hex(32)
        _tmp = _secret_file + ".tmp"
        try:
            with open(_tmp, "w", encoding="utf-8") as _fh:
                _fh.write(_SR_SECRET)
            os.replace(_tmp, _secret_file)
            os.chmod(_secret_file, 0o600)
        except OSError:
            pass
app.config["SECRET_KEY"] = _SR_SECRET
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"

# ---------------------------------------------------------------------------
# 子路径部署（APP_BASE，如 /storyrelay）
# 同时挂载到前缀下：nginx 剥前缀转发走根挂载，直连 IP:PORT/storyrelay/ 走前缀挂载
# 注意：模板/静态资源一律用 {{ app_base }}/... 前缀，禁止 url_for('static')
# ---------------------------------------------------------------------------
APP_BASE = os.environ.get("APP_BASE", "").rstrip("/")
if APP_BASE:
    from werkzeug.middleware.dispatcher import DispatcherMiddleware
    app.wsgi_app = DispatcherMiddleware(app.wsgi_app, {APP_BASE: app.wsgi_app})

@app.context_processor
def _inject_app_base():
    return {"app_base": APP_BASE}

# 主站（novel-reader）账号核验端点：同机内网互调，默认 8086
MAIN_SITE_ME = os.environ.get("MAIN_SITE_ME", "http://127.0.0.1:8086/api/me")

# 主站登录态核验结果缓存（Cookie 头 -> 用户名），避免每个请求都同步打一次主站。
MAIN_CACHE_TTL = float(os.environ.get("MAIN_SITE_CACHE_TTL") or 60.0)
_MAIN_CACHE = {}
_MAIN_CACHE_LOCK = threading.Lock()

# 本地 token 有效期（天）。原来 tokens 表没有过期字段，签发后永久有效，
# 一旦 token 从 localStorage 泄露就永远可用。
TOKEN_TTL_DAYS = int(os.environ.get("SR_TOKEN_TTL_DAYS") or 30)


def issue_token(db, user_id):
    token = secrets.token_hex(24)
    db.execute(
        "INSERT INTO tokens (token, user_id, created_at, expires_at) VALUES (?,?,?,?)",
        (token, user_id, now_iso(), time.time() + TOKEN_TTL_DAYS * 86400),
    )
    return token


# 认证限流：按「动作+账号+IP」滑动窗口，防止撞库与 CPU 打满
_AUTH_LOCK = threading.Lock()
_AUTH_HITS = {}
_AUTH_WINDOW = 300.0
_AUTH_MAX = 10


def _client_ip():
    fwd = (request.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
    return fwd or request.remote_addr or "-"


def _auth_rate_limited(key):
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

# ---------------------------------------------------------------------------
# 数据库
# ---------------------------------------------------------------------------

DB_TIMEOUT = float(os.environ.get("DB_TIMEOUT") or 10.0)


def get_db():
    db = getattr(g, "_db", None)
    if db is None:
        # 原实现只有 foreign_keys：并发写会 "database is locked"（默认 5 秒）后变 500。
        # WAL 让读不被写阻塞，busy_timeout 让写等而不是直接报错。
        db = g._db = sqlite3.connect(DB_PATH, timeout=DB_TIMEOUT)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("PRAGMA busy_timeout = %d" % int(DB_TIMEOUT * 1000))
        db.execute("PRAGMA journal_mode = WAL")
        db.execute("PRAGMA synchronous = NORMAL")
    return db


@app.teardown_appcontext
def close_db(exc):
    db = getattr(g, "_db", None)
    if db is not None:
        db.close()


def init_db():
    """幂等初始化。模块导入时就会被调用（见文件末尾），不再依赖 __main__。

    原实现只在 `if __name__ == "__main__":` 里调 init_db()，一旦换成
    gunicorn/uwsgi 之类的 WSGI 入口，所有查询都会 no such table，
    且「第一个账号是管理员」的规则也永远不生效。
    """
    db = sqlite3.connect(DB_PATH, timeout=DB_TIMEOUT)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode = WAL")
    db.executescript(SCHEMA)
    # 轻量迁移：nodes.updated_at（分支编辑标记，老库补列）
    cols = [r[1] for r in db.execute("PRAGMA table_info(nodes)").fetchall()]
    if "updated_at" not in cols:
        db.execute("ALTER TABLE nodes ADD COLUMN updated_at TEXT")
    # 轻量迁移：users.is_admin（初始管理员标记，老库补列）
    ucols = [r[1] for r in db.execute("PRAGMA table_info(users)").fetchall()]
    if "is_admin" not in ucols:
        db.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
    # 轻量迁移：tokens.expires_at（会话过期，老库补列）
    tcols = [r[1] for r in db.execute("PRAGMA table_info(tokens)").fetchall()]
    if "expires_at" not in tcols:
        db.execute("ALTER TABLE tokens ADD COLUMN expires_at REAL")
    db.commit()
    # 初始管理员：种子建的第一个账号 demo（id=1）。如需换人：UPDATE users SET is_admin=1 WHERE username='xxx'
    # 注意：只在「还没有任何管理员」时执行，否则把 id=1 写死会让后来被删号后重注册的
    # 用户自动获得管理员权限。
    has_admin = db.execute("SELECT 1 FROM users WHERE is_admin=1 LIMIT 1").fetchone()
    if not has_admin:
        db.execute("UPDATE users SET is_admin=1 WHERE id=1")
        db.commit()
    # 仅在数据库为空时灌入演示数据
    cur = db.execute("SELECT COUNT(*) AS c FROM users")
    if cur.fetchone()["c"] == 0:
        seed(db)
    db.close()

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    display_name  TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    bio           TEXT DEFAULT '',
    avatar_color  TEXT DEFAULT '#5B7A99',
    is_admin      INTEGER NOT NULL DEFAULT 0,        -- 1 = 初始管理员（可删除任意接龙，不能编辑他人的）
    created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at REAL,                                 -- Unix 时间戳；NULL = 不过期（老 token）
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS stories (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT NOT NULL,
    intro         TEXT NOT NULL,
    intro_html    TEXT NOT NULL DEFAULT '',
    creator_id    INTEGER NOT NULL,
    status        TEXT NOT NULL DEFAULT 'ongoing',   -- ongoing | finished
    tags          TEXT DEFAULT '',
    cover         TEXT DEFAULT '',
    created_at    TEXT NOT NULL,
    FOREIGN KEY (creator_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS nodes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    story_id     INTEGER NOT NULL,
    parent_id    INTEGER,                             -- NULL = 紧接开篇 intro 的续写
    author_id    INTEGER NOT NULL,
    content_html TEXT NOT NULL,
    content_text TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    FOREIGN KEY (story_id) REFERENCES stories(id) ON DELETE CASCADE,
    FOREIGN KEY (parent_id) REFERENCES nodes(id) ON DELETE CASCADE,
    FOREIGN KEY (author_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    story_id   INTEGER NOT NULL,
    user_id    INTEGER NOT NULL,
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (story_id) REFERENCES stories(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS likes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    target_type TEXT NOT NULL,                        -- story | node
    target_id  INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (user_id, target_type, target_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS follows (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    follower_id INTEGER NOT NULL,
    followee_id INTEGER NOT NULL,
    created_at  TEXT NOT NULL,
    UNIQUE (follower_id, followee_id),
    FOREIGN KEY (follower_id) REFERENCES users(id),
    FOREIGN KEY (followee_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id    INTEGER NOT NULL,
    to_id      INTEGER NOT NULL,
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    `read`     INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (from_id) REFERENCES users(id),
    FOREIGN KEY (to_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_nodes_story ON nodes(story_id);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_likes_target ON likes(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_msgs_peer ON messages(from_id, to_id);
"""

# ---------------------------------------------------------------------------
# 富文本净化（防止存储型 XSS）
# ---------------------------------------------------------------------------

ALLOWED_TAGS = {
    "p", "br", "strong", "b", "em", "i", "u", "s", "strike",
    "h2", "h3", "h4", "blockquote", "ul", "ol", "li",
    "a", "hr", "div", "span", "pre", "code",
}
TAGS_WITH_STYLE = {"p", "div", "span", "h2", "h3", "h4", "blockquote", "li", "pre", "code"}

# 富文本文字颜色：只认语义 class，不存绝对色值。
# 前端编辑器写 span.tx-*，CSS 用主题变量取值 —— 同一段文字在明暗两套主题下都清晰可读。
TEXT_COLOR_CLASSES = ("tx-ink", "tx-muted", "tx-accent", "tx-gold", "tx-danger")
# 历史内联色 → 语义 class（迁移旧数据 / 粘贴内容时用）
_LEGACY_COLOR_MAP = {
    "#23292e": "tx-ink", "#1a1a1a": "tx-ink", "#000000": "tx-ink", "#111111": "tx-ink",
    "#ffffff": "tx-ink", "#f3f3f3": "tx-ink",   # 旧「白字」在亮色主题下本就不可见，归一到正文色
    "#4a5158": "tx-muted", "#8a9099": "tx-muted", "#666666": "tx-muted", "#999999": "tx-muted",
    "#5b7a99": "tx-accent", "#2f9e8f": "tx-accent",
    "#b08a4a": "tx-gold", "#c9a45e": "tx-gold",
    "#c0392b": "tx-danger", "#e0574b": "tx-danger", "#d23b3b": "tx-danger",
}


def _hex6(val):
    """#abc / #aabbcc / rgb(r,g,b) → 小写 #aabbcc；无法识别返回空串。"""
    v = (val or "").strip().lower()
    m = re.match(r"^#([0-9a-f]{3})$", v)
    if m:
        return "#" + "".join(ch * 2 for ch in m.group(1))
    if re.match(r"^#[0-9a-f]{6}$", v):
        return v
    m = re.match(r"^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$", v)
    if m:
        return "#%02x%02x%02x" % tuple(max(0, min(255, int(x))) for x in m.groups())
    return ""


def sanitize_style(style):
    """白名单化内联样式；颜色不再写进 style，改为返回语义 token 由上层转成 class。

    返回 (style_str, color_token)。color_token 为空表示没有可识别的颜色。
    background-color 一律丢弃：写死的底色在另一套主题下会与文字撞色。
    """
    out, token = [], ""
    if not style:
        return "", ""
    for part in style.split(";"):
        if ":" not in part:
            continue
        prop, val = part.split(":", 1)
        prop, val = prop.strip().lower(), val.strip()
        if prop == "color":
            token = _LEGACY_COLOR_MAP.get(_hex6(val), "") or token
        elif prop == "background-color":
            continue
        elif prop == "text-align" and val in ("left", "center", "right", "justify"):
            out.append(f"text-align:{val}")
        elif prop == "font-weight" and re.match(r"^(bold|normal|bolder|lighter|[1-9]00)$", val):
            out.append(f"font-weight:{val}")
        elif prop == "font-style" and val in ("italic", "normal", "oblique"):
            out.append(f"font-style:{val}")
    return ";".join(out), token

class _Sanitizer(HTMLParser):
    # 这些标签的内容整体丢弃（不允许出现在富文本里）
    IGNORE = {"script", "style", "textarea", "noscript", "template"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.stack = []
        self.ignore = []  # 进入 script/style 等时压栈，期间忽略所有内容

    def handle_starttag(self, tag, attrs):
        if tag in self.IGNORE:
            self.ignore.append(tag)
            return
        if tag not in ALLOWED_TAGS:
            return
        if tag == "a":
            d = dict(attrs)
            href = d.get("href", "")
            if href and not (href.startswith(("http://", "https://", "mailto:", "/"))):
                href = "#"
            self.out.append(f'<a href="{html_module.escape(href)}" target="_blank" rel="noopener noreferrer">')
            self.stack.append(tag)
            return
        extra = ""
        if tag in TAGS_WITH_STYLE:
            d = dict(attrs)
            style, color_token = sanitize_style(d.get("style", ""))
            if style:
                extra += f' style="{html_module.escape(style)}"'
            # 颜色只挂在 span 上（编辑器就是包 span），避免和 p / h2 的块级 color 规则打架
            if tag == "span":
                cls = [c for c in (d.get("class") or "").split() if c in TEXT_COLOR_CLASSES]
                if color_token and color_token not in cls:
                    cls.append(color_token)
                if cls:
                    extra += f' class="{html_module.escape(" ".join(cls))}"'
        self.out.append(f"<{tag}{extra}>")
        self.stack.append(tag)

    def handle_endtag(self, tag):
        if self.ignore and self.ignore[-1] == tag:
            self.ignore.pop()
            return
        if tag in self.IGNORE:
            # 兜底：忽略栈里残留的该标签
            while self.ignore and self.ignore[-1] != tag:
                self.ignore.pop()
            if self.ignore:
                self.ignore.pop()
            return
        if tag not in ALLOWED_TAGS:
            return
        if tag in self.stack:
            while self.stack and self.stack[-1] != tag:
                t = self.stack.pop()
                self.out.append(f"</{t}>")
            if self.stack:
                self.stack.pop()
                self.out.append(f"</{tag}>")

    def handle_data(self, data):
        if self.ignore:
            return
        self.out.append(html_module.escape(data))

    def handle_entityref(self, name):
        self.out.append(f"&{name};")

    def handle_charref(self, name):
        self.out.append(f"&#{name};")

def sanitize_html(raw):
    if not raw:
        return ""
    s = _Sanitizer()
    s.feed(raw)
    while s.stack:
        t = s.stack.pop()
        s.out.append(f"</{t}>")
    return "".join(s.out)

def strip_tags(html_text):
    if not html_text:
        return ""
    return re.sub(r"<[^>]+>", "", html_text).strip()

def plain_preview(html_text, limit=140):
    t = strip_tags(html_text)
    if len(t) > limit:
        t = t[:limit] + "…"
    return t

# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def main_site_username():
    """读取入站 Cookie 头，转发给主站 /api/me 核验登录态（服务端可信，不信任客户端自报）。
    命中返回主站用户名，否则 None。任何异常（主站未启动/超时）都静默降级。

    结果按 Cookie 头做 60 秒短缓存：原来每个带主站 Cookie 的请求都要新建一条
    连接到主站并阻塞最多 3 秒，一次页面加载里几十个 API 就是几十次串行往返，
    主站一卡整页就跟着卡。缓存的是「Cookie → 用户名」的映射，键是完整的
    Cookie 头，不跨越用户，所以不会串号；主站登出后最多滞后 TTL。
    """
    cookie = request.headers.get("Cookie", "")
    if not cookie:
        return None
    now = time.time()
    hit = _MAIN_CACHE.get(cookie)
    if hit is not None:
        name, exp = hit
        if exp > now:
            return name
        _MAIN_CACHE.pop(cookie, None)
    name = None
    try:
        import urllib.request
        req = urllib.request.Request(MAIN_SITE_ME, headers={"Cookie": cookie})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=3) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        name = data.get("username") or None
    except Exception:
        # 主站不可用时不要写入缓存，否则故障会被放大成一个 TTL 的窗口
        return None
    with _MAIN_CACHE_LOCK:
        if len(_MAIN_CACHE) > 2000:
            _MAIN_CACHE.clear()
        _MAIN_CACHE[cookie] = (name, now + MAIN_CACHE_TTL)
    return name

def ensure_main_user(username):
    """按主站用户名在本库 upsert 用户（首次自动建档）。密码哈希用随机值——
    本地登录永远不匹配，认证一律走主站 session。"""
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    if row:
        return row
    cur = db.execute(
        "INSERT INTO users (username, display_name, password_hash, bio, avatar_color, created_at) "
        "VALUES (?,?,?,?,?,?)",
        (username, username, generate_password_hash(secrets.token_hex(32)),
         "", avatar_color_for(username), now_iso()),
    )
    db.commit()
    return db.execute("SELECT * FROM users WHERE id=?", (cur.lastrowid,)).fetchone()

def current_user():
    """两级认证：① 本地 token（兼容老客户端）；② 主站 session 同步——
    主站（novel-reader）登录后，本站自动视为同一账号登录，免重复注册。"""
    token = request.headers.get("X-Auth-Token") or request.cookies.get("sr_token")
    if token:
        row = get_db().execute(
            "SELECT u.*, t.expires_at AS _exp FROM tokens t JOIN users u ON u.id=t.user_id "
            "WHERE t.token=?",
            (token,),
        ).fetchone()
        if row:
            # token 过期即当作未登录（老 token 的 expires_at 为 NULL，视为不过期）
            exp = row["_exp"]
            if exp is not None and exp < time.time():
                try:
                    db = get_db()
                    db.execute("DELETE FROM tokens WHERE token=?", (token,))
                    db.commit()
                except sqlite3.Error:
                    pass
            else:
                return row
    # 每个请求只向主站核验一次
    if not getattr(g, "_main_checked", False):
        g._main_checked = True
        mu = main_site_username()
        if mu:
            return ensure_main_user(mu)
    return None

def require_user():
    u = current_user()
    if not u:
        return None, jsonify({"error": "请先登录"}), 401
    return u, None, None

def user_json(u):
    return {
        "id": u["id"],
        "username": u["username"],
        "display_name": u["display_name"],
        "bio": u["bio"],
        "avatar_color": u["avatar_color"],
        "is_admin": bool(u["is_admin"]) if "is_admin" in u.keys() else False,
        "created_at": u["created_at"],
    }

def avatar_color_for(name):
    palette = ["#5B7A99", "#B08A4A", "#7FA6CC", "#C9A45E", "#8a6fc0",
               "#2f9e8f", "#d05a5a", "#e07b39", "#3C556E", "#a85d8e"]
    h = sum(ord(c) for c in name)
    return palette[h % len(palette)]

# ---------------------------------------------------------------------------
# 认证
# ---------------------------------------------------------------------------

@app.route("/api/auth/register", methods=["POST"])
def api_register():
    wait = _auth_rate_limited("reg:" + _client_ip())
    if wait:
        return jsonify({"error": "注册太频繁，请 %d 秒后再试" % wait}), 429
    data = request.get_json(force=True, silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    display_name = (data.get("display_name") or "").strip() or username
    if not re.match(r"^[\w一-龥]{3,32}$", username):
        return jsonify({"error": "用户名需为 3-32 位字母/数字/中文"}), 400
    if len(password) < 6:
        return jsonify({"error": "密码至少 6 位"}), 400
    db = get_db()
    if db.execute("SELECT id FROM users WHERE username=?", (username,)).fetchone():
        return jsonify({"error": "用户名已被占用"}), 409
    cur = db.execute(
        "INSERT INTO users (username, display_name, password_hash, bio, avatar_color, created_at) "
        "VALUES (?,?,?,?,?,?)",
        (username, display_name, generate_password_hash(password),
         "", avatar_color_for(username), now_iso()),
    )
    uid = cur.lastrowid
    token = issue_token(db, uid)
    db.commit()
    return jsonify({"token": token, "user": user_json(db.execute(
        "SELECT * FROM users WHERE id=?", (uid,)).fetchone())})


@app.route("/api/auth/login", methods=["POST"])
def api_login():
    data = request.get_json(force=True, silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    key = "login:%s@%s" % (username, _client_ip())
    wait = _auth_rate_limited(key)
    if wait:
        return jsonify({"error": "尝试太频繁，请 %d 秒后再试" % wait}), 429
    db = get_db()
    u = db.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    if not u or not check_password_hash(u["password_hash"], password):
        return jsonify({"error": "用户名或密码错误"}), 401
    token = issue_token(db, u["id"])
    db.commit()
    with _AUTH_LOCK:
        _AUTH_HITS.pop(key, None)
    return jsonify({"token": token, "user": user_json(u)})


@app.route("/api/auth/main", methods=["POST"])
def api_auth_main():
    """主站账号一键同步：服务端核验主站 session Cookie，命中则签发本地 token。
    未命中返回 401，前端据此引导用户先去主站登录。"""
    wait = _auth_rate_limited("main:" + _client_ip())
    if wait:
        return jsonify({"error": "请求太频繁，请 %d 秒后再试" % wait, "main_site": True}), 429
    mu = main_site_username()
    if not mu:
        return jsonify({"error": "未检测到主站登录态，请先在主站登录", "main_site": True}), 401
    u = ensure_main_user(mu)
    db = get_db()
    token = issue_token(db, u["id"])
    db.commit()
    return jsonify({"token": token, "user": user_json(u), "source": "main"})

@app.route("/api/auth/logout", methods=["POST"])
def api_logout():
    token = request.headers.get("X-Auth-Token")
    if token:
        get_db().execute("DELETE FROM tokens WHERE token=?", (token,))
        get_db().commit()
    return jsonify({"ok": True})

@app.route("/api/me")
def api_me():
    u = current_user()
    if not u:
        return jsonify({"user": None})
    return jsonify({"user": user_json(u)})

# ---------------------------------------------------------------------------
# 故事（接龙）
# ---------------------------------------------------------------------------

def _story_metas(rows, db, me_id=None):
    """批量算出若干条接龙的派生字段（节点数/参与人数/点赞数/我是否赞过）。

    旧实现 `_story_meta` 每算一条故事就跑 4~5 条聚合 SQL，而列表页是对每条结果
    循环调用它：16 部接龙就是 80+ 次查询，且全部集中在一次请求里。现在改成
    5 条 `IN (...)` 批量查询，查询次数与接龙数量无关。

    返回与 rows 等长的 list，顺序一致。
    """
    if not rows:
        return []
    sids = [r["id"] for r in rows]
    ph = ",".join("?" * len(sids))

    node_count = {}
    author_by_story = {}
    for r in db.execute(
        "SELECT story_id, author_id, COUNT(*) AS c FROM nodes "
        "WHERE story_id IN (%s) GROUP BY story_id, author_id" % ph, sids
    ):
        node_count[r["story_id"]] = node_count.get(r["story_id"], 0) + r["c"]
        author_by_story.setdefault(r["story_id"], set()).add(r["author_id"])

    like_count = {}
    for r in db.execute(
        "SELECT target_id, COUNT(*) AS c FROM likes "
        "WHERE target_type='story' AND target_id IN (%s) GROUP BY target_id" % ph, sids
    ):
        like_count[r["target_id"]] = r["c"]

    liked = set()
    if me_id:
        for r in db.execute(
            "SELECT target_id FROM likes "
            "WHERE target_type='story' AND user_id=? AND target_id IN (%s)" % ph,
            [me_id] + sids,
        ):
            liked.add(r["target_id"])

    out = []
    for row in rows:
        sid = row["id"]
        authors = author_by_story.get(sid, set())
        participants = len(authors)
        if row["creator_id"] not in authors:
            participants += 1  # 发起人未参与续写时补上
        out.append({
            "id": sid,
            "title": row["title"],
            "intro": row["intro"],
            "intro_html": row["intro_html"],
            "creator_id": row["creator_id"],
            "creator_name": row["creator_name"],
            "status": row["status"],
            "tags": [t for t in (row["tags"] or "").split(",") if t],
            "cover": row["cover"],
            "created_at": row["created_at"],
            "node_count": node_count.get(sid, 0),
            "participants": participants,
            "like_count": like_count.get(sid, 0),
            "liked": sid in liked,
        })
    return out


def _story_meta(row, db, me_id=None):
    """单条版本（详情页/创建后回显用），内部复用批量实现以保持字段一致。"""
    return _story_metas([row], db, me_id)[0]

@app.route("/api/stories")
def api_stories():
    db = get_db()
    me = current_user()
    q = (request.args.get("q") or "").strip()
    sort = request.args.get("sort") or "new"
    sql = (
        "SELECT s.*, u.display_name AS creator_name FROM stories s "
        "JOIN users u ON u.id=s.creator_id "
    )
    args = []
    if q:
        sql += "WHERE s.title LIKE ? OR s.intro LIKE ? OR s.tags LIKE ? "
        like = f"%{q}%"
        args += [like, like, like]
    sql += "ORDER BY "
    sql += {
        "new": "s.created_at DESC",
        "old": "s.created_at ASC",
        "hot": "(SELECT COUNT(*) FROM likes WHERE target_type='story' AND target_id=s.id) DESC",
        "active": "(SELECT COUNT(*) FROM nodes WHERE story_id=s.id) DESC",
    }.get(sort, "s.created_at DESC")
    rows = db.execute(sql, args).fetchall()
    me_id = me["id"] if me else None
    return jsonify({"stories": _story_metas(rows, db, me_id)})

@app.route("/api/stories", methods=["POST"])
def api_create_story():
    u, err, code = require_user()
    if err:
        return err, code
    data = request.get_json(force=True, silent=True) or {}
    title = (data.get("title") or "").strip()
    intro = (data.get("intro") or "").strip()
    intro_html = sanitize_html(data.get("intro_html") or "")
    tags = ",".join([t.strip() for t in (data.get("tags") or "").split(",") if t.strip()])[:200]
    cover = (data.get("cover") or "").strip()
    if len(title) < 2:
        return jsonify({"error": "标题至少 2 个字"}), 400
    if len(intro) < 5:
        return jsonify({"error": "开篇简介至少 5 个字"}), 400
    if not intro_html:
        intro_html = html_module.escape(intro).replace("\n", "<br>")
    cur = get_db().execute(
        "INSERT INTO stories (title, intro, intro_html, creator_id, status, tags, cover, created_at) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (title, intro, intro_html, u["id"], "ongoing", tags, cover, now_iso()),
    )
    get_db().commit()
    return jsonify({"id": cur.lastrowid}), 201

def normalize_cover(url):
    """只接受本站上传目录下的图片，或 http(s) 图片直链。"""
    url = (url or "").strip()
    if not url:
        return ""
    if re.match(r"^/static/uploads/covers/[A-Za-z0-9_.\-]+\.(png|jpe?g|webp|gif)$", url, re.I):
        return url
    if re.match(r"^https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$", url):
        return url[:600]
    return ""

def drop_cover_file(url):
    if not url or not url.startswith("/static/uploads/covers/"):
        return
    path = os.path.join(COVER_DIR, os.path.basename(url))
    try:
        if os.path.isfile(path):
            os.remove(path)
    except OSError:
        pass

@app.route("/api/stories/<int:sid>", methods=["PUT"])
def api_update_story(sid):
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    row = db.execute("SELECT * FROM stories WHERE id=?", (sid,)).fetchone()
    if not row:
        return jsonify({"error": "接龙不存在"}), 404
    if row["creator_id"] != u["id"]:
        return jsonify({"error": "只有发起人可以编辑"}), 403
    data = request.get_json(force=True, silent=True) or {}

    title = row["title"]
    if isinstance(data.get("title"), str) and data["title"].strip():
        title = data["title"].strip()
    if len(title) < 2:
        return jsonify({"error": "标题至少 2 个字"}), 400

    intro, intro_html = row["intro"], row["intro_html"]
    if isinstance(data.get("intro_html"), str):
        cleaned = sanitize_html(data["intro_html"])
        text = strip_tags(cleaned)
        if len(text) < 5:
            return jsonify({"error": "简介至少 5 个字"}), 400
        intro, intro_html = text[:6000], cleaned
    elif isinstance(data.get("intro"), str):
        intro = data["intro"].strip()
        if len(intro) < 5:
            return jsonify({"error": "简介至少 5 个字"}), 400
        intro_html = html_module.escape(intro).replace("\n", "<br>")

    tags = row["tags"]
    if isinstance(data.get("tags"), str):
        tags = ",".join([t.strip() for t in data["tags"].split(",") if t.strip()])[:200]

    cover = row["cover"]
    if "cover" in data:
        new_cover = normalize_cover(data.get("cover"))
        if new_cover != (row["cover"] or ""):
            drop_cover_file(row["cover"])
        cover = new_cover

    db.execute(
        "UPDATE stories SET title=?, intro=?, intro_html=?, tags=?, cover=? WHERE id=?",
        (title, intro, intro_html, tags, cover, sid),
    )
    db.commit()
    fresh = db.execute(
        "SELECT s.*, u.display_name AS creator_name FROM stories s "
        "JOIN users u ON u.id=s.creator_id WHERE s.id=?", (sid,)
    ).fetchone()
    return jsonify({"story": _story_meta(fresh, db, u["id"])})

def _is_admin_id(uid):
    """uid 是否初始管理员（users.is_admin=1）。"""
    if not uid:
        return False
    row = get_db().execute("SELECT is_admin FROM users WHERE id=?", (uid,)).fetchone()
    return bool(row and row["is_admin"])

@app.route("/api/stories/<int:sid>", methods=["DELETE"])
def api_delete_story(sid):
    """删除接龙：发起人本人，或初始管理员（管理员可删任意接龙，但只能删、不能编辑）。"""
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    row = db.execute("SELECT * FROM stories WHERE id=?", (sid,)).fetchone()
    if not row:
        return jsonify({"error": "接龙不存在"}), 404
    if row["creator_id"] != u["id"] and not _is_admin_id(u["id"]):
        return jsonify({"error": "只有发起人或管理员可以删除"}), 403
    # likes 无外键指向 stories（target 为多态），手动清理；nodes/comments 由级联删除
    db.execute(
        "DELETE FROM likes WHERE target_type='story' AND target_id=? "
        "OR (target_type='node' AND target_id IN (SELECT id FROM nodes WHERE story_id=?))",
        (sid, sid),
    )
    db.execute("DELETE FROM stories WHERE id=?", (sid,))
    db.commit()
    return jsonify({"ok": True, "deleted": sid})

@app.route("/api/stories/<int:sid>/cover", methods=["POST", "DELETE"])
def api_story_cover(sid):
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    row = db.execute("SELECT * FROM stories WHERE id=?", (sid,)).fetchone()
    if not row:
        return jsonify({"error": "接龙不存在"}), 404
    if row["creator_id"] != u["id"]:
        return jsonify({"error": "只有发起人可以更换封面"}), 403

    if request.method == "DELETE":
        drop_cover_file(row["cover"])
        db.execute("UPDATE stories SET cover='' WHERE id=?", (sid,))
        db.commit()
        return jsonify({"cover": ""})

    f = request.files.get("file")
    if not f or not f.filename:
        return jsonify({"error": "没有收到图片"}), 400
    ext = f.filename.rsplit(".", 1)[-1].lower() if "." in f.filename else ""
    if ext not in IMG_EXT:
        ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
               "image/gif": "gif"}.get((f.mimetype or "").lower(), "")
    else:
        ext = IMG_EXT[ext]
    if not ext:
        return jsonify({"error": "仅支持 JPG / PNG / WebP / GIF"}), 400

    f.stream.seek(0, os.SEEK_END)
    size = f.stream.tell()
    f.stream.seek(0)
    if size > COVER_MAX_BYTES:
        return jsonify({"error": "图片超过 6MB"}), 413
    if size == 0:
        return jsonify({"error": "图片内容为空"}), 400

    os.makedirs(COVER_DIR, exist_ok=True)
    name = "%d_%s.%s" % (sid, secrets.token_hex(6), ext)
    f.save(os.path.join(COVER_DIR, name))
    drop_cover_file(row["cover"])
    cover = "/static/uploads/covers/" + name
    db.execute("UPDATE stories SET cover=? WHERE id=?", (cover, sid))
    db.commit()
    return jsonify({"cover": cover})

@app.route("/api/stories/<int:sid>")
def api_story_detail(sid):
    db = get_db()
    me = current_user()
    me_id = me["id"] if me else None
    row = db.execute(
        "SELECT s.*, u.display_name AS creator_name FROM stories s "
        "JOIN users u ON u.id=s.creator_id WHERE s.id=?", (sid,)
    ).fetchone()
    if not row:
        return jsonify({"error": "接龙不存在"}), 404
    meta = _story_meta(row, db, me_id)

    # 节点树
    nodes_rows = db.execute(
        "SELECT n.*, u.display_name AS author_name, u.avatar_color FROM nodes n "
        "JOIN users u ON u.id=n.author_id WHERE n.story_id=? ORDER BY n.created_at ASC",
        (sid,),
    ).fetchall()
    node_like_rows = db.execute(
        "SELECT target_id, COUNT(*) AS c FROM likes WHERE target_type='node' "
        "AND target_id IN (SELECT id FROM nodes WHERE story_id=?) GROUP BY target_id", (sid,)
    ).fetchall()
    like_counts = {r["target_id"]: r["c"] for r in node_like_rows}
    my_likes = set()
    if me_id:
        lr = db.execute(
            "SELECT target_id FROM likes WHERE target_type='node' AND user_id=? "
            "AND target_id IN (SELECT id FROM nodes WHERE story_id=?)", (me_id, sid)
        ).fetchall()
        my_likes = {r["target_id"] for r in lr}

    nodes = []
    for n in nodes_rows:
        nodes.append({
            "id": n["id"],
            "parent_id": n["parent_id"],
            "author_id": n["author_id"],
            "author_name": n["author_name"],
            "avatar_color": n["avatar_color"],
            "content_html": n["content_html"],
            "preview": plain_preview(n["content_text"]),
            "created_at": n["created_at"],
            "updated_at": n["updated_at"] if "updated_at" in n.keys() else None,
            "edited": bool(n["updated_at"]) if "updated_at" in n.keys() else False,
            "like_count": like_counts.get(n["id"], 0),
            "liked": n["id"] in my_likes,
        })

    # 参与者
    part_rows = db.execute(
        "SELECT DISTINCT n.author_id AS aid, u.display_name AS nm, u.avatar_color AS ac, "
        "COUNT(*) AS cnt FROM nodes n JOIN users u ON u.id=n.author_id WHERE n.story_id=? "
        "GROUP BY n.author_id", (sid,)
    ).fetchall()
    participants = [{
        "id": r["aid"], "name": r["nm"], "avatar_color": r["ac"], "segments": r["cnt"]
    } for r in part_rows]
    # 发起人
    if not any(p["id"] == row["creator_id"] for p in participants):
        cu = db.execute("SELECT display_name, avatar_color FROM users WHERE id=?",
                        (row["creator_id"],)).fetchone()
        participants.insert(0, {"id": row["creator_id"], "name": cu["display_name"],
                                "avatar_color": cu["avatar_color"], "segments": 0,
                                "is_creator": True})

    # 评论
    comments = db.execute(
        "SELECT c.*, u.display_name AS author_name, u.avatar_color FROM comments c "
        "JOIN users u ON u.id=c.user_id WHERE c.story_id=? ORDER BY c.created_at ASC", (sid,)
    ).fetchall()
    comments_json = [{
        "id": c["id"], "user_id": c["user_id"], "author_name": c["author_name"],
        "avatar_color": c["avatar_color"], "content": c["content"],
        "created_at": c["created_at"],
    } for c in comments]

    return jsonify({
        "story": meta,
        "nodes": nodes,
        "participants": participants,
        "comments": comments_json,
        "is_creator": (me_id == row["creator_id"]) if me_id else False,
        # 删除权：发起人本人，或初始管理员（管理员仅能删除，不能编辑他人接龙）
        "can_delete": (me_id == row["creator_id"] or _is_admin_id(me_id)) if me_id else False,
        # 编辑权：仅发起人本人（管理员也不例外，除非是自己创建的）
        "can_edit": (me_id == row["creator_id"]) if me_id else False,
    })

@app.route("/api/stories/<int:sid>/nodes", methods=["POST"])
def api_add_node(sid):
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    # 原实现只 SELECT id，从不看 status：故事被标记「完结」后仍可无限续写，
    # 状态字段完全是装饰。这里真正拦下来。
    story = db.execute("SELECT id, status FROM stories WHERE id=?", (sid,)).fetchone()
    if not story:
        return jsonify({"error": "接龙不存在"}), 404
    if (story["status"] or "ongoing") == "finished":
        return jsonify({"error": "该接龙已完结，不能再续写"}), 409
    data = request.get_json(force=True, silent=True) or {}
    parent_id = data.get("parent_id")
    content_html = sanitize_html(data.get("content_html") or "")
    content_text = strip_tags(content_html)
    if not content_text or len(content_text) < 2:
        return jsonify({"error": "续写内容至少 2 个字"}), 400
    if parent_id is not None:
        p = db.execute("SELECT id, story_id FROM nodes WHERE id=?", (int(parent_id),)).fetchone()
        if not p or p["story_id"] != sid:
            return jsonify({"error": "父节点不存在或不属于本接龙"}), 400
    cur = db.execute(
        "INSERT INTO nodes (story_id, parent_id, author_id, content_html, content_text, created_at) "
        "VALUES (?,?,?,?,?,?)",
        (sid, parent_id, u["id"], content_html, content_text, now_iso()),
    )
    db.commit()
    return jsonify({"id": cur.lastrowid,
                    "node": {
                        "id": cur.lastrowid, "parent_id": parent_id,
                        "author_id": u["id"], "author_name": u["display_name"],
                        "avatar_color": u["avatar_color"], "content_html": content_html,
                        "preview": plain_preview(content_text),
                        "created_at": now_iso(), "like_count": 0, "liked": False,
                    }}), 201

def foreign_descendant_count(db, nid, author_id):
    """统计节点 nid 的所有后代分支中，非 author_id 创建的数量（递归 CTE）。"""
    return db.execute(
        "WITH RECURSIVE sub(id, author_id) AS ( "
        "  SELECT id, author_id FROM nodes WHERE parent_id=? "
        "  UNION ALL "
        "  SELECT n.id, n.author_id FROM nodes n JOIN sub s ON n.parent_id=s.id "
        ") SELECT COUNT(*) AS c FROM sub WHERE author_id != ?",
        (nid, author_id),
    ).fetchone()["c"]

@app.route("/api/nodes/<int:nid>", methods=["GET"])
def api_node_detail(nid):
    """分支详情（编辑页用）：节点全量 + 所属接龙标题 + 是否可编辑。"""
    me = current_user()
    db = get_db()
    n = db.execute(
        "SELECT n.*, u.display_name AS author_name, u.avatar_color FROM nodes n "
        "JOIN users u ON u.id=n.author_id WHERE n.id=?", (nid,)).fetchone()
    if not n:
        return jsonify({"error": "分支不存在"}), 404
    s = db.execute("SELECT id, title FROM stories WHERE id=?", (n["story_id"],)).fetchone()
    if not s:
        return jsonify({"error": "所属接龙不存在"}), 404
    is_author = bool(me and me["id"] == n["author_id"])
    foreign = foreign_descendant_count(db, nid, n["author_id"])
    if not is_author:
        can_edit, reason = False, "只有分支作者可以编辑"
    elif foreign:
        can_edit, reason = False, "该分支下已有其他人的续写，不能再编辑"
    else:
        can_edit, reason = True, None
    return jsonify({
        "node": {
            "id": n["id"], "story_id": n["story_id"], "parent_id": n["parent_id"],
            "author_id": n["author_id"], "author_name": n["author_name"],
            "avatar_color": n["avatar_color"], "content_html": n["content_html"],
            "preview": plain_preview(n["content_text"]),
            "created_at": n["created_at"],
            "updated_at": n["updated_at"] if "updated_at" in n.keys() else None,
            "edited": bool(n["updated_at"]) if "updated_at" in n.keys() else False,
            "can_edit": can_edit, "can_edit_reason": reason,
        },
        "story": {"id": s["id"], "title": s["title"]},
    })

@app.route("/api/nodes/<int:nid>", methods=["PATCH"])
def api_edit_node(nid):
    """编辑分支正文：仅分支作者本人。"""
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    n = db.execute("SELECT * FROM nodes WHERE id=?", (nid,)).fetchone()
    if not n:
        return jsonify({"error": "分支不存在"}), 404
    if n["author_id"] != u["id"]:
        return jsonify({"error": "只有分支作者可以编辑"}), 403
    data = request.get_json(force=True, silent=True) or {}
    content_html = sanitize_html(data.get("content_html") or "")
    content_text = strip_tags(content_html)
    if not content_text or len(content_text) < 2:
        return jsonify({"error": "内容至少 2 个字"}), 400
    # 原子化：原来先 foreign_descendant_count() 再 UPDATE，两步之间有窗口，
    # 别人此时插入一条续写，仍能把带他人续写的分支改掉。
    # 现在把「没有他人续写」作为 UPDATE 的 WHERE 条件，判定与写入同一条语句。
    cur = db.execute(
        "UPDATE nodes SET content_html=?, content_text=?, updated_at=? "
        "WHERE id=? AND author_id=? AND NOT EXISTS ("
        "  WITH RECURSIVE sub(id, author_id) AS ("
        "    SELECT id, author_id FROM nodes WHERE parent_id=? "
        "    UNION ALL "
        "    SELECT n2.id, n2.author_id FROM nodes n2 JOIN sub s ON n2.parent_id=s.id"
        "  ) SELECT 1 FROM sub WHERE author_id != ? LIMIT 1)",
        (content_html, content_text, now_iso(), nid, u["id"], nid, u["id"]),
    )
    db.commit()
    if cur.rowcount == 0:
        return jsonify({"error": "该分支下已有其他人的续写，不能再编辑"}), 403
    return jsonify({"ok": True, "node": {
        "id": nid, "content_html": content_html,
        "preview": plain_preview(content_text), "updated_at": now_iso(), "edited": True,
    }})


@app.route("/api/nodes/<int:nid>", methods=["DELETE"])
def api_delete_node(nid):
    """删除分支：仅分支作者本人；有子分支时拒绝（避免连带删掉他人续写）。"""
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    n = db.execute("SELECT * FROM nodes WHERE id=?", (nid,)).fetchone()
    if not n:
        return jsonify({"error": "分支不存在"}), 404
    if n["author_id"] != u["id"]:
        return jsonify({"error": "只有分支作者可以删除"}), 403
    # 原子化：把「没有子节点」写进 DELETE 的 WHERE。原来先 COUNT 再 DELETE，
    # 竞态下别人的续写刚插入就被 ON DELETE CASCADE 一起删掉。
    cur = db.execute(
        "DELETE FROM nodes WHERE id=? AND author_id=? "
        "AND NOT EXISTS (SELECT 1 FROM nodes WHERE parent_id=?)",
        (nid, u["id"], nid),
    )
    if cur.rowcount == 0:
        kids = db.execute("SELECT COUNT(*) AS c FROM nodes WHERE parent_id=?", (nid,)).fetchone()["c"]
        db.rollback()
        if kids:
            return jsonify({"error": f"该分支下还有 {kids} 条续写，无法删除；请先让子分支作者处理"}), 409
        return jsonify({"error": "分支已不存在"}), 404
    db.execute("DELETE FROM likes WHERE target_type='node' AND target_id=?", (nid,))
    db.commit()
    return jsonify({"ok": True})

@app.route("/api/stories/<int:sid>/like", methods=["POST"])
def api_like_story(sid):
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    if db.execute("SELECT 1 FROM stories WHERE id=?", (sid,)).fetchone() is None:
        return jsonify({"error": "接龙不存在"}), 404
    existing = db.execute(
        "SELECT 1 FROM likes WHERE target_type='story' AND target_id=? AND user_id=?",
        (sid, u["id"])).fetchone()
    if existing:
        db.execute("DELETE FROM likes WHERE target_type='story' AND target_id=? AND user_id=?",
                   (sid, u["id"]))
        liked = False
    else:
        db.execute("INSERT INTO likes (user_id, target_type, target_id, created_at) VALUES (?,?,?,?)",
                   (u["id"], "story", sid, now_iso()))
        liked = True
    db.commit()
    cnt = db.execute("SELECT COUNT(*) AS c FROM likes WHERE target_type='story' AND target_id=?",
                     (sid,)).fetchone()["c"]
    return jsonify({"liked": liked, "like_count": cnt})

@app.route("/api/nodes/<int:nid>/like", methods=["POST"])
def api_like_node(nid):
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    if db.execute("SELECT 1 FROM nodes WHERE id=?", (nid,)).fetchone() is None:
        return jsonify({"error": "节点不存在"}), 404
    existing = db.execute(
        "SELECT 1 FROM likes WHERE target_type='node' AND target_id=? AND user_id=?",
        (nid, u["id"])).fetchone()
    if existing:
        db.execute("DELETE FROM likes WHERE target_type='node' AND target_id=? AND user_id=?",
                   (nid, u["id"]))
        liked = False
    else:
        db.execute("INSERT INTO likes (user_id, target_type, target_id, created_at) VALUES (?,?,?,?)",
                   (u["id"], "node", nid, now_iso()))
        liked = True
    db.commit()
    cnt = db.execute("SELECT COUNT(*) AS c FROM likes WHERE target_type='node' AND target_id=?",
                     (nid,)).fetchone()["c"]
    return jsonify({"liked": liked, "like_count": cnt})

@app.route("/api/stories/<int:sid>/comments", methods=["POST"])
def api_add_comment(sid):
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    if db.execute("SELECT 1 FROM stories WHERE id=?", (sid,)).fetchone() is None:
        return jsonify({"error": "接龙不存在"}), 404
    data = request.get_json(force=True, silent=True) or {}
    content = (data.get("content") or "").strip()
    if len(content) < 1:
        return jsonify({"error": "评论不能为空"}), 400
    cur = db.execute(
        "INSERT INTO comments (story_id, user_id, content, created_at) VALUES (?,?,?,?)",
        (sid, u["id"], content[:1000], now_iso()))
    db.commit()
    return jsonify({"id": cur.lastrowid, "content": content, "created_at": now_iso(),
                    "author_name": u["display_name"], "avatar_color": u["avatar_color"],
                    "user_id": u["id"]}), 201

@app.route("/api/stories/<int:sid>/finish", methods=["POST"])
def api_finish_story(sid):
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    story = db.execute("SELECT * FROM stories WHERE id=?", (sid,)).fetchone()
    if not story:
        return jsonify({"error": "接龙不存在"}), 404
    if story["creator_id"] != u["id"]:
        return jsonify({"error": "只有发起人可以完结接龙"}), 403
    # 原实现是无条件 toggle：连点两次等于没点，且作者续写后故事会一直停在 finished
    # 却毫无提示。现在支持显式指定目标状态；不传则按「完结 <-> 重新开放」切换。
    want = (request.get_json(silent=True) or {}).get("status")
    if want in ("ongoing", "finished"):
        new_status = want
    else:
        new_status = "ongoing" if story["status"] == "finished" else "finished"
    db.execute("UPDATE stories SET status=? WHERE id=?", (new_status, sid))
    db.commit()
    return jsonify({"status": new_status})

@app.route("/api/stories/<int:sid>/assemble")
def api_assemble(sid):
    """拼接从开篇到某节点（含其所有祖先）的完整故事。node_id 缺省取最新叶子分支。"""
    db = get_db()
    story = db.execute("SELECT * FROM stories WHERE id=?", (sid,)).fetchone()
    if not story:
        return jsonify({"error": "接龙不存在"}), 404
    node_id = request.args.get("node_id", type=int)

    nodes = {n["id"]: n for n in db.execute(
        "SELECT * FROM nodes WHERE story_id=?", (sid,)).fetchall()}
    if node_id is not None:
        if node_id not in nodes:
            return jsonify({"error": "节点不存在"}), 404
        # 沿父链向上取路径。原实现用 path.insert(0, cur)，每插一次整体后移一位，
        # 父链长度 n 时是 O(n²)；改成尾部 append 再 reverse，O(n)。
        path = []
        cur = nodes[node_id]
        guard = 0
        while cur and guard < 1000:
            path.append(cur)
            cur = nodes.get(cur["parent_id"]) if cur["parent_id"] else None
            guard += 1
        path.reverse()
    else:
        # 取最长分支：从每个根节点 DFS 找到最深叶子。
        # 原实现 `acc = acc + [nodes[nid]]` 每层都复制整个列表，深树是 O(n²) 内存；
        # 这里改成单条路径 append/pop 回溯，只在更新最优解时才复制一次。
        children = {}
        for n in nodes.values():
            children.setdefault(n["parent_id"], []).append(n["id"])
        best = []
        trail = []

        def dfs(nid):
            nonlocal best
            trail.append(nodes[nid])
            if len(trail) > len(best):
                best = list(trail)
            for c in children.get(nid, []):
                dfs(c)
            trail.pop()

        for root in children.get(None, []):
            dfs(root)
        path = best

    # 作者名一次性批量取，避免每个节点单独查一次 users
    author_ids = {story["creator_id"]} | {n["author_id"] for n in path}
    names = {}
    if author_ids:
        id_list = list(author_ids)
        ph = ",".join("?" * len(id_list))
        for r in db.execute(
            "SELECT id, display_name FROM users WHERE id IN (%s)" % ph, id_list
        ):
            names[r["id"]] = r["display_name"]

    segments = [{
        "type": "intro", "author_id": story["creator_id"],
        "author_name": names.get(story["creator_id"], ""),
        "content_html": story["intro_html"] or html_module.escape(story["intro"]).replace("\n", "<br>"),
        "content_text": story["intro"], "created_at": story["created_at"],
    }]
    for n in path:
        segments.append({
            "type": "node", "id": n["id"], "author_id": n["author_id"],
            "author_name": names.get(n["author_id"], ""),
            "content_html": n["content_html"], "content_text": n["content_text"],
            "created_at": n["created_at"],
        })
    return jsonify({"story_id": sid, "title": story["title"], "segments": segments})

# ---------------------------------------------------------------------------
# 用户 / 关注
# ---------------------------------------------------------------------------

@app.route("/api/users")
def api_users():
    q = (request.args.get("q") or "").strip()
    db = get_db()
    if q:
        rows = db.execute("SELECT * FROM users WHERE username LIKE ? OR display_name LIKE ? "
                          "ORDER BY id LIMIT 30", (f"%{q}%", f"%{q}%")).fetchall()
    else:
        rows = db.execute("SELECT * FROM users ORDER BY id LIMIT 50").fetchall()
    return jsonify({"users": [user_json(r) for r in rows]})

@app.route("/api/users/<int:uid>")
def api_user_profile(uid):
    db = get_db()
    me = current_user()
    u = db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    if not u:
        return jsonify({"error": "用户不存在"}), 404
    story_count = db.execute("SELECT COUNT(*) AS c FROM stories WHERE creator_id=?", (uid,)).fetchone()["c"]
    seg_count = db.execute("SELECT COUNT(*) AS c FROM nodes WHERE author_id=?", (uid,)).fetchone()["c"]
    followers = db.execute("SELECT COUNT(*) AS c FROM follows WHERE followee_id=?", (uid,)).fetchone()["c"]
    following = db.execute("SELECT COUNT(*) AS c FROM follows WHERE follower_id=?", (uid,)).fetchone()["c"]
    is_following = False
    if me:
        is_following = db.execute(
            "SELECT 1 FROM follows WHERE follower_id=? AND followee_id=?", (me["id"], uid)
        ).fetchone() is not None
    # 该用户的接龙
    rows = db.execute(
        "SELECT s.*, u.display_name AS creator_name FROM stories s "
        "JOIN users u ON u.id=s.creator_id WHERE s.creator_id=? ORDER BY s.created_at DESC", (uid,)
    ).fetchall()
    me_id = me["id"] if me else None
    stories = _story_metas(rows, db, me_id)
    return jsonify({
        "user": user_json(u), "story_count": story_count, "segment_count": seg_count,
        "followers": followers, "following": following, "is_following": is_following,
        "stories": stories,
    })

@app.route("/api/users/<int:uid>/follow", methods=["POST"])
def api_follow(uid):
    me, err, code = require_user()
    if err:
        return err, code
    if uid == me["id"]:
        return jsonify({"error": "不能关注自己"}), 400
    db = get_db()
    if db.execute("SELECT 1 FROM users WHERE id=?", (uid,)).fetchone() is None:
        return jsonify({"error": "用户不存在"}), 404
    existing = db.execute("SELECT 1 FROM follows WHERE follower_id=? AND followee_id=?",
                          (me["id"], uid)).fetchone()
    if existing:
        db.execute("DELETE FROM follows WHERE follower_id=? AND followee_id=?", (me["id"], uid))
        following = False
    else:
        db.execute("INSERT INTO follows (follower_id, followee_id, created_at) VALUES (?,?,?)",
                   (me["id"], uid, now_iso()))
        following = True
    db.commit()
    cnt = db.execute("SELECT COUNT(*) AS c FROM follows WHERE followee_id=?", (uid,)).fetchone()["c"]
    return jsonify({"following": following, "followers": cnt})

# ---------------------------------------------------------------------------
# 私信
# ---------------------------------------------------------------------------

@app.route("/api/messages", methods=["GET", "POST"])
def api_messages():
    u, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    if request.method == "POST":
        data = request.get_json(force=True, silent=True) or {}
        content = (data.get("content") or "").strip()
        to_id = data.get("to_id")
        if len(content) < 1:
            return jsonify({"error": "消息不能为空"}), 400
        if not to_id or db.execute("SELECT 1 FROM users WHERE id=?", (int(to_id),)).fetchone() is None:
            return jsonify({"error": "收件人不存在"}), 404
        if int(to_id) == u["id"]:
            return jsonify({"error": "不能给自己发消息"}), 400
        cur = db.execute(
            "INSERT INTO messages (from_id, to_id, content, created_at, `read`) VALUES (?,?,?,?,0)",
            (u["id"], int(to_id), content[:2000], now_iso()))
        db.commit()
        return jsonify({"id": cur.lastrowid, "content": content, "created_at": now_iso(),
                        "from_id": u["id"], "to_id": int(to_id)}), 201
    # 会话列表：与每个对方的最后一条消息 + 未读
    peers = db.execute(
        "SELECT DISTINCT CASE WHEN from_id=? THEN to_id ELSE from_id END AS peer "
        "FROM messages WHERE from_id=? OR to_id=?", (u["id"], u["id"], u["id"])
    ).fetchall()
    convos = []
    for p in peers:
        peer = p["peer"]
        last = db.execute(
            "SELECT content, created_at FROM messages "
            "WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) "
            "ORDER BY created_at DESC LIMIT 1",
            (u["id"], peer, peer, u["id"])).fetchone()
        unread = db.execute(
            "SELECT COUNT(*) AS c FROM messages WHERE from_id=? AND to_id=? AND `read`=0",
            (peer, u["id"])).fetchone()["c"]
        pu = db.execute("SELECT display_name, avatar_color FROM users WHERE id=?", (peer,)).fetchone()
        convos.append({
            "peer_id": peer, "peer_name": pu["display_name"], "avatar_color": pu["avatar_color"],
            "last_content": last["content"], "last_at": last["created_at"], "unread": unread,
        })
    convos.sort(key=lambda x: x["last_at"], reverse=True)
    return jsonify({"conversations": convos})

@app.route("/api/messages/<int:peer_id>", methods=["GET", "POST"])
def api_message_thread(peer_id):
    me, err, code = require_user()
    if err:
        return err, code
    db = get_db()
    if request.method == "POST":
        data = request.get_json(force=True, silent=True) or {}
        content = (data.get("content") or "").strip()
        if len(content) < 1:
            return jsonify({"error": "消息不能为空"}), 400
        if db.execute("SELECT 1 FROM users WHERE id=?", (peer_id,)).fetchone() is None:
            return jsonify({"error": "收件人不存在"}), 404
        cur = db.execute(
            "INSERT INTO messages (from_id, to_id, content, created_at, `read`) VALUES (?,?,?,?,0)",
            (me["id"], peer_id, content[:2000], now_iso()))
        db.commit()
        return jsonify({"id": cur.lastrowid, "content": content, "created_at": now_iso(),
                        "from_id": me["id"], "to_id": peer_id}), 201
    # GET
    db.execute("UPDATE messages SET `read`=1 WHERE from_id=? AND to_id=? AND `read`=0",
               (peer_id, me["id"]))
    db.commit()
    rows = db.execute(
        "SELECT * FROM messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) "
        "ORDER BY created_at ASC", (me["id"], peer_id, peer_id, me["id"])
    ).fetchall()
    return jsonify({"peer_id": peer_id, "messages": [dict(r) for r in rows]})

# ---------------------------------------------------------------------------
# 首页 / 静态
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    # render_template（而非 send_from_directory）以便注入 app_base 前缀
    return render_template("index.html")

# 子页面：全部回同一个 SPA，由前端按路径渲染
@app.route("/create")
@app.route("/user/<int:uid>")
@app.route("/messages")
@app.route("/messages/<int:peer_id>")
@app.route("/story/<int:sid>")
@app.route("/story/<int:sid>/<action>")
@app.route("/node/<int:nid>")
@app.route("/node/<int:nid>/edit")
def subpage(**kwargs):
    return render_template("index.html")


@app.route("/healthz")
def healthz():
    """探活端点。以前只有 `{"ok": true}`，其它四个应用各写各的（/health、
    /api/health…），运维脚本得按服务分别判断。这里统一补上 status/service，
    同时保留 ok 供旧脚本使用。"""
    return jsonify({"status": "ok", "service": "story-relay", "ok": True})

# ---------------------------------------------------------------------------
# 演示数据
# ---------------------------------------------------------------------------

def seed(db):
    """空库时灌入演示用户。

    原实现给三个演示账号统一设密码 demo123 且从不提示，等于在公网留了三个
    已知口令的可用账号（其中 demo 还是 id=1 的默认管理员）。现在默认用随机
    口令：这些账号仍然作为「演示内容作者」存在，但没人能用已知口令登进来。
    确实需要能登录时，设 STORYRELAY_SEED_PASSWORD 显式指定。
    """
    fixed_pw = (os.environ.get("STORYRELAY_SEED_PASSWORD") or "").strip()
    users = [
        ("demo", "演示员·小欧", "喜欢在午后的暖光里看故事。"),
        ("lin", "林望川", "《少女骑士病》作者，接龙发起人。"),
        ("yuki", "雪见", "写点轻松治愈的短篇。"),
    ]
    uid = {}
    for uname, disp, bio in users:
        pw = fixed_pw or secrets.token_hex(16)
        cur = db.execute(
            "INSERT INTO users (username, display_name, password_hash, bio, avatar_color, created_at) "
            "VALUES (?,?,?,?,?,?)",
            (uname, disp, generate_password_hash(pw),
             bio, avatar_color_for(uname), now_iso()))
        uid[uname] = cur.lastrowid

    db.commit()


@app.errorhandler(Exception)
def _handle_unexpected(e):
    """统一捕获：原来这个服务没有任何 errorhandler，异常会直接以 Werkzeug 的
    调试页/裸 500 返回，既泄漏调用栈也没有日志。"""
    from werkzeug.exceptions import HTTPException
    if isinstance(e, HTTPException):
        return e.get_response()
    app.logger.exception("unhandled error: %s %s", request.method, request.path)
    return jsonify({"error": "服务器内部错误，请稍后重试"}), 500


# 启动时确保表结构存在。放在模块级而不是 __main__ 里，
# 这样 gunicorn -w 4 app:app 之类的 WSGI 入口也能正常建表。
init_db()

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT") or 8088)

if __name__ == "__main__":
    # 原来这里写死 debug=True 并绑 0.0.0.0：等于把 Werkzeug 交互式调试器
    # （可执行任意代码）暴露到公网。生产必须 debug=False，且默认只听本机。
    app.run(host=HOST, port=PORT, debug=False)
