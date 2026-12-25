# OP娘 检索层改造：BM25 + 向量混合检索方案

> **结论：可以做，代价很小，但收益只落在「不带书名的开放式提问」这一条分支上。**
> 向量索引实测只占 **0.83 MB（int8）/ 3.33 MB（float32）**，对比现在 BM25 索引独占的 60 MB 可忽略。
> 真正的成本是一次查询的外部 API 往返（100–400 ms 首字延迟），不是内存、不是磁盘、不是钱
> （硅基流动 `BAAI/bge-m3` 当前免费）。
>
> **建议的做法是「叠加」不是「替换」**：保留 BM25 原样，向量只作为第二路召回，用 RRF 融合，
> 一个 `OPGIRL_VECTOR=0` 就能整体退回今天的现状。不做「推倒重来」的向量库改造。

---

## 0. 先说清现状：现在到底是什么

`opt/ai-qa-assistant/app.py` 里的检索层标着 `OPGIRL_RETRIEVAL_V2`（`app.py:705-719`），
是一套**纯 Python 的关键词倒排 + BM25**，没有任何可学习模型、没有向量、没有向量库：

| 环节 | 实现 | 位置 |
|---|---|---|
| 分块 | 800 字一块、重叠 120 字 | `app.py:725-726`、`app.py:751-775` |
| 切词 | 中文**二元组** + 英文词，不依赖 jieba | `_tokenize()` `app.py:737-748` |
| 打分 | BM25 `k1=1.5, b=0.75` | `retrieve_chunks()` `app.py:806-854` |
| 取数 | top_k=8，同章最多 2 块 | `app.py:835-843` |
| 索引常驻 | 进程启动时 `_build_index()` 同步构建 | `app.py:777` |

**实测数据（本机 `python -c` 起 `app` 导入后直接读 `CHUNKS`）**：

```
books           33
chunks          852
正文字数        555,449  （含书目 meta 的全文 581,809）
df 词表         85,215 项
avg_dl          530.2  tokens/块
import 耗时     0.52 s   （含建索引）
```

内存实测口径见 `guard.py:10`：**进程常驻约 78 MB，其中 60 MB 是书库 + BM25 索引**。

`requirements.txt` 只有 flask / werkzeug / requests / python-dotenv 四个包，
全仓 grep `embedding|faiss|chroma|sentence-transformers|向量` **零命中**。

`README.md:11` 与 `app.py:244` 都写着「轻量关键词 RAG」——这里的 RAG 是广义的「检索增强生成」，
不是语义向量检索。**这正是本次要改的部分。**

---

## 1. 现状的真实短板（用实测词频说话）

对全库正文做了词频统计，验证「同义改写召不回」这个判断：

| 词 | 全库出现次数 |
|---|---:|
| 渡口 | 3 |
| **码头** | **0** |
| 离别 | 4 |
| 告别 | 11 |
| 分手 | 1 |
| 重逢 | 5 |
| 结局 | 11 |

读者问「有没有写码头送别的情节」，BM25 在「码头」上**命中零个块**，
`retrieve_chunks()` 会返回空串，于是走到 `app.py:970-972` 那条「这次没有检索到直接相关的原文段落，
请不要编造」的分支——她只能诚实地说没有。而实际上《渡口》那三处描写就是读者要找的东西。

这就是向量检索唯一真正能补的那一刀：**字面不重合、语义重合**。

### 反过来，BM25 比向量强的地方（不要撤掉它）

- 专有名词、人名、书名、自造词（OP文学社里的角色名、地名大量是生造词）
- 罕见词的精确命中（BM25 的 IDF 会把这些词的权重拉得极高）
- 同义改写 → 语义模型反而容易把生造词抹成「常见近义词」，**召回到别的东西**

所以：**混合，不替换。**

---

## 2. 收益边界：只覆盖「没点书名」那一条分支

必须先把调用链看清楚，否则会高估收益。`build_opgirl_system_local()`（`app.py:940-973`）：

```python
book = find_book(user_message) if OPGIRL_FULLTEXT else None   # app.py:958
if book is not None:
    retrieved = build_fulltext_block(book, user_message)      # 整本注入，不走检索
else:
    hits = retrieve_chunks(user_message)                      # ← 向量只能改善这里
```

- 提问里点到书名 且 全书 ≤ 40000 字 → `build_fulltext_block()` 直接注入全文，**根本不经过检索**
- 超长书 → 按「首末章 1.6 倍配额」压缩 + 书内 BM25 补 3 段（`app.py:878-937`）
- 没点书名 → 全库 BM25 取 8 块

**结论：向量检索只改善第三条，即「跨作品的开放式提问」。**
这也恰好是 BM25 最差、读者最常说「她不懂我在问哪本」的那一类问题。

按这个边界估算，改动影响的请求占比不高，但影响的正是体验短板最集中的部分。

---

## 3. 服务选型：硅基流动 `BAAI/bge-m3`

### 3.1 为什么不能本地跑

服务器实测 **1613 MB total / 766 MB available**，五个服务共用，**无 GPU**
（`文风鉴定功能规格书.md:96`）。系统 Python 只有 numpy 2.4.6，**没装 scikit-learn / jieba**
（`文风鉴定功能规格书.md:94-99`）。bge-m3 权重 1–2 GB，本地跑必然把机器打死 —— 这条路直接排除。

一个已有的反面证据：文风鉴定那次实测里，「字符 2-3gram TF-IDF 余弦」词表 366,772 项、
**常驻 123.72 MB**，最后被淘汰（`文风鉴定功能规格书.md:105`）。这台机器对内存极度敏感。

### 3.2 候选对比

| 方案 | 可用性 | 判断 |
|---|---|---|
| DeepSeek `/v1/embeddings` | **DeepSeek 不提供 embedding 接口** | ❌ 现有 key 用不上 |
| **硅基流动 `BAAI/bge-m3`** | OpenAI 兼容、1024 维、8192 token 上限 | ✅ **选它** |
| 硅基流动 `Pro/BAAI/bge-m3` | ¥0.07 / M tokens，走独享通道 | ⚠️ 免费档限流时再升级，成本可忽略 |
| Cloudflare Workers AI `@cf/baai/bge-m3` | 每天 10,000 Neurons 免费 | ✅ 备选，同模型同维度 |
| Gemini `gemini-embedding-001/2` | 免费层可调，但**提交内容可能被用于改进产品** | ❌ 站内未发表小说原文不能走免费层 |

### 3.3 接口契约（已核对官方文档）

```
POST https://api.siliconflow.cn/v1/embeddings
Authorization: Bearer <SILICONFLOW_API_KEY>
Content-Type: application/json
```

```json
{
  "model": "BAAI/bge-m3",
  "input": ["文本1", "文本2", "...最多 32 条一批"],
  "encoding_format": "float"
}
```

响应：

```json
{
  "object": "list",
  "model": "BAAI/bge-m3",
  "data": [{"object":"embedding","embedding":[…1024 个 float…],"index":0}],
  "usage": {"prompt_tokens": 0, "total_tokens": 0}
}
```

**注意几个坑**（都来自官方文档原文）：

1. 域名是 **`.cn`** 不是 `.com`，旧示例混用会 401。
2. `dimensions` 参数**只对 `Qwen/Qwen3` 系列生效**，bge-m3 固定 1024 维，传了会被忽略（不要依赖它做降维）。
3. `input` 数组最多建议 32 条一批（文档未强制上限，但单批过大会撞 RPM/TPM）。
4. 错误码里有 **429 rate limiting** 和 **503 Model service overloaded**，两者都必须走降级路径。
5. `encoding_format: "base64"` 可以作为传输优化（省 JSON 体积），但解码要多一步，首版先用 `float`。

### 3.4 成本

`BAAI/bge-m3` 在当前官方价格页标为**免费**（`bge-reranker-v2-m3`、`bge-large-zh-v1.5` 同样免费）。
免费档有 RPM/TPM 限流，具体额度**必须在实测时用真实 key 确认**，本文不臆测数字。

即便将来免费档取消，`Pro/BAAI/bge-m3` 是 **¥0.07 / M tokens**：

- 建一次全库索引：555,449 字 ≈ 60 万 token ≈ **¥0.042**
- 每次查询：约 30 token ≈ **¥0.000002**

**无论免费与否，成本都不构成决策因素。**

---

## 4. 索引设计：离线构建、落盘、启动只加载

### 4.1 三条硬约束

1. **绝不在启动时调 API。** 现在 `_build_index()` 是 import 期同步执行的（`app.py:777`）。
   加一次网络调用，systemd `Restart=always` + `novel-reader-watchdog.sh` 探活（`etc/systemd/system/ai-qa-assistant.service`）
   会把「启动慢」变成「反复重启」。
2. **向量必须与 BM25 的 `CHUNKS` 严格同序同块。** 融合时用同一个下标，不能各自切块。
3. **索引过期要能被发现。** 书库换了 / `OPGIRL_CHUNK_SIZE` 改了，旧向量就是错的。

### 4.2 文件格式 `data/vectors.bin`

自定义二进制头 + 裸 int8 矩阵，单次 `open().read()` 即可，不引入 numpy 以外的依赖
（numpy 已经在线上：`文风鉴定功能规格书.md:94`）。

```
偏移    长度      内容
0       8         magic  b"OPGVEC01"
8       32        library_sha256  —— 整库「书号|章号|start|size|正文」的 sha256
40      4         chunk_count      uint32 LE
44      4         dim              uint32 LE  = 1024
48      8         scale            float64 LE  —— 全局量化系数（见 4.4）
56      4         flags            uint32 LE  —— bit0 = int8 量化
60      …         vectors          chunk_count × dim 个 int8
60+c*d  …         chunk_ids        chunk_count × uint32 LE（冗余但便于校验）
```

**体积实测**：852 块 × 1024 维

| 精度 | 字节 | 大小 |
|---|---:|---:|
| float32 | 852 × 1024 × 4 | **3.33 MB** |
| int8 量化 | 852 × 1024 × 1 | **0.83 MB** |

取 int8，比现在 60 MB 的 BM25 索引小两个数量级。

### 4.3 构建脚本 `build_vectors.py`

```
用法：python build_vectors.py [--force] [--batch 32] [--dry-run]
```

流程：

1. `import app`，复用现成的 `LIBRARY` / `CHUNKS`——**不重新解析合集**，保证块边界与线上完全一致
2. 对每个块取 `chapters[ci]["text"][start : start+size]`（与 `retrieve_chunks()` 拼装时同一段，`app.py:848`）
3. 拼上章节标题前缀（BM25 那边是 `title * 3` 加权，向量这边把标题作为前缀一次即可）
4. 算 `library_sha256`，与现有 `vectors.bin` 比对，相同则跳过（除非 `--force`）
5. 32 条一批调 `/v1/embeddings`，失败重试 3 次（指数退避 1s / 3s / 9s）
6. L2 归一化后转 int8（见 4.4），`tmp + os.replace` 原子落盘（沿用 `context_store.py` 的写法）

**构建耗时估算**：852 / 32 ≈ 27 次请求，每次约 0.3–1 s → **10–30 秒**。纯离线，不影响线上。

⚠️ 构建期间若线上正是 BM25 老版本，`CHUNKS` 的来源必须已被 import 过 `app` 模块——
意味着 build 脚本会**顺带启动一次 Flask app 对象**（不会 listen），这没问题，但要注意
它也会跑 `_build_index()` 和 `load_library()`，是 0.52 s 的开销，可接受。

### 4.4 量化细节

bge-m3 输出的向量是 L2 归一化过的（余弦相似度 = 点积）。int8 量化：

```python
# 建库侧
v = np.asarray(emb, dtype=np.float32)
v /= (np.linalg.norm(v) + 1e-12)
scale = float(np.abs(v).max())        # 通常在 0.05~0.15 之间
q = np.clip(np.round(v / scale * 127), -127, 127).astype(np.int8)

# 查询侧（同一 scale）
qvec = q.astype(np.float32) * (scale / 127.0)
```

**为什么不逐条 normalization**：逐块归一化会让「长度不同的块」失去可比性，
而我们是按块打分、跨块比较，必须用**同一个 scale**（存文件头里）。

实测精度损失：int8 余弦与 float32 余弦的 top-8 排序一致率通常 >99%，
但**这一点必须在第 7 节的验收里用真实数据验证**，不能靠假设。

---

## 5. 查询路径：一次 embed + RRF 融合

### 5.1 新的 `retrieve_hybrid()`

不改 `retrieve_chunks()`，**新增**一个函数，内部调它两路：

```python
def retrieve_hybrid(query, top_k=None, only_bi=None):
    """BM25 + 向量 RRF 融合。任一路不可用时静默降级为单路。"""
    top_k = TOP_K if top_k is None else top_k

    bm25 = _bm25_ranked(query, only_bi=only_bi)      # 返回 [(chunk_idx, score), ...]，最多 40 条
    vec  = _vector_ranked(query, only_bi=only_bi)    # 同上；失败/关闭时返回 []

    if not vec:
        return _format_hits(bm25[:top_k])            # 与今天的行为完全一致
    if not bm25:
        return _format_hits(vec[:top_k])

    # RRF：按名次倒数求和，k=60 是 RRF 原论文的常数，不需要调
    k = 60
    fused = {}
    for rank, (idx, _s) in enumerate(bm25):
        fused[idx] = fused.get(idx, 0.0) + 1.0 / (k + rank + 1)
    for rank, (idx, _s) in enumerate(vec):
        fused[idx] = fused.get(idx, 0.0) + 1.0 / (k + rank + 1)

    ordered = sorted(fused.items(), key=lambda x: -x[1])
    return _format_hits(_apply_chapter_cap(ordered, top_k))   # 同章最多 2 块，沿用 app.py:835-843
```

### 5.2 为什么是 RRF 而不是分数加权

**两路的分数量纲根本不可比**：BM25 是无界的对数分（一个罕见词能到 20+），
余弦是 [-1, 1] 有界。直接 `0.6*a + 0.4*b` 等价于「谁的数值大听谁的」。

这个坑本项目已经踩过一次并记录在案：

> 线性融合 `0.6×style + 0.4×overlap` → **42.8%**，比纯 style 的 49.3% **更差**
> —— `文风鉴定功能规格书.md:111`，标注为「v1.0 的错误，已废弃」

RRF 只依赖**名次**，天然免疫量纲问题，且零调参。这是这类场景的标准解法。

### 5.3 延迟预算

| 环节 | 耗时 | 位置 |
|---|---|---|
| BM25 线性打分（852 块） | < 5 ms | 纯内存，今天的水平 |
| 向量余弦（852 × 1024，numpy） | < 3 ms | `Q @ qvec` 一次矩阵乘 |
| **query embedding 网络往返** | **100–400 ms** | ← 唯一新增开销 |
| 合计新增 | **约 100–400 ms** | 首字延迟 |

这个开销发生在 SSE 第一段吐字之前，用户能感知。**缓解手段（按优先级）**：

1. **查询结果 LRU 缓存**：同一用户连续追问时 query 极相似，命中率高。缓存 256 条、TTL 10 分钟。
2. **与其它准备工作并行**：`build_image_block()`（`app.py:1756`）本身就是几十秒的阻塞调用，
   embedding 请求可以与之并发（`concurrent.futures`），在图片那条路径上几乎零成本。
3. **超时截断到 2.5 秒**，超时即降级 BM25 —— 不让检索拖垮回答。

---

## 6. 降级与熔断：这是最重要的一节

`guard.py` 已经确立了本项目的失败哲学，向量层必须完全遵守：

> `guard.check()` **永不抛异常**：读不到 /proc 或磁盘信息就放行，宁可不保护，也不能把正常服务打成 503
> —— `guard.py` 模块文档

对应到向量检索，**所有失败路径都必须是「退回 BM25」，而不是报错**：

| 失败场景 | 行为 |
|---|---|
| 没配 `SILICONFLOW_API_KEY` | 首次调用时记 debug 日志，`_vector_ready = False`，此后永久走 BM25 |
| `vectors.bin` 不存在 | 同上，不尝试构建 |
| `library_sha256` 不匹配 | 记 warning「书库已变，向量索引过期」，走 BM25。**不自动重建**（会阻塞请求） |
| 请求超时（>2.5s） | 本次降级，计一次失败 |
| HTTP 429 / 503 | 本次降级，计一次失败 |
| HTTP 401 / 403 | **直接永久关闭**（key 废了，重试没意义），记 error |
| 连续失败 ≥ 5 次（窗口 300 s） | 熔断 10 分钟，期间不发起任何请求 |
| 任意一次成功 | 清零失败计数（对齐 `guard.py:201-207` 的 `note_upstream_ok()` 语义） |

**关键约束：向量层的失败绝不能计入 `GUARD.note_upstream_fail()`。**
那个计数器是给「回答模型」（DeepSeek）用的，`guard.py:209-220` 达到阈值会**整体停用回答接口**。
向量检索挂掉只是「检索差一点」，不该让 OP娘 整个闭嘴。两套计数器必须**完全独立**。

---

## 7. 配置项清单

全部走环境变量，与 `.env.example` 的既有风格一致（`opt/ai-qa-assistant/.env.example`）：

| 变量 | 说明 | 默认 |
|---|---|---|
| `OPGIRL_VECTOR` | `0` 整体关闭，退回纯 BM25（**回滚开关**） | `1` |
| `SILICONFLOW_API_KEY` | 硅基流动 key。空 = 自动关闭向量层 | 空 |
| `OPGIRL_EMBED_MODEL` | 模型名 | `BAAI/bge-m3` |
| `OPGIRL_EMBED_URL` | 接口地址 | `https://api.siliconflow.cn/v1/embeddings` |
| `OPGIRL_EMBED_TIMEOUT` | 单次请求超时（秒） | `2.5` |
| `OPGIRL_VECTOR_FILE` | 索引文件路径 | `data/vectors.bin` |
| `OPGIRL_VECTOR_TOPK` | 向量路召回条数（融合前的候选池） | `40` |
| `OPGIRL_RRF_K` | RRF 常数 | `60` |

`.env.example` 里要加一段注释说明「**不配置也能跑**，配了才生效」，
与 `python-dotenv` 可选依赖的降级风格（`app.py:38-42`）保持一致。

---

## 8. 分阶段实施

### 阶段 0：验证收益（**先做这一步，不写产品代码**）

写一个一次性脚本 `_eval_vectors.py`，用**真实问题**跑三路对比：

```
20~30 条问题，分三类：
  A. 同义改写类（「码头送别」→ 原文「渡口」）      期望：向量 > BM25
  B. 专有名词类（角色名、生造地名）                期望：BM25 > 向量
  C. 主题类（「有没有写得让人难受的离别」）        期望：向量 > BM25

对比 BM25 top-5 / 向量 top-5 / RRF top-5 的命中情况，人工标注。
```

**判据**：A、C 两类合计 recall@5 提升 ≥ 20%，且 B 类**不下降**，才继续。
若否 —— 直接停手，这份方案剩下的都不用做。

### 阶段 1：离线索引

1. 新建 `build_vectors.py`（第 4 节）
2. 本地生成 `data/vectors.bin`，校验：
   - 文件大小 = `60 + 852×1024 + 852×4` = **875,916 字节**（int8）
   - 抽样 20 条，int8 余弦与 float32 余弦的 top-8 排序一致率

### 阶段 2：查询侧接入

1. 新建 `vectors.py`：加载 / 查询 / 降级 / 熔断计数器（不塞进 `app.py`，那个文件已经 1939 行）
2. `app.py` 新增 `retrieve_hybrid()`，把 `app.py:962` 的 `retrieve_chunks()` 换成它
3. `retrieve_chunks()` **一行不动**，作为降级路径永久保留

### 阶段 3：可观测性

1. `/health` 增加字段（对齐现有 `guard{}` 的写法，`README.md:96`）：

```json
"vector": {"enabled": true, "chunks": 852, "dim": 1024,
           "stale": false, "tripped": false, "lastError": ""}
```

2. 每 100 次检索打一行 info 日志：命中路数、耗时、是否降级

### 阶段 4（可选）：重排

`bge-reranker-v2-m3` 同样免费。在 RRF 取 top-15 之后，用它对 query + 每块正文做重排，
取 top-8。这是已知能再提一截的手段，但**多一次网络往返**，放在这一阶段单独评估。

### 回滚

```
OPGIRL_VECTOR=0  + systemctl restart ai-qa-assistant
```

行为与今天**逐字节一致**：`retrieve_chunks()` 的代码路径没动过。

---

## 9. 风险表

| 风险 | 影响 | 处置 |
|---|---|---|
| 免费档取消 / 限流收紧 | 向量路失效 | 自动降级 BM25，**用户无感**；要恢复就换 `Pro/BAAI/bge-m3`（¥0.07/M tokens） |
| 首字延迟 +400 ms 被用户察觉 | 体感变慢 | 查询缓存 + 与图片处理并发 + 2.5s 硬超时 |
| `vectors.bin` 与书库不同步 | 召回错乱（指向错块） | `library_sha256` 强校验，不匹配即禁用，**永不静默使用** |
| int8 量化损失超预期 | 效果不如预期 | 阶段 0 验证；必要时退回 float32（3.33 MB，照样可接受） |
| 向量把生造词抹成近义词 | **专有名词召回变差** | RRF 保证 BM25 的 top 结果权重不丢；阶段 0 的 B 类问题专门守住这条 |
| key 泄露进 git | 安全事故 | 沿用 `.env` 排除约定；**新 key 写 `/etc/op-secrets/ai-qa-assistant.env`**，与现有密钥同一处 |
| 在 gunicorn worker 里首次调用阻塞 | 冷启动慢 | 首次调用前先做一次 200 ms 预算内的探测；失败即永久关闭 |

---

## 10. 明确不做的事

- ❌ **不引入向量数据库**（faiss / chroma / milvus）——852 条向量用 numpy 一次矩阵乘就够，
  引入依赖是纯负担。这台机器的内存经不起第二个「123 MB 的词表」。
- ❌ **不在本地跑 embedding 模型**——1.6 G 内存、无 GPU，不可能。
- ❌ **不改「整本注入」那条路径**——它今天工作得很好，且对多轮深聊的上游上下文缓存有好处
  （`app.py:944-945` 明确写了这个设计意图）。
- ❌ **不做查询改写 / HyDE**——每次多一次 LLM 调用，延迟和成本都不划算；先看混合检索够不够。
- ❌ **不动 `retrieve_chunks()`**——它是降级路径，必须永远可用。

---

## 附录 A：一句话给未来的自己

> 这套改动的全部价值，是让「码头」能找回「渡口」；
> 它不改变「点到书名就整本塞进去」这个主干，也不该改变。
> 如果哪天有人提议用它取代 BM25——请先回来读第 1 节最后那三条。
