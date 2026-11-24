# OP娘 多模态改造：可行性判断与执行方案

> **结论：现实，但必须先把「多模态」拆成三种，它们的难度差了一个数量级。**
> 其中**两种今天就能做、零外部依赖、零额外成本**；第三种（真正的看图说话）卡在
> 上游模型上，且是本方案里唯一需要你花钱、且要你自己拍板的部分。

---

## 0. 先看清现状：为什么「加多模态」不是加个按钮

当前的 OP娘 是一条**纯文本管道**，三处代码把它焊死了：

```python
# opt/ai-qa-assistant/app.py:883-889  —— 发出去的请求体只有文本
payload = {
    "model": model,
    "messages": messages,          # ← messages 里全是 {"role": ..., "content": "字符串"}
    "max_tokens": MAX_TOKENS,
    "temperature": TEMPERATURE,
    "stream": True,
}

# opt/ai-qa-assistant/app.py:873-875  —— 历史也被压成纯字符串
history = [{"role": m.get("role"), "content": m.get("content") or ""}
           for m in CTX.get(username)
           if m.get("role") in ("user", "assistant")]
```

而且上下文存储是按**字符数**记账的：

```python
# opt/ai-qa-assistant/context_store.py:221  —— 按 len() 算字数
while len(msgs) > 1 and sum(len(m.get("content") or "") for m in msgs) > self.max_chars:
```

```python
# opt/ai-qa-assistant/context_store.py:290  —— /api/context 也是按 len() 报用量
"chars": sum(len(m.get("content") or "") for m in msgs),
```

**这三处意味着：任何把 base64 图片塞进 `content` 的做法都会当场炸掉。**
一张 200 KB 的图 base64 后约 **267,000 字符**，而 `max_chars` 默认是 **6000**（`context_store.py:26`），
`msg_chars` 是 **900**（`context_store.py:27`）。图片还没发出去，上下文就已经爆了、
进度条直接顶满、用户被 `context_full` 锁死。

**所以第一步不是写图片上传，是给图片建一条「不经过 content 的旁路」。** 见第 3 节。

---

## 1. 三种「多模态」，分开评估

| # | 形态 | 用户能做什么 | 上游要求 | 工程量 | 成本 | 我的判断 |
|---|---|---|---|---|---|---|
| **A** | **视觉检索**：给 OP娘 一双眼睛去看**书库本身**（封面、插图、书单卡片） | 问「《死河》封面长什么样」「给我看看这本的图」 | **无**，纯本地 | 小 | **0** | ✅ **今天就能做，建议先做** |
| **B** | **上传图片 + 视觉模型**：用户拍书、截图、传封面问「这是哪本」 | 拖一张图进对话框，问问题 | 需要支持 image 的模型 | 中 | 按图计费 | ⚠️ **卡在上游，先验证** |
| **C** | **图片生成**：让 OP娘 画插画 | 「画一张……的插图」 | 需要图像生成模型 | 中 | 按图计费，比 B 贵 | ❌ **不建议**，与书店人设不符 |

### 为什么 A 是「真的多模态」而不是糊弄

你的 `READER_BOOKS` 里**每一本书都已经有封面图**了：

```python
# opt/ai-qa-assistant/app.py:385
"cover": str(cov.get("image") or "").strip(),
```

这是 **20 部作品**的封面 URL（实测 `READER_BOOKS` 20 条，全部有 `cover`；`LIBRARY["books"]` 是 33 部，多出的 13 部是合集里的单篇，没有独立封面）。今天 OP娘 完全「看不见」它们——
她只能读 `intro` 那 90 个字的文字简介（`app.py:665`）。**把封面交给视觉模型去描述一次、
缓存下来**，OP娘 就真的"看过"店里的每一本书了。这是一次性成本，之后复用。

### 为什么 B 必须你自己拍板

`OPENAI_MODEL` 默认是 `deepseek-chat`（`app.py:169`）。据我所知 **DeepSeek 官方的
`deepseek-chat` 不接受图片输入**——它是纯文本模型。要跑 B，你有三条路，每条都要你选：

1. **换模型**（如 Qwen-VL / GLM-4V / GPT-4o-mini），改 `OPENAI_BASE_URL` + `OPENAI_MODEL`。
   → 但 OP娘 的整本注入能到 4 万字（`context_store.py:33`），**大多数视觉模型吃不下**，
   等于要同时推翻现有的 RAG 策略。
2. **双模型**：视觉模型只负责「看图→转成一段文字描述」，描述再喂给现在的 `deepseek-chat`。
   → **这是最优解**：现有 RAG、人设、`[[REC:]]` 荐书、SSE 流式全部不用动。
3. **不换模型**：只做 A，不做 B。

> ⚠️ 本轮 **web_search / web_fetch 全部不可用**（`configured web provider "ddg" is not registered`），
> 所以我没法联网核实 DeepSeek 当前是否已支持视觉。**我没有替你猜。**
> 你自己 30 秒就能验（见第 5.1 节）。

---

## 2. 推荐路线：A → B（双模型）→ 不做 C

```
                        ┌─────────────────────────────────┐
   用户贴一张图  ──────▶ │  网关侧：存盘 + 生成 img_id      │
                        │  （绝不进 content，避免爆额度）   │
                        └───────────┬─────────────────────┘
                                    │
                    ┌───────────────▼────────────────┐
                    │ 视觉模型（仅此一处）             │
                    │ 「这张图是什么？」→ 一段文字描述  │
                    └───────────────┬────────────────┘
                                    │  纯文本描述
                    ┌───────────────▼────────────────┐
                    │  现有 deepseek-chat 管道         │
                    │  RAG / 人设 / [[REC:]] / SSE     │
                    │  ★ 一行都不用改 ★                │
                    └─────────────────────────────────┘
```

**这个设计的关键好处：视觉模型是外挂的一个「翻译官」，不是替换。**
现有的 BM25 检索（852 块）、整本注入、`[[REC:书名@章号]]` 荐书、SSE 流式、
频率限制、上下文配额——**全部保持原样**。

---

## 3. 工程清单（按优先级）

### 3.1 【必做】图片旁路：不能让图片进 content

新建 `opt/ai-qa-assistant/images.py`（约 120 行）：

```python
# 设计要点（不是最终代码，是契约）
IMAGES_DIR   = os.environ.get("OPGIRL_IMAGES_DIR", "data/images")
IMG_MAX_BYTES = 3 * 1024 * 1024        # 单图上限
IMG_TTL_HOURS = 48                      # 48 小时后自动删
IMG_PER_USER  = 20                      # 每用户最多留 20 张

def save(user, raw_bytes, mime) -> str:      # 返回 8 位 img_id，同步落盘
def load(img_id) -> bytes | None             # 校验归属，防越权
def purge() -> int                            # 启动时 + 每次写入后清理过期
```

**关键约束（不遵守就会出事故）：**

| 约束 | 为什么 | 在哪 | 
|---|---|---|
| 图片**只存路径/ID**，不存字节 | `context_store.py:221` 按 `len()` 算字数，base64 会爆 | `data/images/<img_id>.bin`，JSON 里只写 `{"image": "a1b2c3d4"}` |
| 入库前必须**校验归属** | 否则任何人拿到 `img_id` 就能读别人的图 | `load()` 里比对 `user` |
| 必须**校验真实格式** | 只信 `Content-Type` 头等于允许塞任意文件 | 读 magic bytes：`\xff\xd8\xff`=JPEG、`\x89PNG`=PNG、`GIF8`、`RIFF....WEBP` |
| 必须**限 TTL + 总量** | 否则磁盘无限涨 | 服务器 40G 用 7.1G（19%），但要设上限防意外 |

### 3.2 【必做】三个配置得动

| 文件:行 | 现值 | 改成 | 原因 |
|---|---|---|---|
| `app.py:45` `MAX_BODY_BYTES` | `1MB` | `6MB`（base64 后约 4.5MB 原图） | 1MB 只能传 ~750KB 原图，手机直出照片会超 |
| `app.py:180` `MAX_MESSAGE_CHARS` | `2000` | 保持 | 文字部分不受影响 |
| `app.py:182` `RATE_LIMIT_PER_MIN` | `6` | **图片请求单独 2/分钟** | 一次视觉调用比一次纯文本贵一个数量级，共用 6/分钟会被刷爆 |

nginx 侧 **不用改**：`etc/nginx/sites-available/novel-reader` 的
`client_max_body_size 50m` 是 server 级，够用。

### 3.3 【B 路线】改 `/api/chat` 的入参和出参

前端现在只发 `{"message": text}`（`templates/index.html:914`）。加一个可选字段：

```javascript
body: JSON.stringify({ message: text, images: ["a1b2c3d4"] })   // 向后兼容
```

后端在 `app.py:813-814` 之后插入：

```python
raw_imgs = data.get("images") or []
image_ids = [str(x) for x in raw_imgs][:4]        # 一轮最多 4 张
```

然后在 `app.py:878` 组装 `system_prompt` **之前**，把图交给视觉模型换成文字：

```python
if image_ids:
    vision_note = describe_images(image_ids, username)   # "图里是一本蓝色封面的书，书名印着…"
    system_prompt = system_prompt + "\n\n【客人给你看的图片】\n" + vision_note
```

**注意：`app.py:879-881` 的 `messages` 组装一行都不用改。** `user_message` 仍是纯文本。
这就是「外挂翻译官」的全部价值。

### 3.4 【B 路线】多一个视觉端点配置

`app.py:167-177` 那一组 `OPENAI_*` 旁边加：

```python
VISION_API_KEY  = os.environ.get("VISION_API_KEY", "")
VISION_BASE_URL = os.environ.get("VISION_BASE_URL", "")
VISION_MODEL    = os.environ.get("VISION_MODEL", "")
VISION_MAX_CHARS = int(os.environ.get("VISION_MAX_CHARS", "400"))   # 描述要短，否则吃掉 RAG 预算
```

`VISION_API_KEY` 空 = 视觉功能自动关闭，页面上的上传按钮隐藏。
**这样一个 .env 就能把功能关掉，不用回滚代码。**

### 3.5 【A 路线】封面视觉索引（零成本，先做这个）

一次性脚本 `scripts/opgirl-index-covers.py`：

```
遍历 READER_BOOKS[*].cover (20 部)
  → 读本地文件（不用下载，见下）→ 视觉模型生成 80 字描述 → 存 data/covers.json
```

之后 `build_opgirl_system_local()`（`app.py:656-689`）在 `catalog` 后面附上：
```
各书封面实拍：1.《少女骑士病》深蓝底、少女侧影、右上角烫银书名……
```

**这为什么值得先做：** 它把「OP娘 能聊封面/装帧」这件事变成**本地一次查询**，
用户问「哪本封面是红的」她答得上来。而现有代码里她连看都没看过封面——
`app.py:665` 只取 `intro[:90]`。

### 3.6 前端：粘贴即上传，不要做成「点按钮选文件」

`templates/index.html` 现有的 `textarea#input`（第 537 行）上挂三个事件即可，
不用改布局：

```javascript
inputEl.addEventListener("paste", (e) => {        // ← 最自然的入口：截图直接 Ctrl+V
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith("image/"));
  if (!item) return;
  e.preventDefault();
  addPendingImage(item.getAsFile());
});
inputEl.addEventListener("dragover", ...);        // 拖进来
inputEl.addEventListener("drop", ...);
```

缩略图预览条插在 `.ctx-quota`（第 532 行）和 `.composer`（第 536 行）之间，
**不占新的一行高度**（移动端 375px 宽下 `.input-area` 已经很挤，见
`templates/index.html:418` 的移动端覆盖样式）。

---

## 4. 成本估算

### 4.1 钱

| 项 | 量 | 说明 |
|---|---|---|
| A 路线（封面索引） | **一次性 20 张图** | 20 × 约 1.2k token ≈ 2.4 万 token，**一次几分钱**，之后永久复用 |
| B 路线（用户传图） | 每张约 **1–1.5k token**（1024×1024 量级，按 patch 计费，各家不同） | 现有 `MAX_TOKENS=2048` 只算输出，**输入侧没上限**——这是隐患 |
| B 路线的隐藏成本 | 视觉描述 400 字 ≈ 600 token **进 system prompt** | 每次提问都要重发。所以要 `VISION_MAX_CHARS` 压到 400 以内 |

**关键风险：现有 `RATE_LIMIT_PER_MIN=6` 是按「提问次数」算的，不是按「token」算的。**
一张图 = 1.5k token，6 张/分钟 = 每分钟 9k token 输入。一个人一小时能烧掉 54 万 token。
**必须给图片请求单独设更低的配额。**

### 4.2 内存与磁盘

| 项 | 现在 | 加 B 之后 | 
|---|---|---|
| 进程常驻 | 78.8 MB | **基本不变**（图片不驻留内存，只在请求期间过一下） |
| 磁盘 | 30 MB | + `data/images`，按 20 张 × 3MB × 200 用户 = **最坏 12 GB** |
| → 兜底 | — | `IMG_PER_USER=20` + `IMG_TTL_HOURS=48` 双闸门，实际远低于最坏值 |

服务器 `/dev/vda3` 40G 用 7.1G，还有 33G 余量，能扛。但**`IMG_PER_USER` 和 `IMG_TTL_HOURS` 不能省**。

---

## 5. 先验证，别先写代码

### 5.1 上游到底支不支持看图（30 秒，你自己跑）

```bash
# 拿一张小图转 base64（Linux/Mac）
IMAGE_B64=$(base64 -w0 test.jpg)

curl -s https://api.deepseek.com/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-chat",
    "messages": [{"role":"user","content":[
      {"type":"text","text":"这张图里是什么？"},
      {"type":"image_url","image_url":{"url":"data:image/jpeg;base64,'"$IMAGE_B64"'"}}
    ]}]
  }'
```

- 返回正常补全 → **`deepseek-chat` 已支持视觉**，B 路线可以直接用同一套 `OPENAI_*` 配置，不用双模型。
- 返回 `400` / `invalid content type` / `model does not support image` → **确认不支持**，走第 2 节的双模型方案。

> 这一步不做就写代码，等于赌。而且赌错的代价是整个 `/api/chat` 改造白做。

### 5.2 本地先跑，别直接上云

你已经有了本地环境（见 [执行方案-本地OP娘与云端故障切换.md](执行方案-本地OP娘与云端故障切换.md)）。
**多模态改造必须先在本地验证，再推云**，理由：
- 图片上传是唯一会让 `MAX_BODY_BYTES` 从 1MB 涨到 6MB 的改动，出问题会把云端 1.6G 的机器拖垮；
- 本地有 `switcher.py` 兜底，坏了立刻切回云端，用户无感；
- 本地测试不烧云端额度。

---

## 6. 分期计划

| 阶段 | 内容 | 改动面 | 依赖 | 风险 | 预估 |
|---|---|---|---|---|---|
| **P0** | 跑 5.1 的 curl 验证 | 无 | `OPENAI_API_KEY` | 无 | 1 分钟 |
| **P1** | **A 路线：封面视觉索引** | 新增 `scripts/opgirl-index-covers.py` + `app.py:656-689` 加几行 | 有视觉模型（哪怕是外挂的） | 低 | 半天 |
| **P2** | 图片旁路 `images.py` + 前端粘贴上传（**只存不用**） | 新增 1 文件 + 前端 3 个事件 | 无 | 低 | 1 天 |
| **P3** | 接视觉模型，`/api/chat` 加 `images` 字段 | `app.py` 约 40 行 + 3 个 env | P0 结论 | 中 | 1 天 |
| **P4** | 本地跑一周，压测 + 磁盘监控 | 无 | P1–P3 | 低 | 观察期 |
| **P5** | 推云（按 `scripts/README.md` 规程：先改仓库、再 scp、`systemctl reload`） | 云上 `/opt/ai-qa-assistant` | P4 通过 | 中 | 1 小时 |

**P1 和 P2 可以并行，且都不依赖 P0 的结论**——这是我建议的最小起步：
先用 A 路线让 OP娘「看见」店里的 20 本书（零上游依赖、零运行成本），
同时把图片上传的管道铺好但先不接模型。等 P0 验证结果出来，P3 只是接线。

### 回滚

- P1：删 `data/covers.json` 和 `app.py` 那几行，ver 回退即可。
- P2/P3：**`VISION_API_KEY` 置空 → 上传按钮自动隐藏、`/api/chat` 忽略 `images` 字段**。
  这是设计时就留好的开关，不用改代码。
- 云上：`systemctl reload ai-qa-assistant`（**不要 restart**，`scripts/README.md:55`
  实测 reload 期间 226 次请求 0 失败）。

---

## 7. 结论

| 问题 | 回答 |
|---|---|
| 加多模态现实吗？ | **现实，但不是「改一下 API 调用」那么简单**——三处按字符数记账的代码（`app.py:873-875`、`context_store.py:221`、`:290`）会被图片当场撑爆。 |
| 最该先做什么？ | **A 路线（封面视觉索引）**。你的 `READER_BOOKS` 里 20 本书的封面**图就在本地** `opt/novel-reader/assets/covers/`（实测 20 个文件、10.5 MB），URL 已经在 `app.py:385` 里躺着了，今天 OP娘 一个都看不见。**连下载都不需要**，这是零依赖、零运行成本、半天能落地的真收益。 |
| 真正的风险在哪？ | **上游模型支不支持看图**。我无法联网核实，所以给了你 5.1 的验证命令。**不验证就动手 = 赌。** |
| 会不会拖垮服务器？ | 内存不会（图片不驻留）。**磁盘会**，如果 `IMG_PER_USER` / `IMG_TTL_HOURS` 不设。 |
| 成本会失控吗？ | 会，如果沿用 `RATE_LIMIT_PER_MIN=6`。**图片请求必须单独配额。** |
| 现有功能要推倒吗？ | **不用。** 「视觉模型当翻译官、描述喂给现有 `deepseek-chat`」这个设计下，RAG、人设、`[[REC:]]`、SSE 全部一行不改。 |
