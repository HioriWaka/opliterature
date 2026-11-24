# -*- coding: utf-8 -*-
"""
OP娘 对话上下文存储（按用户）
================================
每位登录用户的对话上下文各自一份，落盘在 data/contexts.json。

多进程安全（要点）
------------------
旧实现把整份数据缓存在进程内 `self._users`，只在启动时读一次、之后每次写都
整文件覆盖。这在单进程下没问题，但一旦用 `gunicorn -w 4` 之类多 worker 跑，
每个 worker 各持一份副本，后写的会静默抹掉别人刚写的对话——而且不会报错，
只是用户发现「刚才聊的内容不见了」。

现在改成「文件即真相 + 跨进程文件锁」：

  * 每次读操作都在锁内重新加载文件，拿到的是最新全量数据；
  * 每次写操作都在锁内「重新加载 → 修改 → 原子替换」，因此多个 worker
    的写入是串行化的，不会互相覆盖；
  * 进程内 `_mtime` 缓存只用来避免同一请求里重复解析大文件。

写入仍是 tmp + os.replace，保证任何时刻崩溃都不会留下半截 JSON。

默认容量（均可用环境变量覆盖）：

  AI_CTX_MAX_MESSAGES  单用户最多保留的消息条数   默认 12（6 轮问答）
  AI_CTX_MAX_CHARS     单用户上下文总字数上限     默认 6000 字
  AI_CTX_MSG_CHARS     单条消息入库前截断长度     默认 900 字
  AI_CTX_MAX_USERS     最多保存的用户数           默认 200（超出按最近活跃淘汰）
  AI_CTX_TTL_DAYS      闲置多久自动过期           默认 7 天

为什么是这些数（依据当前服务器：1.6G 内存 / 33G 可用盘 / DeepSeek 64K 窗口）：
  - 磁盘：200 用户 × 约 6KB ≈ 1.2MB，可忽略。
  - 模型上下文：OP娘 的 system prompt 在「整本注入」时最多 4 万字（约 3 万
    token），再叠加 6000 字历史（约 4500 token），仍在 64K 窗口内留有余量。
  - 超过 6000 字就丢最旧的整轮，保证最近几轮一定完整，不会被腰斩。
"""

import json
import os
import threading
import time

# ── 跨进程文件锁 ────────────────────────────────────────────────
# Linux 用 fcntl.flock；Windows 用 msvcrt.locking。两者都是「整个进程持有」
# 语义，同一进程内再用一把 RLock 串行化线程，避免自己和自己抢文件锁。
try:
    import fcntl
except ImportError:                                  # Windows
    fcntl = None
    import msvcrt


class _FileLock:
    """一个文件的排他锁（跨进程 + 跨线程）。"""

    def __init__(self, path):
        self.path = path
        self._tlock = threading.RLock()
        self._depth = 0
        self._fh = None

    def __enter__(self):
        self._tlock.acquire()
        if self._depth == 0:
            # 目录可能还不存在（首次部署）
            d = os.path.dirname(self.path)
            if d:
                os.makedirs(d, exist_ok=True)
            try:
                self._fh = open(self.path, "a+b")
            except OSError:
                # 锁文件打不开（只读挂载 / 权限不足）：降级为仅线程锁。
                # 单进程部署下语义仍然正确；多进程时退化为无跨进程保护，
                # 但总比整个服务起不来好。
                self._fh = None
                self._depth += 1
                return self
            if fcntl is not None:
                fcntl.flock(self._fh.fileno(), fcntl.LOCK_EX)
            else:
                # msvcrt 的锁是 1 字节粒度，锁文件首字节
                while True:
                    try:
                        self._fh.seek(0)
                        msvcrt.locking(self._fh.fileno(), msvcrt.LK_LOCK, 1)
                        break
                    except OSError:
                        time.sleep(0.02)        # 被占用：轮询（LK_LOCK 最多重试 10 次）
        self._depth += 1
        return self

    def __exit__(self, *exc):
        self._depth -= 1
        if self._depth == 0 and self._fh is not None:
            try:
                if fcntl is not None:
                    fcntl.flock(self._fh.fileno(), fcntl.LOCK_UN)
                else:
                    self._fh.seek(0)
                    msvcrt.locking(self._fh.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            try:
                self._fh.close()
            except OSError:
                pass
            self._fh = None
        self._tlock.release()
        return False

class ContextStore:
    """按用户名保存对话消息列表的小型持久化容器（线程 + 进程安全）。"""

    def __init__(self, path, max_messages=12, max_chars=6000, msg_chars=900,
                 max_users=200, ttl_days=7):
        self.path = path
        self.max_messages = max(2, int(max_messages))
        self.max_chars = max(200, int(max_chars))
        self.msg_chars = max(80, int(msg_chars))
        self.max_users = max(1, int(max_users))
        self.ttl_seconds = max(0, int(ttl_days)) * 86400
        self._lock = threading.RLock()
        self._flock = _FileLock(path + ".lock")
        # 只做「同一请求内避免重复解析」的短缓存，不是数据真相
        self._cache = None
        self._cache_mtime = None
        self._load()          # 启动时校验一次文件可读性（损坏则备份）

    # ────────────────────────── 持久化 ──────────────────────────
    def _read_file(self):
        """读取并解析文件；返回 users dict。调用方必须已持锁。"""
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except FileNotFoundError:
            return {}
        except Exception:
            # 文件损坏：留一份 .corrupt 备份后重新开始，绝不阻塞服务启动
            try:
                os.replace(self.path, self.path + ".corrupt")
            except OSError:
                pass
            return {}
        users = data.get("users") if isinstance(data, dict) else None
        if not isinstance(users, dict):
            return {}
        return {str(k): v for k, v in users.items() if isinstance(v, dict)}

    def _load(self):
        with self._flock:
            self._cache = self._read_file()
            self._cache_mtime = self._mtime()
        self._purge_expired(self._cache)
        return self._cache

    def _mtime(self):
        try:
            return os.path.getmtime(self.path)
        except OSError:
            return None

    def _current(self):
        """持锁状态下拿到最新的全量 users（文件变了就重读）。"""
        mt = self._mtime()
        if self._cache is None or mt != self._cache_mtime:
            self._cache = self._read_file()
            self._cache_mtime = mt
        return self._cache

    def _save(self, users):
        try:
            d = os.path.dirname(self.path)
            if d:
                os.makedirs(d, exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"version": 1, "savedAt": int(time.time()), "users": users},
                          f, ensure_ascii=False, separators=(",", ":"))
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, self.path)
            self._cache = users
            self._cache_mtime = self._mtime()
        except OSError:
            pass   # 落盘失败不影响本轮对话（下次写入再试）

    # ────────────────────────── 内部维护 ──────────────────────────
    def _purge_expired(self, users=None):
        if not self.ttl_seconds:
            return 0
        users = self._cache if users is None else users
        if not users:
            return 0
        cut = time.time() - self.ttl_seconds
        dead = [u for u, v in users.items()
                if float(v.get("updatedAt") or 0) < cut]
        for u in dead:
            users.pop(u, None)
        return len(dead)

    def _evict(self, users):
        overflow = len(users) - self.max_users
        if overflow <= 0:
            return 0
        order = sorted(users.items(), key=lambda kv: float(kv[1].get("updatedAt") or 0))
        for u, _v in order[:overflow]:
            users.pop(u, None)
        return overflow

    def _clip(self, text):
        text = str(text or "")
        if len(text) <= self.msg_chars:
            return text
        return text[:self.msg_chars] + "…（已截断）"

    def _trim(self, msgs):
        while len(msgs) > self.max_messages:
            msgs.pop(0)
        while len(msgs) > 1 and sum(len(m.get("content") or "") for m in msgs) > self.max_chars:
            msgs.pop(0)

    # ────────────────────────── 对外接口 ──────────────────────────
    def get(self, username):
        """返回该用户的消息列表副本（按时间正序）。"""
        u = (username or "").strip()
        if not u:
            return []
        with self._flock:
            with self._lock:
                users = self._current()
                ent = users.get(u) or {}
                return [dict(m) for m in (ent.get("messages") or []) if isinstance(m, dict)]

    def append(self, username, role, content, recs=None, html=None):
        """追加一条消息并立即落盘；返回入库后的消息（被裁剪则为 None）。

        html: 可选，服务端渲染好的展示版（书名带链接）。存下来是为了刷新页面
        回放历史时，与当轮实际看到的完全一致（含「3 轮内不重复」的排除结果）。
        """
        u = (username or "").strip()
        if not u:
            return None
        text = self._clip(content)
        if not text.strip():
            return None
        item = {"role": role, "content": text, "ts": int(time.time())}
        ids = [str(r) for r in (recs or []) if r]
        if ids:
            item["recs"] = list(dict.fromkeys(ids))[:16]
        if html:
            # html 比纯文本大（带锚点/属性），同样要被 msg_chars 约束，
            # 否则「配额按 content 算、盘上按 html 存」两份口径会越走越开。
            item["html"] = str(html)[:self.msg_chars * 3]
        with self._flock:
            with self._lock:
                users = self._current()
                ent = users.setdefault(u, {"updatedAt": 0, "messages": []})
                msgs = ent.setdefault("messages", [])
                msgs.append(item)
                self._trim(msgs)
                ent["updatedAt"] = time.time()
                # 运行期也做过期清理：旧实现只在进程启动时 _purge_expired() 一次，
                # 只要服务不重启，闲置用户的对话就会一直躺在盘上，与页面上
                # 「闲置到期自动清空」的承诺不符。
                self._purge_expired(users)
                self._evict(users)
                self._save(users)
                return item

    def clear(self, username):
        """清空该用户上下文，返回被清掉的条数。"""
        u = (username or "").strip()
        if not u:
            return 0
        with self._flock:
            with self._lock:
                users = self._current()
                ent = users.pop(u, None) or {}
                n = len(ent.get("messages") or [])
                self._save(users)
                return n

    def info(self, username):
        """该用户的用量与上限，供前端提示与 /api/context 返回。"""
        msgs = self.get(username)
        return {
            "count": len(msgs),
            "chars": sum(len(m.get("content") or "") for m in msgs),
            "limits": {
                "maxMessages": self.max_messages,
                "maxChars": self.max_chars,
                "msgChars": self.msg_chars,
                "maxUsers": self.max_users,
                "ttlDays": int(self.ttl_seconds // 86400),
            },
        }

    def users(self):
        """所有用户的概览（本地管理面板用；不含 html，避免把整份对话搬上页面）。"""
        with self._flock:
            with self._lock:
                users = self._current()
                out = []
                for u, v in users.items():
                    msgs = v.get("messages") or []
                    last = ""
                    if msgs:
                        last = (msgs[-1].get("content") or "").replace("\n", " ")[:110]
                    out.append({"username": u, "count": len(msgs),
                                "chars": sum(len(m.get("content") or "") for m in msgs),
                                "updatedAt": int(float(v.get("updatedAt") or 0)),
                                "last": last})
                out.sort(key=lambda x: -x["updatedAt"])
                return out

    def stats(self):
        """全局统计（运维观测用；注意 /health 已不再对外暴露）。"""
        with self._flock:
            with self._lock:
                users = self._current()
                n = len(users)
                msgs = sum(len(v.get("messages") or []) for v in users.values())
                chars = sum(len(m.get("content") or "")
                            for v in users.values() for m in (v.get("messages") or []))
        return {"users": n, "messages": msgs, "chars": chars,
                "maxUsers": self.max_users, "maxChars": self.max_chars,
                "maxMessages": self.max_messages, "ttlDays": int(self.ttl_seconds // 86400)}
