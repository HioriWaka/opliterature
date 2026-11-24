# -*- coding: utf-8 -*-
"""switcher.py — 本地优先 / 云端兜底的单一入口网关（OP娘 /qa/）

它解决的问题：
  浏览器只知道一个地址 —— http://127.0.0.1:5080/qa/
  本地 OP娘（127.0.0.1:5099）活着就转给它；死了就整包透明转发到
  https://www.opliterature.com/qa/ ，用户无感。

为什么要单独写这一层，而不是改 app.py 或 nginx：
  1) 本地 Flask 实例的路由是「无前缀」的（/health /api/chat /static/...），
     /qa 前缀是 nginx 用带尾斜杠的 proxy_pass 剥掉的。本网关对本地也做同样的剥离，
     所以同一份 HTML（APP_BASE=/qa 生成）在两条路上都能用。
  2) 云端 nginx 不该为了「我自己一台电脑」去改 —— 仓库硬规则：
     etc/ 与线上逐字节一致，改线上前先改仓库。本网关纯本地，零云端改动。

依赖：只用标准库（http.client / ThreadingHTTPServer），不装任何包。

用法：
  python switcher.py
  python switcher.py --local-port 5099 --listen-port 5080 --cloud https://www.opliterature.com

登录态（关键）：
  云端 cookie 是 HttpOnly + Secure + host-only（www.opliterature.com），
  浏览器在 127.0.0.1 这个源上根本拿不到、也不会发送它。
  所以本地实例需要你「手工绑定一次」：把浏览器里 www.opliterature.com 的
  session cookie 值写进 cookie 文件，网关在转发给本地时补上 Cookie 头。
  网关只在「转本地」时注入，转云端时用的仍是浏览器自己带的 cookie。
"""
import argparse
import http.client
import json
import mimetypes
import os
import ssl
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade",
}


class Health(object):
    """被动 0 / 主动探测：每 interval 秒 GET 一次本地 /health。"""

    def __init__(self, local_base, interval=5.0, threshold=2, recover=2):
        self.local_base = local_base.rstrip("/")
        self.interval = interval
        self.threshold = threshold
        self.recover = recover
        self._lock = threading.Lock()
        self._ok = False          # 启动时先当「不健康」，探测成功后才切本地
        self._probed = False
        self._fails = 0
        self._oks = 0
        self._last_err = ""
        self._probes = 0
        self._stop = threading.Event()

    def _probe_once(self):
        u = urlsplit(self.local_base)
        conn = None
        try:
            conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=3)
            conn.request("GET", (u.path or "") + "/health",
                         headers={"Accept": "application/json", "Connection": "close"})
            resp = conn.getresponse()
            body = resp.read(4096)
            good = resp.status == 200 and b'"ok"' in body
            err = "" if good else ("http %s" % resp.status)
        except Exception as e:                     # noqa: BLE001
            good, err = False, "%s: %s" % (type(e).__name__, e)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:                  # noqa: BLE001
                    pass
        with self._lock:
            first = not self._probed          # 第一次探测就成功，直接算健康
            self._probes += 1
            self._probed = True
            if good:
                self._oks += 1
                self._fails = 0
                if not self._ok and (first or self._oks >= self.recover):
                    self._ok = True
                    self._last_err = ""
            else:
                self._fails += 1
                self._oks = 0
                self._last_err = err
                if self._ok and self._fails >= self.threshold:
                    self._ok = False

    def start(self):
        self._probe_once()
        t = threading.Thread(target=self._loop, name="health", daemon=True)
        t.start()

    def _loop(self):
        while not self._stop.wait(self.interval):
            self._probe_once()

    def mark_failure(self, why):
        with self._lock:
            self._fails += 1
            self._oks = 0
            self._last_err = why
            if self._ok and self._fails >= self.threshold:
                self._ok = False

    def mark_success(self):
        with self._lock:
            self._oks += 1
            self._fails = 0
            if not self._ok and self._oks >= self.recover:
                self._ok = True

    def is_local(self):
        with self._lock:
            return self._ok

    def snapshot(self):
        with self._lock:
            return {"local_ok": self._ok, "probes": self._probes,
                    "fails": self._fails, "oks": self._oks,
                    "last_err": self._last_err, "probed": self._probed}


class CookieBox(object):
    """从文件读 session cookie 值；文件改了自动重读。值永远不写日志。"""

    def __init__(self, path):
        self.path = path
        self._value = ""
        self._mtime = -1.0
        self._lock = threading.Lock()

    def value(self):
        if not self.path:
            return ""
        try:
            m = os.path.getmtime(self.path)
        except OSError:
            return ""
        with self._lock:
            if m != self._mtime:
                try:
                    with open(self.path, "r", encoding="utf-8") as f:
                        raw = f.read().strip()
                except OSError:
                    raw = ""
                # 允许两种写法：整行直接是值，或 "session=<值>"
                if raw.lower().startswith("session="):
                    raw = raw.split("=", 1)[1].strip()
                self._value = raw
                self._mtime = m
            return self._value


class Handler(BaseHTTPRequestHandler):
    server_version = "opgirl-switch/1.0"
    protocol_version = "HTTP/1.1"

    # ---- 由 main() 注入 ----
    prefix = "/qa"
    health = None
    cookies = None
    local = None      # (scheme, host, port, basepath)
    cloud = None      # (scheme, host, port, basepath)
    cookie_name = "session"
    connect_timeout = 5
    read_timeout = 300
    assets_dir = None   # 本地 /assets/* 的磁盘目录（None = 不提供）

    def log_message(self, fmt, *args):
        sys.stderr.write("[switch] %s - %s\n" % (self.address_string(), fmt % args))

    # ------------------------------------------------------------------
    def do_GET(self):
        self._route()

    do_POST = do_GET
    do_HEAD = do_GET
    do_PUT = do_GET
    do_DELETE = do_GET
    do_OPTIONS = do_GET

    # ------------------------------------------------------------------
    def _route(self):
        raw = urlsplit(self.path)
        path, query = raw.path, raw.query

        if path == "/__switch/status":
            return self._json({"backend": "local" if self.health.is_local() else "cloud",
                               "cloud": self.cloud[1], "local": self.local[1],
                               "cookie_loaded": bool(self.cookies.value()),
                               "health": self.health.snapshot()})

        # /assets/* 是「根路径」静态资源（palette.css / sitenav.css / theme.js / covers）。
        # 模板里写的是 /assets/... 而不是 /qa/assets/...，因为线上由 nginx 根 location
        # 交给 novel-reader:8086 提供。本地网关不代理站点根，只有 /qa 一条路，
        # 不在这里补一手，本地页面就会丢全部配色变量（--surface/--ink/--line 全空），
        # 看起来像 CSS 写错，其实是文件根本没加载到。
        if self.assets_dir and (path == "/assets" or path.startswith("/assets/")):
            return self._serve_asset(path)

        if path == self.prefix:
            return self._redirect(self.prefix + "/" + (("?" + query) if query else ""))
        if not path.startswith(self.prefix + "/"):
            # 只服务挂载点下的路径，别的地方给一句人话
            return self._text(404, "switcher 只服务 %s/ ，请访问 http://127.0.0.1:%d%s/\n"
                              % (self.prefix, self.server.server_port, self.prefix))

        body = self._read_body()
        suffix = path[len(self.prefix):] or "/"      # 例：/static/opgirl.jpg
        qs = ("?" + query) if query else ""

        if self.health.is_local():
            local_path = self.local[3] + suffix + qs
            if self._forward(self.local, local_path, body, inject_cookie=True):
                return
            # 本地连接失败：标记并改走云端（此时一个字节都还没发给浏览器）
            self.health.mark_failure("forward failed")
            self.log_message("local forward failed, falling back to cloud")

        if self._forward(self.cloud, self.cloud[3] + self.prefix + suffix + qs, body,
                         inject_cookie=False):
            return

        self._text(502, "本地与云端都不可用。OP娘暂时离线。\n")

    # ------------------------------------------------------------------
    def _read_body(self):
        if self.command in ("GET", "HEAD", "DELETE", "OPTIONS"):
            return None
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        return self.rfile.read(n) if n > 0 else b""

    def _upstream_headers(self, inject_cookie):
        hdrs = {}
        for k, v in self.headers.items():
            if k.lower() in HOP_BY_HOP or k.lower() in ("host", "content-length"):
                continue
            hdrs[k] = v
        if inject_cookie:
            val = self.cookies.value()
            if val:
                cur = hdrs.get("Cookie", "")
                if self.cookie_name + "=" not in cur:
                    sep = "; " if cur else ""
                    hdrs["Cookie"] = cur + sep + self.cookie_name + "=" + val
        if self.command not in ("GET", "HEAD", "DELETE", "OPTIONS"):
            hdrs["Content-Length"] = str(len(self.body_for_len or b""))
        return hdrs

    # ------------------------------------------------------------------
    def _forward(self, target, path, body, inject_cookie):
        scheme, host, port, _ = target
        self.body_for_len = body
        conn = None
        try:
            if scheme == "https":
                ctx = ssl.create_default_context()
                conn = http.client.HTTPSConnection(host, port, timeout=self.connect_timeout,
                                                   context=ctx)
            else:
                conn = http.client.HTTPConnection(host, port, timeout=self.connect_timeout)
            headers = self._upstream_headers(inject_cookie)
            # 本地：保留浏览器原始 Host —— app.py 的 _same_origin() 要求
            # Origin 的 netloc 等于 request.host，改 Host 会让所有 POST 403。
            # 云端：必须用真名，nginx 的 server_name 与证书都对不上就不行。
            if target is self.local:
                headers["Host"] = self.headers.get("Host") or (
                    host if port in (80, 443) else "%s:%d" % (host, port))
            else:
                headers["Host"] = host if port in (80, 443) else "%s:%d" % (host, port)
            conn.connect()
            conn.sock.settimeout(self.read_timeout)      # SSE 要长，别被 5 秒掐断
            conn.request(self.command, path, body=body, headers=headers)
            resp = conn.getresponse()
        except Exception as e:                           # noqa: BLE001
            if conn is not None:
                try:
                    conn.close()
                except Exception:                        # noqa: BLE001
                    pass
            self.log_message("upstream %s:%d error: %s: %s", host, port, type(e).__name__, e)
            return False

        try:
            self.send_response_only(resp.status, resp.reason)
            for k, v in resp.getheaders():
                lk = k.lower()
                if lk in HOP_BY_HOP or lk in ("content-length", "date", "server"):
                    continue
                self.send_header(k, v)
            self.send_header("X-Opgirl-Backend", "local" if target is self.local else "cloud")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            if self.command != "HEAD":
                reader = getattr(resp, "read1", None) or resp.read
                while True:
                    chunk = reader(4096)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            try:
                conn.close()
            except Exception:                            # noqa: BLE001
                pass
        return True

    # ------------------------------------------------------------------
    def _serve_asset(self, path):
        """本地直出 /assets/*。找不到就回落到云端（线上站点根有这份资源）。"""
        rel = path[len("/assets"):].lstrip("/")
        full = os.path.normpath(os.path.join(self.assets_dir, rel.replace("/", os.sep)))
        root = os.path.normpath(self.assets_dir)
        # 目录穿越防御：解析后的绝对路径必须还在 assets 目录下
        if rel and (full == root or full.startswith(root + os.sep)) and os.path.isfile(full):
            try:
                with open(full, "rb") as fh:
                    data = fh.read()
            except OSError as e:
                self.log_message("asset read failed %s: %s", full, e)
            else:
                ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
                if ctype.startswith("text/") or ctype in ("application/javascript", "image/svg+xml"):
                    ctype += "; charset=utf-8"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "public, max-age=300")
                self.send_header("X-Opgirl-Backend", "local-static")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
        # 本地没有这份资源（例如线上才有的封面）：交给云端，别让页面整片 404
        if self._forward(self.cloud, self.cloud[3] + path, None, inject_cookie=False):
            return
        self._text(404, "not found: %s\n" % path)

    # ------------------------------------------------------------------
    def _json(self, obj):
        data = json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        self.wfile.write(data)

    def _text(self, code, msg):
        data = msg.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if self.command != "HEAD":
            self.wfile.write(data)

    def _redirect(self, to):
        self.send_response(301)
        self.send_header("Location", to)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True


def _split(url):
    u = urlsplit(url)
    scheme = u.scheme or "http"
    port = u.port or (443 if scheme == "https" else 80)
    return (scheme, u.hostname, port, (u.path or "").rstrip("/"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--listen-host", default="127.0.0.1")
    ap.add_argument("--listen-port", type=int, default=5080)
    ap.add_argument("--local", default="http://127.0.0.1:5099")
    ap.add_argument("--cloud", default="https://www.opliterature.com")
    ap.add_argument("--prefix", default="/qa")
    ap.add_argument("--assets-dir", default=None,
                    help="本地静态资源目录（默认取仓库 opt/novel-reader/assets；传空串则不提供）")
    ap.add_argument("--cookie-file", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), ".session-cookie"))
    ap.add_argument("--cookie-name", default="session")
    ap.add_argument("--health-interval", type=float, default=5.0)
    ap.add_argument("--fail-threshold", type=int, default=2)
    ap.add_argument("--recover-threshold", type=int, default=2)
    args = ap.parse_args()

    health = Health(args.local, args.health_interval,
                    args.fail_threshold, args.recover_threshold)
    Handler.prefix = args.prefix.rstrip("/")
    Handler.health = health
    Handler.cookies = CookieBox(args.cookie_file)
    Handler.local = _split(args.local)
    Handler.cloud = _split(args.cloud)
    Handler.cookie_name = args.cookie_name

    # 默认目录：<仓库根>/opt/novel-reader/assets
    # 本文件在 <仓库根>/proposals/local-opgirl-failover/ 下，往上三层就是仓库根。
    ad = args.assets_dir
    if ad is None:
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        ad = os.path.join(root, "opt", "novel-reader", "assets")
    Handler.assets_dir = os.path.abspath(ad) if ad else None
    if Handler.assets_dir and not os.path.isdir(Handler.assets_dir):
        sys.stderr.write("[switch] assets dir not found, /assets/* will go to cloud: %s\n"
                         % Handler.assets_dir)
        Handler.assets_dir = None

    health.start()
    httpd = ThreadingHTTPServer((args.listen_host, args.listen_port), Handler)
    httpd.daemon_threads = True
    sys.stdout.write("SWITCHER_READY http://%s:%d%s/  local=%s  cloud=%s  local_ok=%s cookie=%s assets=%s\n"
                     % (args.listen_host, args.listen_port, Handler.prefix,
                        args.local, args.cloud, health.is_local(),
                        bool(Handler.cookies.value()), Handler.assets_dir or "-"))
    sys.stdout.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
