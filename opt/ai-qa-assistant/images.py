# -*- coding: utf-8 -*-
"""images.py — OP娘 的图片旁路存储（多模态支撑）

为什么要有这个文件
------------------
context_store.py 是按「字符数」记账的（max_chars / msg_chars 两把尺子都量
len(content)）。一张 200KB 的图转成 base64 大约 26 万字符，直接塞进
content 会当场把额度顶爆，还会被 _clip() 从中间截断成一段无意义字符串。

所以图片一律走「旁路」：
  * 字节落在磁盘（data/images/<用户哈希>/<img_id>.<ext>）
  * 对话上下文里只留一句纯文本（"（发了 1 张图片）"）
  * 真正看图发生在 /api/chat 里：把图片作为 image_url 内容块拼进「本轮用户消息」，
    上游 DeepSeek 已实测支持（160x160 纯色图能正确答出 red/blue/green，
    约 206 prompt token，折算 1.3k token/兆像素）。
  * 历史消息永远只有文本，所以第 2 轮之后上游看到的是文字，不会重复付费。

设计约束
--------
1. 不依赖 Pillow：云主机是 Python 3.12 + PEP 668 的 Debian，pip 装不了包，
   而本机装了也没必要为同一段代码写两条分支。尺寸解析用纯标准库读文件头。
2. 校验走 magic bytes，不信 Content-Type，也不信文件名后缀（防伪造、防路径穿越）。
3. 归属用「每个用户一个目录」表达，目录名是 username 的 sha1 前 16 位，
   反推不出用户名，也不需要在文件名里拼用户输入。
4. 三道闸门防磁盘打爆：单张字节上限、每用户张数上限、小时级过期。
"""

import hashlib
import os
import re
import secrets
import shutil
import struct
import time

# ── 默认值（全部可用环境变量覆盖）────────────────────────────────
DEFAULT_MAX_BYTES = 4 * 1024 * 1024      # 单张 4MB（前端会先压到 ~200KB）
DEFAULT_PER_USER = 30                    # 每用户最多保留 30 张
DEFAULT_TTL_HOURS = 48                   # 48 小时后自动清理
DEFAULT_PER_MSG = 2                      # 单次提问最多带 2 张

IMG_ID_RE = re.compile(r"^[0-9a-f]{16}$")
_MAGIC = (
    (b"\xff\xd8\xff", "jpg", "image/jpeg"),
    (b"\x89PNG\r\n\x1a\n", "png", "image/png"),
    (b"GIF87a", "gif", "image/gif"),
    (b"GIF89a", "gif", "image/gif"),
)


def sniff(raw):
    """按文件头判断真实格式，返回 (ext, mime)；不认识返回 (None, None)。"""
    if not raw:
        return None, None
    for magic, ext, mime in _MAGIC:
        if raw.startswith(magic):
            return ext, mime
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp", "image/webp"
    return None, None


def _png_size(raw):
    if len(raw) < 24:
        return 0, 0
    w, h = struct.unpack(">II", raw[16:24])
    return int(w), int(h)


def _gif_size(raw):
    if len(raw) < 10:
        return 0, 0
    w, h = struct.unpack("<HH", raw[6:10])
    return int(w), int(h)


def _jpeg_size(raw):
    """扫 SOFn 段拿宽高；损坏的 JPEG 返回 (0, 0) 而不是抛异常。"""
    i, n = 2, len(raw)
    while i + 9 < n:
        if raw[i] != 0xFF:
            i += 1
            continue
        marker = raw[i + 1]
        if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        seg_len = struct.unpack(">H", raw[i + 2:i + 4])[0]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                      0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            h, w = struct.unpack(">HH", raw[i + 5:i + 9])
            return int(w), int(h)
        if seg_len < 2:
            break
        i += 2 + seg_len
    return 0, 0


def _webp_size(raw):
    try:
        if raw[12:16] == b"VP8X":
            w = int.from_bytes(raw[24:27], "little") + 1
            h = int.from_bytes(raw[27:30], "little") + 1
            return w, h
        if raw[12:16] == b"VP8 ":
            w, h = struct.unpack("<HH", raw[26:30])
            return w & 0x3FFF, h & 0x3FFF
        if raw[12:16] == b"VP8L":
            b = int.from_bytes(raw[21:25], "little")
            return (b & 0x3FFF) + 1, ((b >> 14) & 0x3FFF) + 1
    except (IndexError, struct.error):
        pass
    return 0, 0


def image_size(raw, ext):
    """返回 (宽, 高)；解析失败返回 (0, 0) —— 尺寸只用于展示，不阻断流程。"""
    try:
        if ext == "png":
            return _png_size(raw)
        if ext == "gif":
            return _gif_size(raw)
        if ext == "jpg":
            return _jpeg_size(raw)
        if ext == "webp":
            return _webp_size(raw)
    except (struct.error, IndexError, ValueError):
        pass
    return 0, 0


class ImageStore:
    """每个用户一个目录的图片仓库，所有方法对损坏数据都必须「不抛异常」。"""

    def __init__(self, root, max_bytes=None, per_user=None, ttl_hours=None):
        self.root = root
        self.max_bytes = int(max_bytes or DEFAULT_MAX_BYTES)
        self.per_user = int(per_user or DEFAULT_PER_USER)
        self.ttl = int(ttl_hours or DEFAULT_TTL_HOURS) * 3600
        try:
            os.makedirs(self.root, exist_ok=True)
        except OSError:
            pass

    # ── 路径 ──────────────────────────────────────────────────
    def _user_dir(self, username):
        key = hashlib.sha1((username or "").encode("utf-8")).hexdigest()[:16]
        return os.path.join(self.root, key)

    def _ensure(self, username):
        d = self._user_dir(username)
        os.makedirs(d, exist_ok=True)
        return d

    # ── 写 ────────────────────────────────────────────────────
    def save(self, username, raw):
        """落盘一张图，返回元信息；失败抛 ValueError（带中文原因，可直接回给前端）。"""
        if not username:
            raise ValueError("请先在主站登录")
        if not raw:
            raise ValueError("图片内容为空")
        if len(raw) > self.max_bytes:
            raise ValueError("图片太大了（%.1f MB，上限 %.1f MB）"
                             % (len(raw) / 1048576.0, self.max_bytes / 1048576.0))
        ext, mime = sniff(raw)
        if not ext:
            raise ValueError("这不是可以识别的图片（支持 JPG / PNG / GIF / WebP）")

        self.purge()
        d = self._ensure(username)
        self._enforce_quota(username)

        img_id = secrets.token_hex(8)
        path = os.path.join(d, img_id + "." + ext)
        try:
            with open(path, "wb") as f:
                f.write(raw)
        except OSError as e:
            raise ValueError("图片保存失败：%s" % e)
        w, h = image_size(raw, ext)
        return {
            "id": img_id, "ext": ext, "mime": mime, "bytes": len(raw),
            "w": w, "h": h, "ts": int(time.time()),
        }

    # ── 读 ────────────────────────────────────────────────────
    def load(self, username, img_id):
        """返回 (bytes, mime)；不属于该用户或已被清理时抛 KeyError。"""
        if not username or not IMG_ID_RE.match(img_id or ""):
            raise KeyError(img_id)
        d = self._user_dir(username)
        for ext, mime in (("jpg", "image/jpeg"), ("png", "image/png"),
                          ("gif", "image/gif"), ("webp", "image/webp")):
            p = os.path.join(d, img_id + "." + ext)
            if os.path.isfile(p):
                try:
                    with open(p, "rb") as f:
                        return f.read(), mime
                except OSError:
                    raise KeyError(img_id)
        raise KeyError(img_id)

    def exists(self, username, img_id):
        try:
            self.load(username, img_id)
            return True
        except KeyError:
            return False

    # ── 删 ────────────────────────────────────────────────────
    def delete(self, username, img_id):
        if not IMG_ID_RE.match(img_id or ""):
            return False
        d = self._user_dir(username)
        hit = False
        for ext in ("jpg", "png", "gif", "webp"):
            p = os.path.join(d, img_id + "." + ext)
            if os.path.isfile(p):
                try:
                    os.remove(p)
                    hit = True
                except OSError:
                    pass
        return hit

    # ── 清理 ──────────────────────────────────────────────────
    def _files(self, username):
        d = self._user_dir(username)
        try:
            names = [n for n in os.listdir(d) if not n.startswith(".")]
        except OSError:
            return []
        out = []
        for n in names:
            p = os.path.join(d, n)
            try:
                out.append((os.path.getmtime(p), p))
            except OSError:
                continue
        out.sort()
        return out

    def _enforce_quota(self, username):
        files = self._files(username)
        extra = len(files) - (self.per_user - 1)
        for _ts, p in files[:max(0, extra)]:
            try:
                os.remove(p)
            except OSError:
                pass

    def count(self, username):
        """该用户目录下的图片数（管理台列表用）。"""
        return len(self._files(username))

    def clear_user(self, username):
        """删掉某个用户的整个图片目录，返回删掉的文件数。

        用户点「清空上下文」时要连图一起清——否则 contexts.json 里那句
        「（发了 1 张图片）」没了，图片字节却还躺在盘上，48 小时后才被 TTL 收走。
        清空是用户明确要求的动作，不该留尾巴。
        """
        u = (username or "").strip()
        if not u:
            return 0
        d = self._user_dir(u)
        n = len(self._files(u))
        try:
            shutil.rmtree(d, ignore_errors=True)
        except OSError:
            return 0
        return n

    def purge(self, now=None):
        """清掉过期文件；顺带删掉空目录。返回删除数量。"""
        now = time.time() if now is None else now
        removed = 0
        try:
            dirs = [os.path.join(self.root, n) for n in os.listdir(self.root)]
        except OSError:
            return 0
        for d in dirs:
            if not os.path.isdir(d):
                continue
            try:
                names = os.listdir(d)
            except OSError:
                continue
            for n in names:
                p = os.path.join(d, n)
                try:
                    if now - os.path.getmtime(p) > self.ttl:
                        os.remove(p)
                        removed += 1
                except OSError:
                    continue
            try:
                if not os.listdir(d):
                    shutil.rmtree(d, ignore_errors=True)
            except OSError:
                pass
        return removed

    def stats(self):
        """给运维看的粗统计（不泄漏任何用户信息）。"""
        n_files, n_bytes, n_users = 0, 0, 0
        try:
            dirs = [os.path.join(self.root, n) for n in os.listdir(self.root)]
        except OSError:
            return {"files": 0, "bytes": 0, "users": 0, "maxBytes": self.max_bytes,
                    "perUser": self.per_user, "ttlHours": self.ttl // 3600}
        for d in dirs:
            if not os.path.isdir(d):
                continue
            n_users += 1
            try:
                for n in os.listdir(d):
                    p = os.path.join(d, n)
                    try:
                        n_bytes += os.path.getsize(p)
                        n_files += 1
                    except OSError:
                        pass
            except OSError:
                pass
        return {"files": n_files, "bytes": n_bytes, "users": n_users,
                "maxBytes": self.max_bytes, "perUser": self.per_user,
                "ttlHours": self.ttl // 3600}
