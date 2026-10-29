# -*- coding: utf-8 -*-
"""
书目识别与链接注入
================================
把 OP娘 回答里出现的所有藏书书名，转成指向主站真实子页的可点击链接：

  /work/<作品 id>            整本书
  /work/<作品 id>/<章号>     合集里收录的单篇（直达该章）

匹配方式：把「原文」和「书名」同时去掉空白、标点、下划线后逐字比对，
并保留「规范化位置 → 原文位置」的映射，因此书名带书名号、引号、间隔号
（如《「夜」是夕的推》）或文本里写成《夜是夕的推》都能命中，
且能按原文偏移精确切出锚文本（不破坏标点与排版）。

防误伤：未被《》包裹时，书名至少 3 个字才会自动识别——否则「我」「白鸟」
这类短书名会在任何句子里被点亮。书名号内的则不论长短一律识别。

排除：调用方传入 exclude_ids（最近 3 轮已给过链接的作品）时，
这些书既不出现链接，也不进卡片列表。
"""

import html
import re
from urllib.parse import quote

_WORD = re.compile(r"\w")          # Unicode 词字符（中文/字母/数字/下划线）
_SUB_AUTHOR = re.compile(r"\s*[（(【\[]?\s*作者\s*[:：]\s*")
_INTRO_META = re.compile(r"^(?:作者|字数|状态|标签|简介)\s*[:：]\s*\S*\s*")


def _clean_intro(text, limit=120):
    """卡片简介：去掉「作者：X 字数：N」这类元信息前缀，压成一行。"""
    s = " ".join(str(text or "").split())
    while True:
        nxt = _INTRO_META.sub("", s, count=1)
        if nxt == s:
            break
        s = nxt.strip()
    return s[:limit]


def norm_with_map(text):
    """去空白/标点/下划线后返回 (规范化文本, 每个字符对应的原文下标)。"""
    out, pos = [], []
    for i, ch in enumerate(text or ""):
        if ch == "_" or not _WORD.match(ch):
            continue
        low = ch.lower()
        out.append(low if len(low) == 1 else ch)
        pos.append(i)
    return "".join(out), pos


def norm(text):
    return norm_with_map(text)[0]


class BookLinker:
    """按主站作品表建立「书名 → 跳转目标」索引，并负责把书名变成链接。"""

    def __init__(self, reader_books, library_books, min_bare=3, max_links=12):
        self.min_bare = max(1, int(min_bare))
        self.max_links = max(1, int(max_links))
        self.entries = []
        self._chapters = {}      # workId -> [(章号, 章标题), ...]（供 [[REC:书名@章]] 精确定位）
        self._build(reader_books or [], library_books or [])
        # 长书名优先，避免「世界树」被「世界」之类的短名先截走
        self._sorted = sorted(self.entries, key=lambda e: -len(e["norm"]))

    # ────────────────────────── 建索引 ──────────────────────────
    def _build(self, works, lib_books):
        known = {}

        for w in works:
            wid = str(w.get("id") or "")
            self._chapters[wid] = [(int(c.get("index") or 0), str(c.get("title") or ""),
                                    str(c.get("subtitle") or ""))
                                   for c in (w.get("chapters") or [])]

        for w in works:
            e = {
                "norm": norm(w.get("title")),
                "key": str(w.get("id") or ""),
                "workId": str(w.get("id") or ""),
                "title": str(w.get("title") or ""),
                "chapter": 0,
                "chapterTitle": "",
                "author": str(w.get("author") or "佚名"),
                "status": str(w.get("status") or ""),
                "cover": str(w.get("cover") or ""),
                "intro": _clean_intro(w.get("desc")),
                "chapterCount": len(w.get("chapters") or []),
                "collection": "",
            }
            if not e["norm"] or not e["workId"]:
                continue
            self.entries.append(e)
            known[e["norm"]] = e

        # 合集里收录的单篇：书库里以独立书名存在、主站没有单独作品时，
        # 找同名章节，链接直达 /work/<合集 id>/<章号>
        for lib in lib_books:
            title = str(lib.get("title") or "").strip()
            ln = norm(title)
            if not ln or ln in known:
                continue
            hit = None
            for w in works:
                for c in (w.get("chapters") or []):
                    if norm(c.get("title")) == ln:
                        hit = (w, c)
                        break
                if hit:
                    break
            if not hit:
                continue
            w, c = hit
            sub = str(c.get("subtitle") or "")
            m = _SUB_AUTHOR.match(sub)
            author = sub[m.end():].strip() if m else str(w.get("author") or "佚名")
            body = ""
            for ch in (lib.get("chapters") or []):
                body = (ch.get("text") or "").strip()
                if body:
                    break
            e = {
                "norm": ln,
                "key": "%s#%d" % (w.get("id"), int(c.get("index") or 0)),
                "workId": str(w.get("id") or ""),
                "title": title,
                "chapter": int(c.get("index") or 0),
                "chapterTitle": str(c.get("title") or ""),
                "author": author or "佚名",
                "status": str(lib.get("status") or "随笔·短篇"),
                "cover": str(w.get("cover") or ""),
                "intro": _clean_intro(body, 90),
                "chapterCount": len(w.get("chapters") or []),
                "collection": str(w.get("title") or ""),
            }
            self.entries.append(e)
            known[ln] = e

    # ────────────────────────── 匹配 ──────────────────────────
    @staticmethod
    def _is_quoted(text, start, end):
        return text[start - 1:start] in ("《", "〈") and text[end:end + 1] in ("》", "〉")

    def find(self, text, exclude_ids=None, chapter_hints=None):
        """返回不重叠的命中区间：[{start, end, entry}, ...]（按出现顺序）。

        chapter_hints: {规范化书名: 章号} —— 来自 OP娘 的 [[REC:书名@N]] 标记，
                       命中时把该书链接精确到章。
        """
        exclude = {str(x) for x in (exclude_ids or ())}
        hints = chapter_hints or {}
        text = text or ""
        ntext, pos = norm_with_map(text)
        spans = []
        i, n = 0, len(ntext)
        while i < n:
            picked = None
            for e in self._sorted:
                ln = len(e["norm"])
                if not ntext.startswith(e["norm"], i):
                    continue
                if ln < self.min_bare and not self._is_quoted(text, pos[i], pos[i + ln - 1] + 1):
                    continue
                picked = (e, ln)
                break
            if not picked:
                i += 1
                continue
            e, ln = picked
            start, end = pos[i], pos[i + ln - 1] + 1
            if e["key"] not in exclude:
                e = self._apply_hint(e, hints.get(e["norm"]))
                if e["key"] not in exclude:
                    spans.append({"start": start, "end": end, "entry": e})
            i += ln          # 即使被排除也要跳过整段，避免「夜是夕的推」被拆成短名误命中
        return spans

    def _apply_hint(self, entry, chapter):
        """把整本链接升级为某一章（章号不存在则原样返回）。"""
        if not chapter or entry["chapter"] == chapter:
            return entry
        hit = next((c for c in self._chapters.get(entry["workId"], [])
                    if c[0] == chapter), None)
        if not hit:
            return entry
        e = dict(entry)
        e["chapter"] = hit[0]
        e["chapterTitle"] = " · ".join(x for x in (hit[1], hit[2]) if x)
        e["key"] = "%s#%d" % (e["workId"], hit[0])
        return e

    @staticmethod
    def recs(spans):
        """命中区间 → 卡片数据（同一本书只留第一次出现）。"""
        out, seen = [], set()
        for sp in spans:
            e = sp["entry"]
            if e["key"] in seen:
                continue
            seen.add(e["key"])
            out.append({k: e[k] for k in ("key", "workId", "title", "chapter", "chapterTitle",
                                          "author", "status", "cover", "intro",
                                          "chapterCount", "collection")})
        return out

    # ────────────────────────── 渲染 ──────────────────────────
    CARD_FIELDS = ("key", "workId", "title", "chapter", "chapterTitle",
                   "author", "status", "cover", "intro", "chapterCount", "collection")

    def by_keys(self, keys):
        """按存储的 key 还原卡片数据（历史回放用；找不到的跳过）。

        key 形如 `workId`（整本）或 `workId#章号`（精确到章，来自 [[REC:书名@N]]），
        所以除条目自身的 key 外，还要把每部作品的每个章节键都补进索引。
        """
        idx = getattr(self, "_by_key", None)
        if idx is None:
            idx = {e["key"]: e for e in self.entries}      # 先占位：单篇条目优先
            for e in self.entries:
                for c in self._chapters.get(e["workId"], []):
                    k = "%s#%d" % (e["workId"], c[0])
                    if k in idx:
                        continue
                    ne = dict(e)
                    ne.update(chapter=c[0], key=k,
                              chapterTitle=" · ".join(x for x in (c[1], c[2]) if x))
                    idx[k] = ne
            self._by_key = idx
        out = []
        for k in keys or ():
            e = idx.get(str(k))
            if e:
                out.append({f: e[f] for f in self.CARD_FIELDS})
        return out

    def render(self, text, exclude_ids=None, chapter_hints=None):
        """返回 (html, recs)：html 已转义，只在书名处插入 <a>。"""
        text = text or ""
        spans = self.find(text, exclude_ids, chapter_hints)[:self.max_links]
        parts, prev = [], 0
        for sp in spans:
            e = sp["entry"]
            parts.append(html.escape(text[prev:sp["start"]]))
            href = "/work/" + quote(e["workId"], safe="")
            if e["chapter"]:
                href += "/%d" % e["chapter"]
            label = "翻开《%s》" % e["title"]
            if e["chapterTitle"] and e["chapterTitle"] != e["title"]:
                label += " · " + e["chapterTitle"]
            cls = "book-link" + (" book-link--chapter" if e["chapter"] else "")
            parts.append('<a class="%s" href="%s" title="%s">%s</a>' % (
                cls,
                html.escape(href, quote=True),
                html.escape(label, quote=True),
                html.escape(text[sp["start"]:sp["end"]]),
            ))
            prev = sp["end"]
        parts.append(html.escape(text[prev:]))
        return "".join(parts), self.recs(spans)
