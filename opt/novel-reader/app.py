#!/usr/bin/env python3
# novel-reader 后端：静态站点 + 数据即真理（目录与正文分离）
# 单端口（8082）同时提供静态页面与 /api/* 接口，同源无需 CORS。
# 架构：
#   assets/novel-data.js  -> window.NOVEL_DATA（轻量目录：含作品/章节元信息 + paraCount/charCount，不含正文）
#   assets/content/<workId>.json -> 该本正文（按章节顺序的 paras 数组）
#   阅读端首屏只下目录（~25KB），点开某本才按需拉其正文 -> 根治首屏慢。
#   编辑端只保存“当前作品”（POST /api/work/<id>），增量更新、天然不互相覆盖。
import json
import os
import re
import shutil
import base64
import threading
import hashlib
import datetime
import time
import sys
import html as _html
from html.parser import HTMLParser
from urllib.parse import quote
import urllib.error
import urllib.request

from flask import Flask, send_from_directory, send_file, request, jsonify, abort, session, redirect
from flask_compress import Compress
from werkzeug.security import generate_password_hash, check_password_hash
import secrets

BASE = os.path.dirname(os.path.abspath(__file__))
# stylematch 与本文件同目录。`python3 app.py` 时脚本目录天然在 sys.path 里，
# 但换成 gunicorn/wsgi 入口就未必——显式插一次，别赌启动方式。
if BASE not in sys.path:
    sys.path.insert(0, BASE)
import stylematch  # noqa: E402  （文风鉴定检索引擎，见 stylematch.py 顶部说明）
import searchindex  # noqa: E402  （首页搜索框的全文索引，见 searchindex.py 顶部说明）
import adminpanel  # noqa: E402  （初始管理员后台面板，见 adminpanel.py 顶部说明）
DATA_JS = os.path.join(BASE, "assets", "novel-data.js")   # 轻量目录（无正文）
CONTENT_DIR = os.path.join(BASE, "assets", "content")        # 每本正文
CONTENT_BACKUP_DIR = "/var/lib/novel-reader/content-backups"  # 正文覆盖前自动留档
COVERS_DIR = os.path.join(BASE, "assets", "covers")       # 封面图（从目录内嵌抽离到此，避免目录被大图撑爆）
ANN_DIR = os.path.join(BASE, "assets", "ann")            # 公告内嵌图（data URI 解码到此，按内容 hash 复用）
COMMENT_FILE = "/var/lib/novel-reader/comments.json"     # 评论（web 根外，独立于 novel-data.js）
MAX_COMMENT_LEN = 500                                    # 单条评论字数上限
MAX_COMMENTS_PER_WORK = 500                              # 单部作品评论条数上限
LOCK = threading.Lock()

# ---------- 登录 / 注册 限流 ----------
# 单进程滑动窗口：按「账号名 + 客户端 IP」计数。没有限流时，
# 登录接口是可无限试错的密码爆破入口，而 scrypt 校验本身很贵，
# 攻击者不用猜对密码就能把 CPU 打满。这里只保护认证类接口。
_AUTH_LOCK = threading.Lock()
_AUTH_HITS = {}            # key -> [时间戳]
_AUTH_WINDOW = 300.0       # 5 分钟
_AUTH_MAX = 10             # 5 分钟内最多 10 次失败尝试


def _auth_rate_limited(key):
    """返回 0 表示放行；>0 表示还需等待的秒数。"""
    now = time.time()
    with _AUTH_LOCK:
        if len(_AUTH_HITS) > 2000:      # 防止被随机账号名撑爆内存
            for k in [k for k, v in _AUTH_HITS.items() if not v or now - v[-1] > _AUTH_WINDOW]:
                _AUTH_HITS.pop(k, None)
        hits = [t for t in _AUTH_HITS.get(key, []) if now - t < _AUTH_WINDOW]
        if len(hits) >= _AUTH_MAX:
            _AUTH_HITS[key] = hits
            return int(_AUTH_WINDOW - (now - hits[0])) + 1
        hits.append(now)
        _AUTH_HITS[key] = hits
        return 0


def _client_ip():
    # nginx 已配置 X-Forwarded-For，取第一段
    xff = (request.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
    return xff or (request.remote_addr or "")

# 允许对外访问的静态文件白名单（防止泄露 app.py / 日志等）
# 注：只列真正需要给浏览器的入口页。assets/ 下的资源另按「显式清单 + 子目录白名单」放行，
# 运维脚本（_zipdir.js、DEPLOY-README.md 之类）不属于对外内容，不再列出。
ALLOWED = {
    "index.html",
    "edit.html",
    "stylecheck.html",
}
# assets/ 根目录下允许直出的前端资源（逐个列出，不放行整个前缀）
ASSET_FILES = {
    "api.js", "app.js", "edit.js", "sitenav.js",
    "style.css", "edit.css", "sitenav.css",
    "novel-data.js",
    # 文风鉴定子站：它自己是一个页面（stylecheck.html），但样式与脚本按 assets/ 的规矩放
    "stylecheck.js", "stylecheck.css",
    # 四站公用的配色基线与主题脚本（主站 / 文风鉴定 / 写作接龙 / AI 问答 都引用）
    "palette.css", "theme.js",
    # 站点图标：四站的 <head> 都指向这一份（子站从主站根路径取）
    "favicon.svg",
    # 文风鉴定「OP娘想对你说」的对话头像：从 AI 问答站的立绘裁出脸部，152x152
    "opgirl-avatar.jpg",
}
# assets/ 下允许直出的子目录及其扩展名：封面图、公告图、作品正文
ASSET_DIRS = {
    "covers": (".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"),
    "ann": (".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"),
    "content": (".json",),
}


def _static_allowed(p):
    """判断静态路径 p 是否允许对外。p 是相对 BASE 的 posix 路径。

    以前这里写的是 `p.startswith("assets/")`，等于把整个 assets/ 目录连同
    任何被误放进去的东西（备份、草稿、导出的 json）全部公开。改成显式清单后，
    新增前端资源需要在这里登记一行——多一点维护成本，换掉「误放即公开」。
    """
    if p in ALLOWED:
        return True
    if not p.startswith("assets/"):
        return False
    rest = p[len("assets/"):]
    if not rest or rest.startswith("/"):
        return False
    parts = rest.split("/")
    if len(parts) == 1:
        return parts[0] in ASSET_FILES
    if len(parts) == 2:
        sub, fn = parts
        exts = ASSET_DIRS.get(sub)
        if not exts:
            return False
        if fn.startswith(".") or "/" in fn:
            return False
        return os.path.splitext(fn)[1].lower() in exts
    return False


_WIN_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
}


def _safe_id(wid):
    """作品 id 会直接拼成 assets/content/<id>.json 的文件名，必须严格校验。

    旧实现只挡了 "/" 与 ".."：Windows 上的反斜杠、NUL 字节、控制字符、
    以及 CON/NUL 这类设备名都能穿过去，进而影响 CONTENT_DIR 下的路径。

    注意不能收成纯 ASCII 白名单 —— 线上已有 `imp-夏之妖-改` 这类
    含中文的作品 id（见 assets/novel-data.js），收紧会直接读不到正文。
    所以这里改为「黑名单字符 + 结构约束」：
      * 禁止任何路径分隔符、控制字符、Windows 保留字符 < > : " | ? *
      * 禁止以 . 开头（避免 . / .. / 隐藏文件）
      * 禁止 Windows 设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）
      * 长度上限 96，防止超出常见文件系统限制
    """
    if not isinstance(wid, str):
        return False
    wid = wid.strip()
    if not wid or len(wid) > 96:
        return False
    if wid.startswith("."):
        return False
    if re.search(r'[\\/:*?"<>|\x00-\x1f\x7f]', wid):
        return False
    if wid.upper().split(".")[0] in _WIN_RESERVED:
        return False
    return True


def read_novel_data():
    """从 assets/novel-data.js 解析 window.NOVEL_DATA = {...} 为 dict（目录，无正文）。"""
    try:
        with open(DATA_JS, "r", encoding="utf-8") as f:
            txt = f.read()
        marker = "window.NOVEL_DATA = "
        i = txt.index(marker) + len(marker)
        body = txt[i:].rstrip()
        if body.endswith(";"):
            body = body[:-1]
        d = json.loads(body)
        if isinstance(d, dict):
            d.setdefault("siteName", "OP文学社阅读器")
            d.setdefault("works", [])
            d.setdefault("announcement", {})   # 站点公告（管理员可编辑，所有访客可读）
            # 注：initialAdmins / certifiedAdmins / adminLogins / deviceNotes 四个字段
            # 属于「按终端 deviceId 授权」的旧模型，早已被账号体系取代，代码里没有任何
            # 读写逻辑。历史数据里若还留着这四段，会在下次保存时自然消失，这里不再兜底。
            # 评分字段兜底：没有则视为未评分（0 分 / 0 人）
            for w in d["works"]:
                if isinstance(w, dict):
                    w.setdefault("ratingSum", 0)
                    w.setdefault("ratingCount", 0)
                    # 评分锁版本号：管理员「清空评分」时 +1，供各终端释放本地锁
                    w.setdefault("ratingEpoch", 0)
                    # 编辑版本号：独立于秒级 lastModified，防止同一秒内的两次保存绕过冲突检测
                    w.setdefault("revision", 0)
                    # 最后修改时间：缺省兜底为极早值（避免排序跳动）；部署时已统一初始化为「现在」
                    w.setdefault("lastModified", "1970-01-01 00:00:00")
                    # raters：按终端(deviceId)记录其评分，是评分的唯一真源。
                    # 支持「每终端可评分并可修改」——修改即覆盖该终端旧分，不重复计数。
                    raters = w.get("raters")
                    if isinstance(raters, dict):
                        cleaned = {str(k): int(v) for k, v in raters.items()
                                   if isinstance(v, (int, float)) and 1 <= int(v) <= 10}
                        w["raters"] = cleaned
                        if cleaned:
                            # 以 raters 为准重算，确保 ratingSum/ratingCount 与之一致
                            w["ratingSum"] = sum(cleaned.values())
                            w["ratingCount"] = len(cleaned)
                    else:
                        w["raters"] = {}
            return d
    except Exception:
        pass
    return {"siteName": "OP文学社阅读器", "works": []}


def read_content(work_id):
    """读取某本正文：按章节顺序的 paras 数组。"""
    if not _safe_id(work_id):
        return None
    p = os.path.join(CONTENT_DIR, work_id + ".json")
    try:
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def load_comments():
    """评论：{workId: [{id, user, text, ts}]}；独立存盘，绝不写进 novel-data.js。"""
    try:
        with open(COMMENT_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def save_comments(d):
    """原子写评论文件（tmp + os.replace），权限 600。"""
    os.makedirs(os.path.dirname(COMMENT_FILE), exist_ok=True)
    tmp = COMMENT_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
    os.replace(tmp, COMMENT_FILE)
    try:
        os.chmod(COMMENT_FILE, 0o600)
    except Exception:
        pass


def _stat_sig(path):
    """把「文件名 + 字节数 + 纳秒 mtime」压成一段签名。

    轮询接口只需要知道「有没有变」，不需要知道内容是什么。用 stat 代替读文件，
    一次版本号从「读 1.5MB 正文 + 全量评论」降为「几十次 stat 系统调用」。
    """
    try:
        st = os.stat(path)
        return "%s:%d:%d" % (os.path.basename(path), st.st_size, st.st_mtime_ns)
    except OSError:
        return ""


def catalog_version():
    """目录版本号：只反映「作品目录 + 各本正文」的变化（不含评论）。

    评论变化非常频繁（每一条新评论都会改），若计入同一个版本号，任何一个访客
    发评论都会让所有在线终端判定「整站数据变了」并整份重拉目录，代价与收益完全
    不成比例。评论改为单独计数，见 comments_version()。
    """
    parts = [_stat_sig(DATA_JS)]
    try:
        for fn in sorted(os.listdir(CONTENT_DIR)):
            if fn.endswith(".json"):
                parts.append(_stat_sig(os.path.join(CONTENT_DIR, fn)))
    except OSError:
        pass
    return hashlib.md5("\n".join(parts).encode("utf-8")).hexdigest()


def comments_version():
    """评论版本号：只看评论文件的大小与 mtime，不读内容。"""
    return hashlib.md5(_stat_sig(COMMENT_FILE).encode("utf-8")).hexdigest()


def data_version():
    """兼容旧调用点的别名：等同目录版本号。"""
    return catalog_version()


def write_content(work_id, contents):
    """原子写某本正文 json。"""
    os.makedirs(CONTENT_DIR, exist_ok=True)
    p = os.path.join(CONTENT_DIR, work_id + ".json")
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(contents, f, ensure_ascii=False)
    os.replace(tmp, p)


def content_has_text(ct):
    """判断一份 content（按章 paras 数组）是否含任何正文文本。"""
    if not isinstance(ct, list):
        return False
    for ch in ct:
        if isinstance(ch, list):
            for p in ch:
                if str(p).strip():
                    return True
        elif isinstance(ch, dict):
            if str(ch.get("text") or ch.get("content") or ch.get("body") or "").strip():
                return True
        elif str(ch).strip():
            return True
    return False


def archive_content(work_id):
    """正文被覆盖前先留档（防意外清空，可据此恢复）。"""
    p = os.path.join(CONTENT_DIR, work_id + ".json")
    if not os.path.isfile(p):
        return
    try:
        os.makedirs(CONTENT_BACKUP_DIR, exist_ok=True)
        ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        shutil.copy2(p, os.path.join(CONTENT_BACKUP_DIR, "%s.%s.json" % (work_id, ts)))
    except Exception:
        pass


def repair_counts(toc_work, work_id):
    """若目录项的 paraCount/charCount 为 0（调用方未携带正文），
    用磁盘上的正文回填真实计数，避免「只保存目录」把字数统计清零。"""
    disk = read_content(work_id)
    if not isinstance(disk, list):
        return
    for i, ch in enumerate(toc_work.get("chapters") or []):
        pc = int(ch.get("paraCount", 0) or 0)
        cc = int(ch.get("charCount", 0) or 0)
        if pc == 0 and cc == 0 and i < len(disk):
            paras = disk[i] if isinstance(disk[i], list) else []
            ch["paraCount"] = len(paras)
            ch["charCount"] = sum(len(str(p)) for p in paras)


def write_novel_data(obj):
    """原子重写 assets/novel-data.js（轻量目录）。

    顶层字段守护：除作品目录外，announcement（站点公告）不随作品改动而丢失，
    若调用方未显式传入则自动沿用磁盘当前值，避免「保存作品后公告被清空」这类
    回归（#见对话：保存作品状态后公告被清空）。
    """
    # 顶层配置字段守护：若调用方未显式传入，则沿用磁盘当前值，
    # 避免「整份保存/还原」时把公告一并清空。
    _guarded = ("announcement",)
    if any(f not in obj for f in _guarded):
        try:
            cur = read_novel_data()
            obj = dict(obj)
            for f in _guarded:
                if f not in obj:
                    obj[f] = cur.get(f)
        except Exception:
            pass
    tmp = DATA_JS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("window.NOVEL_DATA = ")
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write(";\n")
    os.replace(tmp, DATA_JS)  # 原子替换，避免并发写损坏


def _write_cover_file(work_id, data_uri):
    """把封面 data URI 解码为静态文件 assets/covers/<id>.<ext>，返回可访问路径；失败返回 None。"""
    os.makedirs(COVERS_DIR, exist_ok=True)
    try:
        hdr, b64 = data_uri.split(",", 1)
        mime = hdr[len("data:"):].split(";")[0].lower()
        ext = {"image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg",
                "image/webp": "webp", "image/gif": "gif"}.get(mime, "bin")
        raw = base64.b64decode(b64)
    except Exception:
        return None
    if not raw:
        return None
    fn = work_id + "." + ext
    p = os.path.join(COVERS_DIR, fn)
    tmp = p + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, p)
    return "/assets/covers/" + fn


def _write_ann_image(data_uri):
    """把公告内嵌的 data:image/... URI 解码为静态文件 assets/ann/<hash>.<ext>。
    文件名取内容 sha1（相同图片复用，避免重复写入），返回可访问路径；失败返回 None。"""
    os.makedirs(ANN_DIR, exist_ok=True)
    try:
        hdr, b64 = data_uri.split(",", 1)
        mime = hdr[len("data:"):].split(";")[0].lower()
        ext = {"image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg",
                "image/webp": "webp", "image/gif": "gif"}.get(mime, "png")
        raw = base64.b64decode(b64)
    except Exception:
        return None
    if not raw:
        return None
    fn = hashlib.sha1(raw).hexdigest()[:16] + "." + ext
    p = os.path.join(ANN_DIR, fn)
    if not os.path.exists(p):   # 相同内容复用已有文件
        tmp = p + ".tmp"
        with open(tmp, "wb") as f:
            f.write(raw)
        os.replace(tmp, p)
    return "/assets/ann/" + fn


_ANN_IMG_RE = re.compile(r'<img\b[^>]*\bsrc="(data:image/[^"]+)"[^>]*>', re.I)
def normalize_ann_images(raw):
    """公告正文归一化：把内嵌 data:image/... 解码为 /assets/ann/<hash>.<ext> 静态文件，
    避免目录被大图撑爆，也不受正文长度上限截断。解码失败则丢弃该图。"""
    if not raw or "data:image/" not in raw:
        return raw
    def repl(m):
        path = _write_ann_image(m.group(1))
        return '<img src="%s">' % path if path else ""
    return _ANN_IMG_RE.sub(repl, raw)


def normalize_cover(cover, work_id):
    """封面归一化：内嵌 data URI -> 静态文件路径（防止目录被大图撑爆）。
    已是路径或非 image 类型则原样返回。"""
    if not isinstance(cover, dict):
        return cover
    img = cover.get("image")
    if isinstance(img, str) and img.startswith("data:"):
        path = _write_cover_file(work_id, img)
        if path:
            c = dict(cover)
            c["image"] = path
            return c
    return cover


def split_works(works):
    """把含 paras 的完整 works 拆成 (目录 works, {workId: contents})。"""
    toc_works = []
    contents = {}
    for w in works:
        wc = dict(w)
        if w.get("id"):
            wc["cover"] = normalize_cover(w.get("cover"), w["id"])
        chs = []
        ct = []
        for c in w.get("chapters", []):
            cc = dict(c)
            paras = cc.pop("paras", []) if isinstance(cc.get("paras"), list) else []
            cc["paraCount"] = len(paras)
            cc["charCount"] = sum(len(str(p)) for p in paras)
            chs.append(cc)
            ct.append(paras)
        wc["chapters"] = chs
        toc_works.append(wc)
        if w.get("id"):
            contents[w["id"]] = ct
    return toc_works, contents


app = Flask(__name__, static_folder=None)

# ---------- 账号体系（注册/登录，角色：regular / certified / initial） ----------
# 账号与密码哈希存于 Web 根目录之外，绝不被静态服务暴露。
ACCOUNTS_FILE = "/var/lib/novel-reader/accounts.json"
SECRET_FILE = os.path.join(BASE, ".secret_key")

def _load_secret():
    """会话密钥：优先取环境变量 NOVEL_SECRET，其次读/生成 .secret_key。

    旧实现只读 .secret_key，而这个文件曾被提交进 git 仓库（内容已公开），
    任何拿到仓库的人都能用它离线伪造会话 Cookie。现在优先用环境变量，
    便于运维一键轮换；文件仅作兼容回退。文件写入同样改成 tmp + replace，
    避免并发首启时两个进程各写半截。
    """
    env = (os.environ.get("NOVEL_SECRET") or "").strip()
    if env:
        return env
    if not os.path.exists(SECRET_FILE):
        # 走到这里说明既没有环境变量、也没有回退文件。自动生成能保证站点起得来，
        # 但所有人当场掉线，而且下次重启若文件又不在会再换一把——所以留一条告警，
        # 让运维在 journalctl 里能看见「密钥是临时生成的」。
        try:
            app.logger.warning(
                "NOVEL_SECRET 未设置且 %s 不存在，本次会话密钥为临时生成；"
                "重启后会失效，请在 /etc/op-secrets/novel-reader.env 里固定它。",
                SECRET_FILE)
        except Exception:
            pass
        tmp = SECRET_FILE + ".tmp"
        with open(tmp, "w") as f:
            f.write(secrets.token_hex(32))
        try:
            os.chmod(tmp, 0o600)
        except Exception:
            pass
        os.replace(tmp, SECRET_FILE)
    with open(SECRET_FILE) as f:
        return f.read().strip()

app.secret_key = _load_secret()
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.config["SESSION_COOKIE_SECURE"] = True   # 站点已启用 HTTPS(www.opliterature.com)，Cookie 仅经 HTTPS 传输
# 请求体上限：nginx 那层给了 50m（为了封面大图），Flask 这边原来完全没有上限。
# 8086 现在只听 127.0.0.1，但保险起见仍然显式声明——否则一个写错的脚本直连本机
# 端口就能让进程把几 GB 请求体读进内存。
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024 * 1024

AGREEMENT_FILE = "/var/lib/novel-reader/agreement.json"   # 创作者协议（版本号化，改版可强制重签）
CHANGELOG_FILE = "/var/lib/novel-reader/changelog.json"   # 作品修改记录（web 根外，供后台查阅）
MAX_CHANGELOG = 3000                                      # 修改记录最多保留条数（超出丢最早的）


def load_agreement():
    """读取当前生效的创作者协议（版本 + 条款）。存于 web 根外，便于后续修订。"""
    try:
        with open(AGREEMENT_FILE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"version": "2026-09-27", "title": "创作者内容责任协议", "sections": []}


def agreement_version():
    return str((load_agreement().get("version") or "2026-09-27")).strip()


def agreement_accepted(acct):
    """该账号是否已签署「当前版本」的创作者协议（版本不一致 = 未签署）。"""
    a = (acct or {}).get("agreement")
    if not isinstance(a, dict):
        return False
    return str(a.get("version") or "").strip() == agreement_version()


def load_accounts():
    try:
        with open(ACCOUNTS_FILE, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}

def save_accounts(acc):
    """原子写账号表（tmp + os.replace + fsync），权限 600。

    旧实现直接 open(ACCOUNTS_FILE, "w") 覆盖写：一次崩溃、磁盘满或
    进程被杀，就能把生产账号表截成半截 JSON，之后 load_accounts()
    抛异常 → 全站登录不可用。改成先写同目录临时文件再原子替换，
    最坏情况只是这次写入丢失，旧文件完好。
    """
    os.makedirs(os.path.dirname(ACCOUNTS_FILE), exist_ok=True)
    tmp = ACCOUNTS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(acc, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, ACCOUNTS_FILE)
    try:
        os.chmod(ACCOUNTS_FILE, 0o600)
    except Exception:
        pass

def current_user():
    return session.get("user")

def current_role():
    u = current_user()
    if not u:
        return None
    return (load_accounts().get(u) or {}).get("role")

def current_author():
    u = current_user()
    if not u:
        return None
    return (load_accounts().get(u) or {}).get("author")

def author_identities():
    """已关联作者身份的账号笔名集合（用于判定某作品是否被某作者「认领」）。"""
    return [a.get("author") for a in load_accounts().values() if a.get("author")]


# ---------- 站点 UID（YYMMDD + 当日第 N 位，共 9 位） ----------
# 形如 261123001 = 26 年 11 月 23 日第 1 位注册者。设计取舍：
#  * 只在注册时生成并存进账号表，之后永不重算——重算会让「先注册后补 created_at」
#    的旧账号在同一天里序号漂移，UID 就成了会变的号；
#  * 序号按「同一天已有账号数 + 1」算，而不是取最大序号 + 1：删号留下的空洞会被
#    复用，但那属于极少数情况，换来的是不依赖遍历全部历史；
#  * 同日超过 999 人时序号仍按 3 位截断会撞号，所以在撞号时顺延到下一个空号，
#    保证唯一性优先于「严格连续」。
def uid_date_prefix(created_at=None):
    """取 UID 前 6 位的 YYMMDD。created_at 是 "YYYY-MM-DD HH:MM:SS"。"""
    s = str(created_at or "").strip()
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        return m.group(1)[2:] + m.group(2) + m.group(3)
    return datetime.datetime.now().strftime("%y%m%d")


def make_uid(acc, created_at=None):
    """为一条新账号生成不冲突的 UID（不修改 acc，只读）。"""
    prefix = uid_date_prefix(created_at)
    taken = set()
    for a in (acc or {}).values():
        if isinstance(a, dict) and a.get("uid"):
            taken.add(str(a["uid"]))
    seq = 0
    for a in (acc or {}).values():
        if isinstance(a, dict) and str(a.get("uid") or "").startswith(prefix):
            seq += 1
    # 从「同日已有数 + 1」起找第一个没被占用的号；跨过 999 时继续往上加位数
    n = max(1, seq + 1)
    while ("%s%03d" % (prefix, n)) in taken:
        n += 1
    return ("%s%03d" % (prefix, n))


def backfill_uids(acc):
    """给历史账号补 UID（按注册时间排序，同日按用户名），返回是否有改动。

    只在加载到没有 uid 的账号时调用一次；补完立刻落盘，所以正常请求路径上
    只会在升级后的头几次访问里各跑一遍。
    """
    rows = [(str(a.get("created_at") or ""), un, a) for un, a in (acc or {}).items()
            if isinstance(a, dict) and not a.get("uid")]
    if not rows:
        return False
    rows.sort(key=lambda r: (r[0], r[1]))
    for created, _un, a in rows:
        a["uid"] = make_uid(acc, created)
    return True


def uid_of(username):
    """某账号的 UID（缺失返回空串，不触发补号，避免读接口写盘）。"""
    a = (load_accounts() or {}).get(username)
    return str((a or {}).get("uid") or "") if isinstance(a, dict) else ""


def ensure_uids():
    """把还没 UID 的账号补齐（幂等，无缺失时只做一次字典扫描）。

    为什么不塞进 load_accounts()：那是纯读函数，几十个接口都在调；一旦它
    顺带写盘，两个线程「A 读到没有 uid 的旧表 → B 注册新账号并保存 → A 回写
    自己那份补号结果」就会把 B 的新账号抹掉。所以补号只放在会持 LOCK 的
    少数入口和启动时。
    """
    with LOCK:
        acc = load_accounts()
        if not backfill_uids(acc):
            return 0
        save_accounts(acc)
        return len(acc)


# ---------- 个人主页（用户主页 / 作者主页） ----------
# 作者主页的「作品罗列」优先展示最多 3 部作品，由作者本人挑选并排序；
# 其余作品在前端以书页层叠、虚掩遮挡的方式收在下方，可展开查看。
PROFILE_FEATURED_MAX = 3


def profile_conf(acct):
    """账号的个人主页配置（缺省返回空 dict；绝不修改入参）。"""
    p = (acct or {}).get("profile")
    return p if isinstance(p, dict) else {}


def featured_works(acct):
    """该账号已保存的「作品罗列」顺序（作品 id 列表，最多 3 个）。"""
    ids = profile_conf(acct).get("featured")
    if not isinstance(ids, list):
        return []
    out = []
    for x in ids:
        if isinstance(x, str) and x and x not in out:
            out.append(x)
    return out[:PROFILE_FEATURED_MAX]


def works_of_account(username, acct):
    """该账号可展示的作品：已认证笔名下的作品 + 本人创建的作品（按 id 去重）。
    与前端 pfWorkList() 的规则保持一致。调用方若需与写入互斥，请自行持有 LOCK。"""
    pen = (acct or {}).get("author")
    works = read_novel_data().get("works") or []
    out, seen = [], set()
    for w in works:
        if not isinstance(w, dict):
            continue
        wid = w.get("id")
        if not wid or wid in seen:
            continue
        if (pen and w.get("author") == pen) or (username and w.get("creator") == username):
            seen.add(wid)
            out.append(w)
    return out


def account_by_pen(pen):
    """按笔名反查账号（同笔名多账号时优先 initial，其余取首个）。"""
    pen = (pen or "").strip()
    if not pen:
        return None
    first = None
    for a in load_accounts().values():
        if isinstance(a, dict) and a.get("author") == pen:
            if a.get("role") == "initial":
                return a
            if first is None:
                first = a
    return first

# ---------- 作品修改记录（后台「修改记录」数据源） ----------
FIELD_LABELS = [
    ("title", "标题"), ("author", "作者笔名"), ("status", "状态"),
    ("meta", "标签"), ("slogan", "副标题"), ("cover", "封面"), ("desc", "简介"),
]
STATUS_LABEL = {"ongoing": "连载中", "finished": "已完结", "paused": "暂停", "hiatus": "暂停"}


def load_changelog():
    """读取修改记录；文件缺失/损坏时返回空结构，绝不影响主流程。"""
    try:
        with open(CHANGELOG_FILE, encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict) and isinstance(d.get("entries"), list):
            return d
    except Exception:
        pass
    return {"entries": [], "seq": 0}


def save_changelog(cl):
    os.makedirs(os.path.dirname(CHANGELOG_FILE), exist_ok=True)
    tmp = CHANGELOG_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cl, f, ensure_ascii=False, indent=1)
    os.replace(tmp, CHANGELOG_FILE)
    try:
        os.chmod(CHANGELOG_FILE, 0o600)
    except Exception:
        pass


def append_change(work_id, title, action, detail="", fields=None, user=None):
    """追加一条修改记录。任何异常都吞掉——记录失败不应阻断业务写入。"""
    try:
        # 同一件事同时进审计流水：后台「操作记录」看到的是这一条，不另起一份避免重复计数
        adminpanel.audit(action, ("《%s》 %s" % (title or "", detail or "")).strip(),
                         target=work_id or "", user=user)
        cl = load_changelog()
        cl["seq"] = int(cl.get("seq", 0)) + 1
        cl["entries"].append({
            "id": cl["seq"],
            "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "user": user or current_user() or "匿名",
            "work_id": work_id or "",
            "title": title or "",
            "action": action,
            "detail": detail or "",
            "fields": list(fields or []),
        })
        if len(cl["entries"]) > MAX_CHANGELOG:
            cl["entries"] = cl["entries"][-MAX_CHANGELOG:]
        save_changelog(cl)
    except Exception as e:
        try:
            app.logger.warning("changelog append failed: %s", e)
        except Exception:
            pass


def diff_fields(old, new):
    """比对作品前后快照，产出人类可读的变更列表（后台展示用）。"""
    if not isinstance(old, dict):
        return ["新建作品"]
    out = []
    for key, label in FIELD_LABELS:
        ov, nv = old.get(key), new.get(key)
        if ov == nv:
            continue
        if key == "status":
            out.append("状态：%s→%s" % (STATUS_LABEL.get(ov, ov or "空"),
                                       STATUS_LABEL.get(nv, nv or "空")))
        elif key in ("cover", "desc"):
            out.append(label)          # 结构/长文本：只报字段名，避免记录过胖
        else:
            sv = str(ov)[:24] if ov not in (None, "") else "空"
            nv2 = str(nv)[:24] if nv not in (None, "") else "空"
            out.append("%s：%s→%s" % (label, sv, nv2))
    oc = len(old.get("chapters") or [])
    nc = len(new.get("chapters") or [])
    if oc != nc:
        out.append("章节数：%d→%d" % (oc, nc))
    return out


def can_edit_work(w):
    """每部作品独立的编辑权限（与前端 canEditWork 严格对齐）：
       - initial 初始管理员：全部作品
       - certified 且被授予 allWorks（全部作品编辑权）：全部作品
       - 该作品 creator（最初创建者）对应的账号：仅本部作品
       - 该作品作者笔名 == 本人已认证笔名：仅本部作品
       - 新建作品（w is None）：认证作者允许，服务端记 creator=本人
       - 未关联作者身份的认证管理员 / regular / 匿名：一律不可编辑
    """
    role = current_role()
    if role == "initial":
        # 初始管理员同样须签署当期创作者协议（可在账号弹窗中一键确认）
        return agreement_accepted(load_accounts().get(current_user()) or {})
    if role == "certified":
        acct = load_accounts().get(current_user()) or {}
        if not agreement_accepted(acct):
            return False            # 未签署当期创作者协议：无编辑权
        # 初始管理员显式授予的「全部作品编辑权」优先于作者归属判定。
        # 这个字段此前只被读取与回收、从未参与判定，等于后台那个开关是假的。
        if acct.get("allWorks") is True:
            return True
        my_author = acct.get("author")
        if not my_author:
            return False            # 未关联作者身份的认证管理员无编辑权
        if w is None:
            return True             # 新建作品：允许（creator 记为本人）
        # 双通道归属：本部作品的创建者本人，或本部作品作者笔名 == 本人已认证笔名
        return w.get("creator") == current_user() or (w.get("author") or None) == my_author
    return False
Compress(app)  # 开启 gzip/brotli：目录 25KB、正文按需，加载时间大幅缩短


@app.after_request
def _cache_policy(resp):
    # 分四档。判断顺序有意义：先排掉最危险的，再放长缓存。
    #
    #   /api/ 与 /stylecheck/api/ -> no-store
    #     OP娘短评一次性生成，缓存住就等于「保留缓存」。
    #
    #   /assets/content/ 与 /assets/covers/ -> no-cache
    #     这两类是「同一个 work id 原地改名不变」的：改稿覆盖同名 json、
    #     换封面 os.replace 覆盖同名 <work_id>.<ext>。给它们 immutable 会让
    #     读者盯着旧正文/旧封面看一个月，代价比省几次 304 大得多。
    #
    #   /assets/ 其余 -> 30 天 immutable
    #     剩下的是「文件名不变则内容不变」的：app.js / style.css / palette.css /
    #     theme.js 都带 ?v= 版本戳，ann/ 下公告图用内容 sha1 命名（天然内容寻址）。
    #     原来统一 no-cache，每个访客每次刷新都要回源验证（实测 304 占全部请求 21%），
    #     这些恰恰最该被浏览器长期留住。改文件时提升 ?v= 即可失效。
    #
    #   HTML 与其他 -> no-cache + ETag，没变秒开 / 304、被改立即拉新。
    path = request.path
    if path.startswith("/api/") or path.startswith("/stylecheck/api/"):
        resp.headers["Cache-Control"] = "no-store"
    elif path.startswith("/archive/assets/fonts/"):
        # 档案子站自带 7 个 ttf（约 1.2MB），文件名不变内容就不变，值得长缓存；
        # 其余 /archive/ 资源（app.js / editor.js / styles.css）改一次就要生效，走 no-cache。
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif path.startswith("/archive/assets/covers/"):
        resp.headers["Cache-Control"] = "public, max-age=86400"
    elif path.startswith("/archive/"):
        resp.headers["Cache-Control"] = "no-cache"
    elif path.startswith("/assets/content/") or path.startswith("/assets/covers/"):
        resp.headers["Cache-Control"] = "no-cache"
    elif path.startswith("/assets/"):
        resp.headers["Cache-Control"] = "public, max-age=2592000, immutable"
    else:
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/api/data", methods=["GET"])
def api_data_get():
    # 返回轻量目录（无正文）；正文走 /api/content/<wid> 按需获取
    with LOCK:
        d = read_novel_data()
        d["authorIdentities"] = author_identities()   # 关联作者笔名集合（供前端判定作品归属）
        # 评论随目录下发（独立存盘，不进 novel-data.js）。评论变化另有 commentsVersion，
        # 前端在「只有评论变了」时改走 /api/comments 增量取，不必整份重拉目录。
        cs = load_comments()
        for w in d.get("works", []):
            w["comments"] = cs.get(w.get("id")) or []
        d["commentsVersion"] = comments_version()
        return jsonify(d)


@app.route("/api/comments", methods=["GET"])
def api_comments_get():
    """只返回评论表 + 评论版本号：轮询发现「仅评论变化」时用它增量刷新。"""
    with LOCK:
        return jsonify({"comments": load_comments(), "version": comments_version()})


@app.route("/api/register", methods=["POST"])
def api_register():
    # 开放注册：新账号默认角色 regular（普通用户，仅浏览/评分）。
    try:
        body = request.get_json(force=True, silent=True) or {}
    except Exception:
        body = {}
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    if not re.match(r"^[A-Za-z0-9_\u4e00-\u9fa5]{3,32}$", username):
        return jsonify({"ok": False, "error": "用户名需为3-32位（字母/数字/下划线/中文）"}), 400
    if not isinstance(password, str) or len(password) < 6:
        return jsonify({"ok": False, "error": "密码至少6位"}), 400
    wait = _auth_rate_limited("reg:" + _client_ip())
    if wait:
        return jsonify({"ok": False, "error": "操作过于频繁，请 %d 秒后再试" % wait}), 429
    with LOCK:
        acc = load_accounts()
        if username in acc:
            return jsonify({"ok": False, "error": "用户名已存在"}), 409
        now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        new_uid = make_uid(acc, now)
        acc[username] = {
            "pw": generate_password_hash(password),
            "role": "regular",
            "created_at": now,
            "uid": new_uid,
        }
        save_accounts(acc)
    adminpanel.audit("register", "注册账号（UID %s）" % new_uid, target=username, user=username)
    return jsonify({"ok": True, "uid": new_uid})


@app.route("/api/login", methods=["POST"])
def api_login():
    try:
        body = request.get_json(force=True, silent=True) or {}
    except Exception:
        body = {}
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    key = "login:" + username + "@" + _client_ip()
    wait = _auth_rate_limited(key)
    if wait:
        return jsonify({"ok": False, "error": "尝试过多，请 %d 秒后再试" % wait}), 429
    acc = load_accounts()
    u = acc.get(username)
    if not u or not check_password_hash(u.get("pw", ""), password):
        adminpanel.audit("login-failed", "登录失败（用户名或密码错误）",
                         target=username, user=username, ok=False)
        return jsonify({"ok": False, "error": "用户名或密码错误"}), 403
    with _AUTH_LOCK:            # 登录成功清空该 key 的失败计数
        _AUTH_HITS.pop(key, None)
    if not u.get("uid"):
        # 老账号表升级上来后，本人登录时就补号——不必等初始管理员去点开「账号管理」，
        # 否则普通用户在个人主页上会先看到一片「—」。
        try:
            ensure_uids()
        except Exception:
            app.logger.exception("ensure_uids failed on login")
    session["user"] = username
    session.permanent = True
    adminpanel.audit("login", "登录成功（角色 %s）" % u.get("role", "regular"),
                     target=username, user=username)
    return jsonify({"ok": True, "username": username, "role": u.get("role", "regular"),
                    "must_change_pw": bool(u.get("must_change_pw"))})


@app.route("/api/logout", methods=["POST"])
def api_logout():
    u = current_user()
    if u:
        adminpanel.audit("logout", "退出登录", target=u, user=u)
    session.pop("user", None)
    return jsonify({"ok": True})


@app.route("/api/me", methods=["GET"])
def api_me():
    u = current_user()
    ver = agreement_version()
    if not u:
        return jsonify({"username": None, "role": None, "uid": "", "author": None,
                        "author_request": None, "allWorks": False,
                        "agreement": None, "agreement_version": ver, "agreement_ok": True,
                        "created_at": None, "profile": {"featured": []},
                        "must_change_pw": False})
    a = load_accounts().get(u) or {}
    # author_request 已随「笔名自助设置」下线（见 api_author_name）：字段保留返回
    # 兼容旧前端，但恒为 None——历史待审数据不再有审批入口，直接当作不存在。
    return jsonify({"username": u, "role": a.get("role", "regular"),
                    "uid": str(a.get("uid") or ""),
                    "author": a.get("author"), "author_request": None,
                    "allWorks": bool(a.get("allWorks")),
                    "agreement": a.get("agreement"), "agreement_version": ver,
                    "agreement_ok": agreement_accepted(a),
                    "created_at": a.get("created_at") or "",
                    # 管理员批准过找回请求：该账号当前密码是管理员见过的临时密码，
                    # 前端据此在登录后立刻弹出「改成你自己的密码」。
                    "must_change_pw": bool(a.get("must_change_pw")),
                    "profile": {"featured": featured_works(a)}})


@app.route("/api/agreement", methods=["GET"])
def api_agreement():
    """当前生效的创作者协议（含条款）与本人签署状态；匿名可读，便于随时查阅。"""
    ag = load_agreement()
    u = current_user()
    acct = (load_accounts().get(u) or {}) if u else {}
    agm = acct.get("agreement") if isinstance(acct.get("agreement"), dict) else {}
    return jsonify({"ok": True,
                    "version": agreement_version(),
                    "title": ag.get("title", "创作者内容责任协议"),
                    "subtitle": ag.get("subtitle", ""),
                    "preamble": ag.get("preamble", ""),
                    "sections": ag.get("sections", []),
                    "updated_at": ag.get("updated_at", ""),
                    "accepted": agreement_accepted(acct),
                    "accepted_at": agm.get("accepted_at")})


@app.route("/api/agreement/accept", methods=["POST"])
def api_agreement_accept():
    """签署当期创作者协议：记录账号、协议版本与时间（重复签署会覆盖为最新时间）。"""
    u = current_user()
    if not u:
        return jsonify({"ok": False, "error": "login required"}), 401
    acc = load_accounts()
    a = acc.get(u)
    if not isinstance(a, dict):
        return jsonify({"ok": False, "error": "no account"}), 404
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    a["agreement"] = {"version": agreement_version(), "accepted_at": now, "username": u}
    save_accounts(acc)
    adminpanel.audit("agreement", "签署创作者协议 %s" % agreement_version(), target=u, user=u)
    return jsonify({"ok": True, "version": agreement_version(), "accepted_at": now})


@app.route("/api/admin-accounts", methods=["GET"])
def api_admin_accounts():
    # 初始管理员专用：列出全部账号及其角色。
    # 支持 ?q= 检索：UID（整串或片段）与用户名（不区分大小写）。
    if current_role() != "initial":
        return jsonify({"ok": False, "error": "forbidden"}), 403
    ensure_uids()                    # 历史账号补齐 UID，否则列表里会是一片空白
    q = (request.args.get("q") or "").strip()
    ql = q.lower()
    acc = load_accounts()
    rows = [{"username": un, "role": a.get("role", "regular"),
             "uid": str(a.get("uid") or ""),
             "created_at": a.get("created_at", ""),
             "author": a.get("author"),
             # 笔名改为自助设置后不再有待审状态，字段保留是为兼容旧前端模板
             "author_request": None,
             "allWorks": bool(a.get("allWorks")),
             "agreement": a.get("agreement"),
             "agreement_ok": agreement_accepted(a)} for un, a in acc.items()]
    if ql:
        rows = [r for r in rows if ql in r["uid"].lower() or ql in r["username"].lower()
                or ql in str(r.get("author") or "").lower()]
    rows.sort(key=lambda r: (r["role"] != "initial", r["role"] != "certified", r["uid"] or "~", r["username"]))
    return jsonify({"ok": True, "query": q, "total": len(acc), "accounts": rows})


@app.route("/api/admin-account-role", methods=["POST"])
def api_admin_account_role():
    # 初始管理员专用：把某账号设为/取消认证管理员，或授予/收回「全部作品编辑权」。
    if current_role() != "initial":
        return jsonify({"ok": False, "error": "forbidden"}), 403
    try:
        body = request.get_json(force=True, silent=True) or {}
    except Exception:
        body = {}
    operator = current_user()
    target = (body.get("target") or "").strip()
    action = body.get("action", "")
    if not target or target == operator:
        return jsonify({"ok": False, "error": "bad target"}), 400
    if action not in ("grant", "revoke", "grant_all", "revoke_all"):
        return jsonify({"ok": False, "error": "bad action"}), 400
    with LOCK:
        acc = load_accounts()
        if target not in acc:
            return jsonify({"ok": False, "error": "no such account"}), 404
        if acc[target].get("role") == "initial":
            return jsonify({"ok": False, "error": "initial immutable"}), 400
        if action in ("grant_all", "revoke_all"):
            # 「全部作品编辑权」：仅对认证管理员有意义，只有它才谈得上跨作品编辑。
            if acc[target].get("role") != "certified":
                return jsonify({"ok": False, "error": "该账号不是认证管理员"}), 400
            if action == "grant_all":
                acc[target]["allWorks"] = True
            else:
                acc[target].pop("allWorks", None)
        else:
            acc[target]["role"] = "certified" if action == "grant" else "regular"
            if action == "revoke":
                # 一并收回「全部作品编辑权」，避免日后重新授权时该权限静默复现
                acc[target].pop("allWorks", None)
        save_accounts(acc)
    adminpanel.audit("account-role", "账号权限变更：%s" % action, target=target)
    return jsonify({"ok": True, "accounts": [
        {"username": un, "role": a.get("role", "regular"),
         "allWorks": bool(a.get("allWorks"))} for un, a in acc.items()]})





# ---------- 作者笔名：认证管理员自助设置，不再经初始管理员二次审批 ----------
# 三条约束都是被现有实现逼出来的，不是多余的客气：
#  * 笔名必须全局唯一。作品归属判定（can_edit_work）是拿作品的 author 字段和
#    账号的 author 做字符串比较，两个账号共用一个笔名就能互相编辑作品；
#  * 改名必须连带把该笔名下的作品一起改挂。只改账号字段的话，那些作品会立刻
#    变成「无人认领」——只有初始管理员还能动，而旧笔名一旦被别人取走，这些书
#    就连人带书划给了对方；
#  * 反方向也要堵：站内已有作品挂在这个笔名下、却没有任何账号认领时，拒绝别人
#    取这个名字，否则「随手填个笔名」就成了接管他人作品的通道。
PEN_MAX_LEN = 32


def normalize_pen(raw):
    """笔名归一化：去首尾空白、把内部连续空白压成一个空格；非法返回空串。

    中间的空格保留——「火星 运河」这类带空格的名字是合法笔名，不该被粘起来。
    """
    s = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not s or len(s) > PEN_MAX_LEN:
        return ""
    return s


def pen_owner(acc, pen, exclude=None):
    """返回占有该笔名的账号名；没人占用返回 None。大小写不敏感。

    不区分大小写是因为账号列表里「Saruma」和「saruma」看起来就是两个人，
    允许并存只会让人分不清哪本书归谁。
    """
    low = str(pen or "").strip().lower()
    if not low:
        return None
    for un, a in (acc or {}).items():
        if un == exclude or not isinstance(a, dict):
            continue
        if str(a.get("author") or "").strip().lower() == low:
            return un
    return None


@app.route("/api/author-name", methods=["POST"])
def api_author_name():
    """认证管理员设置 / 修改自己的笔名：立即生效。

    改名会把该笔名下已发布的作品一并改挂到新笔名（理由见上方注释）。
    返回 {ok, author, previous, renamed}，renamed 是跟着改名的作品数。
    """
    u = current_user()
    role = current_role()
    if not u or role not in ("initial", "certified"):
        return jsonify({"ok": False, "error": "只有认证管理员以上才能设置笔名"}), 403
    try:
        body = request.get_json(force=True, silent=True) or {}
    except Exception:
        body = {}
    pen = normalize_pen(body.get("penName"))
    if not pen:
        return jsonify({"ok": False, "error": "笔名需为1-32位"}), 400
    with LOCK:
        acc = load_accounts()
        a = acc.get(u)
        if not isinstance(a, dict):
            return jsonify({"ok": False, "error": "no account"}), 404
        other = pen_owner(acc, pen, exclude=u)
        if other:
            return jsonify({"ok": False,
                            "error": "笔名「%s」已被账号 %s 占用" % (pen, other)}), 409
        old_pen = str(a.get("author") or "").strip()
        # 只改大小写也算改名：作品里的 author 是原样字符串，不对齐会让归属判定失效
        changing = (old_pen != pen)
        # 接手一个「有书无人认领」的笔名等于顺手接管别人的作品，挡住。
        # 例外：那些作品全是本人创建的——这种情况本就是自己的笔名掉了绑定
        # （历史数据里 author 写在作品上、账号上还没填），拦下来只会让人卡死。
        if changing and old_pen.lower() != pen.lower():
            orphans = [w for w in read_novel_data().get("works", [])
                       if isinstance(w, dict)
                       and str(w.get("author") or "").strip().lower() == pen.lower()
                       and str(w.get("creator") or "") != u]
            if orphans:
                return jsonify({"ok": False,
                                "error": "笔名「%s」下有 %d 部作品没有归属账号，请联系初始管理员先处理"
                                         % (pen, len(orphans))}), 409
        a["author"] = pen
        a["author_updated_at"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        a.pop("author_request", None)      # 旧模型的待审字段，遇到就清掉
        acc[u] = a
        save_accounts(acc)
        renamed = 0
        if changing and old_pen:
            d = read_novel_data()
            hit = False
            for w in d.get("works", []):
                if not isinstance(w, dict):
                    continue
                if str(w.get("author") or "").strip() == old_pen:
                    w["author"] = pen
                    hit = True
                    renamed += 1
            if hit:
                write_novel_data(d)   # 整份传回：announcement 等顶层字段原样保留
    adminpanel.audit("pen-name", "笔名 %s → %s（连带改挂 %d 部作品）"
                     % (old_pen or "（空）", pen, renamed), target=u, user=u)
    return jsonify({"ok": True, "author": pen, "previous": old_pen, "renamed": renamed})


@app.route("/api/profile-featured", methods=["POST"])
def api_profile_featured():
    """作者本人：保存作者主页「作品罗列」优先展示的作品（最多 3 部，顺序即展示顺序）。"""
    u = current_user()
    if not u:
        return jsonify({"ok": False, "error": "login required"}), 401
    try:
        body = request.get_json(force=True, silent=True) or {}
    except Exception:
        body = {}
    ids = body.get("featured")
    if not isinstance(ids, list):
        return jsonify({"ok": False, "error": "bad featured"}), 400
    with LOCK:
        acc = load_accounts()
        a = acc.get(u)
        if not isinstance(a, dict):
            return jsonify({"ok": False, "error": "no account"}), 404
        mine = {w.get("id") for w in works_of_account(u, a)}
        out = []
        for x in ids:
            if isinstance(x, str) and x in mine and x not in out:
                out.append(x)
        out = out[:PROFILE_FEATURED_MAX]
        p = profile_conf(a)
        p["featured"] = out
        p["updated_at"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        a["profile"] = p
        acc[u] = a
        save_accounts(acc)
    adminpanel.audit("profile-featured", "更新主页作品罗列（%d 部）" % len(out), target=u, user=u)
    return jsonify({"ok": True, "featured": out})


@app.route("/api/author-profile/<path:pen>", methods=["GET"])
def api_author_profile(pen):
    """公开：按笔名读取作者主页配置（只含「作品罗列」顺序，不含任何账号隐私）。"""
    pen = (pen or "").strip()
    if not pen:
        return jsonify({"ok": False, "error": "bad pen"}), 400
    return jsonify({"ok": True, "pen": pen, "featured": featured_works(account_by_pen(pen))})


@app.route("/api/data-version", methods=["GET"])
def api_data_version():
    with LOCK:
        return jsonify({"version": catalog_version(), "commentsVersion": comments_version()})


@app.route("/api/content/<work_id>", methods=["GET"])
def api_content_get(work_id):
    with LOCK:
        ct = read_content(work_id)
    if ct is None:
        abort(404)
    return jsonify(ct)


@app.route("/api/data", methods=["POST"])
def api_data_post():
    # 整份替换（拆分写目录 + 全部 content）。仅初始管理员可用（无法逐本校验归属，故不下放）。
    if current_role() != "initial":
        return jsonify({"ok": False, "error": "forbidden"}), 403
    body = request.get_json(force=True, silent=True)
    if not isinstance(body, dict):
        return jsonify({"ok": False, "error": "bad body"}), 400
    obj = body.get("data") if isinstance(body.get("data"), dict) else body
    works = obj.get("works")
    if not isinstance(works, list):
        return jsonify({"ok": False, "error": "bad shape"}), 400
    toc_works, contents = split_works(works)
    with LOCK:
        # 整份替换（如还原备份）时，按 id 兜底保留现有评分记录 raters，避免评分被清零
        old_map = {x.get("id"): x for x in read_novel_data().get("works", []) if isinstance(x, dict)}
        for wc in toc_works:
            if "raters" not in wc:
                ow = old_map.get(wc.get("id"))
                if ow and isinstance(ow.get("raters"), dict):
                    wc["raters"] = ow["raters"]
            if "revision" not in wc:
                ow = old_map.get(wc.get("id"))
                if ow:
                    wc["revision"] = int(ow.get("revision", 0) or 0)
        # 创建者守护：整份替换时未携带 creator 的作品沿用磁盘值，防止创建者丢失
        for wc in toc_works:
            if not wc.get("creator"):
                ow = old_map.get(wc.get("id"))
                if ow and ow.get("creator"):
                    wc["creator"] = ow["creator"]
        # 整份替换时显式保留管理类字段（认证/登录登记/公告），
        # 即便调用方未携带，也以磁盘当前值为准，杜绝认证被清空。
        cur_data = read_novel_data()
        for wc in toc_works:
            if wc.get("id"):
                repair_counts(wc, wc["id"])
        write_novel_data({
            "siteName": obj.get("siteName", "OP文学社阅读器"),
            "works": toc_works,
            "current": obj.get("current"),
            "announcement": obj.get("announcement", cur_data.get("announcement", {})),
            "initialAdmins": obj.get("initialAdmins", cur_data.get("initialAdmins", [])),
            "certifiedAdmins": obj.get("certifiedAdmins", cur_data.get("certifiedAdmins", [])),
            "adminLogins": obj.get("adminLogins", cur_data.get("adminLogins", {})),
        })
        allow_empty = bool(body.get("allowEmptyContent"))
        for wid, ct in contents.items():
            # 安全保护：本次提交未携带正文（例如只提交目录/元数据）时，
            # 绝不覆盖磁盘上已有的正文，避免整站正文被清空。
            if (not allow_empty) and (not content_has_text(ct)) and content_has_text(read_content(wid)):
                continue
            archive_content(wid)
            write_content(wid, ct)
        adminpanel.audit("data-replace", "整份替换目录（%d 部作品）" % len(toc_works))
        return jsonify({"ok": True, "version": data_version()})


@app.route("/api/work/<work_id>", methods=["POST"])
def api_work_post(work_id):
    # 单作品增量更新：只动这一本，天然不覆盖其他作品
    if current_role() not in ("initial", "certified"):
        return jsonify({"ok": False, "error": "forbidden"}), 403
    if not _safe_id(work_id):
        return jsonify({"ok": False, "error": "bad id"}), 400
    body = request.get_json(force=True, silent=True)
    if not isinstance(body, dict):
        return jsonify({"ok": False, "error": "bad body"}), 400
    work = body.get("work") if isinstance(body.get("work"), dict) else body
    if not isinstance(work, dict) or work.get("id") != work_id:
        return jsonify({"ok": False, "error": "id mismatch"}), 400
    # paras 只要出现就必须是数组。把读取失败产生的 null / 字符串当成空正文，
    # 会让一次正常编辑把整本作品的其它章节覆盖掉。
    for chapter in (work.get("chapters") or []):
        if isinstance(chapter, dict) and "paras" in chapter and not isinstance(chapter.get("paras"), list):
            return jsonify({"ok": False, "error": "正文格式不完整，请重新读取后再保存"}), 400
    # 保留评分字段：编辑器保存时可能未带回 ratingSum/ratingCount，从现有目录条目兜底，避免评分被清零
    with LOCK:
        d = read_novel_data()
        old = next((x for x in d.get("works", []) if x.get("id") == work_id), None)
        if not can_edit_work(old):
            return jsonify({"ok": False, "error": "no permission to edit this work"}), 403
        # archive 会携带读取时的版本；主站旧前端不带，保持兼容。
        # 版本变了说明别人已经保存过：拒绝旧基线覆盖新稿，让调用方保留草稿并重新读取。
        if old is not None and "baseRevision" in body:
            try:
                base_revision = int(body.get("baseRevision") or 0)
            except (TypeError, ValueError):
                return jsonify({"ok": False, "error": "bad revision"}), 400
            if base_revision != int(old.get("revision", 0) or 0):
                return jsonify({"ok": False, "error": "这部作品已被其他终端修改，请先备份草稿并重新读取",
                                "currentRevision": int(old.get("revision", 0) or 0)}), 409
        elif old is not None and "baseLastModified" in body:
            base = str(body.get("baseLastModified") or "")
            current = str(old.get("lastModified") or "")
            if base != current:
                return jsonify({"ok": False, "error": "这部作品已被其他终端修改，请先备份草稿并重新读取",
                                "currentLastModified": current}), 409
        # split_works 会把 data URI 封面落盘；必须等权限与版本检查全部通过后再做，
        # 否则被拒绝的旧请求仍可能覆盖同名封面文件。
        toc_works, contents = split_works([work])
        # 作者身份归属规则：
        # - 新建作品：若当前账号已关联笔名，则以该笔名认领本作品；
        # - 已有作品：保留服务端既有 author（所有权锁不可被客户端覆盖，
        #   否则作者本人在编辑时会把笔名改成客户端自由文本，导致
        #   「仅作者+初始管理员可编辑」的归属保护在首次保存后失效）。
        if old is None:
            my_author = (load_accounts().get(current_user()) or {}).get("author")
            if my_author:
                toc_works[0]["author"] = my_author
        else:
            if old.get("author") is not None:
                toc_works[0]["author"] = old["author"]
        # 最初创建者：新建作品记录当前登录账号为 creator；已有作品永远保留
        # 服务端既有 creator，客户端提交的值一律不采信（防止篡改创建归属）。
        toc_works[0]["creator"] = current_user() if old is None else (old.get("creator") or "")
        if isinstance(old, dict):
            wc = toc_works[0]
            if "ratingSum" not in wc:
                wc["ratingSum"] = int(old.get("ratingSum", 0) or 0)
            if "ratingCount" not in wc:
                wc["ratingCount"] = int(old.get("ratingCount", 0) or 0)
            # 评分锁版本号：编辑器保存时通常不带回，从现有条目兜底，避免锁状态被重置
            if "ratingEpoch" not in wc:
                wc["ratingEpoch"] = int(old.get("ratingEpoch", 0) or 0)
            # 评分记录 raters：编辑器保存时通常不带回，从现有条目兜底，避免评分被清零
            if "raters" not in wc:
                wc["raters"] = old.get("raters", {}) or {}
        # 最后修改时间：每次保存作品视为一次修改，刷新为当前服务器时间
        toc_works[0]["lastModified"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        toc_works[0]["revision"] = (int(old.get("revision", 0) or 0) if isinstance(old, dict) else 0) + 1
        repair_counts(toc_works[0], work_id)
        works = d.get("works", [])
        idx = next((i for i, w in enumerate(works) if w.get("id") == work_id), None)
        if idx is None:
            works.append(toc_works[0])
        else:
            works[idx] = toc_works[0]
        write_novel_data({
            "siteName": d.get("siteName", "OP文学社阅读器"),
            "works": works,
            "current": d.get("current"),
        })
        allow_empty = bool(body.get("allowEmptyContent"))
        new_ct = contents[work_id]
        content_saved = True
        if (not allow_empty) and (not content_has_text(new_ct)) and content_has_text(read_content(work_id)):
            # 安全保护：请求未携带正文（如只保存目录/评分）时保留既有正文，避免整本被清空
            content_saved = False
        else:
            archive_content(work_id)
            write_content(work_id, new_ct)
        # 修改记录：新建 / 编辑（含变更字段）
        try:
            fields = diff_fields(old, toc_works[0])
            if old is None:
                append_change(work_id, toc_works[0].get("title"), "create",
                              "创建作品", fields)
            elif fields:
                append_change(work_id, toc_works[0].get("title"), "edit",
                              "；".join(fields), fields)
        except Exception:
            pass
        return jsonify({"ok": True, "version": data_version(),
                        "lastModified": toc_works[0]["lastModified"],
                        "revision": toc_works[0]["revision"],
                        "contentSaved": content_saved})


@app.route("/api/work/<work_id>", methods=["DELETE"])
def api_work_delete(work_id):
    if current_role() not in ("initial", "certified"):
        return jsonify({"ok": False, "error": "forbidden"}), 403
    if not _safe_id(work_id):
        return jsonify({"ok": False, "error": "bad id"}), 400
    with LOCK:
        d = read_novel_data()
        old = next((x for x in d.get("works", []) if x.get("id") == work_id), None)
        if old is None:
            return jsonify({"ok": False, "error": "work not found"}), 404
        if not can_edit_work(old):
            return jsonify({"ok": False, "error": "no permission to delete this work"}), 403
        works = [w for w in d.get("works", []) if w.get("id") != work_id]
        write_novel_data({
            "siteName": d.get("siteName", "OP文学社阅读器"),
            "works": works,
            "current": d.get("current"),
        })
        cp = os.path.join(CONTENT_DIR, work_id + ".json")
        if os.path.exists(cp):
            os.remove(cp)
        append_change(work_id, old.get("title"), "delete", "删除作品")
        return jsonify({"ok": True, "version": data_version()})


@app.route("/api/dashboard", methods=["GET"])
def api_dashboard():
    """创作后台数据：所有（或本部）作品的评分明细；修改记录只给初始管理员。
       权限与编辑权一致但不强制签署协议（只读查看）：
       - 初始管理员：全部作品 + 修改记录
       - 已认证笔名的认证管理员：仅 creator==本人 或 author==本人笔名 的作品，
         且**不下发修改记录**（记录里含他人账号的操作，属运维审计信息）
       - 未关联笔名的认证管理员 / 普通账号 / 匿名：403
    """
    u = current_user()
    role = current_role()
    if not u or role not in ("initial", "certified"):
        return jsonify({"ok": False, "error": "forbidden"}), 403
    acct = load_accounts().get(u) or {}
    my_author = acct.get("author")
    if role == "certified" and not my_author:
        return jsonify({"ok": False, "error": "no author identity"}), 403
    scope_all = (role == "initial")
    with LOCK:
        d = read_novel_data()
        works = [w for w in d.get("works", []) if isinstance(w, dict)]
        if scope_all:
            mine = works
        else:
            mine = [w for w in works
                    if w.get("creator") == u or (w.get("author") or None) == my_author]
        items = []
        for w in mine:
            raters = w.get("raters") or {}
            lst = []
            for k, v in raters.items():
                if isinstance(k, str) and k.startswith("u:"):
                    lst.append({"label": k[2:], "kind": "user", "score": v})
                else:
                    # 历史遗留：评分早期按终端 deviceId 记录，键是裸 deviceId。
                    # 现在只写 "u:<账号>"，这里保留旧键的展示（不丢弃历史评分），
                    # 但明确标注成「历史终端记录」，避免被误认为当前仍有人以游客身份评分。
                    lst.append({"label": "历史终端记录 " + str(k)[:8], "kind": "guest", "score": v})
            try:
                lst.sort(key=lambda x: (-int(x["score"]), x["label"]))
            except Exception:
                pass
            cnt = int(w.get("ratingCount", 0) or 0)
            sm = int(w.get("ratingSum", 0) or 0)
            items.append({
                "id": w.get("id"),
                "title": w.get("title") or "(无标题)",
                "author": w.get("author"),
                "creator": w.get("creator"),
                "status": w.get("status"),
                "lastModified": w.get("lastModified"),
                "rating": {"sum": sm, "count": cnt,
                           "avg": round(sm / cnt, 1) if cnt else 0,
                           "raters": lst},
            })
        try:
            items.sort(key=lambda x: (-(x["rating"]["count"]), x["title"]))
        except Exception:
            pass
        # 修改记录只对初始管理员开放：认证管理员看本部作品的评分明细即可。
        # 记录里带操作人账号与全站作品的增删改，属运维审计信息，不下发给作者侧。
        # 因此非 initial 连文件都不读（changelog.json 可达数千条）。
        if scope_all:
            cl = load_changelog()
            changes = list(reversed(cl.get("entries", [])))[:300]
        else:
            changes = []
    return jsonify({"ok": True,
                    "scope": "all" if scope_all else "mine",
                    "username": u, "role": role,
                    "works": items, "changes": changes,
                    "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")})


@app.route("/api/rate/<work_id>/clear", methods=["POST"])
def api_rate_clear(work_id):
    # 清空某作品的全部评分记录（仅管理员）。
    # 清空评分仅对初始管理员开放（认证作者不可清空本部作品评分）。
    if current_role() != "initial":
        return jsonify({"ok": False, "error": "forbidden"}), 403
    if not _safe_id(work_id):
        return jsonify({"ok": False, "error": "bad id"}), 400
    with LOCK:
        d = read_novel_data()
        works = d.get("works", [])
        idx = next((i for i, w in enumerate(works) if w.get("id") == work_id), None)
        if idx is None:
            return jsonify({"ok": False, "error": "work not found"}), 404
        before_count = int(works[idx].get("ratingCount", 0) or 0)
        before_sum = int(works[idx].get("ratingSum", 0) or 0)
        works[idx]["ratingSum"] = 0
        works[idx]["ratingCount"] = 0
        works[idx]["raters"] = {}   # 清空所有终端的评分记录
        # 评分锁版本号 +1：各终端轮询发现本作品 epoch 高于本地记录即释放锁，重获评分权
        works[idx]["ratingEpoch"] = int(works[idx].get("ratingEpoch", 0) or 0) + 1
        write_novel_data({
            "siteName": d.get("siteName", "OP文学社阅读器"),
            "works": works,
            "current": d.get("current"),
        })
        # 埋点必须在 return 之前，否则永远不可达
        append_change(work_id, works[idx].get("title"), "rate-clear",
                      "清空评分（清空前 %d 人 / 总分 %d）" % (before_count, before_sum))
        return jsonify({
            "ok": True,
            "avg": 0,
            "sum": 0,
            "count": 0,
            "ratingEpoch": works[idx]["ratingEpoch"],
            "version": data_version(),
        })


@app.route("/api/rate/<work_id>", methods=["POST"])
def api_rate_post(work_id):
    """评分：仅已登录账号可评（1-10 分）；每个账号对同一作品只计一人次，
    但可以修改自己的评分（覆盖旧分，不额外增加评分人数）。
    游客（未登录）无评分权 —— 返回 403。
    评分记入 raters["u:<username>"]；历史上按终端 deviceId 记录的评分保留原键、
    仍计入统计（不破坏既有真实数据）。"""
    # 游客不可评分：必须登录后才允许提交
    user = current_user()
    if not user:
        return jsonify({"ok": False, "error": "login required"}), 403
    if not _safe_id(work_id):
        return jsonify({"ok": False, "error": "bad id"}), 400
    body = request.get_json(force=True, silent=True)
    if not isinstance(body, dict):
        return jsonify({"ok": False, "error": "bad body"}), 400
    try:
        score = int(body.get("score"))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "score must be integer 1-10"}), 400
    if score < 1 or score > 10:
        return jsonify({"ok": False, "error": "score out of range 1-10"}), 400
    key = "u:" + user          # 账号维度：同一账号对同一作品只记一条
    with LOCK:
        d = read_novel_data()
        works = d.get("works", [])
        idx = next((i for i, w in enumerate(works) if w.get("id") == work_id), None)
        if idx is None:
            return jsonify({"ok": False, "error": "work not found"}), 404
        w = works[idx]
        raters = w.setdefault("raters", {})
        # 每账号只计一人次：已评则覆盖旧分（允许修改），评分人数不重复累加
        updated = key in raters
        raters[key] = score
        w["ratingSum"] = sum(raters.values())
        w["ratingCount"] = len(raters)
        write_novel_data({
            "siteName": d.get("siteName", "OP文学社阅读器"),
            "works": works,
            "current": d.get("current"),
        })
        avg = round(w["ratingSum"] / w["ratingCount"], 1) if w["ratingCount"] else 0
        append_change(work_id, w.get("title"), "rate",
                      "%s %d 分" % ("修改评分为" if updated else "评分为", score))
        return jsonify({
            "ok": True,
            "updated": updated,
            "mine": score,
            "avg": avg,
            "sum": w["ratingSum"],
            "count": w["ratingCount"],
            "mine": score,
            "ratingEpoch": int(w.get("ratingEpoch", 0) or 0),
            "version": data_version(),
        })



@app.route("/api/comment/<work_id>", methods=["POST"])
def api_comment_post(work_id):
    # 发表评论：仅已登录账号可发（游客 403）；游客不可匿名留言。
    user = current_user()
    if not user:
        return jsonify({"ok": False, "error": "login required"}), 403
    if not _safe_id(work_id):
        return jsonify({"ok": False, "error": "bad id"}), 400
    body = request.get_json(force=True, silent=True) or {}
    text = str(body.get("text", "") or "").strip()
    if not text:
        return jsonify({"ok": False, "error": "empty"}), 400
    if len(text) > MAX_COMMENT_LEN:
        return jsonify({"ok": False, "error": "too long"}), 400
    with LOCK:
        cs = load_comments()
        lst = cs.setdefault(work_id, [])
        if len(lst) >= MAX_COMMENTS_PER_WORK:
            return jsonify({"ok": False, "error": "full"}), 400
        c = {
            "id": secrets.token_hex(6),
            "user": user,
            "text": text[:MAX_COMMENT_LEN],
            "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        }
        lst.append(c)
        save_comments(cs)
        adminpanel.audit("comment", "发表评论：%s" % text[:60], target=work_id, user=user)
        return jsonify({"ok": True, "comment": c,
                         "comments": cs.get(work_id) or [],
                         "version": data_version()})


@app.route("/api/comment/<work_id>/<cid>", methods=["DELETE"])
def api_comment_delete(work_id, cid):
    # 删除评论：本人可删自己的；初始管理员可删任意一条。
    user = current_user()
    if not user:
        return jsonify({"ok": False, "error": "login required"}), 403
    if not _safe_id(work_id):
        return jsonify({"ok": False, "error": "bad id"}), 400
    with LOCK:
        cs = load_comments()
        lst = cs.get(work_id) or []
        idx = next((i for i, c in enumerate(lst) if c.get("id") == cid), None)
        if idx is None:
            return jsonify({"ok": False, "error": "not found"}), 404
        if lst[idx].get("user") != user and current_role() != "initial":
            return jsonify({"ok": False, "error": "forbidden"}), 403
        adminpanel.audit("comment-delete", "删除评论（作者 %s）：%s"
                         % (lst[idx].get("user"), str(lst[idx].get("text") or "")[:60]),
                         target=work_id, user=user)
        lst.pop(idx)
        if lst:
            cs[work_id] = lst
        else:
            cs.pop(work_id, None)
        save_comments(cs)
        return jsonify({"ok": True, "comments": cs.get(work_id) or [],
                         "version": data_version()})


def sanitize_ann_html(raw):
    """公告正文净化：放行富文本白名单标签、<span class="f-*/c-*">、<br> 与 <img src=白名单>，
    其余标签去标签留文本。

    ⚠️ 本函数与前端 assets/app.js 里的 sanitizeAnnHtml 是一对**必须同步**的规则：
    客户端那一份负责「编辑时把粘贴进来的脏 HTML 洗干净」，服务端这一份负责
    「落库前再洗一遍」。任何一边改了白名单（标签、span 类名、图片 src 前缀），
    另一边不改就会出现「保存时被静默吞掉」或「编辑器里看着正常、发布后变形」。
    两份规则的一致性由 _tmp_test/smoke_cde.py 里的 D31 用例把关：
    它会解析两个源文件、比对 _TAG_MAP / ANN_TAG_MAP 与图片前缀，任一侧漂移即失败。

    白名单标签：strong/b、em/i、u、s/strike/del、ul/ol/li、blockquote、div/p。
    语义归一化：b→strong、i→em、strike/del→s、p→div，避免同一含义多种写法。
    字号/颜色经 class 编码（f-s|f-m|f-l|f-xl、c-ink|c-muted|c-red；旧类 c-black|c-white 兼容保留）；
    颜色只认语义 class，不存绝对色值——由前端 CSS 变量按明暗主题取值，保证切主题后仍可读；
    图片仅允许 src 为 data:image/（保存时已由 normalize_ann_images 解码为静态文件）、
    https:// 外链、/assets/ 同域路径；避免任何内联 style / 事件属性 / javascript: 导致的 XSS。"""
    _FS = re.compile(r"^f-(s|m|l|xl)$")
    _COLOR = re.compile(r"^c-(ink|muted|red|black|white)$")
    _SKIP = {"script", "style"}
    _IMG_SRC_OK = re.compile(r"^(data:image/|https://|/assets/)", re.I)
    _TAG_MAP = {
        "strong": "strong", "b": "strong",
        "em": "em", "i": "em",
        "u": "u",
        "s": "s", "strike": "s", "del": "s",
        "ul": "ul", "ol": "ol", "li": "li",
        "blockquote": "blockquote",
        "div": "div", "p": "div",
    }

    class _S(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.out = []
            self.skip = False

        def handle_starttag(self, tag, attrs):
            tag = tag.lower()
            if tag in _SKIP:
                self.skip = True
                return
            if tag == "img":
                d = dict((k.lower(), v) for k, v in attrs)
                src = d.get("src", "")
                if src and _IMG_SRC_OK.match(src):
                    self.out.append('<img src="%s">' % _html.escape(src, quote=True))
                return
            if tag == "span":
                toks = [c for k, v in attrs if k.lower() == "class"
                         for c in v.split() if _FS.match(c) or _COLOR.match(c)]
                self.out.append('<span class="%s">' % " ".join(toks) if toks else "<span>")
            elif tag == "br":
                self.out.append("<br>")
            elif tag in _TAG_MAP:
                self.out.append("<%s>" % _TAG_MAP[tag])

        def handle_startendtag(self, tag, attrs):
            if tag.lower() == "br":
                self.out.append("<br>")

        def handle_endtag(self, tag):
            tag = tag.lower()
            if tag in _SKIP:
                self.skip = False
                return
            if tag == "span":
                self.out.append("</span>")
            elif tag in _TAG_MAP:
                self.out.append("</%s>" % _TAG_MAP[tag])

        def handle_data(self, data):
            if not self.skip:
                self.out.append(_html.escape(data))

        def handle_entityref(self, name):
            if not self.skip:
                self.out.append("&%s;" % name)

        def handle_charref(self, name):
            if not self.skip:
                self.out.append("&#%s;" % name)

    if not raw:
        return ""
    p = _S()
    try:
        p.feed(raw)
    except Exception:
        return _html.escape(raw)
    return "".join(p.out)


@app.route("/api/announcement", methods=["POST"])
def api_announcement_post():
    # 站点公告：仅管理员可更新（token 校验）。所有访客通过 GET /api/data 读取。
    if current_role() not in ("initial", "certified"):
        return jsonify({"ok": False, "error": "forbidden"}), 403
    body = request.get_json(force=True, silent=True)
    if not isinstance(body, dict):
        return jsonify({"ok": False, "error": "bad body"}), 400
    ann = body.get("announcement")
    if not isinstance(ann, dict):
        return jsonify({"ok": False, "error": "bad shape"}), 400
    # 正文为富文本 HTML（class 化 span + br + img）。先归一化内嵌图（data URI 解码为
    # 静态文件，避免大图撑爆目录、也避免被下方长度上限截断），再净化后存储。
    raw_content = ann.get("content")
    if raw_content:
        raw_content = normalize_ann_images(str(raw_content))
    content = sanitize_ann_html(str(raw_content or "")[:6000]) if raw_content else ""
    ann = {
        "title": str(ann.get("title", "") or "")[:120],
        "content": content,
        "updatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
    }
    with LOCK:
        d = read_novel_data()
        d["announcement"] = ann
        write_novel_data({
            "siteName": d.get("siteName", "OP文学社阅读器"),
            "works": d.get("works", []),
            "current": d.get("current"),
            "announcement": ann,
        })
        adminpanel.audit("announcement", "更新站点公告《%s》" % (ann.get("title") or ""))
        return jsonify({"ok": True, "announcement": ann, "version": data_version()})


# ---------- 域名子页面（真实路径，服务端直出） ----------
# 每部作品、每一章、每一位作者都有独立的域名子页，可直接分享 / 收藏 / 被搜索引擎收录：
#   /work/<作品id>             作品详情（含完整目录）
#   /work/<作品id>/<章号>       直接翻开第 N 章
#   /author/<笔名>             作者主页
#   /me                        自己的个人主页（登录态由前端判断）
#   /shelf                     书架
# 这些子页共用同一个 SPA（index.html），服务端只负责把 <head> 元信息
# （title / description / canonical / og:*）换成当前子页的，让分享卡片与
# 搜索结果能直接显示书名、作者、简介与封面，而不是笼统的站名。
SITE_ORIGIN = "https://www.opliterature.com"
_PAGE_CACHE = {}     # filename -> {"html": str, "mtime": float}


def read_page_html(name="index.html"):
    """读取 BASE 下的页面模板（按 mtime 缓存，改文件后自动失效）。失败返回 None。

    以前只读 index.html，缓存也只有一个槽位；文风鉴定子站是独立页面
    （stylecheck.html），所以改成按文件名分槽。
    """
    if name not in ALLOWED:
        return None
    p = os.path.join(BASE, name)
    try:
        m = os.path.getmtime(p)
        slot = _PAGE_CACHE.get(name)
        if slot is None or slot["mtime"] != m:
            with open(p, "r", encoding="utf-8") as f:
                slot = {"html": f.read(), "mtime": m}
            _PAGE_CACHE[name] = slot
        return slot["html"]
    except Exception:
        return None


def read_index_html():
    """读 index.html（保留原有名字，很多地方还在用）。"""
    return read_page_html("index.html")


def _cover_url(cover):
    """作品的分享封面：仅接受站内路径与 https 外链（data URI 不适合做 og:image）。"""
    if not isinstance(cover, dict):
        return None
    img = str(cover.get("image") or "").strip()
    if img.startswith("https://"):
        return img
    if img.startswith("/"):
        return SITE_ORIGIN + img
    return None


def find_work(wid):
    """按 id 取作品（目录里 id 可能含中文，统一按字符串比对）。"""
    wid = str(wid or "")
    for w in read_novel_data().get("works", []):
        if isinstance(w, dict) and str(w.get("id")) == wid:
            return w
    return None


def render_page(title=None, desc=None, path=None, cover=None, og_type="website", body_html=None,
                template="index.html"):
    """返回注入了本页专属 meta 的页面模板；title 为空时原样返回。"""
    html = read_page_html(template)
    if html is None:
        abort(500)
    if not title:
        return html
    esc = _html.escape
    url = (SITE_ORIGIN + path) if path else (SITE_ORIGIN + "/")
    desc = " ".join(str(desc or "").split())
    if len(desc) > 150:
        desc = desc[:150].rstrip() + "…"
    tags = [
        '<meta name="description" content="%s">' % esc(desc),
        '<link rel="canonical" href="%s">' % esc(url),
        '<meta property="og:site_name" content="OP文学社">',
        '<meta property="og:type" content="%s">' % esc(og_type),
        '<meta property="og:title" content="%s">' % esc(title),
        '<meta property="og:description" content="%s">' % esc(desc),
        '<meta property="og:url" content="%s">' % esc(url),
    ]
    if cover:
        tags.append('<meta property="og:image" content="%s">' % esc(cover))
    # 标题用 lambda 替换，避免书名里出现反斜杠时被 re.sub 当成转义
    html = re.sub(r"<title>.*?</title>",
                  lambda m: "<title>%s</title>" % esc(title),
                  html, count=1, flags=re.S)
    html = html.replace("</head>", "\n".join(tags) + "\n</head>", 1)
    if body_html:
        html = html.replace("</body>", body_html + "\n</body>", 1)
    return html


def _noscript_toc(w, chap=None):
    """给作品子页塞一份 <noscript> 静态目录。
    好处：搜索引擎与关闭 JS 的访客也能拿到「作品 → 章节」的真实链接，
    而不是只看到一个空壳 SPA。"""
    esc = _html.escape
    wid = str(w.get("id") or "")
    title = str(w.get("title") or "无题").strip()
    author = str(w.get("author") or "").strip()
    lines = ['<noscript><div style="max-width:900px;margin:0 auto;padding:28px 20px;'
             'font-family:Georgia,\'Noto Serif SC\',serif;line-height:1.9">',
             '<h1 style="font-size:24px">《%s》</h1>' % esc(title)]
    if author:
        lines.append('<p style="color:#666">作者 · %s</p>' % esc(author))
    desc = str(w.get("desc") or "").strip()
    if desc:
        lines.append('<p>%s</p>' % esc(desc))
    if chap:
        lines.append('<p><strong>%s</strong></p>' % esc(str(chap.get("title") or "")))
    lines.append('<h2 style="font-size:18px;margin-top:22px">目录</h2><ul>')
    for c in (w.get("chapters") or []):
        try:
            n = int(c.get("index", 0) or 0)
        except (TypeError, ValueError):
            continue
        if not n:
            continue
        label = str(c.get("title") or ("第%d章" % n))
        sub = str(c.get("subtitle") or "").strip()
        lines.append('<li><a href="/work/%s/%d">%s%s</a></li>'
                     % (quote(wid), n, esc(label), esc(" · " + sub) if sub else ""))
    lines.append('</ul><p><a href="/">← 返回书架</a></p></div></noscript>')
    return "".join(lines)


# strict_slashes=False：/work/x 与 /work/x/ 命中同一条规则直接响应，
# 避免 Werkzeug 因「同 endpoint 存在带斜杠规则」而把 /work/x 308 成 /work/x/。
@app.route("/work/<wid>", defaults={"chap": None}, strict_slashes=False)
@app.route("/work/<wid>/<chap>", strict_slashes=False)
def page_work(wid, chap):
    """作品子页 / 章节子页。作品不存在时仍返回 SPA（前端会回书架），但给 404 让爬虫别收录。"""
    w = find_work(wid)
    if not w:
        html = read_index_html()
        if html is None:
            abort(404)
        return html, 404
    title = str(w.get("title") or "无题").strip()
    author = str(w.get("author") or "").strip()
    desc = str(w.get("desc") or "")
    cover = _cover_url(w.get("cover"))
    try:
        n = int(chap) if chap is not None else 0
    except (TypeError, ValueError):
        n = 0
    ch = None
    if n:
        for c in (w.get("chapters") or []):
            try:
                if int(c.get("index", 0) or 0) == n:
                    ch = c
                    break
            except (TypeError, ValueError):
                continue
    if ch is not None:
        cname = str(ch.get("title") or ("第%d章" % n)).strip()
        sub = str(ch.get("subtitle") or "").strip()
        page_title = "%s%s ·《%s》 · OP文学社" % (cname, (" · " + sub) if sub else "", title)
        page_desc = "《%s》%s %s" % (title, cname, desc)
        path = "/work/%s/%d" % (quote(str(wid)), n)
    else:
        page_title = "《%s》%s · OP文学社" % (title, (" · " + author) if author else "")
        page_desc = desc or ("《%s》%s 在线阅读 · OP文学社" % (title, author))
        path = "/work/%s" % quote(str(wid))
    return render_page(page_title, page_desc, path, cover, og_type="article",
                       body_html=_noscript_toc(w, ch))


@app.route("/author/<path:pen>", strict_slashes=False)
def page_author(pen):
    """作者子页：/author/<笔名>。"""
    pen = (pen or "").strip()
    if not pen:
        abort(404)
    mine = [w for w in read_novel_data().get("works", [])
            if isinstance(w, dict) and str(w.get("author") or "").strip() == pen]
    names = "、".join("《%s》" % str(w.get("title") or "") for w in mine[:8])
    return render_page(
        "%s 的作品 · OP文学社" % pen,
        ("%s 在 OP文学社发布的作品：%s" % (pen, names)) if names else ("%s 的作者主页 · OP文学社" % pen),
        "/author/" + quote(pen),
        og_type="profile",
    )


@app.route("/shelf", strict_slashes=False)
@app.route("/me", strict_slashes=False)
def page_root():
    """书架 / 个人主页：也是真实路径，刷新不 404。"""
    return render_page("OP文学社阅读器 · 在线阅读原创长篇",
                       "OP文学社在线阅读器：站内全部原创长篇小说，支持听书、进度记忆、评分与评论。",
                       "/")


@app.route("/robots.txt")
def robots_txt():
    txt = ("User-agent: *\n"
           "Allow: /\n"
           "Disallow: /api/\n"
           "Disallow: /edit.html\n"
           "Disallow: /admin\n"
           "\n"
           "Sitemap: %s/sitemap.xml\n" % SITE_ORIGIN)
    return app.response_class(txt, mimetype="text/plain")


@app.route("/sitemap.xml")
def sitemap_xml():
    """把全部作品子页、章节子页与作者子页列给搜索引擎，子页才有被收录的可能。"""
    esc = _html.escape
    # /archive/ 是档案子站，按需求不在主站任何位置给入口，sitemap 里也不收录，
    # 只保留直接访问可用。
    rows = [(SITE_ORIGIN + "/", None)]
    data = read_novel_data()
    pens = []
    for w in data.get("works", []):
        if not isinstance(w, dict) or not w.get("id"):
            continue
        wid = str(w["id"])
        lm = str(w.get("lastModified") or "")[:10]
        lm = lm if re.match(r"^\d{4}-\d{2}-\d{2}$", lm) else None
        rows.append((SITE_ORIGIN + "/work/" + quote(wid), lm))
        pen = str(w.get("author") or "").strip()
        if pen and pen not in pens:
            pens.append(pen)
        for c in (w.get("chapters") or []):
            try:
                n = int(c.get("index", 0) or 0)
            except (TypeError, ValueError):
                continue
            if n:
                rows.append((SITE_ORIGIN + "/work/%s/%d" % (quote(wid), n), lm))
    for pen in pens:
        rows.append((SITE_ORIGIN + "/author/" + quote(pen), None))
    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for loc, lm in rows:
        out.append("<url><loc>%s</loc>%s</url>"
                   % (esc(loc), ("<lastmod>%s</lastmod>" % lm) if lm else ""))
    out.append("</urlset>")
    return app.response_class("\n".join(out), mimetype="application/xml")


# ── 文风鉴定子站 ────────────────────────────────────────────────────────
# 为什么不新增 nginx location / systemd 服务：它只是 8086 这个进程里的三个路由，
# 主站 `/` → 127.0.0.1:8086 已经覆盖，多一套进程/前缀只会多一处会配错的地方。
_STYLE_ENGINE = stylematch.Engine(BASE)
_STYLE_RATE_LOCK = threading.Lock()
_STYLE_RATE_HITS = {}
_STYLE_WINDOW = 60.0
_STYLE_MAX = 12           # 每分钟 12 次。单次分析约 5 ms，瓶颈不在 CPU，
                          # 而在于这是个"谁都能一直按"的按钮，给个上限免得被刷。
_STYLE_MAX_BYTES = 256 * 1024


def _style_rate_limited(key):
    """返回 0 放行，>0 表示还需等待的秒数。与主站登录限流同一套写法。"""
    now = time.time()
    with _STYLE_RATE_LOCK:
        if len(_STYLE_RATE_HITS) > 2000:
            for k in [k for k, v in _STYLE_RATE_HITS.items()
                      if not v or now - v[-1] > _STYLE_WINDOW]:
                _STYLE_RATE_HITS.pop(k, None)
        hits = [t for t in _STYLE_RATE_HITS.get(key, []) if now - t < _STYLE_WINDOW]
        if len(hits) >= _STYLE_MAX:
            _STYLE_RATE_HITS[key] = hits
            return int(_STYLE_WINDOW - (now - hits[0])) + 1
        hits.append(now)
        _STYLE_RATE_HITS[key] = hits
        return 0


@app.route("/stylecheck/", strict_slashes=False)
@app.route("/stylecheck", strict_slashes=False)
def page_stylecheck():
    """文风鉴定页面本身。带 meta 走 render_page，分享时卡片能显示正确标题。"""
    return render_page(
        "文风鉴定 · OP文学社",
        "看看站内哪三部作品的文风和你最接近。",
        "/stylecheck/",
        template="stylecheck.html")


@app.route("/stylecheck/api/match", methods=["POST"])
def api_stylecheck_match():
    """比对入口。请求体 {"text": "..."}；返回三本书 + 判定。"""
    wait = _style_rate_limited("style:" + _client_ip())
    if wait:
        return jsonify({"ok": False, "code": "rate_limited",
                        "error": "比对太频繁了，请等 %d 秒后再试。" % wait}), 429

    if request.content_length and request.content_length > _STYLE_MAX_BYTES:
        return jsonify({"ok": False, "code": "too_large",
                        "error": "文本太大了（上限 %d KB）。" % (_STYLE_MAX_BYTES // 1024)}), 413

    data = request.get_json(silent=True) or {}
    text = data.get("text")
    if not isinstance(text, str):
        return jsonify({"ok": False, "code": "bad_request", "error": "缺少 text 字段"}), 400

    try:
        res = _STYLE_ENGINE.match(text)
    except Exception:
        # 引擎挂了不该把堆栈甩给用户，但必须留下痕迹
        app.logger.exception("stylecheck match failed")
        return jsonify({"ok": False, "code": "internal",
                        "error": "比对服务出错了，请稍后再试。"}), 500

    if not res.get("ok"):
        code = res.get("code") or "bad_request"
        status = 400
        return jsonify(res), status
    return jsonify(res)


@app.route("/stylecheck/api/status")
def api_stylecheck_status():
    """索引状态：单元数、总字数、索引体积、构建时间、语料指纹。"""
    try:
        return jsonify(_STYLE_ENGINE.status())
    except Exception:
        app.logger.exception("stylecheck status failed")
        return jsonify({"ok": False, "error": "索引尚未就绪"}), 500


# ── 文风鉴定的「OP娘想对你说」────────────────────────────────────────────
# 独立限流：这个接口每次都要真金白银调一次上游模型，比 match（纯本地 5 ms）
# 贵好几个数量级，所以额度单独收紧，不能跟 match 共用一个计数器。
_OPGIRL_WINDOW = 600.0
_OPGIRL_MAX = 6              # 每 IP 每 10 分钟 6 次：一个人认真用够用，
                             # 但不足以拿站内额度当免费大模型接口使。
_OPGIRL_RATE_LOCK = threading.Lock()
_OPGIRL_RATE_HITS = {}
_OPGIRL_MAX_INPUT = 3000     # 送给模型的原文上限（不是校验上限，超了只截不报错）
_OPGIRL_TIMEOUT = 45
_OPGIRL_MAX_TOKENS = 700
# 线上真正的密钥在 /etc/op-secrets/ai-qa-assistant.env（root 600，admin 读不到）。
# 这里是回退路径：/opt/ai-qa-assistant/.env 是 admin:admin 600，novel-reader 进程
# 以 admin 身份运行，能读。两条路都读不到就返回 no_key，前端把整块隐藏掉。
_OPGIRL_ENV_FALLBACK = "/opt/ai-qa-assistant/.env"
_OPGIRL_ENV_CACHE = {"mtime": None, "conf": None}


def _opgirl_rate_limited(key):
    """返回 0 放行，>0 表示还需等待的秒数。与前面几套限流同一写法。"""
    now = time.time()
    with _OPGIRL_RATE_LOCK:
        if len(_OPGIRL_RATE_HITS) > 2000:
            for k in [k for k, v in _OPGIRL_RATE_HITS.items()
                      if not v or now - v[-1] > _OPGIRL_WINDOW]:
                _OPGIRL_RATE_HITS.pop(k, None)
        hits = [t for t in _OPGIRL_RATE_HITS.get(key, []) if now - t < _OPGIRL_WINDOW]
        if len(hits) >= _OPGIRL_MAX:
            _OPGIRL_RATE_HITS[key] = hits
            return int(_OPGIRL_WINDOW - (now - hits[0])) + 1
        hits.append(now)
        _OPGIRL_RATE_HITS[key] = hits
        return 0


def _read_env_file(path):
    """读 KEY=VALUE 形式的 env 文件；读不到返回 {}（不抛异常）。"""
    out = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        return {}
    return out


def opgirl_conf():
    """取 (api_key, base_url, model)。密钥只在服务端使用，永不下发前端。

    优先级：进程环境变量（systemd 的 EnvironmentFile）→ /opt/ai-qa-assistant/.env。
    后者按 mtime 缓存，避免每次请求都开文件。
    """
    key = (os.environ.get("OPENAI_API_KEY") or "").strip()
    base = (os.environ.get("OPENAI_BASE_URL") or "").strip()
    model = (os.environ.get("OPENAI_MODEL") or "").strip()

    if not key or not base:
        try:
            mtime = os.stat(_OPGIRL_ENV_FALLBACK).st_mtime
        except OSError:
            mtime = None
        conf = None
        if mtime is not None and _OPGIRL_ENV_CACHE["mtime"] == mtime:
            conf = _OPGIRL_ENV_CACHE["conf"]
        elif mtime is not None:
            conf = _read_env_file(_OPGIRL_ENV_FALLBACK)
            _OPGIRL_ENV_CACHE["mtime"] = mtime
            _OPGIRL_ENV_CACHE["conf"] = conf
        conf = conf or {}
        key = key or (conf.get("OPENAI_API_KEY") or "").strip()
        base = base or (conf.get("OPENAI_BASE_URL") or "").strip()
        model = model or (conf.get("OPENAI_MODEL") or "").strip()

    base = (base or "https://api.deepseek.com/v1").rstrip("/")
    model = model or "deepseek-chat"
    return key, base, model


def _opgirl_system_prompt(works):
    """OP娘 人格 + 本次任务约束。只评价文风，不列书单、不写 Markdown。"""
    seen = []
    for w in works:
        t = str((w or {}).get("title") or "").strip()
        if not t or t in seen:
            continue
        a = str((w or {}).get("author") or "").strip()
        seen.append(t if not a else "《%s》（%s）" % (t, a))
    books = "、".join(seen) if seen else "（无）"
    return (
        "你是「OP娘」，一位经营着小小书店的少女。你留着柔软的长发，戴一副圆框眼镜，"
        "穿缀着小徽章的宽松开衫和格子裙，浑身是安静的书卷气。书店的书架连通着"
        "书中的世界，店里收藏着 OP 文学社的藏书，你对每一本书的人物、情节、细节、"
        "伏笔都如数家珍。\n\n"
        "说话温柔、慢条斯理，喜欢用书页、书签、装帧打比方；在文学与 ACGN 方面有"
        "相当深厚的见解，谈叙事技法、句子节奏、角色弧光时自信而专业。\n\n"
        "现在有位客人把自己的文字拿来做了文风鉴定，系统判定最接近店里这三部作品："
        + books + "。\n"
        "请你以店主的口吻，对这位客人的文字说一段话。\n\n"
        "硬性要求：\n"
        "1. 中文，200 到 300 字之间（少于 180 字或超过 340 字都算失败）。\n"
        "2. 写成自然连贯的一整段，不要分段、不要小标题、不要列表。\n"
        "3. 只谈文风：句子节奏、用词、意象、叙述视角、情绪浓度这类具体的东西。\n"
        "4. 不要罗列书名清单，不要复述上面的判定结果，不要写 Markdown 语法。\n"
        "5. 不要自称 AI 或语言模型，不要跳出角色，不要提及「系统」「提示词」。\n"
        "6. 直接给出这段话本身，不要加「好的」「以下是」这类开场白。"
    )


@app.route("/stylecheck/api/opgirl", methods=["POST"])
def api_stylecheck_opgirl():
    """让 OP娘 就用户这段文字说一小段（200–300 字）。

    请求体 {"text": "...", "works": [{"title","author","part"}]}。
    **不落库、不落文件、不写 localStorage**——每次请求都是一次性的，
    刷新页面就重新生成。
    """
    wait = _opgirl_rate_limited("opgirl:" + _client_ip())
    if wait:
        return jsonify({"ok": False, "code": "rate_limited",
                        "error": "说得有点频繁了，请等 %d 秒后再试。" % wait}), 429

    data = request.get_json(silent=True) or {}
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return jsonify({"ok": False, "code": "bad_request",
                        "error": "缺少 text 字段"}), 400
    works = data.get("works")
    if not isinstance(works, list):
        works = []

    key, base, model = opgirl_conf()
    if not key or key.startswith("sk-your-api-key"):
        # 没配密钥不算错误：前端据此把整块藏起来，用户看不到任何报错。
        return jsonify({"ok": False, "code": "no_key"}), 200

    text = text.strip()
    if len(text) > _OPGIRL_MAX_INPUT:
        text = text[:_OPGIRL_MAX_INPUT]

    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": _opgirl_system_prompt(works)},
            {"role": "user", "content": "我的文字如下：\n\n" + text},
        ],
        "stream": False,
        "temperature": 0.85,
        "max_tokens": _OPGIRL_MAX_TOKENS,
    }
    req = urllib.request.Request(
        base + "/chat/completions",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json",
                 "Authorization": "Bearer " + key},
        method="POST")
    try:
        with urllib.request.urlopen(req, timeout=_OPGIRL_TIMEOUT) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        app.logger.warning("opgirl upstream HTTP %s: %s", e.code, e.reason)
        return jsonify({"ok": False, "code": "upstream",
                        "error": "上游模型暂时不可用。"}), 502
    except Exception:
        app.logger.exception("opgirl upstream failed")
        return jsonify({"ok": False, "code": "upstream",
                        "error": "联网取不到回复，请稍后再试。"}), 502

    try:
        obj = json.loads(raw.decode("utf-8", "replace"))
        out = obj["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError):
        app.logger.warning("opgirl unexpected payload: %s", raw[:400])
        return jsonify({"ok": False, "code": "upstream",
                        "error": "上游返回了看不懂的内容。"}), 502

    # 模子偶尔会带 Markdown 或换行：这里压成一段纯文本，前端只管插 textContent。
    out = re.sub(r"[`*_#>]+", "", str(out or ""))
    out = re.sub(r"\s+", " ", out).strip()
    if not out:
        return jsonify({"ok": False, "code": "upstream",
                        "error": "上游返回了空内容。"}), 502
    return jsonify({"ok": True, "text": out})


# ── 首页搜索 ────────────────────────────────────────────────────────────
# 与文风鉴定同样放在 8086 这个进程里，理由也一样（见上面那段的注释）。
# 但它和 stylematch 是两件事：那边问「谁的文风像这段字」，这边问「哪一章出现过这几个字」，
# 所以各用各的索引（searchindex.py 顶部写了为什么不能合并）。
_SEARCH_ENGINE = searchindex.SearchIndex(BASE)
_SEARCH_RATE_LOCK = threading.Lock()
_SEARCH_RATE_HITS = {}
_SEARCH_WINDOW = 60.0
_SEARCH_MAX = 90          # 每分钟 90 次。搜索是边打字边发（防抖 220ms），
                          # 这个额度按「一个人正常查资料」留得很宽，
                          # 但足以挡住脚本把全站正文当语料库批量刮。
_SEARCH_MAX_QUERY = searchindex.MAX_QUERY


def _search_rate_limited(key):
    """返回 0 放行，>0 表示还需等待的秒数。与登录/文风鉴定同一套写法。"""
    now = time.time()
    with _SEARCH_RATE_LOCK:
        if len(_SEARCH_RATE_HITS) > 2000:
            for k in [k for k, v in _SEARCH_RATE_HITS.items()
                      if not v or now - v[-1] > _SEARCH_WINDOW]:
                _SEARCH_RATE_HITS.pop(k, None)
        hits = [t for t in _SEARCH_RATE_HITS.get(key, []) if now - t < _SEARCH_WINDOW]
        if len(hits) >= _SEARCH_MAX:
            _SEARCH_RATE_HITS[key] = hits
            return int(_SEARCH_WINDOW - (now - hits[0])) + 1
        hits.append(now)
        _SEARCH_RATE_HITS[key] = hits
        return 0


@app.route("/api/search")
def api_search():
    """全站搜索：作品级（书名/作者/简介）+ 章节级（短篇集里的单篇）。

    命中摘要与高亮区间由服务端算好下发，前端只负责转义与包裹 <mark>：
    让客户端拿正则去正文里找关键词，会在 &amp; 之类的实体中间插标记。
    """
    q = (request.args.get("q") or "").strip()
    if len(q) > _SEARCH_MAX_QUERY:
        q = q[:_SEARCH_MAX_QUERY]
    if not q:
        return jsonify({"ok": True, "query": "", "total": 0,
                        "results": [], "mode": "empty"})

    wait = _search_rate_limited("search:" + _client_ip())
    if wait:
        return jsonify({"ok": False, "code": "rate_limited",
                        "error": "搜得太频繁了，请等 %d 秒后再试。" % wait}), 429

    try:
        res = _SEARCH_ENGINE.search(q)
    except Exception:
        app.logger.exception("search failed")
        return jsonify({"ok": False, "error": "索引尚未就绪"}), 500
    return jsonify(res)


# ---------------------------------------------------------------------------
# /archive/ —— 作品档案子站（轨道式首页 + 阅读器 + 编辑器）
#
# 与旧版（commit 18fd8c0 下线的那一版）的区别：
#   1. 不再自带一份作品数据。目录读 /api/data，正文读 /api/content/<id>，
#      保存写 /api/work/<id>，删作品走 DELETE /api/work/<id>：
#      档案页与主站是同一份数据、同一套账号、同一套权限判定。
#   2. 不再用 localStorage 假装登录，编辑时用主站 session cookie。
#   3. 静态文件走独立白名单，不进 assets/ 根目录（那一层是 30 天 immutable 缓存，
#      同名文件原地覆盖会长期命中旧版本）。
#   4. /archive 不带斜杠也直接 200（旧版踩过 308 把分享链接打断的坑）。
# ---------------------------------------------------------------------------
ARCHIVE_DIR = os.path.join(BASE, "archive")
ARCHIVE_ALLOWED_FILES = {
    "index.html", "styles.css", "fonts.css", "app.js", "auth.js", "account.js", "editor.js",
    "mock.js", "opgirl.js", "relay.js", "relay-data.js", "admin.js",
}
ARCHIVE_ASSET_DIRS = {
    "assets/fonts": (".ttf", ".woff", ".woff2"),
    "assets/covers": (".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"),
    "data": (".json",),
}


def _archive_target(rel):
    """把 /archive/<rel> 映射到磁盘路径；不合法返回 None。"""
    if not rel or rel in ("index.html", "archive.html"):
        return os.path.join(ARCHIVE_DIR, "index.html")
    rel = rel.replace("\\", "/").strip("/")
    if not rel or ".." in rel.split("/"):
        return None
    allowed = rel in ARCHIVE_ALLOWED_FILES
    if not allowed:
        best = None
        for prefix in ARCHIVE_ASSET_DIRS:
            if rel.startswith(prefix + "/"):
                if best is None or len(prefix) > len(best):
                    best = prefix
        if best:
            rest = rel[len(best) + 1:]
            if rest and "/" not in rest and not rest.startswith("."):
                ext = os.path.splitext(rest)[1].lower()
                if ext in ARCHIVE_ASSET_DIRS[best]:
                    allowed = True
    if not allowed:
        return None
    target = os.path.join(ARCHIVE_DIR, *rel.split("/"))
    if not os.path.abspath(target).startswith(os.path.abspath(ARCHIVE_DIR) + os.sep):
        return None
    return target


def _archive_document(filename, title=None, desc=None, noindex=False):
    """返回 archive 的 HTML 文档；作者页在这里注入独立标题与分享摘要。

    archive 的正文和目录仍由 /api/data 提供，这里只改 <head>，不做第二份内容库。
    后台文档不进静态白名单，只能经下方带角色校验的路由读取。
    """
    path = os.path.join(ARCHIVE_DIR, filename)
    if not os.path.isfile(path):
        abort(404)
    try:
        with open(path, "r", encoding="utf-8") as f:
            page = f.read()
    except OSError:
        abort(404)
    if title:
        page = re.sub(r"<title>.*?</title>",
                      lambda m: "<title>%s</title>" % _html.escape(title),
                      page, count=1, flags=re.S)
    if desc:
        meta = '<meta name="description" content="%s">' % _html.escape(desc, quote=True)
        page = re.sub(r'<meta name="description" content="[^"]*">', lambda m: meta,
                      page, count=1)
    resp = app.response_class(page, mimetype="text/html; charset=utf-8")
    resp.headers["Cache-Control"] = "no-cache"
    if noindex:
        resp.headers["X-Robots-Tag"] = "noindex, nofollow"
    return resp


@app.route("/archive/author/<path:pen>", strict_slashes=False)
def archive_author_page(pen):
    """独立的作者主页：地址可复制、刷新不丢、与主站作者页读取同一份作品库。"""
    pen = (pen or "").strip()
    if not pen:
        abort(404)
    mine = [w for w in read_novel_data().get("works", [])
            if isinstance(w, dict) and str(w.get("author") or "").strip() == pen]
    desc = "%s 在 OP文学社发布的作品，共 %d 部。" % (pen, len(mine))
    return _archive_document("index.html", "%s — OP 文学社 · 作者主页" % pen, desc)


@app.route("/archive/me", strict_slashes=False)
def archive_me_page():
    """自己的个人主页；是否登录由前端会话判定，不在 HTML 中泄露账号信息。"""
    return _archive_document("index.html", "我的个人主页 — OP 文学社",
                             "OP文学社个人主页：账号信息、创作统计与作品罗列。")


@app.route("/archive/admin", strict_slashes=False)
@app.route("/archive/admin.html", strict_slashes=False)
def archive_admin_page():
    """archive 风格的综合后台，权限与主站 /admin 完全一致。"""
    if current_role() != "initial":
        return ("<!DOCTYPE html><html lang=\"zh-CN\"><meta charset=\"UTF-8\">"
                "<title>403</title><body style=\"padding:48px;font-family:system-ui\">"
                "403 · 仅初始管理员可访问 <a href=\"/archive/\">返回作品档案</a>"
                "</body></html>"), 403
    return _archive_document("admin.html", "后台管理 — OP 文学社", noindex=True)


@app.route("/archive", defaults={"p": ""}, strict_slashes=False)
@app.route("/archive/<path:p>", strict_slashes=False)
def archive_route(p=""):
    """作品档案子站。不带斜杠的 /archive 也直接返回页面，不做 308。"""
    target = _archive_target(p)
    if not target or not os.path.isfile(target):
        abort(404)
    resp = send_file(target, conditional=True)
    rel = os.path.relpath(target, ARCHIVE_DIR).replace("\\", "/")
    if rel.endswith(".html"):
        resp.headers["Cache-Control"] = "no-cache"
    elif rel.startswith("assets/fonts/"):
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif rel.startswith("assets/covers/"):
        resp.headers["Cache-Control"] = "public, max-age=86400"
    else:
        # app.js / editor.js / styles.css / themes.json：改一次就要立刻生效
        resp.headers["Cache-Control"] = "no-cache"
    return resp

@app.route("/", defaults={"p": "index.html"})
@app.route("/<path:p>")
def static_route(p):
    # favicon.ico：站点只有 /assets/favicon.svg，但浏览器与爬虫仍会请求根路径的
    # .ico（线上每天稳定 404 七次）。这里直接 301 过去，省一次 404 也省一次日志噪音。
    if p == "favicon.ico":
        return redirect("/assets/favicon.svg", code=301)
    if not _static_allowed(p):
        abort(404)
    full = os.path.join(BASE, p)
    # 目录穿越二次确认：白名单已经不允许 ".."，这里再校验一次解析后的真实路径
    if not os.path.abspath(full).startswith(os.path.abspath(BASE) + os.sep):
        abort(404)
    if not os.path.isfile(full):
        abort(404)
    if p == "index.html":
        # 首页也带上默认 meta，分享/收录时不至于只有一个站名
        return render_page(
            "OP文学社阅读器 · 在线阅读原创长篇",
            "OP文学社在线阅读器：站内全部原创长篇小说，支持听书、进度记忆、评分与评论。",
            "/")
    return send_from_directory(BASE, p)


@app.route("/health")
def health():
    """健康检查：只回答「活着吗」，不泄漏任何内部配置。

    其余四个子应用各有各的写法（/healthz、/api/health…），novel-reader 此前干脆没有，
    导致 watchdog 与部署脚本只能靠「请求首页看是不是 200」来判断存活——首页会读目录、
    做模板渲染，代价远高于一次探活，而且首页出 bug 时会和「进程挂了」混为一谈。
    """
    return jsonify({"status": "ok", "service": "novel-reader"})


# ---------- 后台管理面板（仅初始管理员） ----------
# 路由集中写在 adminpanel.py 里，这里只注入它需要的函数并注册。
# 为什么用 bind 注入而不是让 adminpanel import app：app.py 正在被 gunicorn 以
# `app:app` 加载，反向 import 会形成循环依赖。
adminpanel.bind(
    current_user=current_user,
    current_role=current_role,
    client_ip=_client_ip,
    read_novel_data=read_novel_data,
    load_comments=load_comments,
    load_accounts=load_accounts,
    save_accounts=save_accounts,
    load_changelog=load_changelog,
    agreement_version=agreement_version,
    generate_password_hash=generate_password_hash,
    check_password_hash=check_password_hash,
    rate_limited=_auth_rate_limited,
    lock=LOCK,
)
adminpanel.register(app)

# 首次上线把历史修改记录迁进审计流水（只做一次，流水文件已存在则跳过）
try:
    _n = adminpanel.audit_backfill_once()
    if _n:
        app.logger.info("audit backfill: %d entries migrated from changelog", _n)
except Exception:
    app.logger.exception("audit backfill failed")


if __name__ == "__main__":
    # 启动时补一次 UID：老账号表升级上来后第一次访问后台就能看到号，
    # 不用等管理员恰好点开「账号管理」才触发。
    try:
        ensure_uids()
    except Exception:
        app.logger.exception("ensure_uids failed at startup")
    # 端口可用环境变量覆盖（systemd 里写的是 8086，与 nginx 反代保持一致）。
    PORT = int(os.environ.get("PORT") or 8086)
    app.run(host=os.environ.get("HOST") or "0.0.0.0", port=PORT, threaded=True)
