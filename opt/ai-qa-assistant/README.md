# AI 问答助手（含 OP娘 模式）

一个基于 Flask + OpenAI 兼容 API 的流式问答 Web 应用，内置「OP娘」书店少女角色模式——
她深谙 OP 文学社的藏书（长篇小说 + 随笔短篇共 33 部），对 ACGN、轻小说与文学有深厚见解，
形象由画师 **夏霖** 所绘。

## 功能特性

- 💬 流式输出回答（Server-Sent Events）
- 🌙 明 / 暗双主题，记忆到浏览器
- 📖 **OP娘模式**：一键切换书店少女角色，带轻量 RAG（按关键词检索藏书节选注入 system prompt）
- 🔗 顶栏 OP文学社官网链接（https://opliterature.com）
- ✅ `/health` 健康检查接口（返回模型与藏书数量）

## 目录结构

```
ai-qa-assistant/
├── app.py                 # Flask 后端：接口、流式、藏书解析与检索
├── opgirl_prompt.py       # OP娘 提示词库（角色设定 + 条件扩展点，独立维护）
├── requirements.txt       # Python 依赖
├── .env.example           # 配置模板（复制为 .env 后填写）
├── .gitignore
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
#   默认监听 http://0.0.0.0:5000
```

浏览器打开 `http://<服务器IP>:5000` 即可使用。

> 生产环境建议用 gunicorn 等 WSGI 服务器托管，例如：
> `gunicorn -w 1 -b 0.0.0.0:5000 app:app`
> 注意：藏书在进程启动时一次性解析，多 worker 会各自解析一次，属正常开销。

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
| `PORT` | 监听端口 | `5000` |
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
- `GET /health`：健康检查，返回 `{"status":"ok","model":...,"opgirl_books":33}`
- `POST /api/chat`：问答，请求体 `{"message","history","mode"}`，
  `mode` 为 `"opgirl"` 时启用 OP娘 角色；响应为 SSE 流，逐段返回 `{"content": "..."}`，结束发 `[DONE]`。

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
