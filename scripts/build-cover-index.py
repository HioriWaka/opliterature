#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
构建封面视觉索引（cover-index.json）
====================================
OP娘 的「pro 模式」里有一句话：「我记得店里这几本书的封面长什么样」。
这句话背后是一份离线生成的索引：封面文件 → 一段纯视觉描述（主色调 / 主体 / 气质），
**不含书名**，所以不会剧透，也省 token（8 条描述约 400 字，比 8 张图便宜得多）。

本脚本就是生成这份索引的工具：
  - 只在「新增封面 / 换封面 / 想重跑」时手动执行，服务运行期间完全不需要它；
  - 每成功一张就落盘一次（崩溃/超时不会白跑前面那些）；
  - 已经索引过的默认跳过，所以重复执行是安全的（幂等）。

用法（在服务器上）：
  sudo -u admin /opt/ai-qa-assistant/venv/bin/python \
      /opt/ai-qa-assistant/scripts/build-cover-index.py --limit 20

  # 只重建某一本
  sudo -u admin ... --only <book_id> --force

  # 看看有哪些没索引，不真的调模型
  sudo -u admin ... --dry-run

注意：
  * 必须用服务账号（admin）跑。用 root 跑会把 data/cover-index.json 写成 root 所有，
    服务读不了；更糟的是万一碰到 contexts.json 会把它毒成 600，服务直接当损坏隔离。
  * 需要 VISION_MODEL / OPENAI_API_KEY 已配好（来自 /etc/op-secrets/ai-qa-assistant.env）。
    没有配置时脚本直接退出码 2，不会产生空索引。
"""

import argparse
import os
import sys
import time


def _fail(msg, code=1):
    sys.stderr.write("[build-cover-index] " + msg + "\n")
    raise SystemExit(code)


def main():
    ap = argparse.ArgumentParser(description="生成 / 更新封面视觉索引")
    ap.add_argument("--app-dir", default="/opt/ai-qa-assistant",
                    help="ai-qa-assistant 的代码目录（含 app.py），默认 /opt/ai-qa-assistant")
    ap.add_argument("--limit", type=int, default=0,
                    help="本次最多处理多少张（0 = 不限制），用来控制费用与耗时")
    ap.add_argument("--only", default="", help="只处理这一本（主站作品 id）")
    ap.add_argument("--force", action="store_true", help="已有描述也重建")
    ap.add_argument("--dry-run", action="store_true", help="只列出待处理项，不调模型")
    ap.add_argument("--timeout", type=float, default=0,
                    help="整体超时秒数（0 = 不限）；超时后保留已完成的进度")
    args = ap.parse_args()

    app_dir = os.path.abspath(args.app_dir)
    if not os.path.isfile(os.path.join(app_dir, "app.py")):
        _fail("找不到 %s/app.py，请用 --app-dir 指定正确目录" % app_dir, 2)

    # app.py 用同目录模块（context_store / images / booklinks），必须把目录放进 sys.path
    sys.path.insert(0, app_dir)
    try:
        import app as Q
        from images import sniff
    except Exception as e:  # noqa: BLE001
        _fail("导入 app 失败：%s: %s" % (type(e).__name__, e), 2)

    if not Q.vision_enabled():
        _fail("视觉模型未配置（VISION_MODEL / OPENAI_API_KEY 为空），不生成索引", 2)

    Q.load_cover_index()
    print("[build-cover-index] 索引文件:", Q.COVER_INDEX_FILE)
    print("[build-cover-index] 封面目录:", Q.COVERS_DIR)
    print("[build-cover-index] 已有描述: %d 条" % len(Q.COVER_INDEX))

    books = [b for b in Q.READER_BOOKS if str(b.get("id") or "").strip()]
    if args.only:
        books = [b for b in books if str(b["id"]) == args.only]
        if not books:
            _fail("没有 id 为 %r 的作品" % args.only)

    todo, skipped, missing = [], 0, []
    for b in books:
        bid = str(b.get("id") or "")
        cover = str(b.get("cover") or "").strip()
        if not cover:
            missing.append((bid, b.get("title", ""), "没有封面字段"))
            continue
        if not Q._cover_path_of(cover):
            missing.append((bid, b.get("title", ""), "文件不存在：%s" % cover))
            continue
        if Q.COVER_INDEX.get(bid) and not args.force:
            skipped += 1
            continue
        todo.append(b)
        if args.limit and len(todo) >= args.limit:
            break

    print("[build-cover-index] 待处理 %d 本 / 跳过（已索引）%d 本 / 无封面 %d 本"
          % (len(todo), skipped, len(missing)))
    for bid, title, why in missing:
        print("  · 跳过《%s》(%s)：%s" % (title, bid, why))

    if args.dry_run:
        for b in todo:
            print("  · 将处理《%s》(%s) ← %s" % (b.get("title", ""), b["id"], b.get("cover")))
        print("[build-cover-index] --dry-run，未调用模型。")
        return 0

    if not todo:
        print("[build-cover-index] 没有需要处理的书，索引已是最新。")
        return 0

    started = time.time()
    ok = 0
    bad = []
    for i, b in enumerate(todo, 1):
        if args.timeout and (time.time() - started) > args.timeout:
            print("[build-cover-index] 到达 --timeout，停止（已完成 %d 张会保留）。" % ok)
            break
        bid = str(b["id"])
        title = b.get("title", "")
        path = Q._cover_path_of(str(b.get("cover") or ""))
        try:
            with open(path, "rb") as f:
                raw = f.read()
            ext, mime = sniff(raw)
            if not ext:
                raise RuntimeError("不是可识别的图片")
            desc = Q.describe_cover(raw, mime)
            desc = " ".join(desc.split())
            if not desc:
                raise RuntimeError("模型返回空描述")
            Q.COVER_INDEX[bid] = desc
            Q.save_cover_index()
            ok += 1
            print("  [%d/%d] 《%s》 %s  (%.0f KB) → %s"
                  % (i, len(todo), title, bid, len(raw) / 1024.0, desc[:60]))
        except Exception as e:  # noqa: BLE001
            bad.append((title, bid, "%s: %s" % (type(e).__name__, e)))
            print("  [%d/%d] 《%s》 %s 失败：%s" % (i, len(todo), title, bid, e))

    print("[build-cover-index] 完成：成功 %d 张，失败 %d 张，索引现共 %d 条，用时 %.1fs"
          % (ok, len(bad), len(Q.COVER_INDEX), time.time() - started))
    for title, bid, why in bad:
        print("  ! 失败《%s》(%s)：%s" % (title, bid, why))
    return 0 if not bad else 1


if __name__ == "__main__":
    sys.exit(main())
