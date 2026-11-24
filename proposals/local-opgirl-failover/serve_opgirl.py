# -*- coding: utf-8 -*-
"""serve_opgirl.py — 本地跑 OP娘 的生产化外壳（不依赖 gunicorn / waitress）

为什么需要它：
  本机 pip install waitress / gunicorn 全部失败（sandbox 拦截写 site-packages），
  而 app.py 末尾的 __main__ 用的是 app.run()：日志吵、Ctrl+C 时偶发不退出、
  没有就绪信号。这里直接用 werkzeug 自带的 make_server(threaded=True) ——
  和 app.run() 是同一个服务器实现，但可以自己控制生命周期。

用法：
  set PORT=5099 & set HOST=127.0.0.1 & python serve_opgirl.py
  或  python serve_opgirl.py --port 5099 --host 127.0.0.1

退出码：0 = 正常退出；1 = 启动失败（端口占用 / import 失败）。
"""
import argparse
import os
import signal
import sys
import threading

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", "5099")))
    ap.add_argument("--ready-file", default="",
                    help="启动成功后把 PID 写进这个文件，供守护脚本判断就绪")
    ap.add_argument("--app-dir", default="",
                    help="opt/ai-qa-assistant 的绝对路径；本脚本不在那个目录，必须显式加进 sys.path")
    args = ap.parse_args()

    # Python 只把「脚本所在目录」放进 sys.path，不认 Start-Process 的 WorkingDirectory。
    # 少了这一步就会 ModuleNotFoundError: No module named 'app'。
    for cand in (args.app_dir, os.getcwd()):
        if cand and os.path.isdir(cand) and os.path.abspath(cand) not in sys.path:
            sys.path.insert(0, os.path.abspath(cand))

    from werkzeug.serving import make_server
    from app import app   # app.py 顶层已读取全部环境变量

    try:
        srv = make_server(args.host, args.port, app, threaded=True)
    except OSError as e:
        sys.stderr.write("BIND_FAIL %s:%s %s\n" % (args.host, args.port, e))
        return 1

    stop = threading.Event()

    def _shutdown(signum, _frame):
        stop.set()
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    if args.ready_file:
        try:
            with open(args.ready_file, "w", encoding="ascii") as f:
                f.write(str(os.getpid()))
        except OSError:
            pass

    sys.stdout.write("READY http://%s:%d/health\n" % (args.host, args.port))
    sys.stdout.flush()
    srv.serve_forever()
    sys.stdout.write("STOPPED\n")
    return 0

if __name__ == "__main__":
    sys.exit(main())
