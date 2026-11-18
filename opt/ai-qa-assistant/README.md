# AI 问答助手（含 OP娘 模式）

一个基于 Flask + OpenAI 兼容 API 的流式问答 Web 应用，内置「OP娘」书店少女角色模式——
她深谙 OP 文学社的藏书（长篇小说 + 随笔短篇共 33 部），对 ACGN、轻小说与文学有深厚见解，
形象由画师 **夏霖** 所绘。

## 功能特性

- 💬 流式输出回答（Server-Sent Events）
- 🌙 明 / 暗双主题，记忆到浏览器
- 📖 **OP娘模式**：一键切换书店少女角色，带轻量 RAG（按关键词检索藏书节选注入 system prompt）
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

## 检索层 v2（BM25 全文分块 + 命中书名整本注入）

- 藏书按 `OPGIRL_CHUNK_SIZE`（默认 800 字）切块、重叠 120 字，启动时建内存索引；
- 查询用「中文二元组 + 英文词」切词，BM25 打分，取前 `OPGIRL_TOP_K`（默认 8）块，
  同章最多 2 块 —— 取代原先「每章前 2400 字、只取 3 段」的粗糙做法；
- 提问里点到某本书、且全书 <= `OPGIRL_FULLTEXT_MAX_CHARS`（默认 40000 字）时，
  **整本正文注入**，不再走检索；
- 超长书按章节均分截取，明确标注「……（本章后文略）」，并额外补该书内 BM25 最相关的 3 段；
- `OPGIRL_FULLTEXT=0` 可关闭整本注入，只保留 BM25 检索。

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `OPGIRL_FULLTEXT` | `0` 关闭整本注入 | `1` |
| `OPGIRL_FULLTEXT_MAX_CHARS` | 整本注入的字数上限 | `40000` |
| `OPGIRL_CHUNK_SIZE` | 分块大小（字） | `800` |
| `OPGIRL_TOP_K` | 检索返回块数 | `8` |
