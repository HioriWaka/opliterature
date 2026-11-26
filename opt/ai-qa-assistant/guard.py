# -*- coding: utf-8 -*-
"""
OP娘 服务守卫（熔断 / 保护模式）
================================
目的：在「快要 OOM」或「服务器出问题」时，先把**回答接口**停掉，
      而不是让 gunicorn 被 OOM killer 杀掉。

为什么需要它
------------
实测（2026-11）：进程常驻约 78 MB，其中 60 MB 是书库 + BM25 索引，
跟对话历史无关；contexts.json 顶格（200 用户 × 24 条 × 12000 字）也就
7.5 MB 文件 / 7.2 MB 内存。也就是说内存危机不会来自「聊得太长」，
而会来自突发并发、图片 base64、或系统里别的东西吃掉了内存。

一旦真的吃满，内核 OOM killer 直接 SIGKILL gunicorn worker：
  * 用户看到的是「连接被重置」，nginx 记 502/504；
  * /usr/local/bin/novel-reader-watchdog.sh 探到 5077 非 2xx，立刻
    systemctl restart ai-qa-assistant；
  * 进程刚起来，排队的请求又把它打满 —— 重启风暴，谁也说不清是谁的错。
本模块在应用层提前踩刹车，把这件事变成「一句中文说明 + 503」，并且
指标恢复后自动解除，不需要人守着。

保护模式下的行为（「原本的前端页面保留」）
------------------------------------------
  * 停用：/api/chat、/api/upload —— 一切会放大内存的写接口；
  * 保留：页面外壳、静态资源、/api/context（读历史）、/api/context/clear、
          /api/modes、/health。
  用户照样打得开页面、看得见自己的额度条和历史记录，只是发不出新问题，
  页面上会多一条说明「为什么停、大概多久」。

触发的信号（任一满足即停用）
----------------------------
  manual   data/guard.stop 文件存在 —— 运维手动停用，不自动恢复
  memory   可用内存 < AI_GUARD_MIN_AVAIL_MB（默认 150 MB）
  disk     存档盘剩余 < AI_GUARD_MIN_DISK_MB（默认 300 MB）
  rss      本进程 RSS > AI_GUARD_MAX_RSS_MB（默认 0 = 关闭）
  upstream 上游模型在 AI_GUARD_UPSTREAM_WINDOW 秒内失败
           >= AI_GUARD_UPSTREAM_FAILS 次（默认 300 秒内 6 次）

恢复（滞回 + 静默期，避免「刚放开又被打满」的抖动）
--------------------------------------------------
  memory   可用内存回到 AI_GUARD_RECOVER_AVAIL_MB（默认 320 MB）以上，
           并连续保持 AI_GUARD_RECOVER_HOLD 秒（默认 60）
  disk     剩余回到 min_disk 的 2 倍以上，并保持同样时长
  rss      RSS 回到上限的 80% 以下，并保持同样时长
  upstream 最后一次失败之后满 window 秒没有新的失败
  manual   删掉 data/guard.stop

设计约束
--------
  * 只用标准库，不新增依赖（服务器 venv 里没有 psutil；有则用它，没有就走
    /proc，两边都不行就「没有这个信号」，绝不让守卫把服务搞挂）；
  * check() 永不抛异常：守卫自己出错时**放行**（可用性优先）；
  * 采样默认 5 秒一次并缓存，8 个 gunicorn 线程不会把 /proc/meminfo 读爆；
  * 只在状态变化时落盘 data/guard.json，正常时不写盘；
  * /health 的 status 永远是 "ok"：watchdog 把非 2xx 当成「服务挂了」会重启，
    而保护模式恰恰是要避免重启。
"""

import json
import os
import shutil
import threading
import time
from collections import deque

MB = 1048576.0

# 给用户看的话：不出现「内存 / OOM / 熔断」这类词，也不解释内部实现，
# 只说「为什么现在不能问」和「大概多久」。
MESSAGES = {
    "manual": "OP娘 正在维护中，暂时不能回答问题。页面和历史记录都还在，"
              "恢复后会照常接着聊。",
    "memory": "OP娘 的服务器有点喘不过气（内存紧张），先暂停回答避免整站被拖垮。"
              "页面和历史记录都还在，通常几分钟内会自动恢复。",
    "disk": "OP娘 的存档盘快满了，先暂停回答避免写坏记录。"
            "页面和历史记录都还在，清理后会自动恢复。",
    "rss": "OP娘 的进程占用异常，先暂停回答避免崩溃。"
           "页面和历史记录都还在，自动恢复后会照常接着聊。",
    "upstream": "OP娘 背后的大模型连续出错，先暂停回答免得大家白等。"
                "页面和历史记录都还在，稍后会自动重试。",
}
RETRY_AFTER = 30


def _mem_available_mb():
    """可用内存（MB）。Linux 读 /proc/meminfo 的 MemAvailable，其余退化到 psutil。"""
    try:
        with open("/proc/meminfo", "r", encoding="ascii", errors="ignore") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) / 1024.0
    except (OSError, ValueError, IndexError):
        pass
    try:
        import psutil
        return psutil.virtual_memory().available / MB
    except Exception:
        return None


def _rss_mb():
    """本进程常驻内存（MB）。"""
    try:
        with open("/proc/self/statm", "r", encoding="ascii") as f:
            pages = int(f.read().split()[1])
        return pages * float(os.sysconf("SC_PAGE_SIZE")) / MB
    except (OSError, ValueError, IndexError, AttributeError):
        pass
    try:
        import psutil
        return psutil.Process(os.getpid()).memory_info().rss / MB
    except Exception:
        return None


def _disk_free_mb(path):
    try:
        return shutil.disk_usage(path).free / MB
    except OSError:
        return None


def _env_bool(name, default=True):
    v = str(os.environ.get(name, "1" if default else "0")).strip().lower()
    return v not in ("0", "false", "off", "no", "")


def _env_num(name, default, cast=float):
    try:
        return cast(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        return default


class Guard:
    """熔断器本体。一个进程一个实例，线程安全。"""

    def __init__(self, data_dir, enabled=True,
                 min_avail_mb=150.0, recover_avail_mb=320.0,
                 min_disk_mb=300.0, max_rss_mb=0.0,
                 upstream_max_fails=6, upstream_window=300.0,
                 recover_hold=60.0, sample_interval=5.0):
        self.data_dir = data_dir
        self.enabled = bool(enabled)
        self.min_avail_mb = float(min_avail_mb)
        self.recover_avail_mb = float(max(recover_avail_mb, min_avail_mb))
        self.min_disk_mb = float(min_disk_mb)
        self.max_rss_mb = float(max_rss_mb)
        self.upstream_max_fails = int(max(upstream_max_fails, 2))
        # 窗口下限 5 秒：防止误配成 1 秒后「一次抖动就熔断、下一秒又放开」
        # 的抖动循环。冒烟测试里会直接改这个属性来压缩时间。
        self.upstream_window = float(max(upstream_window, 5.0))
        self.recover_hold = float(max(recover_hold, 0.0))
        self.sample_interval = float(max(sample_interval, 1.0))

        self.state_file = os.path.join(data_dir, "guard.json")
        self.stop_file = os.path.join(data_dir, "guard.stop")

        self._lock = threading.RLock()
        self._suspended = False
        self._kind = ""
        self._reason = ""
        self._since = 0.0
        self._healthy_since = 0.0

        self._fails = deque()
        self._last_fail_at = 0.0

        self._metrics = {}
        self._metrics_at = 0.0

        try:
            os.makedirs(data_dir, exist_ok=True)
        except OSError:
            pass

    # ────────────────────────── 采样 ──────────────────────────
    def metrics(self, now=None):
        """当前指标（缓存 sample_interval 秒）。取不到的信号就给 None。"""
        now = time.time() if now is None else now
        with self._lock:
            if self._metrics and (now - self._metrics_at) < self.sample_interval:
                return self._metrics
            m = {
                "memAvailableMB": _mem_available_mb(),
                "rssMB": _rss_mb(),
                "diskFreeMB": _disk_free_mb(self.data_dir),
                "upstreamFails": len(self._fails),
            }
            self._metrics = m
            self._metrics_at = now
            return m

    # ────────────────────────── 上游失败计数 ──────────────────────────
    def _prune_fails(self, now):
        cut = now - self.upstream_window
        while self._fails and self._fails[0] < cut:
            self._fails.popleft()

    def note_upstream_ok(self):
        """上游成功一次：清空失败窗口（偶发单次失败不该累积成熔断）。"""
        try:
            with self._lock:
                self._fails.clear()
        except Exception:
            pass

    def note_upstream_fail(self):
        """上游失败一次：累计到阈值就进入 upstream 保护模式。"""
        try:
            now = time.time()
            with self._lock:
                self._prune_fails(now)
                self._fails.append(now)
                self._last_fail_at = now
                if len(self._fails) >= self.upstream_max_fails:
                    self._trip("upstream", "上游模型连续失败 %d 次" % len(self._fails), now)
        except Exception:
            pass

    # ────────────────────────── 核心判断 ──────────────────────────
    def check(self):
        """返回状态字典。永不抛异常：出错时按「正常」放行。"""
        try:
            return self._check(time.time())
        except Exception:
            return self._state_dict(now=time.time())

    def state(self):
        """只读当前状态（会顺带做一次判断，保证前端看到的是最新的）。"""
        return self.check()

    def _check(self, now):
        with self._lock:
            if not self.enabled:
                return self._state_dict(now=now)
            m = self.metrics(now)
            self._prune_fails(now)

            # 1) 手动停用：优先级最高，且**唯一的解除方式就是删掉这个文件**
            if os.path.exists(self.stop_file):
                self._trip("manual", "运维手动停用", now)
                return self._state_dict(now=now)
            if self._suspended and self._kind == "manual":
                # 文件已经删了：立刻解除。manual 不是「危险指标」，没有滞回可言。
                self._clear(now)

            # 2) 触发条件
            mem = m.get("memAvailableMB")
            if mem is not None and mem < self.min_avail_mb:
                self._trip("memory", "可用内存 %.0f MB（阈值 %.0f MB）"
                           % (mem, self.min_avail_mb), now)
                return self._state_dict(now=now)
            disk = m.get("diskFreeMB")
            if disk is not None and disk < self.min_disk_mb:
                self._trip("disk", "存档盘剩余 %.0f MB（阈值 %.0f MB）"
                           % (disk, self.min_disk_mb), now)
                return self._state_dict(now=now)
            rss = m.get("rssMB")
            if self.max_rss_mb > 0 and rss is not None and rss > self.max_rss_mb:
                self._trip("rss", "进程内存 %.0f MB（上限 %.0f MB）"
                           % (rss, self.max_rss_mb), now)
                return self._state_dict(now=now)
            if len(self._fails) >= self.upstream_max_fails:
                self._trip("upstream", "上游模型连续失败 %d 次" % len(self._fails), now)
                return self._state_dict(now=now)

            # 3) 恢复判断（手动停用不在此列）
            if self._suspended and self._kind != "manual":
                if self._recovered(now, m):
                    if not self._healthy_since:
                        self._healthy_since = now
                    # 注意是 if 而不是 elif：recover_hold=0（测试 / 手动放行）
                    # 时要在「第一次看到健康」的这一次调用里就解除，
                    # 否则必须多轮询一次才放开，看起来像「熔断了就不回来」。
                    if now - self._healthy_since >= self.recover_hold:
                        self._clear(now)
                else:
                    self._healthy_since = 0.0
            return self._state_dict(now=now)

    def _recovered(self, now, m):
        kind = self._kind
        if kind == "memory":
            mem = m.get("memAvailableMB")
            return mem is not None and mem >= self.recover_avail_mb
        if kind == "disk":
            disk = m.get("diskFreeMB")
            return disk is not None and disk >= max(self.min_disk_mb * 2.0,
                                                    self.min_disk_mb + 200.0)
        if kind == "rss":
            rss = m.get("rssMB")
            return rss is not None and rss <= self.max_rss_mb * 0.8
        if kind == "upstream":
            return (not self._fails) and (now - self._last_fail_at >= self.upstream_window)
        return False

    def _trip(self, kind, reason, now):
        if self._suspended and self._kind == kind:
            return
        was = self._suspended
        self._suspended = True
        self._kind = kind
        self._reason = reason
        if not was:
            self._since = now
        self._healthy_since = 0.0
        self._persist()

    def _clear(self, now):
        if not self._suspended:
            return
        self._suspended = False
        self._kind = ""
        self._reason = ""
        self._since = 0.0
        self._healthy_since = 0.0
        self._persist()

    # ────────────────────────── 对外状态 ──────────────────────────
    def _state_dict(self, now=None):
        now = time.time() if now is None else now
        m = self._metrics or {}
        return {
            "suspended": bool(self._suspended),
            "kind": self._kind,
            "reason": self._reason,
            "message": MESSAGES.get(self._kind, "") if self._suspended else "",
            "since": int(self._since or 0),
            "elapsed": int(now - self._since) if self._suspended and self._since else 0,
            "retryAfter": RETRY_AFTER,
            "thresholds": {
                "minAvailMB": self.min_avail_mb,
                "recoverAvailMB": self.recover_avail_mb,
                "minDiskMB": self.min_disk_mb,
                "maxRssMB": self.max_rss_mb,
                "upstreamFails": self.upstream_max_fails,
                "upstreamWindowSec": int(self.upstream_window),
            },
            # 指标给运维看（/health 会带上一份精简版），前端不展示数字
            "metrics": {k: (None if v is None else round(float(v), 1))
                        for k, v in m.items()},
        }

    def _persist(self):
        """状态变化才写盘，正常时完全不碰磁盘（避免和对话上下文抢锁）。"""
        try:
            body = {
                "suspended": self._suspended,
                "kind": self._kind,
                "reason": self._reason,
                "since": int(self._since or 0),
                "updatedAt": int(time.time()),
            }
            tmp = self.state_file + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(body, f, ensure_ascii=False, separators=(",", ":"))
            os.replace(tmp, self.state_file)
        except OSError:
            pass


def from_env(data_dir):
    """按环境变量装配（app.py 只调这一个）。"""
    return Guard(
        data_dir,
        enabled=_env_bool("AI_GUARD_ENABLED", True),
        min_avail_mb=_env_num("AI_GUARD_MIN_AVAIL_MB", 150.0),
        recover_avail_mb=_env_num("AI_GUARD_RECOVER_AVAIL_MB", 320.0),
        min_disk_mb=_env_num("AI_GUARD_MIN_DISK_MB", 300.0),
        max_rss_mb=_env_num("AI_GUARD_MAX_RSS_MB", 0.0),
        upstream_max_fails=_env_num("AI_GUARD_UPSTREAM_FAILS", 6, int),
        upstream_window=_env_num("AI_GUARD_UPSTREAM_WINDOW", 300.0),
        recover_hold=_env_num("AI_GUARD_RECOVER_HOLD", 60.0),
        sample_interval=_env_num("AI_GUARD_SAMPLE_SEC", 5.0),
    )
