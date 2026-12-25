# AI 问答助手（含 OP娘 模式）

一个基于 Flask + OpenAI 兼容 API 的流式问答 Web 应用，内置「OP娘」书店少女角色模式——
她深谙 OP 文学社的藏书（长篇小说 + 随笔短篇共 33 部），对 ACGN、轻小说与文学有深厚见解，
形象由画师 **夏霖** 所绘。

## 功能特性

- 💬 流式输出回答（Server-Sent Events）
- 🌙 明 / 暗双主题，记忆到浏览器
- 📖 **OP娘模式**：一键切换书店少女角色，带轻量 RAG（关键词检索藏书节选注入上下文）
- 🧠 **按用户保存上下文**：刷新页面、换设备都能接着聊，用户可一键清空（容量上限见下文）
- 🔗 **书名自动成链**：回答里出现的每本书都会链到主站作品/章节子页，并在书页浮窗里可翻页查看
- 🗂️ 顶栏 OP文学社官网链接（https://opliterature.com）
- ✅ `/health` 健康检查接口（返回模型、藏书数量与上下文用量）

## 目录结构

```
ai-qa-assistant/
├── app.py                 # Flask 后端：接口、流式、藏书解析与检索
├── opgirl_prompt.py       # OP娘 提示词库（角色设定 + 条件扩展点，独立维护）
├── context_store.py       # 按用户持久化的对话上下文（限额、裁剪、过期）
├── booklinks.py           # 书名识别 → 主站子页链接（含最近 3 轮去重）
├── requirements.txt       # Python 依赖
├── .env.example           # 配置模板（复制为 .env 后填写）
├── .gitignore
├── data/                  # 藏书文本 + 运行时生成的 contexts.json（不入库）
├── templates/
│   └── index.html         # 前端页面（纯前端，无构建步骤）
└── static/
    ├── opgirl.jpg         # OP娘 线稿（聊天背景与头像）
    └── opgirl-art.png     # OP娘 立绘（备用）
```

## 环境要求

- Python 3.10+
- 可访问的 OpenAI 兼容 Chat Completions API（默认已配置 DeepSeek）

## 部署步骤

```bash
# 1. 安装依赖
pip install -r requirements.txt

# 2. 配置密钥与接口（务必复制模板后填写，不要直接改 .env.example）
cp .env.example .env
#   然后编辑 .env，填入 OPENAI_API_KEY 等

# 3. 启动
python app.py
#   默认监听 http://127.0.0.1:5077（与 nginx 的 /qa/ 反代目标一致）
```

浏览器打开 `http://<服务器IP>:5077` 即可使用。

> 生产环境建议用 gunicorn 等 WSGI 服务器托管，例如：
> `gunicorn -w 4 -b 127.0.0.1:5077 app:app`
> 对话上下文已改为「文件即真相 + 跨进程文件锁」，多 worker 并发写不会再互相覆盖，
> 因此 `-w` 可以大于 1。藏书仍在进程启动时一次性解析，多 worker 会各自解析一次，属正常开销。

## 配置说明（.env）

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `OPENAI_API_KEY` | API 密钥（必填） | `sk-your-api-key-here` |
| `OPENAI_BASE_URL` | API 基础地址 | `https://api.deepseek.com/v1` |
| `OPENAI_MODEL` | 模型名 | `deepseek-chat` |
| `SYSTEM_PROMPT` | 普通模式系统提示 | 中文问答助手 |
| `MAX_TOKENS` | 单次回答最大 token | `2048` |
| `TEMPERATURE` | 采样温度 | `0.7` |
| `API_TIMEOUT` | 上游请求超时（秒） | `60` |
| `PORT` | 监听端口 | `5077` |
| `MAX_MESSAGE_CHARS` | 单条提问最大字数 | `2000` |
| `RATE_LIMIT_PER_MIN` | 每账号每分钟提问上限 | `6` |
| `MAX_BODY_BYTES` | 请求体字节上限 | `1048576` |
| `OPGIRL_LIBRARY_PATH` | 长篇小说合集路径 | 见文件内默认 |
| `OPGIRL_LIBRARY_EXTRA_PATH` | 随笔/短篇合集路径 | 见文件内默认 |

`OPGIRL_LIBRARY_PATH` / `OPGIRL_LIBRARY_EXTRA_PATH` 已内置默认指向两份 OP文学社文本合集；
如需更换藏书，改这两个环境变量即可，无需改动代码。

## OP娘模式

点击输入框上方的「📖 OP娘」按钮即可切换。该模式下：

- 角色设定集中在 `opgirl_prompt.py` 的 `OPGIRL_PROMPT`，其创作者为画师 **夏霖**；
- 聊到店里的书时，会从藏书库检索相关节选注入上下文，给出贴合原著的回答；
- 对 ACGN / 轻小说 / 文学可自由展开专业见解，其余现实话题保持「不谙世事」的天真感；
- `CONDITIONS` 列表为「条件触发」扩展点，新增规则只改这个列表即可。

## 接口说明

- `GET /`：前端页面
- `GET /health`：健康检查，返回 `{"status":"ok","model":...,"opgirl_books":33,"linked_books":34,"context":{...}}`
- `POST /api/chat`：问答，请求体 `{"message"}`（上下文在服务端按用户保存，前端不再上传 history）；
  响应为 SSE 流，逐段返回 `{"content": "..."}`，结束时先下发
  `{"html": "...", "recs": [...]}`（书名已带链接、卡片数据），再发 `[DONE]`
- `GET /api/context`：取回本人上下文（`messages` 里 assistant 条目附 `html`、`recs`）与用量上限
- `POST /api/context/clear`：清空本人上下文，返回被清掉的条数

## 对话上下文（按用户保存）

每位登录用户一份，落盘在 `data/contexts.json`（原子写入、权限 600、文件损坏自动另存 `.corrupt` 并重建）。

| 变量 | 含义 | 默认 |
| --- | --- | --- |
| `AI_CTX_MAX_MESSAGES` | 单用户最多保留的消息条数 | `12`（6 轮） |
| `AI_CTX_MAX_CHARS` | 单用户上下文总字数上限 | `6000` |
| `AI_CTX_MSG_CHARS` | 单条消息入库前截断长度 | `900` |
| `AI_CTX_MAX_USERS` | 最多保存的用户数（超出按最近活跃淘汰） | `200` |
| `AI_CTX_TTL_DAYS` | 闲置多少天自动过期 | `7` |
| `AI_CTX_FILE` | 存储文件路径 | `data/contexts.json` |
| `AI_REC_DEDUPE_TURNS` | 同一本书多少轮内不重复给链接 | `3` |

这些默认值按当前服务器（1.6G 内存 / 33G 可用盘 / DeepSeek 64K 窗口）定：
200 用户 × 约 6KB ≈ 1.2MB，磁盘与内存都可忽略；真正的瓶颈是模型窗口——
整本注入最多 4 万字（约 3 万 token），叠加 6000 字历史（约 4500 token）仍留有余量。
超过上限时从最旧的整轮开始丢，保证最近的对话完整。

线上 `/etc/op-secrets/ai-qa-assistant.env` 把三档都放大到 **24 / 12000 / 1200**
（flash 与 pro 共用同一套存储上限，不是各存一份），单用户约 12KB、200 用户顶格
约 2.4MB，实测解析后 RSS 只涨约 7MB —— 聊天历史从来不是内存瓶颈。

## 保护模式（服务守卫 / 熔断）

`guard.py` 盯四个硬指标，任一越线就把「回答」这一件事停掉；
页面外壳、历史记录、额度条、静态资源全部照常。

| 触发 | 默认阈值 | 说明 |
| --- | --- | --- |
| `memory` | 可用内存 < `AI_GUARD_MIN_AVAIL_MB`(150) | 读 `/proc/meminfo` 的 MemAvailable |
| `disk` | 存档盘剩余 < `AI_GUARD_MIN_DISK_MB`(300) | 只算 `AI_CTX_FILE` 所在分区 |
| `rss` | 进程 RSS > `AI_GUARD_MAX_RSS_MB`(0) | 0 = 关闭，需要时再开 |
| `upstream` | 连续失败 ≥ `AI_GUARD_UPSTREAM_FAILS`(6) 次，窗口 300 秒 | 上游挂了就别再排队 |
| `manual` | 存在 `<state_dir>/guard.stop` | 运维手动停用，**删掉文件即解除** |

停用期间的接口行为：

- `POST /api/chat`、`POST /api/upload` → `503` +
  `{"code":"service_suspended", ...}` + 中文说明 + `Retry-After: 30` +
  `X-OPGirl-Guard: suspended`。用 503 而不是 429：429 会被用户理解成「我请求太多」。
- `GET /health` → **仍然是 200**，另带 `guard{suspended,kind,memAvailableMB,diskFreeMB}`。
  原因：`usr/local/bin/novel-reader-watchdog.sh` 把非 2xx 当成进程挂了直接 restart，
  而保护模式恰恰是不想被重启。
- `GET /api/modes` → 带 `guard` 字段。前端每 20 秒的轮询顺手刷新状态，不另开定时器；
  页面显示一条暖色提示条（`#guardBar`）并锁住输入框、把 placeholder 换成
  「OP娘 正在休息，暂时不能提问」。
- 恢复是滞回的：内存要回到 `AI_GUARD_RECOVER_AVAIL_MB`(320) 并持续
  `AI_GUARD_RECOVER_HOLD`(60) 秒才解除，避免在阈值附近来回抖。

状态文件 `guard.json`（只在状态变化时落盘，权限 600）与 `guard.stop` 默认放在
`AI_CTX_FILE` 所在目录 —— 云端即 `/opt/ai-qa-assistant/data/`，本地即
`.local-opgirl/` —— 也可用 `AI_GUARD_DIR` 覆盖。`guard.check()` **永不抛异常**：
读不到 /proc 或磁盘信息就放行，宁可不保护，也不能把正常服务打成 503。

## 书名链接与书页浮窗

- 回答里出现的**每一本**藏书都会被识别并变成链接：作品页 `/work/<id>`，
  合集里的单篇直达章节 `/work/<合集id>/<章号>`（如《死河》→ 随笔及短篇合集第 1 章）；
- 书名带书名号、引号、间隔号都能命中（`「夜」是夕的推` 写成 `夜是夕的推` 也认）；
- **最近 3 轮（OP娘 的 3 条回答）里已经给过链接的书，本轮不再给**，避免反复推同一本；
- 每条回答下方是一组「书页浮窗」，一次只显示一本，左右两侧是半透明翻页按钮，右上角显示 `1 / N`；
- 模型的 `[[REC:书名@章号]]` 标记只用于补精确章号，标记本身不会出现在页面上。

## 注意事项

- `.env` 含密钥，**已被 `.gitignore` 排除，切勿提交或对外公开**。
- 部署包已不含 `.env`，首次部署请按上方步骤创建并填写。
- 静态资源（线稿/立绘）已随包提供，无需额外下载。

## 检索层 v3（句读切块 + 三级召回 + 稳定前缀）

> 仍然**不是向量检索**，没有 embedding、没有向量库、没有新增依赖。
> 全部改动靠「更好的切块 + 更全的召回 + 更合理的 token 布局」拿收益。

### 切块

- 藏书按句读切块（`OPGIRL_SENT_CHUNK=1`，默认）：先按句末标点切句，再贪心合并到
  `OPGIRL_CHUNK_SIZE`（默认 800 字）以内，块间重叠约 120 字且落在句子边界上。
  v2 的固定窗切块把 83% 的块断在句子中间；现在块尾是完整句末的比例从 17.1% 升到 95.4%。
- `OPGIRL_SENT_CHUNK=0` 退回 v2 的固定窗切块。

### 召回（三级兜底，只有前一级零命中才走下一级）

1. **BM25**：中文二元组 + 英文词，`k1=1.5 / b=0.75`，与 v2 完全一致；
2. **字面兜底**：把查询串当子串在全库扫描，按「命中次数 × 片段长度」排序。
   修的是单字查询 100% 失效 —— 切词只产二元组，`雪`/`雨` 永远不在词表里，
   v2 对「雪」返回空串（而全库「雪」出现了 397 次）。实测开销 0.36 ms。
3. **单字稀有度加权**：查询在书库里连子串都找不到时（「讲雪」——原文没有这个词，
   但显然在问「雪」），把查询拆成单字、用 `log(N/df)` 加权。
   与「二元组拆单字喂 BM25」不同，这里 df 过半的虚词（的/了/是）权重自动趋零，
   稀有度完成了筛选，不需要人工维护停用词表。

- `OPGIRL_LITERAL_FB=0` 关闭后两级兜底。

### 选取

- 同章上限 `OPGIRL_PER_CHAPTER`（默认 2），同书上限 `OPGIRL_PER_BOOK`（默认 4）。
  藏书里有 19 本是单章短篇，一个章节就是整本书，所以 v2 的「同章 2 块」等于
  「每本书最多给 1600 字」——《自留地》丢 88%、《恶魔与神龛》丢 78%、《纸灰》丢 72%。

### 路由

- **历史感知**（`OPGIRL_HISTORY_AWARE=1`）：检索原本只看本轮问题，历史只给模型看，
  所以「那他后来呢」「还有呢」这类追问的检索是瞎的。开启后把上一轮（非寒暄的）提问
  拼进检索查询。
- **寒暄短路**（`OPGIRL_SMALLTALK_SKIP=1`）：「你好呀」「谢谢啦～」不再检索、不注入原文，
  每轮省 3000~4000 字符。注意它必须排在整本注入判断之前，否则短句会被判成追问、
  拼上上一轮的书名而整本注入。

### token 布局

- **稳定前缀**（`OPGIRL_STABLE_PREFIX=1`）：system 只放「人格 + 书目 + 规则」，
  每轮变动的原文节选改放本轮 user 消息。
  v2 把检索结果嵌在 system 里，于是 system 每轮都变，而消息结构是
  `[system] + history + [user]` —— system 一变，history 全部落在变化点之后，
  上游前缀缓存必然失效（实测公共前缀只有 25%）。

### 整本注入

- 提问点到某本书、且全书 <= `OPGIRL_FULLTEXT_MAX_CHARS`（默认 40000 字）时整本注入；
- 超长书按章节配额截取，配额现在**看提问**：命中章 `OPGIRL_QUOTA_HIT_BOOST`（默认 3.2）倍、
  首末章 `OPGIRL_QUOTA_EDGE_BOOST`（默认 1.0）倍。实测命中章能扩到 2.7~3.1 倍。
  v2 不管问什么都给首末章 1.6 倍。

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `OPGIRL_FULLTEXT` | `0` 关闭整本注入 | `1` |
| `OPGIRL_FULLTEXT_MAX_CHARS` | 整本注入的字数上限 | `40000` |
| `OPGIRL_CHUNK_SIZE` | 分块大小（字） | `800` |
| `OPGIRL_CHUNK_OVERLAP` | 块间重叠（字） | `120` |
| `OPGIRL_TOP_K` | 检索返回块数 | `8` |
| `OPGIRL_SENT_CHUNK` | `0` 退回固定窗切块 | `1` |
| `OPGIRL_LITERAL_FB` | `0` 关闭字面/单字兜底 | `1` |
| `OPGIRL_PER_CHAPTER` | 同章上限，`0` 不限 | `2` |
| `OPGIRL_PER_BOOK` | 同书上限，`0` 不限 | `4` |
| `OPGIRL_HISTORY_AWARE` | `0` 关闭历史感知 | `1` |
| `OPGIRL_SMALLTALK_SKIP` | `0` 关闭寒暄短路 | `1` |
| `OPGIRL_STABLE_PREFIX` | `0` 退回 v2 的 system 布局 | `1` |
| `OPGIRL_QUOTA_HIT_BOOST` | 整本注入命中章权重 | `3.2` |
| `OPGIRL_QUOTA_EDGE_BOOST` | 整本注入首末章权重 | `1.0` |
| `OPGIRL_LOOSE_TITLE_MIN` | 裸书名命中的最小标题长度 | `2` |
| `OPGIRL_REFER_SHORT` | 追问判定的短句阈值 | `8` |
| `OPGIRL_REFER_LOOSE_MAX` | 弱指代起始句的最大长度 | `14` |

**回退**：全部开关置成 v2 值后，检索结果与 v2 逐字节相同
（`_tmp_test/compat_v2.py` 覆盖切块边界、`retrieve_chunks`、`find_book`、
`build_fulltext_block`、`build_opgirl_system_local` 五个面）。

