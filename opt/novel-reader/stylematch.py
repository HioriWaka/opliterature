"""文风鉴定：把一段文字和站内候选作品做「文风 + 文字重合度」比对，给出最像的三部。

设计依据见仓库根目录《文风鉴定功能规格书.md》。这里只放纯计算，不碰 Flask，
便于单独跑测试（`_tmp_test/smoke_stylecheck.py`）。

两个信号，各管一件事（这是本模块最关键的取舍，别改回去）：

  * style（93 维统计特征 + Burrows Delta）—— **只由它排序**。
    实测：600 字诚实留出（把查询所在区间从候选里挖掉）top1 47.9% / top3 76.1%。
  * overlap（5-gram 对称包含度）—— **只做门控**，判「你贴的是不是站内原文」。
    实测：站内原文切片 150~300 字自身 overlap 恒为 1.000（召回 100%），
    站外文本最高 0.039，安全边际 11.5 倍。

为什么不像最初设想的那样线性融合 `0.6*style + 0.4*overlap`：
用户贴自己写的文字时 overlap≈0，给它 40% 权重等于把主信号打六折，实测 top1
从 49.3% 掉到 42.8%。overlap 只有在「贴站内原文」时才有值，那时它又恒等于 1，
放在排序里没有信息量，放在门控里才是它该待的地方。

同样刻意不做的事：
  * 不判「站内没有像你的作品」。8 个站外样本按长度取阈值后 7 个误报「像」——
    93 维统计量在短文本上就是噪声，给个假阴性比给三本"最像的书"更糟。
    所以永远返回前三，只用 strength 标注可信度。
  * 不给作者级结论。作者级 top1 48.1%，低于 5 选 1 随机基线 60%。
  * 不引入 numpy / jieba / sklearn。
"""

import array
import bisect
import hashlib
import json
import math
import os
import re
import threading
import time

# ── 语料与候选 ──────────────────────────────────────────────────────────
MIN_UNIT_CHARS = 300      # 短于此的篇目不作为候选（碎句没有文风可言）
MIN_CHARS = 60            # 用户输入下限
MAX_CHARS = 20000         # 用户输入上限
TRUNC_HEAD = 10000        # 超长时保留首尾各 10000 字
TRUNC_TAIL = 10000

# 章标题是否「编号式」——用来猜一本是不是短篇集（每篇独立算一个候选）
_NUM = re.compile(
    r"第[一二三四五六七八九十百零〇0-9]+[章节回卷]"
    r"|^序章$|^序$|^尾声$|^终章$|^后记$|^楔子$|^引子$"
)
_ORD = re.compile(r"^[（(]?[一二三四五六七八九十0-9]+[）)]?$")

# ── 5-gram 倒排 ─────────────────────────────────────────────────────────
GRAM = 5
HASH_BITS = 58            # 哈希位宽
SID_BITS = 6              # 单元 id 位宽（64 个候选够用）
# 32 位哈希在 49 万 gram 上会产生约 28 对碰撞，必须用 58 位
# （碰撞会让不同单元共享 gram，直接污染 overlap）。

# ── 判定阈值 ────────────────────────────────────────────────────────────
SAME_SOURCE_OVERLAP = 0.45   # 站内原文切片恒 1.000；站外最高 0.039
SAME_SOURCE_MIN_CHARS = 200  # 200/250/300 字实测均 100% 召回
NORMAL_CONF_CHARS = 300      # 短于此标 low confidence

# ── 93 维特征 ───────────────────────────────────────────────────────────
_PUNCTS = "，。、；：？！…—“"
_PERSONS = "我你他她它咱您们"
# 66 个虚词/高频功能字。选型标准：各作者使用习惯差异明显、且与题材无关。
# 按每行 10 个排，方便数——DIM 是靠这个长度算出来的，改这里必须同步改断言。
_FUNCS = (
    "的了在是有和就不都很"      # 10
    "到说要会着看这那个中"      # 20
    "大为以及与而且或但却"      # 30
    "因则之其此所被把给让"      # 40
    "对从向由于关过还又再"      # 50
    "才只更最太挺像好真已"      # 60
    "曾想知道时地"              # 66
)
assert len(_FUNCS) == 66, len(_FUNCS)

_SENT = re.compile(r"[。！？…]+")
_DIALOG = re.compile(r"[“「『\"][^”」』\"]{2,}[”」』\"]")

DIM = 3 + 2 + len(_PUNCTS) + 1 + len(_FUNCS) + len(_PERSONS) + 3  # = 93
assert DIM == 93, DIM

# ── 校准表：站内诚实留出 top1 的 p25 / p75（挖除口径，见规格书第 5 章）──
_CALIB = (
    (100, 0.072, 0.112), (150, 0.095, 0.137), (200, 0.114, 0.169),
    (300, 0.157, 0.208), (400, 0.182, 0.245), (500, 0.208, 0.265),
    (600, 0.228, 0.287), (800, 0.258, 0.315), (1000, 0.286, 0.342),
    (1500, 0.339, 0.414), (2500, 0.401, 0.491),
)


def _calib(chars):
    """按输入长度返回 (p25, p75)，相邻档线性插值，越界取端点。"""
    if chars <= _CALIB[0][0]:
        return _CALIB[0][1], _CALIB[0][2]
    if chars >= _CALIB[-1][0]:
        return _CALIB[-1][1], _CALIB[-1][2]
    for i in range(1, len(_CALIB)):
        c0, a0, b0 = _CALIB[i - 1]
        c1, a1, b1 = _CALIB[i]
        if chars <= c1:
            t = (chars - c0) / float(c1 - c0)
            return a0 + (a1 - a0) * t, b0 + (b1 - b0) * t
    return _CALIB[-1][1], _CALIB[-1][2]


# ── 特征 ────────────────────────────────────────────────────────────────
def _p90(xs):
    if not xs:
        return 0.0
    v = sorted(xs)
    i = int(round(0.9 * (len(v) - 1)))
    return float(v[i])


def extract(text):
    """把一段文字压成 93 维向量。候选与查询走同一个函数，保证同尺度。"""
    n = len(text)
    if n == 0:
        return [0.0] * DIM
    k = 1000.0 / n   # 各种「每千字」的换算系数

    paras = [p for p in text.split("\n") if p.strip()]
    plens = [len(p) for p in paras] or [0]

    sents = [s for s in _SENT.split(text) if s.strip()]
    slens = [len(s) for s in sents] or [0]
    smean = sum(slens) / float(len(slens))
    sstd = math.sqrt(sum((x - smean) ** 2 for x in slens) / float(len(slens)))

    dlg = sum(len(m.group(0)) for m in _DIALOG.finditer(text)) * k

    feats = [smean, sstd, _p90(slens)]
    feats.append(sum(plens) / float(len(plens)))
    feats.append(math.sqrt(sum((x - feats[3]) ** 2 for x in plens) / float(len(plens))))

    for pc in _PUNCTS:
        feats.append(text.count(pc) * k)
    feats.append(dlg)

    for fc in _FUNCS:
        feats.append(text.count(fc) * k)
    for pr in _PERSONS:
        feats.append(text.count(pr) * k)

    digits = sum(1 for c in text if c.isdigit()) * k
    latin = sum(1 for c in text if "a" <= c <= "z" or "A" <= c <= "Z") * k
    feats.append(digits)
    feats.append(latin)
    feats.append(len(set(text)) / float(n))

    assert len(feats) == DIM, len(feats)
    return feats


# ── 5-gram 哈希 ─────────────────────────────────────────────────────────
_MASK = (1 << HASH_BITS) - 1
_BASE = 0x9E3779B1
# 滚动哈希里最左字符的系数是 B^(GRAM-1)（首轮 h=c0，之后每轮乘一次 B）
_B5 = pow(_BASE, GRAM - 1, 1 << HASH_BITS)


def grams(text):
    """返回 text 的全部 5-gram 哈希（58 位）。不足 5 字返回空集合。"""
    n = len(text)
    if n < GRAM:
        return set()
    h = 0
    for i in range(GRAM):
        h = (h * _BASE + ord(text[i])) & _MASK
    out = {h}
    for i in range(GRAM, n):
        h = ((h - ord(text[i - GRAM]) * _B5) * _BASE + ord(text[i])) & _MASK
        out.add(h)
    return out


# ── 单元切分 ────────────────────────────────────────────────────────────
def _is_anthology(chapters):
    """猜一本是不是「短篇集」：章标题基本不带「第 N 章」这种编号。

    依据：随笔及短篇合集（19 篇，标题是「死河」「秦皇岛人」）与一个人流浪
    （4 篇：初忆/再忆/终忆/附：忆后记）编号式为 0；而霜野沢的雪 4 章里只有
    1 个「第一章（一）」式标题，靠 50% 比例门槛才正确地没被误判成短篇集。
    """
    if len(chapters) < 2:
        return False
    titles = [str((c.get("title") or "")).strip() for c in chapters]
    num = sum(1 for t in titles if _NUM.search(t))
    ordv = sum(1 for t in titles if _ORD.match(t))
    return num == 0 and ordv < len(titles) * 0.5


def _chapter_text(chapters, idx):
    """content/<id>.json 的结构是 list[chapter]，chapter 是 list[段落字符串]。"""
    if idx < 0 or idx >= len(chapters):
        return ""
    ch = chapters[idx]
    if isinstance(ch, list):
        return "\n".join(str(p) for p in ch if p)
    if isinstance(ch, dict):
        return "\n".join(str(p) for p in (ch.get("paras") or []) if p)
    return str(ch or "")


def build_units(base_dir):
    """从 assets/novel-data.js + assets/content/*.json 切出候选单元。"""
    data_js = os.path.join(base_dir, "assets", "novel-data.js")
    content_dir = os.path.join(base_dir, "assets", "content")
    with open(data_js, "r", encoding="utf-8") as f:
        txt = f.read()
    marker = "window.NOVEL_DATA = "
    body = txt[txt.index(marker) + len(marker):].rstrip()
    if body.endswith(";"):
        body = body[:-1]
    toc = json.loads(body)

    units = []
    for w in toc.get("works") or []:
        if not isinstance(w, dict):
            continue
        wid = str(w.get("id") or "")
        if not wid:
            continue
        chapters = w.get("chapters") or []
        title = str(w.get("title") or "无题").strip()
        author = str(w.get("author") or "").strip()

        path = os.path.join(content_dir, wid + ".json")
        try:
            with open(path, "r", encoding="utf-8") as f:
                contents = json.load(f)
        except (OSError, ValueError):
            continue          # 目录里有、正文文件缺失（例如夜蔷薇的亡语）
        if not isinstance(contents, list):
            continue

        # 封面原样带出来：前端结果卡要画成「作品卡片」，没有 cover 就只能画一块色块。
        # 这里只做类型兜底，字段内容由前端按 safeUrl/safeBgCss 过一遍再进 DOM——
        # 封面是作者自己填的，属于不可信输入，不在服务端替它保证安全。
        cover = w.get("cover")
        if not isinstance(cover, dict):
            cover = {}

        if _is_anthology(chapters):
            for i, c in enumerate(chapters):
                text = _chapter_text(contents, i).strip()
                if len(text) < MIN_UNIT_CHARS:
                    continue
                units.append({
                    "workId": wid,
                    "title": title,
                    "author": author,
                    "part": str(c.get("title") or "").strip() or ("第%d篇" % (i + 1)),
                    "partIndex": i,
                    "url": "/work/%s/%s" % (wid, c.get("index", i + 1)),
                    "cover": cover,
                    "text": text,
                })
        else:
            text = "\n".join(_chapter_text(contents, i) for i in range(len(chapters))).strip()
            if len(text) < MIN_UNIT_CHARS:
                continue
            units.append({
                "workId": wid,
                "title": title,
                "author": author,
                "part": None,
                "partIndex": None,
                "url": "/work/%s" % wid,
                "cover": cover,
                "text": text,
            })
    return units


# ── 索引 ────────────────────────────────────────────────────────────────
class Engine(object):
    """常驻内存的检索索引。线程安全，语料变了自动重建。"""

    def __init__(self, base_dir):
        self.base_dir = base_dir
        self._lock = threading.RLock()
        self._units = []
        self._feats = []
        self._mu = []
        self._sd = []
        self._arr = array.array("Q")
        self._ucount = []
        self._sig = None
        self._built_at = 0.0
        self._index_bytes = 0

    # -- 语料指纹（只看 size+mtime，不读内容）------------------------------
    def corpus_sig(self):
        """语料指纹：目录文件 + 每个正文文件的 size/mtime。

        和主站 catalog_version() 同一套思路——轮询/惰性重建只需要知道「有没有变」，
        读 1.6 MB 正文算哈希纯属浪费。
        """
        h = hashlib.md5()
        for rel in ("assets/novel-data.js",):
            h.update(self._sig_of(os.path.join(self.base_dir, rel)))
        cdir = os.path.join(self.base_dir, "assets", "content")
        try:
            names = sorted(n for n in os.listdir(cdir) if n.endswith(".json"))
        except OSError:
            names = []
        for n in names:
            h.update(self._sig_of(os.path.join(cdir, n)))
        return h.hexdigest()

    @staticmethod
    def _sig_of(path):
        try:
            st = os.stat(path)
        except OSError:
            return b"-"
        return ("%s:%d:%d" % (os.path.basename(path), st.st_size, st.st_mtime_ns)).encode()

    # -- 构建 ------------------------------------------------------------
    def _build_locked(self):
        units = build_units(self.base_dir)
        if len(units) > (1 << SID_BITS):
            raise RuntimeError("候选单元超过 %d 个，需要加大 SID_BITS" % (1 << SID_BITS))

        feats = [extract(u["text"]) for u in units]
        mu, sd = [], []
        for d in range(DIM):
            col = [f[d] for f in feats]
            m = sum(col) / float(len(col)) if col else 0.0
            v = math.sqrt(sum((x - m) ** 2 for x in col) / float(len(col))) if col else 0.0
            mu.append(m)
            sd.append(v if v > 1e-9 else 1.0)

        packed = []
        ucount = []
        for uid, u in enumerate(units):
            gs = grams(u["text"])
            ucount.append(len(gs))
            base = uid
            for h in gs:
                packed.append((h << SID_BITS) | base)
        packed.sort()

        arr = array.array("Q", packed)
        self._units = units
        self._feats = feats
        self._mu = mu
        self._sd = sd
        self._arr = arr
        self._ucount = ucount
        self._index_bytes = len(arr) * 8
        self._built_at = time.time()
        self._sig = self.corpus_sig()

    def ensure(self):
        """语料变了就重建；没变直接返回（耗时可忽略）。"""
        sig = self.corpus_sig()
        with self._lock:
            if sig != self._sig or not self._units:
                self._build_locked()
            return self._sig

    # -- 查询 ------------------------------------------------------------
    def _style_scores(self, qfeat):
        zq = [(qfeat[d] - self._mu[d]) / self._sd[d] for d in range(DIM)]
        out = []
        for f in self._feats:
            s = 0.0
            for d in range(DIM):
                s += abs(zq[d] - (f[d] - self._mu[d]) / self._sd[d])
            out.append(math.exp(-1.2 * (s / DIM)))
        return out

    def _overlap_scores(self, qgram):
        """每个单元与查询的 5-gram 对称包含度 |Q∩U| / min(|Q|,|U|)。"""
        arr = self._arr
        nq = len(qgram)
        hits = [0] * len(self._units)
        if not nq or not arr:
            return [0.0] * len(self._units)
        for h in qgram:
            lo = bisect.bisect_left(arr, h << SID_BITS)
            hi = bisect.bisect_left(arr, (h << SID_BITS) + (1 << SID_BITS))
            for j in range(lo, hi):
                hits[arr[j] & ((1 << SID_BITS) - 1)] += 1
        out = []
        for uid, c in enumerate(hits):
            m = nq if nq < self._ucount[uid] else self._ucount[uid]
            out.append((c / float(m)) if m else 0.0)
        return out

    def match(self, text):
        """主入口。返回 dict：verdict / query / matches / notes。"""
        text = (text or "").strip()
        notes = []
        if not text:
            return {"ok": False, "error": "请贴一段文字再试", "code": "empty"}
        chars = len(text)
        if chars < MIN_CHARS:
            return {"ok": False,
                    "error": "文字太短了（至少 %d 字，当前 %d 字）" % (MIN_CHARS, chars),
                    "code": "too_short"}
        truncated_from = None
        if chars > MAX_CHARS:
            truncated_from = chars
            text = text[:TRUNC_HEAD] + text[-TRUNC_TAIL:]
            notes.append("原文 %d 字，已取首尾各 %d 字参与比对" % (truncated_from, TRUNC_HEAD))
            chars = len(text)

        self.ensure()

        with self._lock:
            qfeat = extract(text)
            style = self._style_scores(qfeat)
            over = self._overlap_scores(grams(text))
            units = self._units

        idx = sorted(range(len(units)), key=lambda i: -style[i])[:3]
        p25, p75 = _calib(chars)

        # same_source 门控必须在**全部**候选里查，不能只看 style 前几名。
        # 200 字左右的输入 style 排序基本是噪声（实测这段切片 style 只排到第 8），
        # 如果只在前三名里找重合，overlap 明明 1.000 也会被漏掉——
        # 规格书承诺的「站内原文 200 字召回 100%」就是这么被打破的。
        same_source = False
        if chars >= SAME_SOURCE_MIN_CHARS:
            for i, o in enumerate(over):
                if o >= SAME_SOURCE_OVERLAP:
                    same_source = True
                    if i not in idx:
                        idx = [i] + idx[:2]      # 命中原文的那部顶到第一
                    break

        matches = []
        for rank, i in enumerate(idx, 1):
            s = style[i]
            o = over[i]
            strong = "strong" if s >= p75 else ("medium" if s >= p25 else "faint")
            u = units[i]
            matches.append({
                "rank": rank,
                "workId": u["workId"],
                "title": u["title"],
                "author": u["author"],
                "part": u["part"],
                "partIndex": u["partIndex"],
                "url": u["url"],
                "cover": u.get("cover") or {},
                "style": round(s, 4),
                "overlap": round(o, 4),
                "strength": strong,
            })

        verdict = "same_source" if same_source else "matched"
        if same_source:
            notes.append("这段文字和站内原文的重合度极高，判定为你贴的是站内已有作品。")
        if chars < NORMAL_CONF_CHARS:
            notes.append("文字偏短（不足 %d 字），文风判断的参考价值有限，建议贴 600 字以上。" % NORMAL_CONF_CHARS)

        return {
            "ok": True,
            "verdict": verdict,
            "query": {
                "chars": chars,
                "confidence": "normal" if chars >= NORMAL_CONF_CHARS else "low",
                "truncatedFrom": truncated_from,
            },
            "matches": matches,
            "notes": notes,
        }

    # -- 状态 ------------------------------------------------------------
    def status(self):
        self.ensure()
        with self._lock:
            return {
                "ok": True,
                "units": len(self._units),
                "chars": sum(len(u["text"]) for u in self._units),
                "indexMB": round(self._index_bytes / 1048576.0, 2),
                "builtAt": int(self._built_at),
                "sig": self._sig,
            }
