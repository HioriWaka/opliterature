# -*- coding: utf-8 -*-
"""统一日志配置：控制台 + 按天轮转的日志文件。

默认行为：
  - 日志文件：<项目根>/logs/app.log，每天 0 点轮转，保留 14 天，UTF-8 编码
  - 控制台：同步输出 INFO 及以上
  - 级别：INFO

可用环境变量覆盖：
  LOG_LEVEL     DEBUG / INFO（默认）/ WARNING / ERROR
  LOG_DIR       日志目录（默认 <项目根>/logs）
  LOG_CONSOLE   是否输出到控制台：1（默认）/ 0
  LOG_KEEP      轮转保留天数（默认 14）

用法：
  from logutil import setup_logging, get_logger, ev
  setup_logging()
  log = get_logger("room")
  log.info(ev("房间创建", code=code, host=name))
"""
import logging
import logging.handlers
import os
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_LOG_DIR = os.path.join(BASE, "logs")

ROOT_NAME = "tagbattle"
FMT = "%(asctime)s | %(levelname)-5s | %(name)-12s | %(message)s"
DATEFMT = "%Y-%m-%d %H:%M:%S"

_setup_done = False
_log_dir = DEFAULT_LOG_DIR


def setup_logging():
    """配置根 logger（幂等，重复调用无副作用）。"""
    global _setup_done, _log_dir

    level_name = (os.environ.get("LOG_LEVEL") or "INFO").upper()
    level = getattr(logging, level_name, logging.INFO)
    _log_dir = os.environ.get("LOG_DIR") or DEFAULT_LOG_DIR
    keep = int(os.environ.get("LOG_KEEP") or 14)
    console = (os.environ.get("LOG_CONSOLE") or "1") != "0"

    if _setup_done:
        return logging.getLogger(ROOT_NAME)

    fmt = logging.Formatter(FMT, datefmt=DATEFMT)

    root = logging.getLogger(ROOT_NAME)
    root.setLevel(level)
    root.propagate = False

    # 按天轮转的文件日志。目录不可写时（只读挂载、容器、权限问题）降级为
    # 只输出控制台，而不是让整个进程在 import 阶段就崩掉 —— 日志写不进去
    # 不应该导致服务起不来。
    try:
        os.makedirs(_log_dir, exist_ok=True)
        file_path = os.path.join(_log_dir, "app.log")
        fh = logging.handlers.TimedRotatingFileHandler(
            file_path, when="midnight", interval=1, backupCount=keep, encoding="utf-8"
        )
        fh.suffix = "%Y-%m-%d"
        fh.setFormatter(fmt)
        fh.setLevel(level)
        root.addHandler(fh)
    except OSError:
        _log_dir = ""
        root.propagate = True
        print("[logutil] 日志目录不可写，降级为仅控制台输出：%r" % (_log_dir or DEFAULT_LOG_DIR),
              file=sys.stderr)
        root.propagate = False

    # 控制台
    if console:
        ch = logging.StreamHandler(sys.stdout)
        ch.setFormatter(fmt)
        ch.setLevel(level)
        # Windows 控制台中文：尽量不因编码问题中断整个请求
        try:
            ch.stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
        root.addHandler(ch)

    _setup_done = True
    return root


def get_logger(name="app"):
    """获取子 logger，例如 get_logger("room") -> tagbattle.room"""
    if not _setup_done:
        setup_logging()
    return logging.getLogger(f"{ROOT_NAME}.{name}")


def log_path():
    """当前日志文件路径（README / 启动横幅用）"""
    return os.path.join(_log_dir, "app.log")


def ev(event, **fields):
    """把事件名与字段拼成一行日志文本：event | k=v k=v"""
    if not fields:
        return event
    parts = []
    for k, v in fields.items():
        if v is None:
            v = "-"
        parts.append(f"{k}={v}")
    return f"{event} | " + " ".join(parts)
