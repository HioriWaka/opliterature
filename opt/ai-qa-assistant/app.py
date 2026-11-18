"""
AI 问答助手 - Flask 后端
================================
功能：
  1. 提供简洁美观的聊天界面（前端模板 templates/index.html）
  2. 调用 OpenAI 兼容的 Chat Completions API（支持流式输出）
  3. 预留 API 密钥 / 模型 / 地址 等配置途径（环境变量 或 .env 文件）
  4. 提供 /health 健康检查接口，返回 JSON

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
from flask import Flask, request, Response, render_template, jsonify
from opgirl_prompt import build_opgirl_system  # OP娘 提示词库（独立文件）
from context_store import ContextStore          # 按用户持久化的对话上下文
from booklinks import BookLinker, norm as norm_book   # 书名 → 主站子页链接

# python-dotenv 只用来读可选的 .env；缺了它不该让整个服务起不来
# （原来是一行 from dotenv import load_dotenv，环境里没装就 ImportError 直接崩）。
try:
    from dotenv import load_dotenv
except ImportError:
    def load_dotenv(*_a, **_kw):
        return False

load_dotenv()  # 从 .env 文件加载配置（如存在）

app = Flask(__name__)
# 请求体硬上限：nginx 侧是 50m（为覆盖主站封面上传而设），但问答接口只需要
# 一段文本。原来没有任何上限，一个 50MB 的 JSON 会先被完整读进内存才在
# 业务层被拒绝。这里按业务上限放宽 4 倍留出 JSON 包装开销。
app.config["MAX_CONTENT_LENGTH"] = int(os.environ.get("MAX_BODY_BYTES", str(1024 * 1024)))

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




@app.route("/")
def index():
    """聊天界面（带上当前访客身份与权限状态，供前端决定输入区与设置入口）"""
    me = current_identity()
    allowed, why = access_allowed(me)
    a = load_access()
    return render_template(
        "index.html",
        app_base=APP_BASE,
        me=me,
        can_manage=(me.get("role") == "initial"),
        allowed=allowed,
        deny_reason=why,
        access_mode=a["mode"],
        access_info=a,
    )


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


@app.route("/api/context", methods=["GET"])
def context_get():
    """本人与 OP娘 的对话上下文（刷新 / 换设备后可接着聊）。

    返回 messages 里 assistant 条目额外带 html（书名已变成主站链接）与 recs。
    """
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
    payload = {"ok": True, "username": username, "messages": out}
    payload.update(CTX.info(username))
    return jsonify(payload)


@app.route("/api/context/clear", methods=["POST"])
def context_clear():
    """清空本人上下文（仅能清自己的）。"""
    if not _same_origin():
        return jsonify({"ok": False, "error": "跨站请求被拒绝"}), 403
    me = current_identity()
    username = me.get("username")
    if not username:
        return jsonify({"ok": False, "error": "请先在主站登录"}), 403
    n = CTX.clear(username)
    payload = {"ok": True, "cleared": n}
    payload.update(CTX.info(username))
    return jsonify(payload)


@app.route("/health")
def health():
    """健康检查接口：只回答「活着吗」，不泄漏上游配置。

    旧版会返回 model / base_url / 活跃用户数 / contexts.json 字节数，
    这些对运维排障没有必要性，却把上游服务商、内网规模暴露给任何扫描器。
    """
    return Response(
        json.dumps({"status": "ok", "service": "ai-qa-assistant"}, ensure_ascii=False),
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

    # 安全：密钥 / 上游地址 / 模型一律以服务端配置为准，绝不接受请求体覆盖。
    # 旧版这里读 data["api_key"] / data["base_url"]，等于允许任意调用方把服务端
    # 密钥当作 Bearer 头发往自己指定的域名（密钥外泄），同时也是一次 SSRF。
    # 前端从来没有过这个「设置面板」，所以删掉不影响任何真实功能。
    api_key = OPENAI_API_KEY
    base_url = OPENAI_BASE_URL
    model = OPENAI_MODEL

    if not user_message:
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
    _ctx_now = CTX.info(username)
    _lim = _ctx_now["limits"]
    if (_ctx_now["count"] >= _lim["maxMessages"]
            or _ctx_now["chars"] >= _lim["maxChars"]):
        _msg = ("与 OP娘 的对话上下文已满（%d/%d 条 · %d/%d 字），请先点右上角扫帚或输入框上方"
                "「清空上下文」后继续提问。"
                % (_ctx_now["count"], _lim["maxMessages"],
                   _ctx_now["chars"], _lim["maxChars"]))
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

    # 组装消息：只有 OP娘 一种人格（书店少女 + 藏书检索），不再区分普通模式
    system_prompt = build_opgirl_system_local(user_message)
    messages = ([{"role": "system", "content": system_prompt}]
                + history
                + [{"role": "user", "content": user_message}])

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
                        break
                    if r.status_code < 500:
                        last_err = "http"
                        break
                    last_err = "http"
                if attempt == 0:
                    time.sleep(0.8)

            if r is None or r.status_code != 200:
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
                CTX.append(username, "user", user_message)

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
