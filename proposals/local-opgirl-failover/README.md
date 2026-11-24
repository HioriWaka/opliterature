# 本地 OP娘 + 云端故障切换

配套方案文档：[`../../执行方案-本地OP娘与云端故障切换.md`](../../执行方案-本地OP娘与云端故障切换.md)

## 这是什么

让你的 Windows 本机跑一份 OP娘（`opt/ai-qa-assistant`），并通过一个本机网关在
「本地实例」和「云端 www.opliterature.com/qa/」之间自动切换。

**只影响你本机。云服务器一个字节都没动。**

## 三个文件

| 文件 | 作用 |
|---|---|
| `start-local.ps1` | 一键启动/停止。拉起 `serve_opgirl.py` + `switcher.py`，等就绪，打印访问地址。**幂等**：已经在跑时不报错，直接打印地址 |
| `serve_opgirl.py` | 本地 OP娘 运行外壳。用 `werkzeug.make_server(threaded=True)`，不依赖 gunicorn/waitress |
| `switcher.py` | 故障切换网关。单一入口 `127.0.0.1:5080/qa/`，本地活转本地、本地死转云端；另外把站点根的 `/assets/*`（palette.css / sitenav.css / theme.js / covers）直接由本地 `opt/novel-reader/assets` 供出，本地缺这份文件时才回落到云端 |
| `make-shortcut.ps1` | 在桌面生成「OP girl (local)」与「OP girl (local) - stop」两个快捷方式 |
| `opgirl.ico` | 快捷方式图标，从 `opt/ai-qa-assistant/static/opgirl.jpg` 缩放生成，内含 256/128/64/48/32/16 六档 |
| `nginx-failover-snippet.conf` | 云侧 nginx 改造**提案**（未启用）。只在你要让「别人也能用」时才需要 |

## 用法

最省事：双击桌面上的 **OP girl (local)**。它会静默拉起本地实例、把浏览器开在
<http://127.0.0.1:5080/qa/>；再双击一次不会报错，只是重新打开那个页面。
收工双击 **OP girl (local) - stop**。

命令行等价写法：

```powershell
# 启动（默认 5080 网关 / 5099 应用）；-Open 表示顺带打开浏览器
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -Open

# 换端口
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -Port 5199 -SwitchPort 5188

# 停止
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -Stop
```

然后浏览器开 <http://127.0.0.1:5080/qa/>。

查看当前走的是哪边：

```powershell
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:5080/__switch/status).Content
```

响应头 `X-Opgirl-Backend: local` 或 `cloud` 也能看出来。

## 身份：本机免登录（LOCAL_TRUST_USER）

原来的做法是「转发 `session` cookie 给云端问 `/api/me` 我是谁」，这条路在本地会死两次：

1. `opt/novel-reader/app.py:512-514` 设了 `SESSION_COOKIE_SECURE = True`，cookie 是
   Secure + host-only（绑 www.opliterature.com），浏览器在 `127.0.0.1` 源上**不会发送**它；
2. 云端一挂，本地就再也认不出人，白部署。

现在改成：启动时解析一次用户名并缓存到 `.local-opgirl/local-user.txt`，之后通过环境变量
`LOCAL_TRUST_USER` 直接交给 app（`app.py:65` 起，`current_identity()` 第一行短路返回）。
**云端不设这个变量，行为一个字节都没变。**

解析顺序：`-TrustUser <名字>` → `local-user.txt` → 用 `.session-cookie` 打云端 `/api/me` 换一次
→ 都没有则回落成中性名 `local`。换账号最省事：

```powershell
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -Stop
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -TrustUser 你的主站用户名
```

本地上下文存在自己的 `.local-opgirl/contexts.json`，与云端 `/opt/ai-qa-assistant/data/contexts.json`
是两份独立文件，所以本地叫什么都不影响云端记录；用同一个名字只图个心理一致。

> 想恢复「跟随云端登录态」就把 `local-user.txt` 删掉，并照样写 `.session-cookie`：

1. 浏览器登录 <https://www.opliterature.com>
2. F12 → Application → Cookies → `www.opliterature.com` → 复制 `session` 的值
3. 写进 `.local-opgirl/.session-cookie`（整行值，或 `session=<值>`）
4. `switcher.py` 只在**转本地**时把它注入 `Cookie` 头

> ⚠️ 这是明文登录凭证。`.local-opgirl/` 已在 `.gitignore` 里，不要外传、不要提交。

## 运行时目录

```
.local-opgirl/
  logs/app.log  logs/switcher.log
  app.pid  switcher.pid  app.ready
  contexts.json        本地会话上下文（和云端独立）
  .session-cookie      可选，见上
```

整个目录都在 `.gitignore` 里。删掉它 = 完全回滚。

## 环境变量（start-local.ps1 自动设置）

| 变量 | 值 | 说明 |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `5099` | 只绑本机回环 |
| `APP_BASE` | `/qa` | 只影响模板里生成的链接，**不改 Flask 路由** |
| `MAIN_SITE` | `https://www.opliterature.com` | 登录态校验的转发目标（`app.py:113`） |
| `AI_CTX_FILE` | `.local-opgirl/contexts.json` | 本地上下文存储 |
| `READER_DATA_PATH` | `opt/novel-reader/assets/novel-data.js` | 书库数据源 |
| `AI_CTX_MAX_MESSAGES` | `80` | **本地放宽**（云端是 24） |
| `AI_CTX_MAX_CHARS` | `60000` | **本地放宽**（云端是 12000） |
| `AI_CTX_MSG_CHARS` | `2000` | 单条上限（云端是 1200） |
| `AI_IMAGE_DIR` | `.local-opgirl/images` | 本地上传的图片 |
| `AI_IMAGE_PER_MSG` | `2` | 一条消息最多带几张图 |
| `AI_IMAGE_MAX_BYTES` | `4194304` | 单张 4 MB |
| `AI_IMAGE_TTL_HOURS` | `48` | 图片保留时长 |
| `MAX_BODY_BYTES` | `6291456` | 请求体上限 6 MB（容纳 multipart 开销） |
| `LOCAL_TRUST_USER` | 解析出的用户名 | 本机免登录身份，见上一节 |
| `AI_DEFAULT_MODE` | `pro` | 本机默认 pro（云端默认 flash） |
| `AI_FLASH_MAX_MESSAGES` / `AI_FLASH_MAX_CHARS` / `AI_FLASH_MSG_CHARS` | 12 / 6000 / 900 | flash 额度（本地 pro 是 80/60000/2000，云端 pro 是 24/12000/1200） |
| `AI_COVERS_DIR` | `opt/novel-reader/assets/covers` | 封面图目录 |
| `AI_COVER_INDEX_FILE` | `.local-opgirl/cover-index.json` | 封面视觉索引（20 条，从云端拷来，省重跑 token） |
| `AI_COVER_MAX_TOKENS` | `160` | 单张封面描述的字数上限 |

### pro / flash 两种模式

输入框上方有一个两段开关，选中的模式存在 `localStorage['opgirl_mode']`（不跟账号走，
因为本地和云端是两台机器）：

| | pro | flash |
|---|---|---|
| 能不能看图 | 能 | 不能（`img_ids` 直接清空） |
| 本地额度 | 80 条 / 60000 字 / 单条 2000 | 12 条 / 6000 字 / 单条 900 |
| 云端额度 | 24 条 / 12000 字 / 单条 1200 | 8 条 / 4000 字 / 单条 800 |
| 封面记忆注入 | 是 | 否（省 token） |

**两种模式共用同一个 `contexts.json`**：切模式只改「这一轮带多少历史、能不能看图」，
不删不丢记忆。额度是硬闸门 —— 满了必须点「清空上下文」，否则 `/api/chat` 回 429 `context_full`。

### 本地比云端多出来的东西

云端 OP娘 是**兜底**，故意保持便宜：上下文 24 条 / 12000 字，没有视觉模型配额。
本地这份才是主场，两处放宽：

- **上下文 80 条 / 60000 字 / 单条 2000 字**。实测：12 条在第 6 轮就锁死，
  40 条撑满 20 轮，80 条能撑到 60 轮上下。注意 **`条数 × 单条字数` 必须 ≥ `总字数`**，
  否则字数额度先满、条数额度是死重（原来的 40×1500=60000 配 20000 字
  实际平均每条只剩 500 字可用）。
  成本见下表（真 key，system 已带 4 万字整本注入）：64 轮 23k token/1.0s，
  320 轮 55k token/1.2s，640 轮 93k token/4.3s —— 前缀缓存命中 87–99%，
  所以放宽的边际成本远低于直觉。
- **多模态**（云端也有，但本地不担心配额）：能粘贴/拖拽图片，OP娘 会真看图。
  实现方式是「视觉模型当翻译官」——图片在流式请求开始前先由视觉模型转成一段
  中文描述，再拼进 system prompt。**图片字节不进 `contexts.json`**，
  所以第 2、3 轮不会为同一张图重复付 token，上下文额度也不会被 base64 撑爆。

## 已经踩平的坑

1. **本地不能带 `/qa` 前缀**。`APP_BASE` 不改路由注册，`/qa/health` 实测 404。
   `/qa` 只能由 `proxy_pass` 带尾斜杠剥掉。本地自测也用 `/health`。
2. **`ModuleNotFoundError: No module named 'app'`**。Python 只把脚本所在目录放进
   `sys.path`，Start-Process 的 WorkingDirectory 不算。`serve_opgirl.py` 用
   `--app-dir` 显式插入。
3. **转发时必须保留浏览器原始 `Host`**。改成 `127.0.0.1:5099` 会触发
   `app.py:130-146` `_same_origin()` 的 netloc 不匹配，所有 POST 403。
4. **上游超时不能套在「读」上**。5 秒连接超时会让 SSE 流式回答断掉。改成
   `conn.connect()` 之后 `sock.settimeout(300)`。
5. **双击第二次不能炸**。原来的脚本一发现端口占用就 `throw`，桌面快捷方式被连点两下
   就弹红字。现在检测到已在运行就打印 `already running -> <url>` 并以 0 退出
   （`-Open` 时顺带重开页面）。
6. **沙箱里不能把图片写进 `%TEMP%`**。冒烟测试用 `tempfile.mkdtemp()` 时报
   `PermissionError: [WinError 5]`，改写到仓库内 `.local-opgirl/imgtest` 才通过。
7. **看图会让首字节变慢但仍是干净的 200**。视觉描述在 SSE 流开始**之前**同步跑完
   （否则中途失败只能吐半句），所以带图提问首字节实测 3.3 秒，之后照常流式。
8. **网关必须自己供 `/assets/*`，否则本地页面没有配色**。模板里写的是根路径
   `/assets/palette.css?v=3`、`/assets/sitenav.css`、`/assets/theme.js`——线上由 nginx
   的根 location 交给 novel-reader:8086。网关只有 `/qa` 一条路，这些请求全 404，
   于是 `--surface`/`--line`/`--ink`/`--accent` 取到空串，body 背景变成透明，
   看起来像「CSS 改坏了」，其实文件根本没加载。现在 `switcher.py` 用
   `--assets-dir`（默认 `<仓库根>/opt/novel-reader/assets`）直出本地文件，
   带防目录穿越检查；本地没有的资源（例如线上才有的封面）才回落到云端。
   响应头 `X-Opgirl-Backend: local-static` 表示这是本地静态直出。

## 桌面快捷方式

```powershell
powershell -ExecutionPolicy Bypass -File .\make-shortcut.ps1
```

生成两个 `.lnk`，指向 `start-local.ps1`（`-Port 5099 -SwitchPort 5080 -Open`），
窗口最小化，所以双击后你只看得到浏览器。图标 `opgirl.ico` 由
`opt/ai-qa-assistant/static/opgirl.jpg` 转出，不额外依赖素材。

> 写桌面需要工作区外的权限。在受限沙箱里 `$lnk.Save()` 会报
> `UnauthorizedAccessException`，需要放开到 full-access 再跑一次。

## 实测数据

- 进程内存：78.8 MB WorkingSet / 69.7 MB Private（稳定，无泄漏）
- 冷启动到可服务：0.39 秒（含建 BM25 索引，852 块 / 85,215 词）
- 单次检索：2.0 毫秒
- 故障切换：杀进程后 **12 秒**内 `backend` 从 local 变 cloud
- SSE 逐块转发：0.03 / 0.42 / 0.83 / 1.23 / 1.63 秒到达，未被缓冲
- 视觉上游能力实测：160×160 纯色 PNG 问主色，红/蓝/绿三题全对，
  `usage.prompt_tokens` 约 206 —— 约 1.3k token/兆像素，成本可接受
- 线上真机带图问答：首字节 3.3 秒，正确认出「千本鸟居参道、朱红柱子、柱脚奉纳者名字」
  并联系到《在海边聆听你的背影》；上下文里只留 2 行文字，图片字节零入库
- 云端回退实测：直接 kill 掉本地 `app.pid`，**14 秒内** `/__switch/status` 的 `backend`
  从 local 变 cloud，期间 `/qa/health` 一直 200，响应头 `X-Opgirl-Backend: cloud`；
  `last_err` 记 `ConnectionRefusedError: [WinError 10061]`。重启本地后自动切回 local
- 走网关的带图问答（`.local-opgirl/probe-gateway-image.py`，全程 http://127.0.0.1:5080/qa/）：
  upload 200 → `id=d1302db496e2150d` 366×483/119755B；chat 首字节 **3.0 秒**、总 3.4 秒，
  回答「两名少女背向镜头、手牵着手往前走……」并认出是哪本书的封面
- 分模式额度实测（`/api/context?mode=`）：本地 pro `80/60000/2000`，flash `12/6000/900`，
  未知 mode 回落 pro；云端 pro `24/12000/1200`、flash `8/4000/800`
- 上下文天花板实测（真 key）：埋针 5 万字 / 34,894 token、15 万字 / 104,593、
  30 万字 / 209,139 全部答对且 `finish=stop`；灌到 **prompt=725,009 token** 仍 200 ——
  模型侧不是瓶颈，卡住的只有应用层三个 env。延迟拐点：80 轮 1.26s、320 轮 1.15s、
  **640 轮 4.26s**（prompt 92,666）
- 历史长度对 prompt 的实测成本（deepseek-chat，system 1 条 + 每轮一问一答）：
  10 轮 → 2,053 字符 / **1,560 token**；40 轮 → 6,973 / 5,340；80 轮 → 13,533 / 10,380；
  160 轮 → 26,713 / 20,460；320 轮 → 53,113 / 40,620。
  换算约 **1.3 字符 = 1 token**（中文正文），`hit` 稳定占大头（80 轮那档 10,240/10,380）
- 本地 `/assets/*` 修好后实测：palette.css 8,463B、sitenav.css 16,721B、theme.js 4,399B
  全部 200 + `local-static`；`--surface`=`#FFFFFF`、`--line`=`#E3DFD4`、`--accent`=`#556F8C`；
  模式条 `border-radius: 999px`、选中键 `rgb(255,255,255)` + `0 1px 4px`

## 注意

- `start-local.ps1` 是**纯 ASCII**。PowerShell 5.1 按 ANSI 读无 BOM 的 .ps1，
  加中文会乱码甚至解析失败。改脚本时保持 ASCII，中文注释放到本 README。
- 脚本内**没有反引号**（续行用字符串拼接），因为反引号在部分调用链里会被吞。
