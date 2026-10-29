# -*- coding: utf-8 -*-
"""把历史富文本里的绝对色值迁移为语义 class（tx-*）。

背景：旧版编辑器用 execCommand('foreColor') 把颜色写死成 style="color:#23292E"，
切到暗色主题后深色文字直接在深底上消失。新版只存 span.tx-* 语义类，
由 CSS 变量按当前主题取值，明暗两套都清晰。

用法（在 story-relay 目录下，先备份数据库）：
    python3 migrate_colors.py --dry-run   # 只看会改哪些，不落库
    python3 migrate_colors.py             # 实际写入

幂等：已迁移过的内容再跑一次不会有任何改动。
"""

import sqlite3
import sys

from app import DB_PATH, sanitize_html

TARGETS = (("stories", "intro_html"), ("nodes", "content_html"))


def main():
    dry = "--dry-run" in sys.argv
    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row
    changed = 0
    for table, col in TARGETS:
        rows = db.execute("SELECT id, %s AS h FROM %s" % (col, table)).fetchall()
        for r in rows:
            old = r["h"] or ""
            if "color" not in old.lower():
                continue
            new = sanitize_html(old)
            if new == old:
                continue
            changed += 1
            if dry:
                print("[dry] %s#%s" % (table, r["id"]))
                print("  old: %s" % old[:160].replace("\n", " "))
                print("  new: %s" % new[:160].replace("\n", " "))
            else:
                db.execute("UPDATE %s SET %s=? WHERE id=?" % (table, col), (new, r["id"]))
    if not dry and changed:
        db.commit()
    db.close()
    print(("DRY-RUN " if dry else "") + "changed=%d" % changed)


if __name__ == "__main__":
    main()
