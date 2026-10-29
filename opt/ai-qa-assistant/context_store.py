# -*- coding: utf-8 -*-
"""
OP娘 对话上下文存储（按用户）
================================
每位登录用户的对话上下文各自一份，落盘在 data/contexts.json：
进程内 RLock 读写、tmp + os.replace 原子替换、文件权限 600。

默认容量（均可用环境变量覆盖）：

  AI_CTX_MAX_MESSAGES  单用户最多保留的消息条数   默认 12（6 轮问答）
  AI_CTX_MAX_CHARS     单用户上下文总字数上限     默认 6000 字
  AI_CTX_MSG_CHARS     单条消息入库前截断长度     默认 900 字
  AI_CTX_MAX_USERS     最多保存的用户数           默认 200（超出按最近活跃淘汰）
  AI_CTX_TTL_DAYS      闲置多久自动过期           默认 30 天

为什么是这些数（依据当前服务器：1.6G 内存 / 33G 可用盘 / DeepSeek 64K 窗口）：
  - 磁盘：200 用户 × 约 6KB ≈ 1.2MB，可忽略；进程内常驻同样在 MB 级。
  - 模型上下文：OP娘 的 system prompt 在「整本注入」时最多 4 万字（约 3 万
    token），再叠加 6000 字历史（约 4500 token），仍在 64K 窗口内留有余量。
  - 超过 6000 字就丢最旧的整轮，保证最近几轮一定完整，不会被腰斩。
"""

import json
import os
import threading
import time


class ContextStore:
    """按用户名保存对话消息列表的小型持久化容器（线程安全）。"""

    def __init__(self, path, max_messages=12, max_chars=6000, msg_chars=900,
                 max_users=200, ttl_days=30):
        self.path = path
        self.max_messages = max(2, int(max_messages))
        self.max_chars = max(200, int(max_chars))
        self.msg_chars = max(80, int(msg_chars))
        self.max_users = max(1, int(max_users))
        self.ttl_seconds = max(0, int(ttl_days)) * 86400
        self._lock = threading.RLock()
        self._users = {}
        self._load()

    # ────────────────────────── 持久化 ──────────────────────────
    def _load(self):
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            users = data.get("users") if isinstance(data, dict) else None
            if isinstance(users, dict):
                self._users = {str(k): v for k, v in users.items() if isinstance(v, dict)}
        except FileNotFoundError:
            self._users = {}
        except Exception:
            # 文件损坏：留一份 .corrupt 备份后重新开始，绝不阻塞服务启动
            try:
                os.replace(self.path, self.path + ".corrupt")
            except OSError:
                pass
            self._users = {}
        with self._lock:
            self._purge_expired()

    def _save(self):
        try:
            d = os.path.dirname(self.path)
            if d:
                os.makedirs(d, exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"version": 1, "savedAt": int(time.time()), "users": self._users},
                          f, ensure_ascii=False, separators=(",", ":"))
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, self.path)
        except OSError:
            pass   # 落盘失败不影响本轮对话（内存里仍有，下次写入再试）

    # ────────────────────────── 内部维护 ──────────────────────────
    def _purge_expired(self):
        if not self.ttl_seconds:
            return 0
        cut = time.time() - self.ttl_seconds
        dead = [u for u, v in self._users.items()
                if float(v.get("updatedAt") or 0) < cut]
        for u in dead:
            self._users.pop(u, None)
        return len(dead)

    def _evict(self):
        overflow = len(self._users) - self.max_users
        if overflow <= 0:
            return 0
        order = sorted(self._users.items(), key=lambda kv: float(kv[1].get("updatedAt") or 0))
        for u, _v in order[:overflow]:
            self._users.pop(u, None)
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
        with self._lock:
            ent = self._users.get(u) or {}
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
            item["html"] = str(html)
        with self._lock:
            ent = self._users.setdefault(u, {"updatedAt": 0, "messages": []})
            msgs = ent.setdefault("messages", [])
            msgs.append(item)
            self._trim(msgs)
            ent["updatedAt"] = time.time()
            self._evict()
            self._save()
            return item

    def clear(self, username):
        """清空该用户上下文，返回被清掉的条数。"""
        u = (username or "").strip()
        if not u:
            return 0
        with self._lock:
            ent = self._users.pop(u, None) or {}
            n = len(ent.get("messages") or [])
            self._save()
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

    def stats(self):
        """全局统计，供 /health 观测。"""
        with self._lock:
            users = len(self._users)
            msgs = sum(len(v.get("messages") or []) for v in self._users.values())
            chars = sum(len(m.get("content") or "")
                        for v in self._users.values() for m in (v.get("messages") or []))
        try:
            size = os.path.getsize(self.path)
        except OSError:
            size = 0
        return {"users": users, "messages": msgs, "chars": chars, "fileBytes": size,
                "maxUsers": self.max_users, "maxChars": self.max_chars,
                "maxMessages": self.max_messages, "ttlDays": int(self.ttl_seconds // 86400)}
