#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""首页搜索框的全文索引（作品级 + 章节级两级结果）。

与 stylematch.py 的分工
----------------------
stylematch 回答的是「你贴的这段字，文风最像站内哪几部作品」：93 维统计特征 + 5-gram
对称包含度门控，它把正文切成单元（短篇集逐篇 / 长书整本），排序完全不看用户想找的字词。
搜索框要的是另一件事：「哪部作品、哪一章里出现过这几个字」，需要精确子串命中，还需要
命中位置（前端据此截上下文并高亮）。两件事的目标函数不同，硬塞进一个引擎只会让两边
都别扭，所以这里单独一套按「章」切片的索引。

两者读同一批文件，语料指纹算法也一致（只 stat 不看内容）：语料一变各自惰性重建。
内存代价：全部正文常驻一份（当前约 54 万字，Python str 约 1~2 MB），换来的是每次搜索
只做内存里的 str.find，不碰磁盘。

刻意的取舍
----------
1. 正文匹配区分大小写。中文没有大小写问题；英文关键词（多数是笔名或书名）在
   作品级匹配里已经做了 .lower() 归一，所以「搜 Saruma」照样能命中。
2. 不做词法分析（不引入 jieba）。主路径是整串精确子串；只有整串在整个站里都搜不到时，
   才退到「中文相邻二元组」兜底，且要求一半以上的二元组都命中——否则「不存在的词」
   这种查询会把整站所有含「存在」的章节全倒出来，那是噪音而不是结果。
3. 长文按长度轻微衰减，避免一本 10 万字的长篇靠字数优势永远压住一个 600 字的短篇。
"""
import json
import os
import re
import math
import time
import hashlib
import threading

# 与 stylematch 共用同一套「一章正文 → 纯文本」的解析，避免两处格式解析漂移。
# 直接引用私有名是刻意的：万一上游改了签名，这里会在启动时就 ImportError 炸出来，
# 而不是悄悄退化成「搜不到东西」。
from stylematch import _chapter_text

MAX_QUERY = 60           # 超过就截断，搜索框本来也不是给整段话用的
MAX_TOKENS = 8           # 空格分词后的项数上限
MAX_HITS_PER_TERM = 4    # 每个词在一章里最多数 4 次，够区分强弱即可
CONTEXT_BEFORE = 40      # 摘要里命中点之前保留的字数
CONTEXT_AFTER = 110      # 命中点之后保留的字数
MAX_RESULTS = 12         # 浮窗最多列这么多条
PER_WORK_CAP = 3         # 同一部作品最多占几条（避免一章一条把别的小说挤掉）
CACHE_SIZE = 48          # 相同查询的结果缓存条数
FUZZY_MIN_RATIO = 0.7    # 兜底路径：至少 70% 的二元组命中才算数
FUZZY_MAX_RESULTS = 8    # 兜底结果比精确结果更少，避免把「没搜到」包装成「搜到很多」

_WS = re.compile(r"\s+")
_CJK_RUN = re.compile(r"[\u4e00-\u9fff]+")
# 只从两端剥掉的标点：书名号、引号、句读。中间的标点保留（用户可能在搜「火与‘火’」）
_EDGE_PUNCT = "　 \t\r\n，。！？、；：""''《》〈〉（）【】…—·,.!?;:\"'()[]{}<>"


def _normalize_query(q):
    """去首尾空白与标点、折叠空白、限长。"""
    s = (q or "").strip()
    if not s:
        return ""
    s = s.replace("\u3000", " ")
    s = _WS.sub(" ", s)
    s = s.strip(_EDGE_PUNCT)
    return s[:MAX_QUERY]


def _tokens(q):
    """空格分词的精确项（原样保留大小写，作品级匹配时再 .lower()）。"""
    out = []
    for tok in q.split(" "):
        tok = tok.strip(_EDGE_PUNCT)
        if tok:
            out.append(tok)
    return out[:MAX_TOKENS]


def _fuzzy_grams(q):
    """兜底二元组：只从纯中文片段里切，避免「夏之妖2024」切出「妖2」这种垃圾。"""
    out, seen = [], set()
    for run in _CJK_RUN.findall(q):
        if len(run) < 2:
            continue
        for i in range(len(run) - 1):
            bi = run[i:i + 2]
            if bi not in seen:
                seen.add(bi)
                out.append(bi)
    return out


def _read_toc(base_dir):
    """读 assets/novel-data.js 里的 window.NOVEL_DATA（与 stylematch.build_units 同一格式）。"""
    path = os.path.join(base_dir, "assets", "novel-data.js")
    with open(path, "r", encoding="utf-8") as f:
        txt = f.read()
    marker = "window.NOVEL_DATA = "
    body = txt[txt.index(marker) + len(marker):].rstrip()
    if body.endswith(";"):
        body = body[:-1]
    return json.loads(body)


def _sig_of(path):
    try:
        st = os.stat(path)
    except OSError:
        return b"-"
    return ("%s:%d:%d" % (os.path.basename(path), st.st_size, st.st_mtime_ns)).encode()


def _window(text, pos, terms):
    """以 pos 为中心截一段上下文，返回 (摘要, 命中区间列表)。

    命中区间是「摘要里的字符下标」，前端只做转义 + 按区间包 <mark>，
    不在客户端做正则替换——那样遇到 &amp; 之类的实体会把标记插进实体中间。
    """
    n = len(text)
    if not n:
        return "", []
    pos = max(0, min(n - 1, pos))
    start = max(0, pos - CONTEXT_BEFORE)
    end = min(n, pos + CONTEXT_AFTER)
    # 尽量落在空格处，别把词切成两半；但让步最多 24 字，否则短章会只剩空白
    if start > 0:
        sp = text.rfind(" ", start, pos)
        if sp > start and pos - sp <= 24:
            start = sp + 1
    if end < n:
        sp = text.find(" ", max(end - 12, 0), min(n, end + 12))
        if sp > 0:
            end = sp

    seg = text[start:end]
    hits = []
    for t in terms:
        p = seg.find(t)
        while p >= 0 and len(hits) < 10:
            hits.append((p, p + len(t)))
            p = seg.find(t, p + len(t))
    hits.sort()
    merged = []
    for a, b in hits:
        if merged and a <= merged[-1][1]:
            if b > merged[-1][1]:
                merged[-1] = (merged[-1][0], b)
        else:
            merged.append((a, b))

    off = 1 if start > 0 else 0
    seg = ("…" if start > 0 else "") + seg + ("…" if end < n else "")
    return seg, [[a + off, b + off] for a, b in merged]


def _body_score(text, terms):
    """正文命中打分。返回 (score, 最优词命中位置, 命中的项)。"""
    score = 0.0
    best_w, best_pos, best_len, hit = -1.0, 0, 0, []
    for t in terms:
        pos = text.find(t)
        if pos < 0:
            continue
        cnt, p = 1, pos
        while cnt < MAX_HITS_PER_TERM:
            p = text.find(t, p + len(t))
            if p < 0:
                break
            cnt += 1
        # 词越长越可信：「夏之妖」三个字都命中，比「之」随便出现强得多
        w = 3.0 + min(cnt - 1, 3) * 1.5 + (len(t) - 1) * 0.8
        score += w
        hit.append(t)
        if w > best_w or (w == best_w and len(t) > best_len):
            best_w, best_pos, best_len = w, pos, len(t)
    return score, best_pos, hit


def _work_head_score(item, terms):
    """作品级命中：书名 / 作者 / 分类 / 简介。

    注意这里**不含章节名**。章节名单独算（_part_score），否则搜一个作者名
    会因为「每一章都属于这本书」而让同一部书的十几章刷满结果列表。
    """
    head = ("%s %s %s %s" % (item["title"], item["author"],
                             item.get("meta") or "", item.get("desc") or "")).lower()
    score, hit = 0.0, []
    for t in terms:
        if t.lower() in head:
            score += 12.0 + (len(t) - 1) * 1.5
            hit.append(t)
    return score, hit


def _part_score(item, terms):
    """章节名命中（短篇集里「死河」「巧克力」这类篇名）。"""
    part = (item.get("part") or "").strip().lower()
    if not part:
        return 0.0
    score = 0.0
    for t in terms:
        tl = t.lower()
        if tl and tl in part:
            score += 10.0 + (len(t) - 1) * 1.5
    return score


class SearchIndex(object):
    """常驻内存的全文索引。线程安全，语料变了自动重建。"""

    def __init__(self, base_dir):
        self.base_dir = base_dir
        self._lock = threading.RLock()
        self._docs = []        # 章节级：每章一条
        self._works = []       # 作品级：书名/作者/简介
        self._chars = 0
        self._sig = None
        self._built_at = 0.0
        self._cache = {}
        self._cache_order = []

    # -- 语料指纹（只 stat，不读内容）------------------------------------
    def corpus_sig(self):
        h = hashlib.md5()
        h.update(_sig_of(os.path.join(self.base_dir, "assets", "novel-data.js")))
        cdir = os.path.join(self.base_dir, "assets", "content")
        try:
            names = sorted(n for n in os.listdir(cdir) if n.endswith(".json"))
        except OSError:
            names = []
        for n in names:
            h.update(_sig_of(os.path.join(cdir, n)))
        return h.hexdigest()

    # -- 构建 ------------------------------------------------------------
    def _build_locked(self):
        toc = _read_toc(self.base_dir)
        content_dir = os.path.join(self.base_dir, "assets", "content")
        docs, works = [], []
        chars = 0

        for w in toc.get("works") or []:
            if not isinstance(w, dict):
                continue
            wid = str(w.get("id") or "")
            if not wid:
                continue
            chapters = w.get("chapters") or []
            if not isinstance(chapters, list):
                chapters = []
            title = str(w.get("title") or "无题").strip()
            author = str(w.get("author") or "").strip()
            cover = w.get("cover") if isinstance(w.get("cover"), dict) else {}
            metaline = str(w.get("meta") or "").strip()
            desc = str(w.get("desc") or "").strip()

            works.append({
                "workId": wid, "title": title, "author": author,
                "meta": metaline, "desc": desc,
                "cover": cover, "part": None, "chapters": len(chapters),
                # 作品级条目：只命中书名/作者时用它，别伪装成某一章
                "single": True, "chapterIndex": None,
            })

            try:
                with open(os.path.join(content_dir, wid + ".json"), "r", encoding="utf-8") as f:
                    contents = json.load(f)
            except (OSError, ValueError):
                continue      # 目录里有、正文文件缺失（例如夜蔷薇的亡语）
            if not isinstance(contents, list):
                continue

            # 只有一章的作品没有「第 N 篇」概念，正文命中直接算作品级
            single = len(chapters) <= 1
            for i, c in enumerate(chapters):
                text = _WS.sub(" ", _chapter_text(contents, i)).strip()
                if not text:
                    continue
                chars += len(text)
                ch_index, ch_title = None, ""
                if not single:
                    ci = c.get("index") if isinstance(c, dict) else None
                    try:
                        ch_index = int(ci)
                    except (TypeError, ValueError):
                        ch_index = i + 1
                    ch_title = str((c.get("title") if isinstance(c, dict) else "") or "").strip()
                docs.append({
                    "workId": wid, "title": title, "author": author,
                    "meta": metaline, "cover": cover,
                    "part": ch_title, "chapterIndex": ch_index,
                    "single": single, "text": text,
                })

        self._docs = docs
        self._works = works
        self._chars = chars
        self._sig = self.corpus_sig()
        self._built_at = time.time()
        self._cache = {}
        self._cache_order = []

    def ensure(self):
        sig = self.corpus_sig()
        with self._lock:
            if sig != self._sig or not self._docs:
                self._build_locked()
            return self._sig

    # -- 单条文档 → 结果项 -----------------------------------------------
    @staticmethod
    def _to_item(d, text, terms):
        snip, hits = _window(text, 0, terms) if text else ("", [])
        if d.get("single"):
            return {
                "kind": "work", "workId": d["workId"], "title": d["title"],
                "author": d["author"], "part": None, "chapterIndex": None,
                "url": "/work/%s" % d["workId"], "cover": d.get("cover") or {},
                "snippet": snip, "hits": hits,
            }
        return {
            "kind": "chapter", "workId": d["workId"], "title": d["title"],
            "author": d["author"], "part": d.get("part") or "",
            "chapterIndex": d.get("chapterIndex"),
            "url": "/work/%s/%s" % (d["workId"], d.get("chapterIndex")),
            "cover": d.get("cover") or {},
            "snippet": snip, "hits": hits,
        }

    # -- 查询 ------------------------------------------------------------
    def search(self, query):
        q = _normalize_query(query)
        if not q:
            return {"ok": True, "query": "", "total": 0, "results": [], "mode": "empty"}

        toks = _tokens(q)
        if not toks:
            return {"ok": True, "query": q, "total": 0, "results": [], "mode": "empty"}

        self.ensure()
        t0 = time.time()
        with self._lock:
            docs, works, sig = self._docs, self._works, self._sig
            cached = self._cache.get((sig, q))

        if cached is not None:
            return cached

        qlow = q.lower()
        scored = []

        # ---- 第一轮：精确子串（主路径）----
        # 正文命中的章节照常逐条列出；而「只有书名/作者命中、正文一个字都没提」的作品
        # 不按章展开 —— 否则搜作者名会让该书的每一章各占一条，把别的小说全挤出去。
        for d in docs:
            body, pos, _hit = _body_score(d["text"], toks)
            part = _part_score(d, toks)
            if body <= 0 and part <= 0:
                continue
            score = body + part
            score /= 1.0 + 0.25 * math.log10(max(1.0, len(d["text"]) / 2000.0))
            item = self._to_item(d, d["text"], toks)
            if body > 0 and pos >= 0:
                item["snippet"], item["hits"] = _window(d["text"], pos, toks)
            elif part > 0:
                item["snippet"], item["hits"] = _window(d["text"], 0, toks)
            scored.append((score, item))

        for w in works:
            head, _ = _work_head_score(w, toks)
            score = head
            if qlow and qlow == w["title"].lower():
                score += 120.0          # 书名整串相同：用户就是在找这本书
            elif qlow and qlow in w["title"].lower():
                score += 40.0
            if qlow and qlow == w["author"].lower():
                score += 100.0
            if score <= 0:
                continue
            src = w["desc"] or w["meta"] or w["title"]
            item = self._to_item(w, src, toks)
            scored.append((score, item))

        mode = "exact"
        max_results = MAX_RESULTS

        # ---- 第二轮：中文二元组兜底（只在精确路径一首都没找到时）----
        if not scored:
            grams = _fuzzy_grams(q)
            if len(grams) >= 2:
                need = max(2, int(math.ceil(len(grams) * FUZZY_MIN_RATIO)))
                for d in docs:
                    hit = [g for g in grams if g in d["text"]]
                    if len(hit) < need:
                        continue
                    part = _part_score(d, grams)
                    score = len(hit) * 4.0 + part
                    score /= 1.0 + 0.25 * math.log10(max(1.0, len(d["text"]) / 2000.0))
                    pos = d["text"].find(hit[0])
                    item = self._to_item(d, d["text"], hit)
                    item["snippet"], item["hits"] = _window(d["text"], pos, hit)
                    scored.append((score, item))
                for w in works:
                    head, _ = _work_head_score(w, grams)
                    if head <= 0:
                        continue
                    src = w["desc"] or w["meta"] or w["title"]
                    scored.append((head, self._to_item(w, src, grams)))
                mode = "fuzzy"
                max_results = FUZZY_MAX_RESULTS

        scored.sort(key=lambda x: (-x[0], x[1]["title"]))
        per, results = {}, []
        for sc, item in scored:
            wid = item["workId"]
            if per.get(wid, 0) >= PER_WORK_CAP:
                continue    # 同一部作品最多 3 条，保证浮窗里能看到不同的书
            per[wid] = per.get(wid, 0) + 1
            item["score"] = round(sc, 2)
            results.append(item)
            if len(results) >= max_results:
                break

        out = {
            "ok": True,
            "query": q,
            "total": len(scored),
            "results": results,
            "mode": mode,
            "took": round((time.time() - t0) * 1000.0, 1),
        }
        with self._lock:
            if len(self._cache_order) >= CACHE_SIZE:
                self._cache.pop(self._cache_order.pop(0), None)
            self._cache[(sig, q)] = out
            self._cache_order.append((sig, q))
        return out

    # -- 状态（只给日志/自检用，不对外暴露）------------------------------
    def status(self):
        self.ensure()
        with self._lock:
            return {
                "ok": True,
                "works": len(self._works),
                "chapters": len(self._docs),
                "chars": self._chars,
                "builtAt": int(self._built_at),
                "sig": self._sig,
            }
