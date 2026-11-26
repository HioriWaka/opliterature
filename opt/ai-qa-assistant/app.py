"""
AI 问答助手 - Flask 后端
================================
功能：
  1. 提供简洁美观的聊天界面（前端模板 templates/index.html）
  2. 调用 OpenAI 兼容的 Chat Completions API（支持流式输出）
  3. 预留 API 密钥 / 模型 / 地址 等配置途径（环境变量 或 .env 文件）
  4. 提供 /health 健康检查接口，返回 JSON
  5. 多模态：用户可以粘贴 / 拖入图片，OP娘 能真的看图说话
     （图片走 images.py 旁路存储，绝不进 contexts.json 的字符额度）

运行：
  pip install -r requirements.txt
  python app.py
  # 配置密钥（任选其一）：
  #   export OPENAI_API_KEY="sk-xxx"
  #   或把 .env.example 复制为 .env 并填入后放在本目录
"""

import os
import re
import json
import time
import datetime
import threading

import requests
from flask import Flask, request, Response, render_template, jsonify, send_from_directory
from opgirl_prompt import build_opgirl_system  # OP娘 提示词库（独立文件）
from context_store import ContextStore          # 按用户持久化的对话上下文
from booklinks import BookLinker, norm as norm_book   # 书名 → 主站子页链接
from images import ImageStore                          # 图片旁路存储（多模态）
import prolink                                         # pro 模式到本地实例的链路探测
import guard                                            # 服务守卫：内存/磁盘/上游异常时熔断

# python-dotenv 只用来读可选的 .env；缺了它不该让整个服务起不来
# （原来是一行 from dotenv import load_dotenv，环境里没装就 ImportError 直接崩）。
try:
    from dotenv import load_dotenv
except ImportError:
    def load_dotenv(*_a, **_kw):
        return False

load_dotenv()  # 从 .env 文件加载配置（如存在）

app = Flask(__name__)
# 请求体硬上限：nginx 侧是 50m（为覆盖主站封面上传而设）。
# 原来没有上限时，一个 50MB 的 JSON 会先被完整读进内存才在业务层被拒绝。
# 支持图片上传后按单张图上限（默认 4MB）留出 multipart 包装开销，取 6MB。
app.config["MAX_CONTENT_LENGTH"] = int(os.environ.get("MAX_BODY_BYTES", str(6 * 1024 * 1024)))

# ──────────────────────────────────────────────────────────────
# 子路径部署支持：由 Nginx 在 /qa/ 前缀下反代时设 APP_BASE=/qa，
# 使页面内的静态资源与 /api/chat、/health 请求都带上该前缀。
# 独立根路径部署时留空即可，行为与原先完全一致。
# ──────────────────────────────────────────────────────────────
APP_BASE = os.environ.get("APP_BASE", "").rstrip("/")

# ──────────────────────────────────────────────────────────────
# 使用权限：与主站（OP文学社阅读器）共享登录态。
#   本站不自建账号体系，而是把主站的 session cookie 转发给主站 /api/me，
#   拿到 username / role 后再按策略判定能否使用 AI 问答。
# 两种开放范围（仅初始管理员可切换，存 access.json）：
#   registered —— 对所有已注册用户开放（游客不可用）
#   certified  —— 对所有认证管理员开放（初始管理员恒可用）
# ──────────────────────────────────────────────────────────────
MAIN_SITE = os.environ.get("MAIN_SITE", "http://127.0.0.1:8086")
# ──────────────────────────────────────────────────────────────
# 本机信任模式（默认关闭）：只绑 127.0.0.1 的本地实例可以不再回环去主站验
# session —— 本机就是「登录过的人本人」，而云端一旦挂了，回环校验会让本地
# 实例一起变成「未登录」，等于白部署。
#   仅在 start-local.ps1 里设置；云端不设这个变量，行为完全不变。
#   设了用户名后，该实例的所有提问都记在这个用户名下。
# ──────────────────────────────────────────────────────────────
LOCAL_TRUST_USER = os.environ.get("LOCAL_TRUST_USER", "").strip()
# ──────────────────────────────────────────────────────────────
# 代理信任头（默认关闭）：云端把 pro 请求转给本地实例时，本地实例是
# 「另一台机器上的 127.0.0.1」，它看不到浏览器那段 session cookie 的归属，
# 也没法回环去主站验（主站在云端，本地回环打不到）。
#   所以云端先在**自己这边**验完身份（它本来就要对 flash 做这件事），
#   再把结论用 X-Opgirl-User 带过来；本地实例只在这条私密隧道里认这个头。
#   云端实例自己不设此变量（否则任何人都能伪造头冒充别人）。
# ──────────────────────────────────────────────────────────────
PROXY_TRUST_HEADER = os.environ.get("AI_PROXY_TRUST_HEADER", "").strip()
# 注意：本段位于文件中段，_BASE_DIR 在其后定义，故这里直接算一次
ACCESS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "access.json")
DEFAULT_ACCESS_MODE = os.environ.get("ACCESS_MODE", "registered")
ACCESS_MODES = ("registered", "certified")


def load_access():
    """读取当前开放范围；文件缺失或非法时回退默认值。"""
    try:
        with open(ACCESS_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        if d.get("mode") in ACCESS_MODES:
            return {"mode": d["mode"], "updatedAt": d.get("updatedAt", ""),
                    "by": d.get("by", "")}
    except Exception:
        pass
    return {"mode": DEFAULT_ACCESS_MODE, "updatedAt": "", "by": ""}


def save_access(mode, who):
    d = {"mode": mode, "by": who or "",
         "updatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M")}
    tmp = ACCESS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=2)
    os.replace(tmp, ACCESS_FILE)   # 原子替换
    return d


_ID_CACHE = {}          # session cookie -> (时间戳, 身份)，短期缓存避免每次对话都打主站
_ID_TTL = 30            # 秒


def current_identity():
    """识别当前访客：转发主站 session cookie 给 /api/me。

    三种结果必须区分开，否则会出现「主站一抖，全站显示未登录」：
      - 正常：返回身份（可能 username 为 None = 确实没登录）
      - 主站 5xx / 超时：返回 {"username": None, "role": None, "down": True}
        调用方据此回 503「登录服务暂时不可用」，而不是骗用户去重新登录。
    """
    # 先看代理头：本地实例同时是 pro 的转发目标，被转发进来的请求带的是
    # 「云端验过的真实用户」；而 LOCAL_TRUST_USER 是「本机自己浏览时用的身份」。
    # 两者都在，必须让代理头优先，否则云端所有用户都会挤进同一个账号。
    if PROXY_TRUST_HEADER:
        _u = (request.headers.get(PROXY_TRUST_HEADER) or "").strip()
        if _u:
            return {"username": _u, "role": "initial", "proxied": True}
    if LOCAL_TRUST_USER:
        # 本机实例：不问主站，直接用配置里的身份（见上方 LOCAL_TRUST_USER 说明）。
        return {"username": LOCAL_TRUST_USER, "role": "initial", "local": True}
    sid = request.cookies.get("session") or ""
    if not sid:
        return {"username": None, "role": None}
    now = time.time()
    hit = _ID_CACHE.get(sid)
    if hit and now - hit[0] < _ID_TTL:
        return dict(hit[1])
    ident = {"username": None, "role": None}
    try:
        r = requests.get(MAIN_SITE + "/api/me", cookies={"session": sid}, timeout=4)
        if r.status_code == 200:
            d = r.json()
            ident = {"username": d.get("username"), "role": d.get("role")}
        elif r.status_code >= 500:
            # 主站自身故障：不要把「查不到」当成「没登录」
            return {"username": None, "role": None, "down": True}
    except Exception:
        # 连接失败/超时：同样按「主站不可用」处理，且不写缓存，
        # 避免主站恢复后还要再等一个 TTL 才能用。
        return {"username": None, "role": None, "down": True}
    if len(_ID_CACHE) > 500:
        _ID_CACHE.clear()
    _ID_CACHE[sid] = (now, dict(ident))
    return ident


def _same_origin():
    """POST 接口的跨站防护：校验 Origin/Referer 是否来自本站。

    本站没有 CSRF token 机制，所以对「有副作用」的 POST 用一个轻量校验：
    浏览器跨站提交表单/脚本时一定带 Origin（或至少带 Referer），
    而本站内部 fetch 同源请求两者都指向本站。缺头则放行（兼容 curl / 老客户端）。
    """
    src = request.headers.get("Origin") or request.headers.get("Referer") or ""
    if not src:
        return True
    host = request.host
    try:
        from urllib.parse import urlparse
        netloc = urlparse(src).netloc
    except Exception:
        return False
    return netloc == host


def access_allowed(ident):
    """返回 (是否允许, 拒绝原因)。初始管理员恒可用。"""
    if ident.get("down"):
        return False, "登录服务（主站）暂时不可用，请稍后再试"
    if not ident.get("username"):
        return False, "请先在主站（OP文学社阅读器）登录后再使用 AI 问答"
    if ident.get("role") == "initial":
        return True, ""
    if load_access()["mode"] == "registered":
        return True, ""
    if ident.get("role") == "certified":
        return True, ""
    return False, "当前仅对认证管理员开放，你的账号暂无使用权限"

# ──────────────────────────────────────────────────────────────
# 配置区：所有配置均可通过环境变量覆盖，方便部署与保密
# 你也可以直接复制 .env.example 为 .env 后填写
# ──────────────────────────────────────────────────────────────
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "sk-your-api-key-here")
OPENAI_BASE_URL = os.environ.get("OPENAI_BASE_URL", "https://api.deepseek.com/v1")
OPENAI_MODEL = os.environ.get("OPENAI_MODEL", "deepseek-chat")
# 旧版通用助手提示词（SYSTEM_PROMPT）已随「助手只保留 OP娘 人格」一起删除；
# 库中仍有历史 .env 带这个键，忽略即可，不再读取。
MAX_TOKENS = int(os.environ.get("MAX_TOKENS", "2048"))
TEMPERATURE = float(os.environ.get("TEMPERATURE", "0.7"))
API_TIMEOUT = int(os.environ.get("API_TIMEOUT", "60"))
# 端口默认值与 nginx 反代（/qa/ -> 127.0.0.1:5077）保持一致，
# 避免 .env 缺失时服务起在 5000 而反向代理指向 5077，直接整站 502。
PORT = int(os.environ.get("PORT", "5077"))

# 单条提问长度上限（字符）：防止超长输入一次性把上游额度烧光。
MAX_MESSAGE_CHARS = int(os.environ.get("MAX_MESSAGE_CHARS", "2000"))
# 每用户每 60 秒最多提问次数（0 = 不限制）。用于给单一账号的上游花费封顶。
RATE_LIMIT_PER_MIN = int(os.environ.get("RATE_LIMIT_PER_MIN", "6"))

# ──────────────────────────────────────────────────────────────
# 提问频率限制：滑动窗口，按账号计数。
# 之所以按账号而不是 IP：站点同域挂了多个子应用，IP 维度容易被 NAT 误伤，
# 而这里要保护的是「单个账号能烧多少上游额度」，账号维度更贴近真实成本。
# ──────────────────────────────────────────────────────────────
_RATE_LOCK = threading.Lock()
_RATE_HITS = {}          # username -> [最近若干次提问的时间戳]
_RATE_WINDOW = 60.0


def _rate_limited(username):
    """超频时返回建议等待秒数（>0），未超频返回 0。"""
    if RATE_LIMIT_PER_MIN <= 0 or not username:
        return 0
    now = time.time()
    with _RATE_LOCK:
        hits = [t for t in _RATE_HITS.get(username, []) if now - t < _RATE_WINDOW]
        if len(hits) >= RATE_LIMIT_PER_MIN:
            _RATE_HITS[username] = hits
            return max(1, int(_RATE_WINDOW - (now - hits[0])) + 1)
        hits.append(now)
        _RATE_HITS[username] = hits
        if len(_RATE_HITS) > 1000:      # 防止用户名无限膨胀
            for u in [k for k, v in _RATE_HITS.items() if not v or now - v[-1] > 600]:
                _RATE_HITS.pop(u, None)
    return 0

# ──────────────────────────────────────────────────────────────
# OP娘模式：书店少女角色扮演 + 藏书内容检索（轻量关键词 RAG）
# 藏书来源：OP文学社两部合集（长篇小说 + 随笔及短篇）
# ──────────────────────────────────────────────────────────────
# 默认指向项目内 data/ 目录（随部署包分发，保证任意环境可加载书库）；
# 可用环境变量 OPGIRL_LIBRARY_PATH / OPGIRL_LIBRARY_EXTRA_PATH 覆盖为绝对路径。
_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
_NOVEL_PATH = os.path.join(_BASE_DIR, "data", "OP文学社-长篇小说全文合集.txt")
_ESSAY_PATH = os.path.join(_BASE_DIR, "data", "OP文学社-随笔及短篇合集.txt")
# 单文件覆盖（兼容旧配置）；双文件追加则用 OPGIRL_LIBRARY_EXTRA_PATH
OPGIRL_LIBRARY_PATH = os.environ.get("OPGIRL_LIBRARY_PATH", _NOVEL_PATH)
OPGIRL_LIBRARY_EXTRA_PATH = os.environ.get("OPGIRL_LIBRARY_EXTRA_PATH", _ESSAY_PATH)

# ──────────────────────────────────────────────────────────────
# 对话上下文：按用户持久化到 data/contexts.json
#   容量上限见 context_store.py 顶部说明（默认 12 条 / 6000 字 / 单条 900 字 /
#   最多 200 用户 / 闲置 7 天过期），全部可用环境变量覆盖。
# ──────────────────────────────────────────────────────────────
CTX = ContextStore(
    os.environ.get("AI_CTX_FILE", os.path.join(_BASE_DIR, "data", "contexts.json")),
    max_messages=int(os.environ.get("AI_CTX_MAX_MESSAGES", "12")),
    max_chars=int(os.environ.get("AI_CTX_MAX_CHARS", "6000")),
    msg_chars=int(os.environ.get("AI_CTX_MSG_CHARS", "900")),
    max_users=int(os.environ.get("AI_CTX_MAX_USERS", "200")),
    ttl_days=int(os.environ.get("AI_CTX_TTL_DAYS", "7")),
)
# 上下文里保留最近几轮的「已推荐书目」用于去重（同一条书 3 轮内不重复给链接）
REC_DEDUPE_TURNS = int(os.environ.get("AI_REC_DEDUPE_TURNS", "3"))

# ──────────────────────────────────────────────────────────────
# 多模态：图片旁路存储
#   图片不进 contexts.json —— context_store 是按 len(content) 记字符额度的，
#   一张 200KB 的图 base64 后约 26 万字符，会当场把 max_chars 顶爆，
#   还会被 _clip() 从中间截断成一段没意义的字符串。
#   所以字节落在 data/images/，上下文里只留一句「（发了 1 张图片）」。
# ──────────────────────────────────────────────────────────────
IMG_DIR = os.environ.get("AI_IMAGE_DIR", os.path.join(_BASE_DIR, "data", "images"))
IMGS = ImageStore(
    IMG_DIR,
    max_bytes=int(os.environ.get("AI_IMAGE_MAX_BYTES", str(4 * 1024 * 1024))),
    per_user=int(os.environ.get("AI_IMAGE_PER_USER", "30")),
    ttl_hours=int(os.environ.get("AI_IMAGE_TTL_HOURS", "48")),
)
# ──────────────────────────────────────────────────────────────
# 服务守卫（熔断 / 保护模式）
#   内存快满、存档盘快满、进程膨胀、上游连续报错 —— 任一条成立就先停掉
#   「回答」这一件事（/api/chat、/api/upload 返回 503 + 中文说明），
#   页面外壳、历史记录、额度条、静态资源全部照常。
#   为什么要这样而不是让它自然崩：吃满内存时内核 OOM killer 直接 SIGKILL，
#   用户看到「连接被重置」，watchdog 探到非 2xx 立刻 restart，刚起来又被
#   排队的请求打满 —— 重启风暴。在应用层提前踩刹车，状态可解释、可自愈。
#   细节见 guard.py 顶部说明。
# ──────────────────────────────────────────────────────────────
#   守卫的状态文件（guard.json / guard.stop）要落在「聊天存档旁边」，
#   而不是代码目录里：本地跑 start-local.ps1 时 AI_CTX_FILE 指向
#   .local-opgirl/contexts.json，状态就该跟着进 .local-opgirl/，
#   免得把 data/guard.json 写进仓库工作区。云端 AI_CTX_FILE 本来就指向
#   /opt/ai-qa-assistant/data/contexts.json，因此行为与原来一致。
#   需要单独指定时用 AI_GUARD_DIR 覆盖。
def _guard_dir():
    explicit = (os.environ.get("AI_GUARD_DIR") or "").strip()
    if explicit:
        return explicit
    ctx = (os.environ.get("AI_CTX_FILE") or "").strip()
    if ctx:
        return os.path.dirname(os.path.abspath(ctx))
    return os.path.join(_BASE_DIR, "data")


GUARD = guard.from_env(_guard_dir())


def _suspended_response(g):
    """保护模式下的统一应答：503 + 中文说明 + Retry-After。

    用 503 而不是 429：429 在语义上是「你请求太多」，会误导用户以为
    是自己的问题；503 才是「服务暂时不可用，稍后重试」。
    """
    body = {
        "ok": False,
        "error": g.get("message") or "OP娘 正在休息，稍后再来。",
        "code": "service_suspended",
        "kind": g.get("kind") or "",
        "reason": g.get("reason") or "",
        "since": g.get("since") or 0,
        "retryAfter": int(g.get("retryAfter") or 30),
    }
    r = Response(json.dumps(body, ensure_ascii=False),
                 status=503, mimetype="application/json")
    r.headers["Retry-After"] = str(body["retryAfter"])
    r.headers["X-OPGirl-Guard"] = "suspended"
    r.headers["Cache-Control"] = "no-store"
    return r


# 单次提问最多带几张（多了上游 token 线性上涨，收益却很小）
IMG_PER_MSG = int(os.environ.get("AI_IMAGE_PER_MSG", "2"))
# 视觉识别用的模型：留空则沿用 OPENAI_MODEL（DeepSeek 的 deepseek-chat 已实测能看图）。
# 想换成专门的视觉模型（如 qwen-vl）时只改这一条，聊天模型不受影响。
VISION_MODEL = os.environ.get("VISION_MODEL", "").strip() or OPENAI_MODEL
VISION_MAX_TOKENS = int(os.environ.get("VISION_MAX_TOKENS", "320"))
VISION_TIMEOUT = int(os.environ.get("VISION_TIMEOUT", "45"))
VISION_COVER_MAX_TOKENS = int(os.environ.get("AI_COVER_MAX_TOKENS", "160"))

# ──────────────────────────────────────────────────────────────
# 运行模式：OP娘-pro / OP娘-flash
#   前端可切换，服务端按模式决定「看图」与「上下文额度」两件事。
#   pro   —— 多模态（能读图）+ 大上下文（本机自用时的主场）
#   flash —— 只认文字，图片入口在前端就收起来；上下文额度较小，省 token
#   默认模式可用 AI_DEFAULT_MODE 指定；云端（兜底实例）建议 flash。
#   注意：两种模式共用同一份 contexts.json —— 切换模式不会丢记忆，
#   只是下一次提问时喂给上游的历史条数不同。
# ──────────────────────────────────────────────────────────────
# ──────────────────────────────────────────────────────────────
# pro / flash 其实是**两个后端**，不是同一份实例的两套额度：
#   flash —— 就是你正在访问的这台实例（云端那台，原来那个网页 OP娘）
#   pro   —— 用户自己电脑上跑的那份（上下文大、能读图、图库也在本机）
# 云端把 pro 的请求整包转给隧道对面的本地实例（AI_PRO_URL）。
# 本地实例不设这个变量 —— 它自己就是 pro 本体，转发逻辑自动关闭。
# 网络方向：本地起一条 SSH 反向隧道（-R 5099:127.0.0.1:5099）连到云端，
# 云端于是能访问 127.0.0.1:5099；云端不需要 nginx 改动、不需要域名、不需要证书。
# ──────────────────────────────────────────────────────────────
PRO_URL = os.environ.get("AI_PRO_URL", "").strip().rstrip("/")
PRO_FORWARD = bool(PRO_URL)          # True = 本实例是云端，pro 要转给对面
PRO_TIMEOUT = int(os.environ.get("AI_PRO_TIMEOUT", "180"))
PRO = None
if PRO_FORWARD:
    PRO = prolink.ProLink(
        PRO_URL,
        interval=float(os.environ.get("AI_PRO_INTERVAL", "10")),
        threshold=int(os.environ.get("AI_PRO_FAILS", "2")),
        recover=int(os.environ.get("AI_PRO_RECOVER", "1")),
        timeout=float(os.environ.get("AI_PRO_PROBE_TIMEOUT", "3")),
    )
    PRO.start()

_DEFAULT_MODE = os.environ.get("AI_DEFAULT_MODE", "pro").strip().lower()
MODES = {
    "pro": {
        "key": "pro",
        "name": "OP娘-pro",
        # tag 只写「是什么」，条数由 _mode_public() 按本机实际额度拼上 ——
        # 云端 pro 也是 12 条，写死「大上下文」就成了假话。
        "tag": "多模态",
        "vision": True,
        "maxMessages": CTX.max_messages,
        "maxChars": CTX.max_chars,
        "msgChars": CTX.msg_chars,
    },
    "flash": {
        "key": "flash",
        "name": "OP娘-flash",
        "tag": "文字快答",
        "vision": False,
        "maxMessages": max(2, int(os.environ.get("AI_FLASH_MAX_MESSAGES", "12"))),
        "maxChars": max(200, int(os.environ.get("AI_FLASH_MAX_CHARS", "6000"))),
        "msgChars": max(80, int(os.environ.get("AI_FLASH_MSG_CHARS", "900"))),
    },
}
if _DEFAULT_MODE not in MODES:
    _DEFAULT_MODE = "pro"


def _key_looks_real(key):
    """真 key 才启用视觉。OPENAI_API_KEY 的默认值是一个占位串，
    空 key 好判断，占位串不好判断 —— 少了这一步，没配 key 的环境
    也会在界面上写着「能读图」，用户贴图后才发现报错。"""
    k = str(key or "").strip()
    return bool(k) and k != "sk-your-api-key-here" and not k.startswith("sk-your")


def vision_enabled():
    """视觉模型是否配好（没配 key 时 pro 模式也能跑，只是说明里会写「读图未启用」）。"""
    return bool(VISION_MODEL) and _key_looks_real(OPENAI_API_KEY)


def _norm_mode(raw):
    m = str(raw or "").strip().lower()
    return m if m in MODES else _DEFAULT_MODE


def mode_limits(mode):
    """该模式允许的上下文条数/字数（只用来做准入判断，不改动全局额度）。

    msgChars 也在这里给出：flash 单条更短，pro 单条更长。它只决定
    「这一轮发给上游时每条截多长」，盘上存的仍是 CTX.msg_chars 的口径。
    """
    m = MODES[_norm_mode(mode)]
    return {"maxMessages": m["maxMessages"], "maxChars": m["maxChars"],
            "msgChars": m["msgChars"]}


def _ctx_used(username, limits):
    """按模式额度算出「当前已用」，与前端额度条口径一致。

    注意 chars 是「全部历史」的字符数，不是「本轮会带上去的那 N 条」——
    用户看到的是「我攒了多少」，而不是「这一轮偷偷少带了几条」。
    """
    msgs = [m for m in CTX.get(username) if m.get("role") in ("user", "assistant")]
    return {"count": len(msgs),
            "messages": len(msgs),
            "chars": sum(len(m.get("content") or "") for m in msgs),
            "maxMessages": limits["maxMessages"],
            "maxChars": limits["maxChars"],
            "mode": None}


def _remote_pro():
    """云端视角下 pro 的真实画像：额度从对面自报里取，取不到才用本机默认。

    本地实例（PRO 为 None）走不到这里 —— 它自己就是 pro 本体。
    """
    if not PRO:
        return {}
    r = PRO.snapshot().get("remote") or {}
    for m in (r.get("list") or []):
        if m.get("key") == "pro":
            return m
    return {}


def _mode_public(mode):
    """给前端的模式描述（不含 env 细节，只够画切换器）。"""
    key = _norm_mode(mode)
    m = MODES[key]
    remote = _remote_pro() if key == "pro" else {}
    _mm = int(remote.get("maxMessages") or m["maxMessages"])
    _mc = int(remote.get("maxChars") or m["maxChars"])
    _vr = remote.get("visionReady")
    if _vr is None:
        _vr = vision_enabled()
    # tag 第二段按真实额度拼：本地是 80 条、云端是 12 条，pro 在云端要显示
    # 对面那台的真实数字，否则切过去额度条会骗人。
    tag = "%s · 上下文 %d 条" % (m["tag"], _mm)
    return {
        "key": m["key"], "name": m["name"], "tag": tag,
        "vision": bool(m["vision"]),
        "visionReady": bool(m["vision"]) and bool(_vr),
        "maxMessages": _mm, "maxChars": _mc,
        "covers": int(remote.get("covers") or COVER_SEEN),
        # 前端据此画「pro 不可用」。只有 pro 会依赖对面那台机器：
        # flash 就是本进程自己，永远可用（否则本地一关机，整个入口都变灰了，
        # 用户连「兜底」都没有）。
        "available": (True if (key != "pro" or not PRO_FORWARD)
                      else bool(PRO and PRO.ok())),
        "remote": bool(PRO_FORWARD and key == "pro"),
    }


def modes_payload():
    """全部模式 + 默认模式（前端切换器一次拿全，切模式不再打接口）。"""
    g = GUARD.state()
    return {"default": _DEFAULT_MODE,
            "visionReady": vision_enabled(),
            "covers": COVER_SEEN,
            # 保护模式：前端据此在输入区上方显示说明条并锁住发送键。
            # 放在 /api/modes 里而不是新开接口，是为了让前端「每 20 秒那一次
            # 轮询」顺带就能发现状态变化，不用再加一个定时器。
            "guard": {"suspended": bool(g.get("suspended")),
                      "kind": g.get("kind") or "",
                      "message": g.get("message") or "",
                      "reason": g.get("reason") or "",
                      "since": g.get("since") or 0,
                      "retryAfter": int(g.get("retryAfter") or 30)},
            "list": [_mode_public(k) for k in ("pro", "flash")]}


# ──────────────────────────────────────────────────────────────
# 视觉索引：店里每本书的封面
#   让 OP娘「看过」所有封面 —— 只取封面的视觉语言（色调、字体、构图意象），
#   不把封面上的书名漏给用户，这样才能玩「你猜是哪本」而不剧透。
#   封面是静态图片，路径来自主站 novel-data.js 的 cover.image。
# ──────────────────────────────────────────────────────────────
COVERS_DIR = os.environ.get(
    "AI_COVERS_DIR",
    os.path.abspath(os.path.join(_BASE_DIR, "..", "novel-reader", "assets", "covers")),
)
COVER_INDEX = {}         # book_id -> 描述
COVER_SEEN = 0           # 建索引时的封面数（给前端显示「看过 N 张封面」）


LIBRARY = {"books": []}


def _clean_title(title):
    """去掉合集里的序号前缀（如 '01  死河' -> '死河'）。"""
    return re.sub(r"^\s*\d+\s*[.、]?\s*", "", title).strip()


def load_library(path, default_status="未知"):
    """解析合集：= 线分隔书块，- 线分隔章节块，提取书目信息与正文。

    兼容两种合集：
    - 长篇小说（含章节 - 线）
    - 随笔 / 短篇（仅 = 线分隔、无章节线）：会把整篇正文合成为单个
      「正文」章节，保证可被关键词检索、注入到 OP娘 的 system prompt。
    """
    books = []
    try:
        with open(path, "r", encoding="utf-8") as f:
            lines = f.read().splitlines()
    except OSError:
        return books

    def is_rule(s, ch):
        s = s.strip()
        return len(s) >= 10 and set(s) == {ch}

    skip_titles = {
        "OP文学社 · 长篇小说全文合集",
        "OP文学社 · 随笔及短篇合集",
        "目 录",
    }
    book = None
    chapter = None
    i, n = 0, len(lines)
    while i < n:
        line = lines[i]
        if (
            is_rule(line, "=")
            and i + 2 < n
            and not is_rule(lines[i + 1], "=")
            and is_rule(lines[i + 2], "=")
        ):
            title = _clean_title(lines[i + 1].strip())
            if title and title not in skip_titles:
                book = {"title": title, "meta": [], "chapters": []}
                books.append(book)
                chapter = None
            # 命中需跳过的标题块（合集总标题 / 目录）则不建书
            i += 3
            continue
        if book is not None:
            if (
                is_rule(line, "-")
                and i + 2 < n
                and not is_rule(lines[i + 1], "-")
                and is_rule(lines[i + 2], "-")
            ):
                chapter = {"title": lines[i + 1].strip(), "text": []}
                book["chapters"].append(chapter)
                i += 3
                continue
            target = chapter["text"] if chapter is not None else book["meta"]
            target.append(line)
        i += 1

    for b in books:
        meta = "\n".join(b["meta"])
        m_author = re.search(r"作者：(\S+)", meta)
        m_status = re.search(r"状态：(\S+)", meta)
        m_tags = re.search(r"标签：([^\n]+)", meta)
        m_slogan = re.search(r"【标语】([^\n]*)", meta)
        intro = ""
        if "【简介】" in meta:
            seg = meta.split("【简介】", 1)[1].split("【标语】", 1)[0]
            intro = " ".join(seg.split())
        b["author"] = m_author.group(1) if m_author else "未知"
        b["status"] = m_status.group(1) if m_status else default_status
        b["tags"] = m_tags.group(1).strip() if m_tags else ""
        b["intro"] = intro
        b["slogan"] = m_slogan.group(1).strip() if m_slogan else ""
        # 短篇 / 随笔合集没有章节线：把整篇正文合成为单个章节，便于检索
        if not b["chapters"]:
            body = "\n".join(b["meta"]).strip()
            if body:
                # 以单元素列表存放，与真实章节（list of lines）保持一致，
                # 避免下方 "\n".join(ch["text"]) 把字符串当字符迭代。
                b["chapters"].append({"title": "", "text": [body]})
        b["meta"] = None
        for ch in b["chapters"]:
            ch["text"] = "\n".join(ch["text"])
    return books


# 加载全部藏书：长篇小说 + 随笔短篇（随笔合集无状态字段，默认标为「随笔·短篇」）
_paths = [p for p in (OPGIRL_LIBRARY_PATH, OPGIRL_LIBRARY_EXTRA_PATH) if p]
_books = []
for _p in _paths:
    _default = "随笔·短篇" if "随笔" in _p else "未知"
    _books += load_library(_p, default_status=_default)
LIBRARY["books"] = _books


# ──────────────────────────────────────────────────────────────
# 荐书卡片：读取主站阅读器数据（novel-data.js），建立 书名 → {id, 封面, 简介} 映射。
# 仅在 OP娘 回答命中 [[REC:书名]] 标记时用于下发卡片数据；读取失败不影响问答主流程。
# ──────────────────────────────────────────────────────────────
READER_DATA_PATH = os.environ.get("READER_DATA_PATH", "/opt/novel-reader/assets/novel-data.js")


def _load_reader_books():
    try:
        with open(READER_DATA_PATH, "r", encoding="utf-8") as f:
            txt = f.read()
        m = re.search(r"window\.NOVEL_DATA\s*=\s*", txt)
        if not m:
            return []
        body = txt[m.end():]
        start, end = body.find("{"), body.rfind("}")   # 截取完整 JSON 对象（容忍结尾的 ; 等杂字符）
        data = json.loads(body[start:end + 1]) if 0 <= start < end else {}
    except Exception:
        return []
    out = []
    for w in data.get("works", []):
        if not w.get("id") or not w.get("title"):
            continue
        cov = w.get("cover") or {}
        chs = []
        for c in (w.get("chapters") or []):
            try:
                idx = int(c.get("index"))
            except (TypeError, ValueError):
                continue
            chs.append({
                "index": idx,
                "title": str(c.get("title") or ("第%d章" % idx)).strip(),
                "subtitle": str(c.get("subtitle") or "").strip(),
            })
        chs.sort(key=lambda x: x["index"])
        out.append({
            "id": str(w["id"]),
            "title": str(w["title"]).strip(),
            "author": str(w.get("author") or "").strip() or "佚名",
            "status": "已完结" if w.get("status") == "finished" else "连载中",
            "desc": " ".join(str(w.get("desc") or "").split()),
            "cover": str(cov.get("image") or "").strip(),
            "chapters": chs,
        })
    return out


READER_BOOKS = _load_reader_books()

# 书名 → 跳转目标索引：主站 15 部作品 + 合集里收录的 19 篇单篇（直达章节）
BOOKLINK = BookLinker(READER_BOOKS, LIBRARY["books"])


def recent_rec_ids(username, turns=None):
    """最近 N 轮（OP娘 的 N 条回答）里已经给过链接的作品 id 集合。

    需求：上文三条对话内推荐过的书目，本轮不再给链接，避免反复推同一本。
    """
    turns = REC_DEDUPE_TURNS if turns is None else turns
    ids, seen = set(), 0
    for m in reversed(CTX.get(username)):
        if m.get("role") != "assistant":
            continue
        ids.update(str(r) for r in (m.get("recs") or []))
        seen += 1
        if seen >= max(1, turns):
            break
    return ids


# 章节标记：[[REC:书名@章号]]（章号可省略）——URL 与链接由 BOOKLINK 统一生成，
# 标记只用来给「确实知道章号」的书补一个精确章节。
REC_MARKER_RE = re.compile(
    r"\[\s*REC\s*[:：]\s*([^\]\n@#]{1,60}?)\s*(?:[@#]\s*(\d{1,3}))?\s*\]"
)


# ──────────────────────────────────────────────────────────────
# OPGIRL_RETRIEVAL_V2 —— 检索层（BM25 全文分块检索 + 命中书名整本注入）
#   1) 藏书按 OPGIRL_CHUNK_SIZE（默认 800 字）切块、块间重叠 120 字；
#      55 万字全库约 700 块，启动时建一次索引，查询是纯内存线性打分。
#   2) 查询切词 = 中文二元组 + 英文词；BM25(k1=1.5, b=0.75) 打分，
#      取前 OPGIRL_TOP_K（默认 8）块，同章最多 2 块，保证跨作品覆盖。
#   3) 提问里点名单本作品、且全书 <= OPGIRL_FULLTEXT_MAX_CHARS（默认 40000 字）时，
#      直接注入整本全文，不再走检索；超长书按「首末章优先」分配配额，
#      每章保留开头与结尾并标注中间省略，最后再补该书内 BM25 最相关的段落。
#      （早期版本是「按章均分、每章只取 text[:per]」，等于每章都砍掉后半段——
#      读者问结局或章末伏笔时，模型拿到的恰好是被砍掉的那部分。）
#   4) OPGIRL_FULLTEXT=0 关闭整本注入，只保留 BM25 检索。
#   排序刻意把「目录 + 全文」放前、「按题检索的片段」放后，
#   让同一本书的多轮对话能命中上游上下文缓存。
# ──────────────────────────────────────────────────────────────
import math

OPGIRL_FULLTEXT = str(os.environ.get("OPGIRL_FULLTEXT", "1")).strip().lower() not in (
    "0", "false", "off", "no", "")
FULLTEXT_MAX_CHARS = int(os.environ.get("OPGIRL_FULLTEXT_MAX_CHARS", "40000") or 40000)
CHUNK_SIZE = int(os.environ.get("OPGIRL_CHUNK_SIZE", "800") or 800)
CHUNK_OVERLAP = 120
TOP_K = int(os.environ.get("OPGIRL_TOP_K", "8") or 8)

CHUNKS = []
_DF = {}
_AVG_DL = 1.0

_CJK_RE = re.compile(r"[\u4e00-\u9fff]+")
_ASCII_RE = re.compile(r"[A-Za-z][A-Za-z0-9_\-.]*")


def _tokenize(text):
    """中文按二元组切（不依赖 jieba），英文按词切。"""
    toks = []
    for w in _ASCII_RE.findall(text or ""):
        toks.append(w.lower())
    for run in _CJK_RE.findall(text or ""):
        if len(run) < 2:
            toks.append(run)
        else:
            for i in range(len(run) - 1):
                toks.append(run[i:i + 2])
    return toks


def _build_index():
    CHUNKS.clear(); _DF.clear()
    step = max(1, CHUNK_SIZE - CHUNK_OVERLAP)
    for bi, b in enumerate(LIBRARY["books"]):
        for ci, ch in enumerate(b["chapters"]):
            text = ch["text"] or ""
            n = len(text)
            start = 0
            while start < n:
                seg = text[start:start + CHUNK_SIZE]
                if seg.strip():
                    tf = {}
                    for t in _tokenize(seg):
                        tf[t] = tf.get(t, 0) + 1
                    dl = sum(tf.values()) or 1
                    for t in _tokenize((ch["title"] or "") * 3):
                        tf[t] = tf.get(t, 0) + 1
                    for t in tf:
                        _DF[t] = _DF.get(t, 0) + 1
                    CHUNKS.append({"bi": bi, "ci": ci, "start": start,
                                   "size": len(seg), "dl": dl, "tf": tf})
                if start + CHUNK_SIZE >= n:
                    break
                start += step


_build_index()
_AVG_DL = (sum(c["dl"] for c in CHUNKS) / len(CHUNKS)) if CHUNKS else 1.0


def find_book(query):
    """从提问里定位作品：优先《书名》，其次裸书名。

    旧实现第二分支要求 len(title) >= 4，导致《夏之妖》《妄想症》这类 2~3 字书名
    在不加书名号时永远匹配不上——读者写「夏之妖讲了什么」只能拿到检索片段，
    拿不到整本。现在去掉长度门槛，改用「标题足够长，或该标题在提问里不是常见词」
    来避免「爱」「夜」这类单字标题误命中：单字标题只认书名号。
    """
    q = query or ""
    if not q:
        return None
    books = [b for b in LIBRARY["books"] if b.get("title")]
    quoted = [b for b in books if "《%s》" % b["title"] in q]
    if quoted:
        return max(quoted, key=lambda b: len(b["title"]))
    loose = [b for b in books if len(b["title"]) >= 2 and b["title"] in q]
    if loose:
        return max(loose, key=lambda b: len(b["title"]))
    return None


def _book_chars(book):
    return sum(len(ch["text"]) for ch in book["chapters"])


def retrieve_chunks(query, top_k=None, only_bi=None):
    """BM25 检索，返回带出处的原文片段；only_bi 用于限定在某本书内。"""
    top_k = TOP_K if top_k is None else top_k
    if not CHUNKS:
        return ""
    q_tokens = [t for t in dict.fromkeys(_tokenize(query)) if t in _DF]
    if not q_tokens:
        return ""
    n = len(CHUNKS)
    k1, b = 1.5, 0.75
    idf = {}
    for t in q_tokens:
        df = _DF[t]
        idf[t] = math.log(1 + (n - df + 0.5) / (df + 0.5))
    scored = []
    for ch in CHUNKS:
        if only_bi is not None and ch["bi"] != only_bi:
            continue
        dl = ch["dl"]
        s = 0.0
        for t in q_tokens:
            f = ch["tf"].get(t)
            if f:
                s += idf[t] * (f * (k1 + 1)) / (f + k1 * (1 - b + b * dl / _AVG_DL))
        if s > 0:
            scored.append((s, ch))
    if not scored:
        return ""
    scored.sort(key=lambda x: -x[0])
    picked, per_ch = [], {}
    for _s, ch in scored:
        key = (ch["bi"], ch["ci"])
        if per_ch.get(key, 0) >= 2:
            continue
        per_ch[key] = per_ch.get(key, 0) + 1
        picked.append(ch)
        if len(picked) >= top_k:
            break
    parts = []
    for ch in picked:
        b = LIBRARY["books"][ch["bi"]]
        chap = b["chapters"][ch["ci"]]
        seg = (chap["text"] or "")[ch["start"]:ch["start"] + ch["size"]].strip()
        if not seg:
            continue
        parts.append("《%s》· %s（约第 %d 段）：\n%s"
                     % (b["title"], chap["title"] or "正文",
                        ch["start"] // 100 + 1, seg))
    return "\n\n———\n\n".join(parts)


def _clip_chapter(text, quota, head_ratio=0.62):
    """把一章压进 quota 字以内，**同时保留开头和结尾**。

    旧实现只取 text[:per]，等于每章都砍掉后半段。读者问「结局是什么」「那个伏笔
    后来怎样了」时，模型拿到的恰好是被砍掉的那部分，只能瞎猜。这里按比例留开头
    （铺垫、出场）和结尾（转折、收束、章末钩子），中间如实标注省略。
    """
    text = (text or "").strip()
    if quota <= 0:
        return "", bool(text)
    if len(text) <= quota:
        return text, False
    head_n = max(1, int(quota * head_ratio))
    tail_n = max(1, quota - head_n)
    if head_n + tail_n >= len(text):
        return text, False
    head = text[:head_n].rstrip()
    tail = text[-tail_n:].lstrip()
    return head + "\n……（中间省略约 %d 字）……\n" % (len(text) - head_n - tail_n) + tail, True


def build_fulltext_block(book, query, budget=None):
    """整本注入块：放得下给全文，否则按「首尾优先」压缩并如实标注省略。"""
    budget = FULLTEXT_MAX_CHARS if budget is None else budget
    chapters = book["chapters"]
    total = _book_chars(book)
    if total <= budget:
        chunks = []
        for ch in chapters:
            head = ("【%s】\n" % ch["title"]) if ch["title"] else ""
            chunks.append(head + (ch["text"] or "").strip())
        body = "\n\n".join(c for c in chunks if c.strip())
        return ("以下是《%s》的完整全文（作者：%s，%s，约 %d 字）。"
                "请完全依据原文回答，细节、台词、伏笔都要与原文一致：\n\n%s"
                % (book["title"], book["author"], book["status"], total, body))

    n = max(1, len(chapters))
    # 首章与末章各给 1.6 倍配额：开篇要交代设定，末章要收束所有伏笔，
    # 这两处恰恰是读者最爱问、也是最不该被均匀切掉的地方。
    weights = []
    for i in range(len(chapters)):
        w = 1.6 if i in (0, len(chapters) - 1) and len(chapters) > 1 else 1.0
        weights.append(w)
    wsum = sum(weights) or 1.0
    quotas = [max(400, int(budget * w / wsum)) for w in weights]
    # 逐章压缩后可能略超预算（下限 400 的保护），按比例回收一次
    over = sum(quotas) - budget
    if over > 0:
        shrink = budget / float(sum(quotas))
        quotas = [max(300, int(q * shrink)) for q in quotas]

    chunks = []
    trimmed = 0
    for ch, quota in zip(chapters, quotas):
        seg, cut = _clip_chapter(ch["text"], quota)
        if cut:
            trimmed += 1
        head = ("【%s】\n" % ch["title"]) if ch["title"] else ""
        chunks.append(head + seg)
    body = "\n\n".join(c for c in chunks if c.strip())
    bi = book.get("bi")
    if bi is None:
        # 正常路径不会走到这里（book 一定是 LIBRARY 里的元素），但书目可能由多个
        # 来源文件合并（OPGIRL_LIBRARY_PATH + OPGIRL_LIBRARY_EXTRA_PATH），一旦某处
        # 做了 copy，index() 会抛 ValueError 把整个 /api/chat 变成 500。
        # 这里退化成「找不到就不做定向检索」，而不是让请求崩掉。
        try:
            bi = LIBRARY["books"].index(book)
        except ValueError:
            bi = None
    extra = retrieve_chunks(query, top_k=3, only_bi=bi) if bi is not None else ""
    out = ("以下是《%s》（作者：%s，%s，全文约 %d 字）的分章节选：受上下文限制，"
           "共 %d 章中有 %d 章做了压缩，每章保留开头与结尾，中间部分标注为"
           "「……（中间省略…）……」。凡标注省略处确有删减，涉及被省略段落的具体"
           "描写时不要臆测；但章节的开头与结尾是完整的，结局与章末伏笔可以据此回答：\n\n%s"
           % (book["title"], book["author"], book["status"], total,
              len(chapters), trimmed, body))
    if extra:
        out += ("\n\n另外，按你这个问题在这本书里检索到的高相关原文段落（可用以补充）：\n\n"
                + extra)
    return out


def build_opgirl_system_local(user_message):
    """在 app.py 内组装 OP娘 system prompt：书目/正文的数据检索留在这里，
    提示词文本与条件装配交给独立的 opgirl_prompt 模块。

    参数顺序有意为之：目录 → （命中书名时的整本正文）→ 按题检索的片段。
    稳定前缀更长，多轮深聊同一本书时可命中上游上下文缓存。
    """
    lines = []
    for i, b in enumerate(LIBRARY["books"], 1):
        intro = (b["intro"] or "")[:90]
        line = "%d.《%s》 作者：%s｜%s" % (i, b["title"], b["author"], b["status"])
        if b["tags"]:
            line += "｜标签：" + b["tags"]
        if intro:
            line += "｜简介：" + intro
        lines.append(line)
    catalog = "\n".join(lines) or "（书店暂时空着，书还在路上。）"

    book = find_book(user_message) if OPGIRL_FULLTEXT else None
    if book is not None:
        retrieved = build_fulltext_block(book, user_message)
    else:
        hits = retrieve_chunks(user_message)
        if hits:
            retrieved = ("以下是从书店藏书里翻到的原文片段（按相关度排序，可能出自不同作品）。"
                         "回答时以这些原文为准，可以概括，但不要编造原文里没有的细节：\n"
                         + hits)
        else:
            # 旧文案是「可凭你对藏书的整体了解回答」，等于明确授权模型编造。
            # 读者无法分辨哪句来自原文、哪句是脑补，而这里恰恰一条原文都没检索到。
            retrieved = ("（这次没有在你问的这本书里检索到直接相关的原文段落。"
                         "如果问题涉及具体情节、台词或细节，请如实说明「原文里没有看到」，"
                         "不要编造；只有当你确实从上面的书目信息能确定时才回答。）")
    return build_opgirl_system(user_message, catalog, retrieved)




# ──────────────────────────────────────────────────────────────
# 静态资源兜底（只对本机直连有意义；线上由 nginx 的 location / 交给主站）
#   模板里引用的是根路径 /assets/palette.css、/assets/theme.js：线上 nginx
#   把 /assets/* 分给 8086 那台阅读器，请求根本到不了 Flask。但本机直连
#   127.0.0.1:5099 时没人接，palette.css 一 404，整套 CSS 变量全空，
#   页面直接变成白纸（管理台「没样式」就是这个原因）。
#   另外本地实例设了 APP_BASE=/qa，模板会拼出 /qa/static/opgirl.jpg，
#   而 Flask 自带的静态路由只有 /static/，直连时同样 404 —— 一并补上。
# ──────────────────────────────────────────────────────────────
ASSETS_DIR = os.environ.get(
    "AI_ASSETS_DIR",
    os.path.normpath(os.path.join(_BASE_DIR, "..", "novel-reader", "assets")),
)


@app.route("/assets/<path:filename>")
def site_assets(filename):
    """把 /assets/* 落到主站静态目录（palette.css / theme.js / favicon / 封面…）。"""
    if not os.path.isdir(ASSETS_DIR):
        return jsonify({"ok": False, "error": "assets dir not found"}), 404
    resp = send_from_directory(ASSETS_DIR, filename, max_age=300)
    resp.headers["X-Opgirl-Backend"] = "local-assets"
    return resp


if APP_BASE:
    @app.route(APP_BASE + "/static/<path:filename>", endpoint="static_prefixed")
    def static_prefixed(filename):
        """子路径部署时的静态别名：{{ app_base }}/static/xxx 直连也能取到。"""
        return send_from_directory(app.static_folder, filename, max_age=300)


@app.route("/")
def index():
    """聊天界面（带上当前访客身份与权限状态，供前端决定输入区与设置入口）

    本地实例（LOCAL_CONSOLE=1）渲染的是管理台：它只负责把 pro 的数据跑起来，
    对外由云端转发请求进来，人不需要在本地再看一遍聊天窗口。
    """
    me = current_identity()
    allowed, why = access_allowed(me)
    a = load_access()
    if LOCAL_CONSOLE:
        return render_template(
            "console.html",
            app_base=APP_BASE,
            me=me,
            stats=CTX.stats(),
            users=CTX.users(),
            images=IMGS.stats(),
            covers={"indexed": COVER_SEEN, "total": len(READER_BOOKS)},
            modes=modes_payload(),
            pro_forward=PRO_FORWARD,
            pro_url=PRO_URL,
        )
    return render_template(
        "index.html",
        app_base=APP_BASE,
        me=me,
        can_manage=(me.get("role") == "initial"),
        allowed=allowed,
        deny_reason=why,
        access_mode=a["mode"],
        access_info=a,
        max_images=IMG_PER_MSG,
        max_image_bytes=IMGS.max_bytes,
        modes=modes_payload(),
    )


# ──────────────────────────────────────────────────────────────
# 本地管理台：本机实例不用聊天界面，改用一块「后台面板」
#   本地那份的价值是「大上下文 + 图库 + 封面索引」，这些是要人管的（看占用、
#   清某个用户的记录、清过期图片），而不是拿来当第二个聊天窗口。
#   设 LOCAL_CONSOLE=1 后，「/」渲染 console.html；云端不设，行为完全不变。
# ──────────────────────────────────────────────────────────────
LOCAL_CONSOLE = os.environ.get("LOCAL_CONSOLE", "").strip() not in ("", "0", "false")


def _is_loopback():
    """管理接口只认本机回环：隧道只放开了 /api/chat 这类业务路径，
    但万一哪天多开一个端口映射，也不该让外网碰到管理台。"""
    return (request.remote_addr or "") in ("127.0.0.1", "::1", "localhost")


def _console_guard():
    """管理接口的守卫：本地实例 + 本机回环，两个条件都要。

    返回 None 表示放行，否则返回可直接 return 的响应。
    """
    if not LOCAL_CONSOLE:
        return jsonify({"ok": False, "error": "not a console instance"}), 404
    if not _is_loopback():
        return jsonify({"ok": False, "error": "管理接口只允许本机访问"}), 403
    return None


@app.route("/api/console", methods=["GET"])
def console_get():
    """管理台数据：占用、用户列表、图片库、封面索引、隧道状态。"""
    bad = _console_guard()
    if bad is not None:
        return bad
    return jsonify({
        "ok": True,
        "contexts": CTX.stats(),
        # 每位用户再带上他自己的图片数：清空是「上下文 + 图」一起清，
        # 管理台上要能看见清完了没有。
        "users": [dict(u, images=IMGS.count(u["username"])) for u in CTX.users()[:50]],
        "images": IMGS.stats(),
        "covers": {"indexed": COVER_SEEN, "total": len(READER_BOOKS)},
        "modes": modes_payload(),
        "pro": (PRO.snapshot() if PRO else None),
        "proUrl": PRO_URL,
        "paths": {"contexts": CTX.path, "images": IMGS.root,
                  "coverIndex": COVER_INDEX_FILE},
    })


@app.route("/api/console/clear-user", methods=["POST"])
def console_clear_user():
    """清掉某个用户的对话记录（管理台点「清空」时用）。"""
    bad = _console_guard()
    if bad is not None:
        return bad
    who = ((request.get_json(silent=True) or {}).get("username") or "").strip()
    if not who:
        return jsonify({"ok": False, "error": "缺少 username"}), 400
    n, n_imgs = _clear_user_data(who)
    return jsonify({"ok": True, "cleared": n, "clearedImages": n_imgs})


@app.route("/api/console/purge-images", methods=["POST"])
def console_purge_images():
    """清一次过期图片（TTL 到了但还没被顺手删掉的那些）。"""
    bad = _console_guard()
    if bad is not None:
        return bad
    n = IMGS.purge()
    return jsonify({"ok": True, "removed": n})


@app.route("/api/access", methods=["GET"])
def access_get():
    """当前开放范围 + 本人身份与可用状态"""
    me = current_identity()
    a = load_access()
    allowed, why = access_allowed(me)
    return jsonify({"ok": True, "mode": a["mode"], "updatedAt": a.get("updatedAt", ""),
                    "by": a.get("by", ""), "me": me,
                    "can_manage": (me.get("role") == "initial"),
                    "allowed": allowed, "reason": why})


@app.route("/api/access", methods=["POST"])
def access_post():
    """设置开放范围：仅初始管理员"""
    me = current_identity()
    if me.get("role") != "initial":
        return jsonify({"ok": False, "error": "仅初始管理员可设置使用权限"}), 403
    mode = ((request.get_json(silent=True) or {}).get("mode") or "").strip()
    if mode not in ACCESS_MODES:
        return jsonify({"ok": False, "error": "bad mode"}), 400
    d = save_access(mode, me.get("username"))
    _ID_CACHE.clear()      # 策略变了，立即让各端身份缓存失效
    return jsonify({"ok": True, "mode": d["mode"], "updatedAt": d["updatedAt"],
                    "by": d["by"]})


@app.route("/api/modes", methods=["GET"])
def modes_get():
    """模式清单：前端一次拿全（pro / flash 的名称、标签、额度、能否看图）。"""
    return jsonify({"ok": True, **modes_payload()})


# ──────────────────────────────────────────────────────────────
# pro 转发：云端把「pro 模式」的请求整包交给隧道对面的本地实例
#
# 为什么不是「同一份实例改额度」：pro 的数据（80 条上下文、图库、封面索引）
# 全在用户自己电脑上，云端根本没有这些文件。要真的用上它们，只能把请求送过去。
#
# 转发哪些路径：凡是「带用户数据」的都要走对面，否则会出现
# 「图传到云端、聊天发到本地，本地找不到这张图」这种半截状态。
#   /api/chat  /api/context  /api/context/clear  /api/upload  /api/image/<id>
# 不转发：/（页面外壳由云端渲染，前端才知道 pro 现在可不可用）、
#         /api/modes（云端要自己回答「pro 现在通不通」，转发过去就永远说通）、
#         /assets/*、/static/*（静态资源云端有）。
# 每个被转发的路由都在函数第一行自己做判断，不用 before_request 统一拦：
# 它们对同一个请求要做的清理/校验不一样（例如 /api/image 不能只看 mode）。
# ──────────────────────────────────────────────────────────────


def _local_path():
    """当前请求的路径 + 查询串（转给本地实例时原样带上）。"""
    qs = request.query_string.decode("utf-8", "replace")
    return request.path + (("?" + qs) if qs else "")


def _wants_pro():
    """这次请求是不是要交给本地实例。

    只看显式声明：查询串 mode=pro（GET）或 JSON 体 mode=pro（POST）。
    不猜、不看 UA，避免把 flash 的请求误送出去。
    """
    if not PRO_FORWARD:
        return False
    m = (request.args.get("mode") or "").strip().lower()
    if m:
        return m == "pro"
    data = request.get_json(silent=True) or {}
    return str(data.get("mode") or "").strip().lower() == "pro"


def _pro_down_response():
    return jsonify({"ok": False, "code": "pro_unavailable",
                    "error": "OP娘-pro 现在还没睡醒——本地那台没开机，或隧道没连上。"
                             "可以先切到 flash 继续聊，她醒了这边会自动恢复。"}), 503


def _proxy_to_local(path, stream=False):
    """把当前请求原样转给本地实例，并把它的响应原样吐回来。

    stream=True 时按块转发（SSE 不能攒完再发，否则用户要等整段回答结束）。
    """
    if not PRO:
        return _pro_down_response()
    # 权限在**云端**判：本地那台在用户家里，不该由它去问主站「这个人是谁」。
    # 判不过就不转发，也不给对面添麻烦。
    _me = current_identity()
    _ok, _why = access_allowed(_me)
    if not _ok:
        return jsonify({"ok": False, "error": _why}), 403
    if not PRO.ok():
        # 后台探测 10 秒一轮，用户刚把本地开机就点 pro 时会撞上「还判死」。
        # 这种情况同步补探一次（最多等 3 秒），别让人白等一轮超时。
        PRO.probe_now()
        if not PRO.ok():
            return _pro_down_response()
    url = PRO.base + path
    # 浏览器带来的 Origin/Referer 指向 www.opliterature.com，本地实例的
    # _same_origin() 会拿它跟自己的 Host（127.0.0.1:5099）比，必然 403。
    # 这里只发服务端之间该有的头，不当成浏览器请求。
    headers = {"Accept": request.headers.get("Accept", "*/*"),
               "User-Agent": "opgirl-cloud-proxy/1.0",
               "X-Opgirl-User": _me.get("username") or ""}
    ctype = request.headers.get("Content-Type")
    if ctype:
        headers["Content-Type"] = ctype
    body = request.get_data() if request.method in ("POST", "PUT", "PATCH") else None
    try:
        upstream = requests.request(
            request.method, url, headers=headers, data=body,
            stream=stream, timeout=(5, PRO_TIMEOUT),
        )
    except requests.exceptions.RequestException as e:
        PRO.mark_failure("%s: %s" % (type(e).__name__, e))
        app.logger.warning("pro proxy failed: %s", e)
        return _pro_down_response()
    PRO.touch()

    if stream:
        def _gen():
            try:
                for chunk in upstream.iter_content(4096):
                    if chunk:
                        yield chunk
            except Exception:                 # noqa: BLE001
                app.logger.warning("pro stream interrupted")
            finally:
                upstream.close()
        resp = Response(_gen(), status=upstream.status_code,
                        mimetype=upstream.headers.get("Content-Type",
                                                     "text/event-stream"))
        resp.headers["X-Accel-Buffering"] = "no"
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    resp = Response(upstream.content, status=upstream.status_code,
                    mimetype=upstream.headers.get("Content-Type", "application/json"))
    return resp


@app.route("/api/context", methods=["GET"])
def context_get():
    """本人与 OP娘 的对话上下文（刷新 / 换设备后可接着聊）。

    返回 messages 里 assistant 条目额外带 html（书名已变成主站链接）与 recs。
    """
    if _wants_pro():
        # pro 的历史在本机，云端那份是空的。必须去对面取，否则一切到 pro
        # 就显示「0 条 / 已满」，用户以为记录丢了。
        return _proxy_to_local(_local_path())
    me = current_identity()
    username = me.get("username")
    if not username:
        return jsonify({"ok": False, "error": "请先在主站登录", "messages": []}), 403
    out = []
    for m in CTX.get(username):
        item = {"role": m.get("role"), "content": m.get("content") or "",
                "ts": m.get("ts")}
        if m.get("role") == "assistant":
            # 优先回放当轮实际渲染的 html（含「3 轮内不重复」的排除结果），
            # 老数据没有 html 时按当前索引重新生成
            if m.get("html"):
                item["html"], item["recs"] = m["html"], BOOKLINK.by_keys(m.get("recs"))
            else:
                item["html"], item["recs"] = BOOKLINK.render(item["content"])
        out.append(item)
    # 额度按模式给出：pro 用实例的完整额度，flash 用更小的额度。
    # 只影响「还能聊几轮」的判断，contexts.json 本身是共用的。
    mode = _norm_mode(request.args.get("mode"))
    payload = {"ok": True, "username": username, "messages": out,
               "mode": mode, "modeInfo": _mode_public(mode)}
    payload.update(CTX.info(username))
    # 覆盖额度三项（条数/字数/单条字数），ttlDays / maxUsers 这些跟模式无关的照旧。
    _info = payload.get("limits") or {}
    _info.update(mode_limits(mode))
    _info.setdefault("ttlDays", int(CTX.ttl_seconds // 86400))
    payload["limits"] = _info
    return jsonify(payload)


def _clear_user_data(username):
    """忘掉一个用户的全部东西：对话上下文 + 他上传的图片。

    以前只清 contexts.json，图片字节还留在 data/images/<sha1>/ 里等着 48 小时
    TTL 收走。用户点的是「清空」，管理台看到的却是图片还在，两边对不上。
    这个函数是全站唯一的清空入口：/api/context/clear（用户自己点）与
    /api/console/clear-user（管理台点）都走它，避免两条路径行为不一致。
    """
    n_msgs = CTX.clear(username)
    try:
        n_imgs = IMGS.clear_user(username)
    except Exception:                    # noqa: BLE001
        app.logger.warning("clear images failed for %s", username)
        n_imgs = 0
    return n_msgs, n_imgs


@app.route("/api/context/clear", methods=["POST"])
def context_clear():
    """清空本人上下文（仅能清自己的）。图片一并删掉。"""
    if _wants_pro():
        return _proxy_to_local(_local_path())
    if not _same_origin():
        return jsonify({"ok": False, "error": "跨站请求被拒绝"}), 403
    me = current_identity()
    username = me.get("username")
    if not username:
        return jsonify({"ok": False, "error": "请先在主站登录"}), 403
    n, n_imgs = _clear_user_data(username)
    payload = {"ok": True, "cleared": n, "clearedImages": n_imgs}
    payload.update(CTX.info(username))
    return jsonify(payload)


# ──────────────────────────────────────────────────────────────
# 多模态：图片上传 / 读取 / 看图
#
# 三件事分开做，各管一件事：
#   /api/upload  收字节 → 落盘 → 返回 img_id（上下文一个字都不占）
#   /api/image   按 img_id 回原图（前端缩略图、以及用户点开放大）
#   describe_images()  在 /api/chat 里把 img_id 换成一段中文描述
#
# 为什么用「描述」而不是把图直接拼进历史：
#   历史里的每条消息都会被完整重发到上游。如果把 image_url 放进历史，
#   第 2 轮、第 3 轮……每一轮都要为同一张图再付一次 token。
#   换成文本后，第 1 轮付一次图的钱，之后每轮只付这段描述的字数。
# ──────────────────────────────────────────────────────────────
VISION_PROMPT = (
    "你在帮一位书店少女读懂读者递过来的图片。请用中文客观描述，供她后续作答参考。\n"
    "要求：\n"
    "1. 先一句话说清这是什么（截图 / 照片 / 插画 / 表格 / 聊天记录 / 书页……）；\n"
    "2. 图中如果有文字，逐字抄录出来（这是最有用的信息，不要概括、不要遗漏）；\n"
    "3. 描述画面主体、布局与关键细节；\n"
    "4. 不要评价、不要客套、不要写「图片显示」，直接给事实。\n"
    "总长度控制在 400 字以内。"
)


def describe_image(raw, mime):
    """让视觉模型把一张图读成一段中文。失败时抛 RuntimeError（带可读原因）。"""
    import base64
    b64 = base64.b64encode(raw).decode("ascii")
    content = [
        {"type": "image_url",
         "image_url": {"url": "data:%s;base64,%s" % (mime, b64)}},
        {"type": "text", "text": VISION_PROMPT},
    ]
    payload = {
        "model": VISION_MODEL,
        "messages": [{"role": "user", "content": content}],
        "max_tokens": VISION_MAX_TOKENS,
        "temperature": 0.2,
        "stream": False,
    }
    try:
        r = requests.post(
            OPENAI_BASE_URL.rstrip("/") + "/chat/completions",
            headers={"Authorization": "Bearer %s" % OPENAI_API_KEY,
                     "Content-Type": "application/json"},
            json=payload, timeout=VISION_TIMEOUT,
        )
    except requests.exceptions.Timeout:
        raise RuntimeError("看图超时")
    except requests.exceptions.RequestException:
        raise RuntimeError("连不上视觉模型")
    if r.status_code != 200:
        # 不回上游原始 body（可能含内部错误细节），只记日志
        app.logger.warning("vision upstream HTTP %s: %s",
                           r.status_code, (r.text or "")[:300])
        raise RuntimeError("视觉模型暂时不可用（HTTP %d）" % r.status_code)
    try:
        obj = r.json()
        text = (obj["choices"][0]["message"].get("content") or "").strip()
    except (ValueError, KeyError, IndexError, TypeError):
        raise RuntimeError("视觉模型返回了无法解析的内容")
    return text


COVER_PROMPT = (
    "你在帮一位书店少女辨认书架上的封面。请只描述这张封面图的「视觉语言」，"
    "供她理解这本书的气质：\n"
    "1. 主色调与配色（如 靛青与米白、暗红与金）；\n"
    "2. 画面主体与意象（人物、器物、风景、字体排印等）；\n"
    "3. 整体气质（清冷 / 温柔 / 压抑 / 明快 / 古典 / 现代……）；\n"
    "4. 图中如有文字，只说明字体风格与位置，**不要抄录书名**。\n"
    "不要评价、不要客套，2 到 3 句、80 字以内。"
)


def describe_cover(raw, mime):
    """封面 → 一段视觉语言描述。和 describe_image 分开，因为提示词目的不同：
    问答要「逐字抄录文字」，封面索引要「绝不透露书名」。"""
    import base64
    b64 = base64.b64encode(raw).decode("ascii")
    content = [
        {"type": "image_url",
         "image_url": {"url": "data:%s;base64,%s" % (mime, b64)}},
        {"type": "text", "text": COVER_PROMPT},
    ]
    payload = {
        "model": VISION_MODEL,
        "messages": [{"role": "user", "content": content}],
        "max_tokens": VISION_COVER_MAX_TOKENS,
        "temperature": 0.2,
        "stream": False,
    }
    try:
        r = requests.post(
            OPENAI_BASE_URL.rstrip("/") + "/chat/completions",
            headers={"Authorization": "Bearer %s" % OPENAI_API_KEY,
                     "Content-Type": "application/json"},
            json=payload, timeout=VISION_TIMEOUT,
        )
    except requests.exceptions.Timeout:
        raise RuntimeError("看图超时")
    except requests.exceptions.RequestException:
        raise RuntimeError("连不上视觉模型")
    if r.status_code != 200:
        app.logger.warning("cover vision HTTP %s: %s",
                           r.status_code, (r.text or "")[:200])
        raise RuntimeError("视觉模型暂时不可用（HTTP %d）" % r.status_code)
    try:
        return (r.json()["choices"][0]["message"].get("content") or "").strip()
    except (ValueError, KeyError, IndexError, TypeError):
        raise RuntimeError("视觉模型返回了无法解析的内容")


# 索引文件放在 data/ 而不是 covers/ 里：
#   covers/ 是 nginx 直接对外服务的静态目录，往那里塞点文件既不干净，
#   也会被「从线上同步封面」的脚本覆盖掉。data/ 只有服务账号有写权限。
COVER_INDEX_FILE = os.environ.get(
    "AI_COVER_INDEX_FILE",
    os.path.join(_BASE_DIR, "data", "cover-index.json"),
)


def _cover_path_of(rel):
    """主站封面路径 /assets/covers/x.png → 本地文件绝对路径。"""
    name = os.path.basename(str(rel or "").strip())
    if not name:
        return ""
    p = os.path.join(COVERS_DIR, name)
    return p if os.path.isfile(p) else ""


def load_cover_index():
    """把已缓存的封面描述读进内存（不调用任何上游）。"""
    global COVER_SEEN
    try:
        with open(COVER_INDEX_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            COVER_INDEX.clear()
            COVER_INDEX.update({str(k): str(v) for k, v in data.items() if v})
    except (OSError, ValueError):
        pass
    COVER_SEEN = len(COVER_INDEX)
    return COVER_SEEN


def save_cover_index():
    try:
        _d = os.path.dirname(COVER_INDEX_FILE)
        if _d:
            os.makedirs(_d, exist_ok=True)
        tmp = COVER_INDEX_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(COVER_INDEX, f, ensure_ascii=False, indent=1)
        os.replace(tmp, COVER_INDEX_FILE)
    except OSError as e:
        app.logger.warning("cover index save failed: %s", e)


def build_cover_block(limit=8):
    """把「书店里的封面长什么样」拼成一段给 system prompt 的文字。
    只给视觉气质，不给书名 —— 用户问「封面是什么颜色的书」时能对上，
    但不会把悬念剧透掉。"""
    if not COVER_INDEX:
        return ""
    # 注意：COVER_INDEX 的键是主站作品 id（READER_BOOKS 里的 id），
    # 而 LIBRARY["books"] 是 txt 解析出来的、只有书名没有 id，两者不能直接对齐。
    rows = []
    for b in READER_BOOKS:
        bid = str(b.get("id") or "")
        desc = COVER_INDEX.get(bid)
        if not desc:
            continue
        rows.append("《%s》的封面：%s" % (b.get("title", ""), desc))
        if len(rows) >= limit:
            break
    if not rows:
        return ""
    return ("（书店里几本书的封面对你来说是熟悉的，下面是你记得的样子——"
            "只用来辨认视觉特征，不要主动报书名：\n"
            + "\n".join(rows) + "）")


# 启动即读缓存（只读文件，不调上游）。真正的建索引是一次性运维动作：
#   python scripts/build-cover-index.py
# 没建过就是空字典，pro 模式自动退化成纯文字，不影响任何现有功能。
load_cover_index()


def build_image_block(username, img_ids):
    """把 img_id 列表换成一段要拼进本轮用户消息的文字。

    返回 (block_text, ok_count, errors)。任何一张读不出来都只降级、不阻断
    —— 用户问的是书，不该因为一张图坏掉就整轮失败。
    """
    if not img_ids:
        return "", 0, []
    block, ok, errs = [], 0, []
    for img_id in img_ids[:IMG_PER_MSG]:
        img_id = (img_id or "").strip()
        try:
            raw, mime = IMGS.load(username, img_id)
        except KeyError:
            errs.append("有图片已过期或被清理")
            continue
        try:
            desc = describe_image(raw, mime)
        except RuntimeError as e:
            errs.append(str(e))
            continue
        ok += 1
        block.append("【读者递来的第 %d 张图片，你的观察如下】\n%s" % (ok, desc))
    if ok:
        head = ("读者这一轮还递来了 %d 张图片。下面是你能看到的内容，"
                "回答时自然地用上它们，不要提「图片描述」这种词。\n\n" % ok)
        return head + "\n\n".join(block), ok, errs
    return "", 0, errs


@app.route("/api/upload", methods=["POST"])
def api_upload():
    """收一张图，落盘，返回 img_id。图片不写进任何对话上下文。"""
    # 保护模式下拒收图片：请求体上限 6MB，看图的 base64 会再放大一倍多，
    # 是这套服务里最现实的瞬时内存来源，熔断时必须先关掉。
    _g = GUARD.check()
    if _g.get("suspended"):
        return _suspended_response(_g)
    if _wants_pro():
        # 图必须落在「能看见它的那台机器」上：pro 的对话在本地跑，
        # 图留在云端就会出现「描述时找不到文件」。
        return _proxy_to_local(_local_path())
    if not _same_origin():
        return jsonify({"ok": False, "error": "跨站请求被拒绝"}), 403
    me = current_identity()
    username = me.get("username")
    if not username:
        return jsonify({"ok": False, "error": "请先在主站登录"}), 403
    ok, why = access_allowed(me)
    if not ok:
        return jsonify({"ok": False, "error": why}), 403
    f = request.files.get("image")
    if f is None:
        return jsonify({"ok": False, "error": "没有收到图片"}), 400
    raw = f.read()
    try:
        info = IMGS.save(username, raw)
    except ValueError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    return jsonify({"ok": True, "image": info})


@app.route("/api/image/<img_id>")
def api_image(img_id):
    """按 img_id 回原图。只有图的主人能取到（归属靠目录隔离）。

    注意这里不能用 _wants_pro()：<img src> 是浏览器自己发的，带不上 mode，
    所以云端收到的永远是没有 mode 的那条。pro 的图在本地，flash 的图在云端，
    只能「先问本地、本地说没有（404）再回落到自己」。
    """
    if PRO_FORWARD and PRO and PRO.ok():
        resp = _proxy_to_local(_local_path())
        if getattr(resp, "status_code", 200) != 404:
            return resp
    me = current_identity()
    username = me.get("username")
    if not username:
        return jsonify({"ok": False, "error": "请先在主站登录"}), 403
    try:
        raw, mime = IMGS.load(username, img_id)
    except KeyError:
        return jsonify({"ok": False, "error": "图片不存在或已过期"}), 404
    resp = Response(raw, mimetype=mime)
    resp.headers["Cache-Control"] = "private, max-age=3600"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    return resp


@app.route("/health")
def health():
    """健康检查接口：只回答「活着吗」，不泄漏上游配置。

    旧版会返回 model / base_url / 活跃用户数 / contexts.json 字节数，
    这些对运维排障没有必要性，却把上游服务商、内网规模暴露给任何扫描器。
    """
    # status 恒为 "ok"：novel-reader-watchdog.sh 把非 2xx 当「服务挂了」并
    # 直接 systemctl restart，而保护模式正是不想被重启打断的那种状态。
    # 熔断状态放在独立的 guard 字段里，运维要看就看，watchdog 不受影响。
    g = GUARD.state()
    return Response(
        json.dumps({
            "status": "ok",
            "service": "ai-qa-assistant",
            "guard": {
                "suspended": bool(g.get("suspended")),
                "kind": g.get("kind") or "",
                "since": g.get("since") or 0,
                "memAvailableMB": (g.get("metrics") or {}).get("memAvailableMB"),
                "diskFreeMB": (g.get("metrics") or {}).get("diskFreeMB"),
            },
        }, ensure_ascii=False),
        mimetype="application/json",
    )


@app.route("/api/chat", methods=["POST"])
def chat():
    """
    流式对话接口（Server-Sent Events）。
    请求体：{"message": "用户问题"}
    上下文由服务端按用户保存（data/contexts.json），前端不再上传 history。
    返回：text/event-stream，每条数据为
          {"content": "增量文本"} / {"html": "...", "recs": [...]} / {"error": "..."}
    """
    # 保护模式：内存/磁盘/上游异常时停止回答（页面与历史照常）。
    # 放在最前面，连 pro 的转发一起拦 —— 「强制停用」就该是整体停用，
    # 否则云端内存吃紧时还在替本地搬运字节，等于刹车只踩了一半。
    _g = GUARD.check()
    if _g.get("suspended"):
        return _suspended_response(_g)
    if _wants_pro():
        # 整个对话（含上下文、图库、封面索引）都在对面那台机器上，
        # 云端只做「判权限 + 搬运」，不碰任何用户数据。
        return _proxy_to_local(_local_path(), stream=True)
    # 使用权限校验：未登录 / 不在开放范围内一律拒绝，不消耗上游额度
    _ident = current_identity()
    _ok, _why = access_allowed(_ident)
    if not _ok:
        return Response(
            json.dumps({"error": _why}, ensure_ascii=False),
            status=403, mimetype="application/json",
        )
    username = _ident.get("username")

    data = request.get_json(silent=True) or {}
    user_message = (data.get("message") or "").strip()
    # 本轮随附的图片：只认 img_id（前端上传后拿到的），不接受任何 URL，
    # 否则等于开了一个「让服务器去请求任意地址」的 SSRF 口子。
    _imgs = data.get("images") or []
    if not isinstance(_imgs, list):
        _imgs = []
    img_ids = [str(x).strip() for x in _imgs if str(x).strip()][:IMG_PER_MSG]
    # 模式：pro（多模态 + 大上下文）/ flash（纯文字 + 小上下文）。
    # 不传或传了不认识的值就落到本实例的默认模式，绝不因为一个字段报错。
    mode = _norm_mode(data.get("mode"))
    if not MODES[mode]["vision"]:
        img_ids = []          # flash 不收图：前端也不给入口，这里再兜一层
    _mlim = mode_limits(mode)

    # 安全：密钥 / 上游地址 / 模型一律以服务端配置为准，绝不接受请求体覆盖。
    # 旧版这里读 data["api_key"] / data["base_url"]，等于允许任意调用方把服务端
    # 密钥当作 Bearer 头发往自己指定的域名（密钥外泄），同时也是一次 SSRF。
    # 前端从来没有过这个「设置面板」，所以删掉不影响任何真实功能。
    api_key = OPENAI_API_KEY
    base_url = OPENAI_BASE_URL
    model = OPENAI_MODEL

    if not user_message and not img_ids:
        return Response(
            json.dumps({"error": "message is required"}, ensure_ascii=False),
            status=400,
            mimetype="application/json",
        )

    # 单条提问长度上限：超长输入会让上下文/上游 token 一次性爆掉，
    # 直接拒绝比静默截断更透明（用户自己能改短）。
    if len(user_message) > MAX_MESSAGE_CHARS:
        return Response(
            json.dumps({"error": "提问过长（最多 %d 字，当前 %d 字），请精简后再发。"
                                  % (MAX_MESSAGE_CHARS, len(user_message)),
                        "code": "too_long"}, ensure_ascii=False),
            status=413, mimetype="application/json",
        )

    # 频率限制：按账号（而非 IP）计数，避免同一人换 IP 绕过、也避免误伤 NAT 后的多用户。
    _wait = _rate_limited(username)
    if _wait > 0:
        return Response(
            json.dumps({"error": "提问太快了，请等 %d 秒后再试。" % _wait,
                        "code": "rate_limited", "retryAfter": _wait},
                       ensure_ascii=False),
            status=429, mimetype="application/json",
        )

    # 满额熔断：上下文条数或字数任一到上限，就拒绝新提问（code=context_full）。
    # 旧逻辑是静默丢最旧的整轮；现在改为「先保护、先清空」，用户必须点
    # 「清空上下文」才能继续。这样历史长度有硬上限，服务端与上游额度都不会
    # 被单用户的长对话拖垮。_trim 仍保留作为兜底（老数据 / 边界并发）。
    _ctx_now = _ctx_used(username, _mlim)
    if (_ctx_now["messages"] >= _mlim["maxMessages"]
            or _ctx_now["chars"] >= _mlim["maxChars"]):
        _msg = ("与 OP娘 的对话上下文已满（%d/%d 条 · %d/%d 字），请先点右上角扫帚或输入框上方"
                "「清空上下文」后继续提问。"
                % (_ctx_now["messages"], _mlim["maxMessages"],
                   _ctx_now["chars"], _mlim["maxChars"]))
        return Response(
            json.dumps({"error": _msg, "code": "context_full",
                        "info": _ctx_now}, ensure_ascii=False),
            status=429,
            mimetype="application/json",
        )

    # 历史里不含本轮提问：失败上游时不能留下「一条没有回答的用户消息」，
    # 否则重试几次就会把上下文塞满、被 context_full 永久锁住。
    # 因此本轮提问只在拿到上游 200 之后才入库（见 generate() 内）。
    history = [{"role": m.get("role"), "content": m.get("content") or ""}
               for m in CTX.get(username)
               if m.get("role") in ("user", "assistant")]
    # 两种模式共用同一份 contexts.json，但喂给上游的条数不同：
    # flash 只带最近 N 条（省 token），pro 带满额。
    # 这是「本轮怎么读历史」，不是「历史存多少」，所以切模式不会丢记忆。
    if len(history) > _mlim["maxMessages"]:
        history = history[-_mlim["maxMessages"]:]
    # 单条也按模式截断：flash 是「文字快答」，一条长回答不该独占额度。
    # 只截发给上游的那份，contexts.json 里的原文不动。
    _mclip = int(_mlim.get("msgChars") or 0)
    if _mclip > 0:
        for _h in history:
            if len(_h["content"]) > _mclip:
                _h["content"] = _h["content"][:_mclip] + "…（已截断）"

    # 图片 → 一段中文描述。这一步是阻塞的（几十秒），要放在 SSE 流开始之前，
    # 才能在失败时干净地回一个 4xx/5xx，而不是先吐一半内容再报错。
    img_block, img_ok, img_errs = build_image_block(username, img_ids)

    # 组装消息：只有 OP娘 一种人格（书店少女 + 藏书检索），不再区分普通模式。
    # 只发了图不写字时，用一句占位提问驱动检索，避免 build_opgirl_system_local 拿到空串。
    _ask = user_message or "这张图片里讲了什么？"
    system_prompt = build_opgirl_system_local(_ask)
    # 封面记忆只在 pro 模式注入：flash 是「轻量快答」，不该为几十张封面描述付 token。
    if MODES[mode]["vision"] and COVER_INDEX and find_book(_ask or "") is None:
        _covers = build_cover_block()
        if _covers:
            system_prompt = system_prompt + "\n\n" + _covers

    # 进上下文的文本：图片换成「（发了 N 张图片）」这一句，
    # 图本身躺在 data/images/ 里，不占任何字符额度。
    ctx_user_text = user_message
    if img_ok:
        # 图片本身的字节永远不进上下文，但「图里写了什么」要留一小段：
        # 否则下一轮问「刚才那张图」她只记得「（发了 1 张图片）」，答不上来。
        # 截 300 字是为了别让一张截图把单条额度（msg_chars）吃掉。
        _parts = img_block.split("\n\n", 1)
        _body = _parts[1] if len(_parts) > 1 and _parts[0].startswith("读者这一轮") else img_block
        _digest = " ".join(_body.split())[:300]
        ctx_user_text = ("（发了 %d 张图片，我看到的：%s）%s"
                         % (img_ok, _digest,
                            (" " + user_message) if user_message else "")).strip()

    turn_text = user_message
    if img_block:
        turn_text = img_block + "\n\n" + (user_message or "读者只递了图片，没有写字。")

    # 图片全部没读成时，仍然让人把问题问完（降级而不是阻断），但要明确告诉他。
    img_notice = ""
    if img_ids and img_ok == 0:
        img_notice = "图片没能读到：%s。这一轮先按文字回答。" % (
            "；".join(img_errs[:2]) if img_errs else "未知原因")
    elif img_errs:
        img_notice = "有 %d 张图片没读到，已跳过。" % len(img_errs)

    messages = ([{"role": "system", "content": system_prompt}]
                + history
                + [{"role": "user", "content": turn_text}])

    payload = {
        "model": model,
        "messages": messages,
        "max_tokens": MAX_TOKENS,
        "temperature": TEMPERATURE,
        "stream": True,
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    def generate():
        acc = []   # 累积完整回答，用于结束后识别 [[REC:书名]] 荐书标记
        try:
            if img_notice:
                yield "data: " + json.dumps({"notice": img_notice},
                                            ensure_ascii=False) + "\n\n"
            # 上游偶发 5xx / 连接被重置时重试一次。只在「还没有向下游吐过任何字节」
            # 的阶段重试，否则前端会看到重复内容。旧实现完全不重试，一次抖动就等于
            # 用户白等一轮。
            r = None
            last_err = None
            for attempt in (0, 1):
                try:
                    r = requests.post(
                        f"{base_url.rstrip('/')}/chat/completions",
                        headers=headers,
                        json=payload,
                        stream=True,
                        timeout=API_TIMEOUT,
                    )
                except requests.exceptions.Timeout:
                    last_err = "timeout"
                    r = None
                except requests.exceptions.RequestException:
                    app.logger.warning("upstream connect failed (attempt %d)", attempt + 1)
                    last_err = "conn"
                    r = None
                else:
                    if r.status_code == 200:
                        # 上游正常：清掉失败计数，偶发单次抖动不该累积成熔断
                        GUARD.note_upstream_ok()
                        break
                    if r.status_code < 500:
                        last_err = "http"
                        break
                    last_err = "http"
                if attempt == 0:
                    time.sleep(0.8)

            if r is None or r.status_code != 200:
                # 计入熔断窗口：连续失败到阈值就整体停用，而不是让每个用户
                # 都白等一轮再各自看到一句「稍后重试」。
                GUARD.note_upstream_fail()
                if last_err == "timeout":
                    msg = "请求上游服务超时，请稍后重试"
                elif last_err == "http" and r is not None:
                    msg = "上游模型服务暂时不可用（HTTP %d），请稍后重试。" % r.status_code
                else:
                    msg = "连不上上游模型服务，请稍后重试。"
                # 只回状态码与简短原因，不回上游原始 body：
                # 那段文本可能包含上游内部错误详情甚至配置信息。
                yield "data: " + json.dumps({"error": msg}, ensure_ascii=False) + "\n\n"
                return
            with r:
                # 上游已正常接受请求：这时才把本轮提问写进上下文，
                # 避免失败请求污染历史、进而把上下文顶到上限锁死用户。
                CTX.append(username, "user", ctx_user_text)

                finish_reason = None
                for line in r.iter_lines():
                    if not line:
                        continue
                    line = line.decode("utf-8")
                    if not line.startswith("data:"):
                        continue
                    chunk = line[len("data:"):].strip()
                    if chunk == "[DONE]":
                        break
                    try:
                        obj = json.loads(chunk)
                        choice = obj["choices"][0]
                        delta = choice["delta"].get("content", "")
                        if choice.get("finish_reason"):
                            finish_reason = choice["finish_reason"]
                        if delta:
                            acc.append(delta)
                            yield "data: " + json.dumps(
                                {"content": delta}, ensure_ascii=False
                            ) + "\n\n"
                    except (json.JSONDecodeError, KeyError, IndexError):
                        continue

                # 流结束：清掉章节标记 → 给回答里出现的每本书生成链接 → 存上下文
                full_text = "".join(acc)
                hints = {}
                for hm in REC_MARKER_RE.finditer(full_text):
                    if hm.group(2):
                        hints[norm_book(hm.group(1))] = int(hm.group(2))
                clean = REC_MARKER_RE.sub("", full_text)
                clean = re.sub(r"[ \t]+\n", "\n", clean)
                clean = re.sub(r"\n{3,}", "\n\n", clean).strip()
                # 上文 3 轮内已给过链接的书，本轮不再给（既不亮书名，也不出浮窗）
                html_out, links = BOOKLINK.render(clean, recent_rec_ids(username), hints)
                if clean:
                    CTX.append(username, "assistant", clean,
                               recs=[l["key"] for l in links], html=html_out)
                if clean:
                    payload_out = {"html": html_out, "recs": links}
                    # finish_reason=length 表示上游按 max_tokens 截断了回答。
                    # 以前完全不看这个字段：用户只看到一句戛然而止的话，还以为是
                    # 模型变笨了。现在明确告知，并给出可操作的下一步。
                    if finish_reason == "length":
                        payload_out["truncated"] = True
                        payload_out["hint"] = (
                            "回答达到单次长度上限被截断，可以追问「接着说」让我继续。")
                    yield "data: " + json.dumps(payload_out, ensure_ascii=False) + "\n\n"
                yield "data: [DONE]\n\n"
        except Exception:  # noqa: BLE001
            # 不把异常原文回给前端（可能含路径、上游响应片段、库内部信息），
            # 只给一句可理解的提示；详细堆栈留在服务端日志里。
            app.logger.exception("chat stream failed")
            yield "data: " + json.dumps(
                {"error": "服务内部错误，请稍后重试。"}, ensure_ascii=False
            ) + "\n\n"

    return Response(
        generate(),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",  # 兼容 Nginx 等反向代理，避免缓冲
            "Connection": "keep-alive",
        },
    )


if __name__ == "__main__":
    # HOST 默认 127.0.0.1（仅本机/预览访问）；部署到服务器对外服务时设 HOST=0.0.0.0
    HOST = os.environ.get("HOST", "127.0.0.1")
    app.run(host=HOST, port=PORT, debug=False)
