# -*- coding: utf-8 -*-
"""prolink.py — 云端实例到「本地 OP娘」的链路管理（专给 pro 模式用）

背景：
  站点上 OP娘 有两个模式，落到两个不同的后端：
    flash —— 云端本机这份实例（就是原来那个网页 OP娘）
    pro   —— 用户自己电脑上跑的那份实例（上下文 80 条 / 能读图 / 大额度）

  pro 的流量要「云端 → 隧道 → 用户电脑」。云端必须知道对面到底活没活着，
  否则用户点了 pro 只能看到一次超时，而不是一句「pro 不可用」。

这个模块只做两件事：
  1) 后台线程定期 GET <upstream>/health，维护一个 ok 标志（连续失败 N 次才判死，
     避免一次抖动就宣布不可用）；
  2) 记录「上一次被本地调用是什么时候」，本地控制台拿它来证明隧道是通的。

转发本身不在这里（要碰 Flask 的 request/Response），在 app.py 的 _proxy_to_local()。
依赖：只用标准库。
"""
import json
import threading
import time
import urllib.error
import urllib.request


class ProLink(object):
    """到本地实例的健康探测 + 最近调用记录。"""

    def __init__(self, base, interval=10.0, threshold=2, recover=1, timeout=3.0):
        self.base = (base or "").rstrip("/")
        self.interval = max(2.0, float(interval))
        self.threshold = max(1, int(threshold))
        self.recover = max(1, int(recover))
        self.timeout = max(1.0, float(timeout))
        self._lock = threading.Lock()
        self._ok = False          # 启动先当不可用，探到一次成功才亮
        self._probed = False
        self._fails = 0
        self._oks = 0
        self._probes = 0
        self._last_err = ""
        self._latency = 0.0
        self._checked_at = 0.0
        self._last_seen = 0.0     # 上一次真的代理成功的时间
        self._seen_count = 0
        self.remote = {}          # 对面自报的模式额度（通了才取，用来显示真实条数）
        self._remote_at = 0.0     # 上次成功取到 remote 的时间
        self._stop = threading.Event()

    # ------------------------------------------------------------------
    def _probe_once(self):
        t0 = time.time()
        url = self.base + "/health"
        ok, err = False, ""
        try:
            req = urllib.request.Request(url, headers={
                "Accept": "application/json", "User-Agent": "opgirl-prolink/1.0"})
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                body = resp.read(512) or b""
                ok = resp.status == 200 and b'"ok"' in body
                if not ok:
                    err = "http %s" % resp.status
        except urllib.error.HTTPError as e:
            err = "http %s" % e.code
        except Exception as e:                      # noqa: BLE001
            err = "%s: %s" % (type(e).__name__, e)
        dt = (time.time() - t0) * 1000.0
        with self._lock:
            first = not self._probed
            self._probed = True
            self._probes += 1
            self._checked_at = time.time()
            if ok:
                self._oks += 1
                self._fails = 0
                self._latency = dt
                self._last_err = ""
                if not self._ok and (first or self._oks >= self.recover):
                    self._ok = True
            else:
                self._fails += 1
                self._oks = 0
                self._last_err = err
                if self._ok and self._fails >= self.threshold:
                    self._ok = False

    def probe_now(self):
        """同步探一次（只在「当前判死、但用户正要点 pro」时调用，最多等 3 秒）。
        没有这个，本地刚起来时后台线程还没轮到，用户会先看到一次假的「不可用」。"""
        self._probe_once()
        return self.ok()

    def fetch_remote_modes(self):
        """取对面 /api/modes，记下它真实的 pro 额度（本地是 80 条，云端是 12 条）。

        没有这一步，云端只能写死自己的数字，切到 pro 时额度条会骗人。
        取不到不算错——上一次取到的继续用。
        """
        try:
            req = urllib.request.Request(self.base + "/api/modes", headers={
                "Accept": "application/json", "User-Agent": "opgirl-prolink/1.0"})
            with urllib.request.urlopen(req, timeout=self.timeout + 2) as resp:
                body = resp.read(65536) or b""
            d = json.loads(body.decode("utf-8"))
            if isinstance(d, dict) and d.get("ok"):
                with self._lock:
                    self.remote = d
                    self._remote_at = time.time()
                return d
        except Exception:                     # noqa: BLE001
            pass
        return None

    def start(self):
        t = threading.Thread(target=self._loop, name="prolink", daemon=True)
        t.start()

    def _loop(self):
        # 第一次探测也放线程里：绝不能让云端启动时卡在「等本地 3 秒」
        while not self._stop.wait(0.2 if self._probes == 0 else self.interval):
            self._probe_once()
            # 探通了顺带把对面的真实额度取回来（60 秒一次就够：那是用户
            # 改 start-local.ps1 才会变的数字，不是每轮都在动的状态）。
            # 不取的话云端只能拿自己的 24 条去显示 pro，切过去额度条就是错的。
            if self.ok() and (time.time() - self._remote_at) > 60.0:
                self.fetch_remote_modes()

    # ------------------------------------------------------------------
    def mark_failure(self, why=""):
        with self._lock:
            self._fails += 1
            self._oks = 0
            if why:
                self._last_err = why
            if self._ok and self._fails >= self.threshold:
                self._ok = False

    def touch(self):
        """一次成功的代理，说明链路是通的。"""
        with self._lock:
            self._ok = True
            self._fails = 0
            self._oks = max(self._oks, self.recover)
            self._last_seen = time.time()
            self._seen_count += 1

    def ok(self):
        with self._lock:
            return bool(self._ok)

    def snapshot(self):
        with self._lock:
            return {
                "ok": self._ok,
                "probed": self._probed,
                "probes": self._probes,
                "fails": self._fails,
                "lastErr": self._last_err,
                "latencyMs": int(self._latency),
                "checkedAgo": int(time.time() - self._checked_at) if self._checked_at else None,
                "lastSeenAgo": int(time.time() - self._last_seen) if self._last_seen else None,
                "hits": self._seen_count,
                "remote": self.remote,
            }
