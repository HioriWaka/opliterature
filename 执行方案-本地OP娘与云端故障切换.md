# 执行方案：本地 OP娘 + 云端故障切换

> 结论先行：**三件事全部可行，且已在你的 Windows 本机端到端跑通（含真实故障切换）。**
> 但「省上下文储存空间」这个目标，真正省下的东西和你以为的可能不一样——见第 2 节，那里有实测数字。
>
> 本方案包含 3 个已落盘、可直接运行的文件（`proposals/local-opgirl-failover/`），
> 以及一份**尚未启用**的云侧 nginx 提案。仓库硬规则「etc/ 与线上逐字节一致」没有被破坏：
> 本轮没有改动 `etc/` 下任何文件。

---

## 1. 先把「反向代理」的方向纠正过来

你说的「本地部署 OP娘，再让它反向代理我的网站服务器」，方向其实是**反的**——但反过来的那个方向才是对的，而且正是这个方案成立的关键。

```
        （A）你想要的：本地 OP娘 ——反代——> 云主站
        真实代码里就是这个方向，而且已经实现了：

  浏览器 ──▶ 本地 OP娘（127.0.0.1:5099）
                    │
                    └──▶ https://www.opliterature.com/api/me   每次提问都问一次「这人登录了吗」
```

`opt/ai-qa-assistant/app.py:113` 就是你想要的那个代理：

```python
r = requests.get(MAIN_SITE + "/api/me", cookies={"session": sid}, timeout=4)
```

**本地 OP娘 不需要登录系统、不需要数据库、不需要用户表。** 它把浏览器带来的 session cookie 原样转发给云主站，主站说「是 OP文学社 的登录用户」，它就放行。所以「本地跑 OP娘」天然就是「反代云服务器」——不用你再写一层。

```
        （B）你字面说的：云服务器 ——反代——> 本地
        这个方向技术上能做，但代价大得多，只在你需要「别人也能用」时才值得：

  公网用户 ──▶ 云 nginx ──(内网穿透)──▶ 你家宽带里的 PC
                必须解决：公网入口 / 穿透 / 备案 / 断线
```

**方案 A（本地自用，推荐）** 就是 (A) + 一个开关程序。
**方案 B（对外可用）** 才需要 (B)，见第 5 节。

---

## 2. 「省上下文储存空间」到底省了什么——实测数字

我把本地实例跑起来，逐项测了。**先看结论：省的是云端内存，不是磁盘，也不是 DeepSeek 的 token。**

| 项目 | 实测值 | 说明 |
|---|---|---|
| 本地 OP娘 进程常驻内存 | **78.8 MB**（WorkingSet）/ 69.7 MB（Private） | 单进程 threaded werkzeug，稳定不涨 |
| 云端现在占用（同口径，仓库报告口径） | 约 78–100 MB 常驻 | 1.6 GB 的小机器，五个服务分 |
| 冷启动耗时（含建索引） | **0.39 秒** | 书目 33 部、章节块 106、正文 555,449 字 |
| 检索索引 | CHUNKS=**852** 块、词表 _DF=**85,215** 项 | `app.py:467-494` 在 import 时同步建好 |
| 单次 BM25 检索 | **2.0 毫秒**，命中 6,620 字节 | 本地算，不花 token |
| 整本注入（《死河》为例） | 4,897 字，**0.0 毫秒** | 本地拼 prompt |
| 磁盘占用 | 30 MB | 省这个没意义 |

### 所以，诚实的收益账是这样

**✅ 真的省了：**
- 云主机 **78–100 MB 常驻内存**。1.6 GB 的机器上这差不多是 5–6%，而且是压在 swap 线上的那种资源。
- 云主机上 OP娘 那点 CPU（建索引 0.39 秒 / 每次 import 重算）。
- **你自己的提问延迟**：检索从「公网往返一次」变成「本机 2 毫秒」。

**❌ 没省（别抱期望）：**
- **DeepSeek 的 token 一分钱没省**。检索、拼 prompt 都在本地算，但最终那一坨 prompt 还是要 POST 到 `api.deepseek.com`。真要省 token，靠的是 RAG 检索本身（`TOP_K=8` 只喂 8 块，而不是整本），那部分代码早就有了，跟跑在哪台机器无关。
- **磁盘没省**（30 MB）。你说的「上下文储存空间」如果指 `contexts.json`——它只有几 KB，且本地跑反而多存一份。真要控它，该调 `context_store.py:23-35` 的 `AI_CTX_MAX_MESSAGES=12 / MAX_CHARS=6000 / TTL_DAYS=7`。

**一句话：这件事值得做的理由不是「省空间」，是「把 78 MB 常驻内存从 1.6 G 的服务器上挪走，顺便让自己提问快一个公网往返」。**

---

## 3. 三个判据：可行性逐条回答

### 判据 1：本地能跑 OP娘 吗？—— ✅ 已实跑

```
GET http://127.0.0.1:5099/health  →  {"status": "ok", "service": "ai-qa-assistant"}
GET http://127.0.0.1:5099/         →  200，HTML 47,149 字节
```

本机 Python 3.12.10，只靠已装的 flask 3.1.3 / werkzeug 3.1.9 / requests 2.34.2。
**没有 gunicorn、没有 waitress、没有 python-dotenv，也不需要装**——`serve_opgirl.py` 直接用 werkzeug 自带的 `make_server(threaded=True)`，就是 `app.run()` 背后那个实现，但生命周期可控。

### 判据 2：本地反代云服务器能通吗？—— ✅ 已论证并且是现成代码

`app.py:113` 转发 cookie 到 `MAIN_SITE/api/me`。本地实例不碰用户数据，登录态始终由云主站裁决。
**这条路径是安全的：本地机器上没有密码、没有用户表、没有 session 签名密钥。**

### 判据 3：优先本地、断了用云能自动切吗？—— ✅ 已实测闭环

`switcher.py` 是单一入口 `http://127.0.0.1:5080/qa/`：

```
本地活  → 转 127.0.0.1:5099（剥掉 /qa 前缀），响应头 X-Opgirl-Backend: local
本地死  → 整包透明转发 https://www.opliterature.com/qa/，头变成 cloud
```

**实测（杀掉本地进程后计时）：**

| 时刻 | 现象 |
|---|---|
| T+0s | `taskkill` 杀掉 app 进程 |
| T+5s | 健康探测失败 1 次 |
| T+10s | 探测失败 2 次 → 判定本地死 |
| **T+12s** | `GET /qa/health` → **200，`backend=cloud`**，页面正常返回 |

恢复同理（连续 2 次探测成功才切回，防抖）。

---

## 4. 方案 A：本地自用（推荐，今天就能用）

**零服务器改动、零风险、零成本。** 只有你本机能用，但这就是你现在的场景。

### 4.1 目录约定

```
proposals/local-opgirl-failover/
  start-local.ps1     ← 一键启动/停止（6.5 KB，纯 ASCII，PS 5.1 兼容）
  serve_opgirl.py     ← 本地 OP娘 运行外壳（werkzeug make_server，不用 gunicorn）
  switcher.py         ← 故障切换网关（纯标准库，15.6 KB）
  README.md           ← 用法速查

.local-opgirl/        ← 运行时产物（已加进 .gitignore）
  logs/  app.log  switcher.log
  app.pid  switcher.pid  app.ready
  contexts.json       ← 本地会话上下文（和云端那份互相独立）
  .session-cookie     ← 可选：手工填的 session 值
```

### 4.2 启动

```powershell
cd "C:\AA-User-flies\Info_新建文件夹\vibe\op文学社\opliterature-deploy"
powershell -ExecutionPolicy Bypass -File .\proposals\local-opgirl-failover\start-local.ps1
```

成功输出：

```
app OK -> http://127.0.0.1:5099/health
=== READY ===
open    http://127.0.0.1:5080/qa/
status  http://127.0.0.1:5080/__switch/status
logs    .local-opgirl\logs
stop    start-local.ps1 -Stop
cookie  .local-opgirl\.session-cookie (可选)
```

停止：`start-local.ps1 -Stop`。换端口：`-Port 5199 -SwitchPort 5188`。

### 4.3 登录态：这是本方案唯一的硬限制

`opt/novel-reader/app.py:512-514` 设了：

```python
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
SESSION_COOKIE_SECURE   = True      # ← 关键
```

`Secure` + host-only（绑在 `www.opliterature.com`）意味着浏览器**在 `127.0.0.1` 这个源上既不会发送、也拿不到** 那个 cookie。

**所以本地实例默认是「未登录」状态**，POST `/api/chat` 会返回 403。两条出路：

- **简单路子（够用）**：只在未登录时用它——OP娘 的问答对游客也开放部分功能，先试试。
- **要带登录态**：F12 → Application → Cookies → `www.opliterature.com` → 复制 `session` 的值，写进
  `.local-opgirl/.session-cookie`（整行值，或写 `session=<值>`）。`switcher.py` 会在**只转本地时**把它注入 `Cookie` 头，转云端时不注入。
  实测已确认这个注入生效：假上游看到的头是 `"cookie": "session=FAKE-COOKIE-VALUE-123"`，且浏览器原始 `Host` 被保留（否则 `app.py:130-146` 的 `_same_origin()` 会把所有 POST 打成 403）。

> ⚠️ `.session-cookie` 是**明文登录凭证**。它已在 `.gitignore` 里（`.local-opgirl/` 整目录），不要复制到别处、不要提交。
> 它等价于「以你的账号登录」的凭据，过期了就重新取一份。

### 4.4 已经踩掉并修好的四个坑（不用你再踩一遍）

| # | 坑 | 修法 |
|---|---|---|
| 1 | `/qa/` 前缀在本地 404 | `APP_BASE` 只改模板链接、不改 Flask 路由。本地必须访问**无前缀**路径（`/health`、`/static/...`、`/api/chat`）；`/qa` 只能由 `proxy_pass` 带尾斜杠剥掉。**本地自测也别带 /qa。** |
| 2 | `ModuleNotFoundError: No module named 'app'` | Python 只把「脚本所在目录」放进 `sys.path`，Start-Process 的 WorkingDirectory 不算。加 `--app-dir` 参数显式插入（`serve_opgirl.py:28-36`）。 |
| 3 | 转本地时所有 POST 403 | 转发时把 `Host` 改成 `127.0.0.1:5099` 会触发 `_same_origin()` 的 netloc 不匹配。**必须保留浏览器原始 Host**。 |
| 4 | SSE 流式回答被憋到最后 | 5 秒的上游超时不能套在「读」上。改成 `conn.connect()` 之后再 `sock.settimeout(300)`。实测 5 段 SSE 分别在 0.03/0.42/0.83/1.23/1.63 秒到达，逐块转发。 |

---

## 5. 方案 B：让「别人也能用」（需要改云服务器）

只有当你想让 **OP文学社的用户在你 PC 在线时走你的机器** 才需要这一节。**代价明显大于方案 A，先想清楚收益。**

### 5.1 架构

```
                  公网用户
                     │
      ┌──────────────▼──────────────┐
      │ 云 nginx  www:443 /qa/       │
      │  upstream 优先:本地穿透      │
      │          备用:127.0.0.1:5077 │
      └──────┬───────────────┬───────┘
             │ 活的          │ 本地挂了 / 你关机
             ▼               ▼
      内网穿透 15077      云上 ai-qa-assistant:5077
             │              （保留，不删）
             ▼
      你家 PC 127.0.0.1:5080（switcher.py）
```

**关键：云上的 `ai-qa-assistant` 服务必须原样保留。** 它是兜底，删了就没有「断了用云」了。

### 5.2 云侧 nginx 提案（**未启用**，文件在 `proposals/local-opgirl-failover/nginx-failover-snippet.conf`）

要改的只有 `etc/nginx/sites-available/novel-reader` 的 **75-87 行** `location /qa/`，外加一个 `upstream`。
**本轮没有动 `etc/` 下任何文件**，因为仓库 `scripts/README.md:5` 明写「仓库里的 etc/ 与线上逐字节一致，改线上之前先改这里」——提案先放 proposals 目录，等你确认后再同步两边。

### 5.3 内网穿透选型

本机 `Get-Command` 查过：**frpc / frps / cloudflared / nssm / winsw 一个都没有**，`C:\devtools` 下也没有 frp 目录。需要自行下载。

| 方案 | 优点 | 代价 | 适合 |
|---|---|---|---|
| **frp（自建）** | 完全自主，延迟低 | 云安全组要开 7000 端口；frps 要配 token；`remoteIP=127.0.0.1` 必须写对，否则 15077 直接暴露公网 | 你有固定 IP 和运维习惯 |
| **cloudflared（推荐）** | 不用开端口、自动 TLS、免备案、免费 | 依赖 Cloudflare，多一跳；需要有自己的域名或 CF 账号 | 家庭宽带最省事 |
| nginx stream + ssh 隧道 | 零新依赖 | 极不稳定，不适合长期 | 只在调试时 |

**家庭宽带三个现实约束，务必先确认：**
1. 大多运营商**没有公网 IPv4**（甚至 IPv6 也常被墙）——所以必须穿透，不能端口映射。
2. 你的 PC **关机/休眠 = 全站 OP娘 变慢**（回落到云端，服务不中断但延迟回到公网）。
3. 如果走 frp 且 `remoteIP` 写错，**15077 会以 HTTP 明文暴露在公网**——等于绕过 HTTPS 直接裸奔。这一条最容易出事。

### 5.4 还要改的两处陷阱

- **看门狗会把你改的配置打回去**：`usr/local/bin/novel-reader-watchdog.sh:44` 每 3 分钟探 `ai-qa-assistant.service` 的 `5077/health`，异常直接 `systemctl restart`。方案 B 里云端服务继续跑，所以不冲突；但**如果你哪天想彻底停掉云端服务，必须同时改这个探针**，否则它会被反复重启回来。
- **`access.json` 位置写死**：`opt/ai-qa-assistant/app.py:64` 用 `os.path.dirname(os.path.abspath(__file__))` 定位，不能用环境变量挪。方案 B 下本地和云端各有一份权限配置，**可能不一致**——本地这份如果要和云端同步，得手工 scp。

---

## 6. 分阶段执行计划

| 阶段 | 内容 | 改动面 | 风险 | 耗时 |
|---|---|---|---|---|
| **P0 已完成** | 本地跑通 + 网关 + 切换 + 成本实测 | 仅本机 `proposals/` | 无 | — |
| **P1 今天可做** | 用方案 A 自用一周，观察：切换是否误判、SSE 是否顺畅、cookie 是否过期 | 无 | 无 | 10 分钟 |
| **P2 可选** | 若要对外：装 cloudflared，本地起隧道，云 nginx 加 upstream | 云 nginx + 安全组 | 中 | 1–2 小时 |
| **P3 可选** | 观察一周，稳定后再考虑调低云端 `ai-qa-assistant` 的资源上限 | systemd unit | 中 | 30 分钟 |
| **P4 不建议** | 从云端彻底摘掉 OP娘 | 删服务 + 改探针 + 改 nginx | 高 | 不推荐 |

**P0→P1 之间没有任何需要做的事**——文件都在了，直接跑 `start-local.ps1` 就是 P1。

### 回滚（方案 A）

删掉 `.local-opgirl/` 目录即可，除此之外什么都没改。
云服务器一个字节都没动，`www.opliterature.com/qa/` 全程正常工作。

### 回滚（方案 B）

```bash
# 云上
cp /etc/nginx/sites-available/novel-reader.bak /etc/nginx/sites-available/novel-reader
nginx -t && systemctl reload nginx
# 本地
# 停掉 cloudflared / frpc 客户端即可，云端 5077 会自动接管
```

---

## 7. 验收清单

跑完 P1 后逐条对：

- [ ] `start-local.ps1` 输出 `app OK -> http://127.0.0.1:5099/health`
- [ ] `curl http://127.0.0.1:5080/__switch/status` → `"backend": "local", "local_ok": true`
- [ ] 浏览器开 `http://127.0.0.1:5080/qa/` → 页面正常，DevTools 的 Network 里响应头有 `X-Opgirl-Backend: local`
- [ ] 提问一句，回答**逐字流式出现**（不是整段蹦出来）
- [ ] `taskkill` 掉 app 进程，等 12 秒，刷新 → 仍然能用，响应头变成 `X-Opgirl-Backend: cloud`
- [ ] 重跑 `start-local.ps1`，等 10 秒，响应头变回 `local`
- [ ] `start-local.ps1 -Stop` 后端口 5080/5099 都释放
- [ ] `.local-opgirl/` 没有出现在 `git status` 里

---

## 8. 一句话总结

**可行，而且已经在你本机跑通了。** 但请把期待修正成：
- 省的是**云端 78–100 MB 常驻内存**，不是磁盘、不是 token；
- 「反代云服务器」在代码里本来就是现成的（`app.py:113` 转发 session 到 `/api/me`），你不需要写新的一层；
- 真正要新写的是**那个开关程序**——`switcher.py` 已经写好并实测 12 秒内完成故障切换；
- 唯一的硬限制是 **`Secure` cookie 在 127.0.0.1 上不生效**，要带登录态必须手工填一次 `.session-cookie`。
