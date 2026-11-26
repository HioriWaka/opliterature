# 本地 OP娘 + 云端故障切换

配套方案文档：[`../../执行方案-本地OP娘与云端故障切换.md`](../../执行方案-本地OP娘与云端故障切换.md)

## 这是什么（v2：pro 就是本地那台）

站点上的 **OP娘-pro** 与 **OP娘-flash** 不是「同一个实例的两套额度」，而是**两个后端**：

- **pro** = 你本机这份 OP娘。云端收到 pro 请求后整包转发到反向 SSH 隧道另一头，
  落到你 PC 的 `127.0.0.1:5099`。上下文、图片、上下文额度全在你自己机器上。
- **flash** = 云端原来那个 OP娘，一行代码都没变，专供「本机没开机」时用。

    浏览器
      └─> https://www.opliterature.com/qa/          (云 nginx :443)
            └─> 云端 Flask 127.0.0.1:5077
                  ├─ mode=flash ─> 云端自己的 OP娘（本机 /opt/ai-qa-assistant）
                  └─ mode=pro   ─> 127.0.0.1:5099（云端回环）
                                     └─ ssh -R 隧道 ─> 你 PC 的 127.0.0.1:5099

**没有任何公网端口被打开**：云端 sshd 的 `GatewayPorts no`，远端监听只绑 `127.0.0.1`；
本机的 Flask 也只绑 `127.0.0.1`。隧道是「你的 PC 主动往外连」，不是「云端往你家打洞」。

本机没开机 / 隧道断了 → 云端 `/api/modes` 里 `pro.available=false`，前端把 pro 按钮置灰
（`line-through` + 降低透明度 + 悬浮提示），并且如果当时正停在 pro，会自动切到 flash 并弹一句提示。
本机起来后 10–30 秒内自动恢复，不用刷新页面。

## 文件

| 文件 | 作用 |
|---|---|
| `start-tunnel.ps1` | **v2 必需**。建立反向 SSH 隧道，让云端 `127.0.0.1:5099` 落到本机 5099 |
| `start-local.ps1` | 一键启动/停止本机 OP娘。拉起 `serve_opgirl.py`（+ 可选 `switcher.py`），等就绪，打印入口。**幂等**：已在跑时不报错，直接打印地址 |
| `serve_opgirl.py` | 本机 OP娘 运行外壳。用 `werkzeug.make_server(threaded=True)`，不依赖 gunicorn/waitress |
| `switcher.py` | 本机自用网关（v1 遗留，仍然可用）。单一入口 `127.0.0.1:5080/qa/`，本地活转本地、本地死转云端；另外把站点根的 `/assets/*` 直接由本机 `opt/novel-reader/assets` 供出 |
| `make-shortcut.ps1` | 在桌面生成「OP girl (local)」与「OP girl (local) - stop」两个快捷方式 |
| `opgirl.ico` | 快捷方式图标，从 `opt/ai-qa-assistant/static/opgirl.jpg` 缩放生成，含 256/128/64/48/32/16 六档 |
| `nginx-failover-snippet.conf` | 云侧 nginx 改造**提案**（未启用）。v2 依赖的是 SSH 隧道，不需要它 |

v2 新增的代码在 `opt/ai-qa-assistant/`：`prolink.py`（探活 + 缓存对面额度）、
`templates/console.html`（本机后台管理台）、`app.py` 里的 pro 转发与管理接口。

## 用法

最省事：**双击桌面 `OP girl (tunnel)` 就够了。**这一个动作会

1. 本机 5099 上没服务就先把本机 OP娘 拉起来（等 `/health` 200）；
2. 清掉云端那个可能还挂着的僵尸 5099 转发口；
3. 建隧道，并从云端侧 `curl 127.0.0.1:5099/health` 确认真的通了；
4. 弹一个「已接通」的框。失败会弹框说明原因（原来是最小化窗口一闪而过，什么都看不到）。

然后浏览器开 <https://www.opliterature.com/qa/>，选 **pro** 即可。

`OP girl (tunnel) - stop` 只关隧道；要连本机实例一起关，再双击 `OP girl (local) - stop`。

只想要本机自用、不碰云端：双击 **OP girl (local)**，开 <http://127.0.0.1:5080/qa/>，
这套走 `switcher.py`，与 v1 行为一致。

命令行等价写法：

```powershell
# 隧道（默认 root@121.196.215.246，远端 5099 -> 本机 5099）
powershell -ExecutionPolicy Bypass -File .\start-tunnel.ps1
powershell -ExecutionPolicy Bypass -File .\start-tunnel.ps1 -Status
powershell -ExecutionPolicy Bypass -File .\start-tunnel.ps1 -Stop

# 本机 OP娘（v2 不需要网关；-NoSwitch 表示只起 Flask）
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -NoSwitch

# 本机自用（带网关，走 http://127.0.0.1:5080/qa/）
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -Open

# 停止
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -Stop
```

## 后台管理台

本机实例带一个后台页面（没有聊天框，只做管理）：<http://127.0.0.1:5099/>

- **对话上下文**：几位用户、几条消息、多少字、额度用了几成
- **图片库**：张数、占用空间、用户数，带「清理过期图片」
- **封面视觉索引**：已索引 / 总数（20 部作品）
- **本机额度**：pro 与 flash 各自的条数 / 字数 / 能不能看图 / 默认模式
- **谁在用这台机器**：每个用户名一条，带条数、字数、图片张数、最近一句和「清空记录」
- **文件位置**：上下文、图片目录、封面索引的绝对路径，排障时一眼看到

管理接口 `GET /api/console`、`POST /api/console/clear-user`、`POST /api/console/purge-images`
全部过了 `_console_guard()`：只有 `LOCAL_CONSOLE=1` **且** 请求来自回环地址才放行，
云端实例不设这个变量，访问一律 404。

### 清空是「真的清干净」

用户端点「清空上下文」和管理台点「清空记录」走的是**同一个函数**
`_clear_user_data(username)`（`app.py`，紧挨着 `/api/context/clear`）：先把
`contexts.json` 里这位用户的消息删掉，再把 `data/images/<sha1(用户名)[:16]>/` 整个目录
删掉，返回 `(清掉的消息数, 删掉的图片数)`。

两处曾经踩过：

- **只清文字、图片留到 TTL 到期**：用户明明点了清空，管理台里「记 0 条」却还挂着几张图，
  两边对不上。清空是用户的明确动作，不该留尾巴，所以图片目录一并 `shutil.rmtree`。
- **前端清空没带 `mode`**：pro 模式下云端会去清自己那份（本来就是空的）`contexts.json`，
  用户看着窗口清了，一刷新历史全回来，后台也还留着记录。所以
  `clearContext()` 的 fetch 必须带 `?mode=`，让请求真的走到本地那一份上。

管理台的「图片」列就是给这件事一个可验收的出口：清完那行的条数变「—」、图片也变「—」，
按钮自动 `disabled`（`title="这位用户没有留下任何记录或图片"`）。

### 两种打开方式都要能用

直连 <http://127.0.0.1:5099/> 时 Flask 挂在根上，接口是 `/api/console`；
经网关 <http://127.0.0.1:5080/qa/> 时网关会把 `/qa` 剥掉再转给 Flask。
所以页面里的接口前缀**不能写死**：

```js
var APP_BASE = {{ app_base|tojson }};
var BASE = (APP_BASE && location.pathname.indexOf(APP_BASE) === 0) ? APP_BASE : "";
```

写死 `APP_BASE` 会让直连方式 404（表格显示「读取失败：HTTP 404」、四张卡片全是 `–`）；
写死根路径会让网关方式 404。同理 `/assets/*` 与 `/qa/static/*` 这两类静态路径在直连时
也必须能命中，靠的是 `app.py` 里新增的两条路由（`site_assets` / `static_prefixed`），
它们由 `AI_ASSETS_DIR` 指向 `opt/novel-reader/assets`（默认已经是对的）。

### 样式上的几个坑

- **兜底配色**：`console.html` 在 `palette.css` 之前先声明一份近似的 `:root` 变量。
  `palette.css` 正常时这些被覆盖、完全无效；万一 `/assets/palette.css` 取不到，
  页面退回这套值而不是变成白纸（变量全空 = 背景透明 = 白底黑字全糊在一起）。
- **不引外部字体**：这一页会在隧道里、甚至离线时打开，`fonts.googleapis.com` 只会
  拖慢首屏，所以字体一律走系统栈 + `palette.css` 里的 `--serif` / `--sans`。
- **模式行固定两行**：模式名 + 能力标签在上，「80 条 · 60k 字」在下。
  早先写成左右分栏，卡片一窄数值就被挤到第二行右对齐孤零零一行，
  而且 `OP娘-flash` 会被从单词中间断开成「OP娘-fla / h」。两个字都治了：
  `.mode-row .name { white-space: nowrap }` + 固定两行结构。
- **表格自己横滚**：六列表格在 390px 屏上必然放不下（`min-width: 560px`），硬挤会把「清空记录」压成竖排。
  用 `.table-scroll { overflow-x: auto }` 包住表格，让表格内部滚动，
  而不是让整页横向滚动（后者会把页头也推出屏幕）。

## 身份：本机免登录（LOCAL_TRUST_USER）

原来的做法是「转发 `session` cookie 给云端问 `/api/me` 我是谁」，这条路在本地会死两次：

1. `opt/novel-reader/app.py:512-514` 设了 `SESSION_COOKIE_SECURE = True`，cookie 是
   Secure + host-only（绑 www.opliterature.com），浏览器在 `127.0.0.1` 源上**不会发送**它；
2. 云端一挂，本地就再也认不出人。

现在两条路：**本机自用**走 `LOCAL_TRUST_USER`（启动时解析一次用户名，缓存到
`.local-opgirl/local-user.txt`，`current_identity()` 第一行短路返回）；
**云端转发 pro** 走 `X-Opgirl-User` 请求头（云端先自己验登录态，再把用户名带给本机，
本机用 `AI_PROXY_TRUST_HEADER` 认这个头）。

解析顺序：`-TrustUser <名字>` → `local-user.txt` → 用 `.session-cookie` 打云端 `/api/me` 换一次
→ 都没有则回落成中性名 `local`。换账号：

```powershell
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -Stop
powershell -ExecutionPolicy Bypass -File .\start-local.ps1 -TrustUser 你的主站用户名
```

本地上下文存在自己的 `.local-opgirl/contexts.json`，与云端
`/opt/ai-qa-assistant/data/contexts.json` 是两份独立文件 —— **pro 和 flash 的记忆不互通**，
这是故意的：pro 的 80 条历史不该灌进只有 24 条额度的 flash 里。

> 想恢复「跟随云端登录态」就把 `local-user.txt` 删掉，并照样写 `.session-cookie`：
> 浏览器登录 → F12 → Application → Cookies → 复制 `session` 的值 →
> 写进 `.local-opgirl/.session-cookie`（整行值，或 `session=<值>`）。
> `switcher.py` 只在**转本地**时把它注入 `Cookie` 头。
> ⚠️ 这是明文登录凭证，`.local-opgirl/` 已在 `.gitignore` 里，不要外传、不要提交。

## 运行时目录

```
.local-opgirl/
  logs/app.log  logs/switcher.log  logs/tunnel.out.log  logs/tunnel.err.log
  app.pid  switcher.pid  tunnel.pid  app.ready
  contexts.json        本地会话上下文（和云端独立）
  images/              本地上传的图片
  cover-index.json     封面视觉索引（20 条）
  local-user.txt       本机身份
  .session-cookie      可选，见上
  opgirl-cloud.env     模型凭证（OPENAI_API_KEY 等），绝不入库
```

整个目录都在 `.gitignore` 里。删掉它 = 完全回滚（云端只管把 `AI_PRO_URL` 去掉）。

## 环境变量

### 本机（start-local.ps1 自动设置）

| 变量 | 值 | 说明 |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `5099` | 只绑本机回环 |
| `APP_BASE` | `/qa` | 只影响模板里生成的链接，**不改 Flask 路由** |
| `MAIN_SITE` | `https://www.opliterature.com` | 登录态校验的转发目标（`app.py:113`） |
| `AI_CTX_FILE` | `.local-opgirl/contexts.json` | 本地上下文存储 |
| `READER_DATA_PATH` | `opt/novel-reader/assets/novel-data.js` | 书库数据源 |
| `AI_CTX_MAX_MESSAGES` | `80` | **本地放宽**（云端 24） |
| `AI_CTX_MAX_CHARS` | `60000` | **本地放宽**（云端 12000） |
| `AI_CTX_MSG_CHARS` | `2000` | 单条上限（云端 1200） |
| `AI_IMAGE_DIR` | `.local-opgirl/images` | 本地上传的图片 |
| `AI_IMAGE_PER_MSG` | `2` | 一条消息最多带几张图 |
| `AI_IMAGE_MAX_BYTES` | `4194304` | 单张 4 MB |
| `AI_IMAGE_TTL_HOURS` | `48` | 图片保留时长 |
| `MAX_BODY_BYTES` | `6291456` | 请求体上限 6 MB |
| `LOCAL_TRUST_USER` | 解析出的用户名 | 本机免登录身份 |
| `AI_PROXY_TRUST_HEADER` | `X-Opgirl-User` | 云端转发 pro 时带过来的身份头，本机认它 |
| `LOCAL_CONSOLE` | `1` | 打开后台管理台（云端不设） |
| `AI_DEFAULT_MODE` | `pro` | 本机默认 pro（云端默认 flash） |
| `AI_FLASH_MAX_MESSAGES` / `AI_FLASH_MAX_CHARS` / `AI_FLASH_MSG_CHARS` | 24 / 12000 / 1200 | flash 额度（与云端一致） |
| `AI_GUARD_ENABLED` | `1` | 服务守卫（内存/磁盘/上游异常就暂停回答，页面照常） |
| `AI_COVERS_DIR` | `opt/novel-reader/assets/covers` | 封面图目录 |
| `AI_COVER_INDEX_FILE` | `.local-opgirl/cover-index.json` | 封面视觉索引 |
| `AI_COVER_MAX_TOKENS` | `160` | 单张封面描述的字数上限 |

### 云端（`/etc/op-secrets/ai-qa-assistant.env`）

| 变量 | 值 | 说明 |
|---|---|---|
| `AI_PRO_URL` | `http://127.0.0.1:5099` | pro 请求转发到隧道口。**删掉这一行就退回 v1**（pro 也用云端自己） |
| `AI_PRO_TIMEOUT` | `180` | 转发超时（SSE 长回答要留够） |
| `AI_PRO_INTERVAL` | `10` | 探活间隔（秒） |
| `AI_PRO_FAILS` | `2` | 连续失败几次判定 pro 不可用 |
| `AI_PRO_RECOVER` | `1` | 成功几次判定恢复 |
| `AI_PRO_PROBE_TIMEOUT` | `3` | 单次探活超时 |
| `AI_FLASH_MAX_MESSAGES` / `AI_FLASH_MAX_CHARS` / `AI_FLASH_MSG_CHARS` | `24` / `12000` / `1200` | flash 额度（原来 8 / 4000 / 800，太紧） |
| `AI_GUARD_ENABLED` | `1` | 服务守卫开关 |
| `AI_GUARD_MIN_AVAIL_MB` / `AI_GUARD_RECOVER_AVAIL_MB` | `150` / `320` | 可用内存低于 150MB 熔断，回到 320MB 才解除 |
| `AI_GUARD_MIN_DISK_MB` | `300` | 存档盘剩余空间下限 |
| `AI_GUARD_UPSTREAM_FAILS` / `AI_GUARD_UPSTREAM_WINDOW` | `6` / `300` | 5 分钟内连续 6 次上游失败就暂停回答 |
| `AI_GUARD_RECOVER_HOLD` | `60` | 指标恢复后要稳定 60 秒才解除 |

## pro / flash 两种模式

输入框上方有一个两段胶囊开关，选中的模式存在 `localStorage['opgirl_mode']`（不跟账号走，
因为本地和云端是两台机器）。

| | pro | flash |
|---|---|---|
| 后端 | 你本机（经隧道） | 云端自己的实例 |
| 能不能看图 | 能 | 不能（`img_ids` 直接清空） |
| 本机额度 | 80 条 / 60000 字 / 单条 2000 | 24 条 / 12000 字 / 单条 1200 |
| 云端额度 | 24 条 / 12000 字 / 单条 1200 | 24 条 / 12000 字 / 单条 1200 |
| 封面记忆注入 | 是 | 否（省 token） |
| 本机没开机时 | 按钮置灰、点不动 | 照常用 |

前端每 20 秒拉一次 `/api/modes`。pro 掉线时如果正停在 pro，会自动切到 flash 并提示一句；
按钮用 `aria-disabled` 而不是原生 `disabled`——原生 `disabled` 连 `click` 都不发，
用户点上去毫无反应只会以为页面坏了。

## 保护模式（熔断 / 服务守卫）

`opt/ai-qa-assistant/guard.py`（2026-11-26 上线）。目的只有一个：**在 OOM killer 之前踩刹车**。
吃满内存时内核直接 SIGKILL，用户看到「连接被重置」，watchdog 探到非 2xx 立刻
`systemctl restart`，刚起来又被排队的请求打满 —— 重启风暴。在应用层提前停掉「回答」，
状态可解释、可自愈，比反复重启体面得多。

| 触发 | 云端默认 | 判定源 |
|---|---|---|
| `memory` | 可用内存 < 150 MB（回到 320 MB 才解除） | `/proc/meminfo` MemAvailable |
| `disk` | `AI_CTX_FILE` 所在盘 < 300 MB | `shutil.disk_usage()` |
| `rss` | 进程 RSS > 0 MB（0 = 关） | `/proc/self/statm` |
| `upstream` | 300 秒内连续 6 次上游失败 | 每次 generate 记一笔 |
| `manual` | 存在 `data/guard.stop` | 运维手动停用 |

停用期间：`/api/chat`、`/api/upload` → **503 `service_suspended`** + 中文说明；
`/api/modes` 带 `guard{...}`（前端每 20 秒轮询顺手刷新，显示暖色提示条并锁输入框）；
`/health` **仍是 200**（关键：watchdog 把非 2xx 当进程挂了，保护模式正是不想被重启）；
`/` 页面、`/api/context` 历史记录、静态资源全部照常。

手动停 / 手动恢复（不需要重启进程）：

```bash
# 停：暂停回答，页面照常
: > /opt/ai-qa-assistant/data/guard.stop && chown admin:admin /opt/ai-qa-assistant/data/guard.stop
# 恢复：删掉文件，下一次采样立刻解除
rm -f /opt/ai-qa-assistant/data/guard.stop
```

云端实测（2026-11-26 13:38）：create 文件 → 1 秒内 `/api/modes` 变 `manual`、
chat/upload 503 + 中文文案、`/` 仍 200 且含 `guardBar`；删文件 → 1 秒内解除，
chat 回到 403（未登录的正常路径）。`guard.json` 落盘权限 600。

本地实例默认也开着守卫，状态文件跟着 `AI_CTX_FILE` 落在 `.local-opgirl/guard.json`
（可用 `AI_GUARD_DIR` 覆盖），不会写进仓库工作区。

## 已经踩平的坑

1. **本地不能带 `/qa` 前缀**。`APP_BASE` 不改路由注册，`/qa/health` 实测 404。
   `/qa` 只能由 `proxy_pass` 带尾斜杠剥掉，或由 `switcher.py` 剥。本地自测也用 `/health`。
2. **`ModuleNotFoundError: No module named 'app'`**。Python 只把脚本所在目录放进
   `sys.path`，`Start-Process` 的 WorkingDirectory 不算。`serve_opgirl.py` 用
   `--app-dir` 显式插入。
3. **转发时必须保留浏览器原始 `Host`**。改成 `127.0.0.1:5099` 会触发
   `app.py:130-146` `_same_origin()` 的 netloc 不匹配，所有 POST 403。
   v2 的 pro 转发是**服务端到服务端**（`requests`），不带浏览器 Host，所以走的是
   `X-Opgirl-User` 信任头这条路，不触发同源检查。
4. **上游超时不能套在「读」上**。5 秒连接超时会让 SSE 流式回答断掉。
   `switcher.py` 是 `conn.connect()` 后 `sock.settimeout(300)`；云端 pro 转发是
   `timeout=(5, 180)`，读 180 秒。
5. **双击第二次不能炸**。端口占用时不再 `throw`，打印 `already running -> <url>` 并 0 退出。
6. **沙箱里不能把图片写进 `%TEMP%`**。早期冒烟测试报 `PermissionError: [WinError 5]`，
   改写到仓库内 `.local-opgirl/imgtest` 才通过。
7. **看图会让首字节变慢但仍是干净的 200**。视觉描述在 SSE 流开始**之前**同步跑完，
   所以带图提问首字节实测 3.3 秒，之后照常流式。
8. **网关必须自己供 `/`assets/`*，否则本地页面没有配色**。模板里写的是根路径
   `/assets/palette.css?v=3`、`/assets/sitenav.css`、`/assets/theme.js`——线上由 nginx
   的根 location 交给 novel-reader:8086。只监听 `/qa` 的网关会全 404，于是
   `--surface`/`--line`/`--ink`/`--accent` 取到空串，看起来像「CSS 改坏了」。
   `switcher.py` 用 `--assets-dir`（默认 `<仓库根>/opt/novel-reader/assets`）直出，
   带防目录穿越；响应头 `X-Opgirl-Backend: local-static`。
   **`console.html` 里的静态资源也用根路径**，原因同上。
9. **`/__switch/status` 的健康位在 `health` 里，不在顶层**。形状是
   `{backend, local, cloud, cookie_loaded, health:{local_ok, probes, fails, last_err}}`。
   `console.html` 早期读 `d.local_ok`，于是永远显示「本地服务异常」，改成
   `var h = d.health || {}` 才对。
10. **云端自检不能 `curl http://127.0.0.1:5077/qa/`**（返回 404）。Flask 的
    `app_base` 是 `/qa` 但 gunicorn 直连时应用挂在根路径，自检要么用 `/`，
    要么走公网域名。
11. **改 `EnvironmentFile` 必须 `systemctl restart`**，`reload` 不重新读 env；
    但 `app.py` / 模板改动用 `systemctl reload` 就够（gunicorn 收 SIGHUP 起新 worker）。
12. **`ssh -R` 要 `ExitOnForwardFailure=yes`**。否则远端端口被占时 ssh 会安静地
    连上去但什么都不转发，看起来「隧道建好了」其实没通。
13. **会读 `contexts.json` 的调试脚本必须以 `runuser -u admin` 跑**。用 root 跑会把
    线上上下文文件写成 `root` 所有、`admin` 读不了，服务会把它当损坏隔离成
    `.corrupt`（真发生过一次，11:13，21276B）。
14. **本机 ssh 进程死掉时，云端那个 5099 转发口不会自己释放**。现场表现：
    `ss -lntp | grep 5099` 还显示 `LISTEN ... sshd`，但 `curl 127.0.0.1:5099/health`
    返回 `000`——一个还挂着但已经没人接的僵尸转发。这时再跑 `start-tunnel.ps1` 会报
    `Error: remote port forwarding failed for listen port 5099`（`ExitOnForwardFailure`
    生效，见坑 12）。修法是先在云端杀掉那个 sshd：
    `pkill -f 'sshd.*5099'`，确认 `ss -lntp | grep 5099` 无输出（或先 `kill <pid>`），
    再在本机重新起隧道。`systemctl restart sshd` 在这台机器上没用（单元名不是
    `sshd.service`），别在那上面浪费时间。
15. **`start-local.ps1 -Stop` 只停本机 Flask，不动隧道**。所以测「pro 不可用」这个
    状态时不需要动隧道；但本机 Flask 停了而隧道还活着，云端探活会先拿到
    `ConnectionRefused`，2 次失败后 `pro.available=false`（约 20 秒）。
16. **`start-tunnel.ps1` 现在自己处理坑 14**，不用再手工 `pkill`。做法是先问云端谁占着
    `127.0.0.1:5099`：`ss -lntnp | grep -F ":5099 "` 取 `pid=`，`kill` 掉再确认 `FREE`，最多试 3 次。
    ssh 秒退且 stderr 里出现 `listen port` 时，它会再清一次再重试。
17. **消息框是模态的，不要在启动流程中间弹**。第一版在启动本地实例前弹了个
    「稍等一下…」，结果进程就停在那个框上等点击：窗口标题 `OP girl (tunnel)`、
    `Responding=True`、CPU 0.5 秒，但 ssh 一直没起、`tunnel.pid` 一直是空的。
    规则：中途只用 `Write-Host` 写日志，只有最终成败才弹框。
18. **`Start-Process -Wait` 会连孙子进程一起等**。`start-local.ps1` 起完 python 就退出，
    可 `-Wait` 等的是 python 那两个常在进程，于是快捷方式会永远挂着（现象：双击后
    一个控制台窗口一直开着，隧道始终没建）。改成不 `-Wait`，然后轮询 5099 端口最多 60 秒。
19. **`start-tunnel.ps1` 是全仓库唯一带 UTF-8 BOM 的脚本**，因为它要显示中文。
    用会重写文件的编辑器改它（包括本仓库里的一些自动化工具）容易把 BOM 掉丢，
    掉了之后 PowerShell 5.1 按 ANSI 解析，会报二十来条莫名其妙的 parse error，
    行号还都指向无害的行。改完务必确认前三个字节是 `239 187 191`。
20. **`/health` 在保护模式下必须返回 200**。`usr/local/bin/novel-reader-watchdog.sh` 每 3 分钟
    探一次站，`http_ok()` 把非 2xx 当成服务挂掉并 `systemctl restart`；如果熔断时让
    `/health` 返 503，watchdog 会把正在自我保护的进程反复重启，保护就变成重启风暴。
    所以 `/health` 的 `status` 永远是 `ok`，是否熔断只体现在 `guard` 字段里。

## 桌面快捷方式

```powershell
powershell -ExecutionPolicy Bypass -File .\make-shortcut.ps1
```

四个快捷方式，都最小化到任务栏：`OP girl (local)` / `OP girl (local) - stop` /
`OP girl (tunnel)` / `OP girl (tunnel) - stop`。日常只需要 `OP girl (tunnel)` 一个——
它会把本机实例和隧道都带起来。图标 `opgirl.ico` 由 `opt/ai-qa-assistant/static/opgirl.jpg` 转出。

因为窗口是最小化的，脚本里所有结果都靠 `WScript.Shell` 的 `Popup()` 弹框表达；
`-Quiet` 可以关掉弹框（给计划任务或命令行用）。

> 写桌面需要工作区外的权限。受限沙箱里 `$lnk.Save()` 会报 `UnauthorizedAccessException`，
> 需要放开到 full-access 再跑一次。

## 实测数据

- 进程内存：78.8 MB WorkingSet / 69.7 MB Private（稳定，无泄漏）
- 冷启动到可服务：0.39 秒（含建 BM25 索引，852 块 / 85,215 词）
- 单次检索：2.0 毫秒
- **pro 探活**：kill 本机 app 后 2–3 秒云端 `pro.available=false`（生产配置 10s 间隔 / 2 次失败
  时最坏 20 秒，实测 30 秒窗口内一定已经置灰）；重启后 0.5–10 秒恢复
- **隧道延迟**：云端 `curl 127.0.0.1:5099/health` = 200 / **78 ms**
- **pro 流式经云端转发**：`Content-Type: text/event-stream`，首字节 1.86 秒（真 key 回答 1.23 秒）
- flash 首字节 1.81 秒（真 key 回答 1.62 秒）
- 视觉上游能力实测：160×160 纯色 PNG 问主色，红/蓝/绿三题全对，
  `usage.prompt_tokens` 约 206 —— 约 1.3k token/兆像素
- 线上真机带图问答：首字节 3.3 秒，正确认出「千本鸟居参道、朱红柱子、柱脚奉纳者名字」
  并联系到《在海边聆听你的背影》；上下文里只留 2 行文字，图片字节零入库
- 本机网关回退实测：kill 本地 `app.pid`，**14 秒内** `/__switch/status` 的 `backend`
  从 local 变 cloud，期间 `/qa/health` 一直 200，响应头 `X-Opgirl-Backend: cloud`
- 分模式额度实测（`/api/context?mode=`）：本机 pro `80/60000/2000`、flash `24/12000/1200`，
  未知 mode 回落 pro；云端 pro `24/12000/1200`、flash `24/12000/1200`（2026-11-26 由
  8/4000/800 上调，理由见下文「保护模式」一节：flash 不再是省 token 的兜底，而是常驻额度）。
  **云端 pro 的数字来自本机自报**（`pro.remote=true`），所以云端页面显示的是 80 而不是 24
- 上下文天花板实测（真 key）：埋针 5 万字 / 34,894 token、15 万字 / 104,593、
  30 万字 / 209,139 全部答对且 `finish=stop`；灌到 **prompt=725,009 token** 仍 200
- 历史长度成本（deepseek-chat）：10 轮 2,053 字符 / 1,560 token；40 轮 6,973 / 5,340；
  80 轮 13,533 / 10,380；320 轮 53,113 / 40,620。约 **1.3 字符 = 1 token**，
  `hit` 稳定占大头（80 轮那档 10,240/10,380）
- 延迟拐点（真 key，system 带 4 万字整本）：80 轮 1.26s、320 轮 1.15s、**640 轮 4.26s**（92,666 token）

## 注意

- `start-local.ps1`、`switcher.py`、`make-shortcut.ps1` 是**纯 ASCII**。PowerShell 5.1 按 ANSI
  读无 BOM 的 .ps1，加中文会乱码甚至解析失败。中文说明放本 README。
- **例外：`start-tunnel.ps1` 是带 UTF-8 BOM 的**，因为它要在弹框里显示中文（见坑 19）。
  改它之后必须确认前三字节是 `239 187 191`，掉了 BOM 会炸出一堆假 parse error。
- 脚本里不用反引号做续行（用字符串拼接），弹框文案里的 `` `n `` 换行是安全的。
- 云端明文凭证只在 `/etc/op-secrets/ai-qa-assistant.env`（root:root 600）。
- 隧道断了不影响 flash，也不影响站点其它三个服务（novel-reader / tag-battle / story-relay）。
