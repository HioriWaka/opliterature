# ACGN Tag 大师

一个本地运行的「标签两两对决」小游戏：每轮从人设向标签库里随机抽两个 tag，你选一个留下，另一个被替换下场；重复若干轮后，最后站着的那个就是你心中的 No.1。

标签库为 **145 个 ACGN 人设向 tag**（傲娇、病娇、百合、BL、性转、魔法少女……），按 **9 大人设维度**分类：性格 / 外貌 / 身份 / 背景 / 能力 / 关系 / 性向 / 萌点 / 缺陷。每个 tag 都带描述与日本 ACGN 经典代表角色。支持 **单人模式** 与 **多人房间对战**（含账号体系、房主踢人、实时投票名单）。

---

## 快速开始

```bash
cd tag-battle

# 1) 创建虚拟环境（Windows）
python -m venv venv
venv\Scripts\pip install -r requirements.txt

# 2) 启动
venv\Scripts\python.exe app.py
```

macOS / Linux 把 `venv\Scripts\` 换成 `venv/bin/` 即可。

启动后访问 **http://127.0.0.1:8087**，管理后台在 **/admin**（需先配置 `ADMIN_PASSWORD` 或 `ADMIN_PASSWORD_HASH`，否则后台登录关闭）。

首次启动会自动创建 `tags.db` 并播种 145 条标签；账号表 `users` 同时建好。

---

## 玩法

### 单人模式
1. 在主界面点「单人模式」，可设置轮数（5–200，默认 50）与参与的分类。
2. 每轮两个 tag 二选一，**选中的保留为「卫冕者」并继续迎战新挑战者，未选中的淘汰**。
3. 打满设定轮数后弹出结算：最终 tag、卫冕连胜数、以及你点得最多的 Top 5。

### 多人模式（需登录）
1. 在主界面点「多人模式」，先**注册 / 登录账号**（昵称自动与账号绑定）。
2. 房主点「创建房间」拿到 **4 位房间号**，把房间号发给好友；好友在「加入房间」填入即可。
3. 房主设置轮数与分类后点「开始游戏」，全员自动跳到对决页。
4. 每轮 **30 秒** 倒计时，分两步完成投票：
   - **① 预选择**：点击卡片只是预选（虚线标签 + "待确认"），**不计入票数**，期间可任意改选；
   - **② 确认**：点「确认选择」后才真正投出，名字后会出现**绿色 ✓**；
   - 卡片下方实时显示**谁选了哪个**：虚线 = 预选择，带绿色 ✓ = 已确认，粉色 = 你自己；
   - **全员确认会提前结束本轮**；倒计时结束仍未确认的，按当前预选择**自动确认**。
5. 票数多者留场成为卫冕者；**票数相同则随机决定**。
6. **只有平票才会出现揭晓倒计时**（提示「🎲 平票，随机决定！」）；非平票时胜负在投票过程中已经可见，直接跳到下一轮，不再额外等待。

### 房间规则
| 规则 | 说明 |
| --- | --- |
| 房主 | 创建者自动成为房主，可设置轮数/分类、开始游戏、移除成员 |
| 房主转让 | 房主离开后自动转给最早的剩余成员 |
| 房间解散 | 最后一人离开时房间自动销毁 |
| 中途退出 | 房间内点右上角「⌂ 主界面」**等同于退出房间**；点「退出房间」则回到房间设置页 |
| 被踢 | 被房主移除后，下一秒自动退回房间设置页 |
| 预选 vs 确认 | `picks` = 已确认（计票），`prepicks` = 预选（不计票）；改选会撤销之前的确认，需重新点确认 |
| 揭晓触发 | 仅当两侧票数相等时进入 `reveal` 阶段（6 秒）；否则立即开始下一轮 |
| 结束之后 | 房间停在 `finished`。房主点结算弹窗的「🔄 再来一局」可原地重开；其他成员点「返回房间」回大厅等待。大厅只在 `voting`/`reveal` 时才自动跳回对决页 |

---

## 页面路由

| 路径 | 说明 |
| --- | --- |
| `/` | 主界面（选择单人 / 多人模式） |
| `/single` | 单人模式对决页 |
| `/multi` | 多人模式：登录 + 创建/加入房间 + 房间准备大厅 |
| `/play` | 多人模式：游戏进行页（房间信息从 localStorage 读取） |
| `/admin` | 标签管理后台（默认密码 `admin`） |

---

## 目录结构

```
tag-battle/
├── app.py              # Flask 后端：页面路由 + 全部 API + 房间状态机
├── logutil.py          # 日志配置：控制台 + logs/app.log（按天轮转）
├── tags_data.py        # 145 条人设向标签数据（name/category/description/examples）
├── tags.db             # SQLite 数据库（自动创建）
├── requirements.txt
├── templates/
│   ├── main.html       # 主界面
│   ├── single.html     # 单人模式
│   ├── multi.html      # 多人房间设置（登录 + 创建/加入 + 成员管理）
│   ├── play.html       # 多人游戏进行页
│   ├── admin_login.html
│   └── admin.html      # 标签 CRUD 后台
├── static/
│   ├── style.css
│   ├── core.js         # 公共模块 window.TAG（卡片渲染、API 封装、房间 localStorage）
│   ├── main.js / single.js / multi.js / play.js
└── logs/
    └── app.log         # 运行日志（自动生成，按天轮转）
```

---

## API 一览

### 对局 / 标签
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/new` | 开局（total、categories） |
| POST | `/api/pick` | 提交选择（game_id、chosen） |
| GET | `/api/health` | 健康检查，返回进行中对局数 / 房间数 |

### 账号（多人游戏必需）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/auth/me` | 当前登录状态 |
| POST | `/api/auth/register` | 注册（账号 2–20 字符、密码 ≥4 位、昵称 ≤16），注册即登录 |
| POST | `/api/auth/login` | 登录 |
| POST | `/api/auth/logout` | 退出 |
| POST | `/api/auth/nickname` | 修改昵称（与账号绑定，下次进房自动带出） |

### 房间
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/room/create` | 创建房间（需登录） |
| POST | `/api/room/<code>/join` | 加入房间（需登录） |
| GET | `/api/room/<code>/state?player=<pid>` | 房间状态（前端每秒轮询） |
| POST | `/api/room/<code>/start` | 开始游戏（仅房主） |
| POST | `/api/room/<code>/restart` | **再来一局**（仅房主）：沿用上一局轮数/分类直接重开，不必先回大厅 |
| POST | `/api/room/<code>/pick` | **预选择**（可反复改选，不计票；改选会撤销已有确认） |
| POST | `/api/room/<code>/confirm` | **确认**预选择（确认后才计票；倒计时结束会自动确认） |
| POST | `/api/room/<code>/leave` | 离开房间 |
| POST | `/api/room/<code>/kick` | 移除成员（仅房主，准备页与局内均可） |

`state` 返回中与投票相关的字段：

- `you_picked` —— 你**已确认**的选项 id（`null` 表示未确认）
- `you_prepicked` —— 你**预选**的选项 id
- `players[].picked` / `players[].prepicked` —— 每个玩家的确认 / 预选状态
- `options[].voters` —— `[{name, confirmed}]`，`confirmed=false` 即预选择（前端渲染为虚线 + "待确认"），`confirmed=true` 渲染为名字 + 绿色 ✓
- `phase` —— `lobby` / `voting` / `reveal`（**仅平票时出现**）/ `finished`

### 标签管理（需管理员登录）
`GET /api/tags`、`POST /api/tags`、`PUT /api/tags/<id>`、`DELETE /api/tags/<id>`

---

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD_HASH` | 空 | 管理后台口令的 scrypt 哈希（推荐，用 `werkzeug.security.generate_password_hash` 生成） |
| `ADMIN_PASSWORD` | 空 | 管理后台口令明文（仅在没配哈希时使用；两者都空 = 后台登录关闭） |
| `SECRET_KEY` | 空（自动随机生成） | Flask session 签名密钥；不设则每次启动随机，重启后所有人重新登录 |
| `COOKIE_SECURE` | `1` | 置 `0` 可在本机 http 调试时让 session cookie 生效 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `8087` | 监听端口（与 nginx `/tagbattle/` 反代目标一致） |
| `TAGBATTLE_DB` | `<项目根>/tags.db` | SQLite 路径；生产建议放 `/var/lib/tag-battle/tags.db` |
| `ROOM_IDLE_TTL` | `21600` | 房间闲置多少秒后回收 |
| `ROOM_MAX_MEMBERS` | `12` | 单房间人数上限 |
| `GAME_IDLE_TTL` | `21600` | 单人对局闲置多少秒后回收 |
| `GAME_MAX` | `500` | 内存中单人对局数量上限 |
| `TAGBATTLE_CORS_ORIGINS` | 空 | 允许跨站携带 Cookie 的来源，逗号分隔；空 = 不发送 CORS 头 |
| `LOG_LEVEL` | `INFO` | 日志级别：`DEBUG`/`INFO`/`WARNING`/`ERROR` |
| `LOG_DIR` | `<项目根>/logs` | 日志目录（不可写时自动降级为仅控制台） |
| `LOG_CONSOLE` | `1` | 是否同时输出到控制台（`0` 关闭） |
| `LOG_KEEP` | `14` | 日志保留天数 |

Windows 示例：

```bat
set ADMIN_PASSWORD=my-secret
set PORT=8080
venv\Scripts\python.exe app.py
```

---

## 日志

日志由 `logutil.py` 统一配置，**同时输出到控制台和文件**：

- **位置**：`logs/app.log`，每天 0 点自动轮转为 `app.log.YYYY-MM-DD`，默认保留 14 天，UTF-8 编码。
- **格式**：`时间 | 级别 | 模块 | 事件 | key=value …`

```
2026-10-22 22:45:19 | INFO  | tagbattle.room   | 房间创建 | code=VRA5 host=房主A account=u15fd4e total=50 categories=全部
2026-10-22 22:45:20 | INFO  | tagbattle.room   | 投票 | code=VRA5 player=成员B round=1 voted=2 total=2
2026-10-22 22:45:20 | INFO  | tagbattle.room   | 回合揭晓 | code=VRA5 round=1 winner=魔王 votes=1:1 tie=True reason=全员选完
2026-10-22 22:45:20 | INFO  | tagbattle.room   | 移除成员 | code=VRA5 kicked=成员B phase=reveal members=1
```

### 记录了什么
| 模块（logger 名） | 事件 |
| --- | --- |
| `tagbattle.app` | 启动信息、每个请求的进入与完成（方法/路径/状态码/耗时/IP）、HTTP 异常、未捕获异常（含堆栈） |
| `tagbattle.auth` | 注册成功、注册重名、登录成功/失败、退出、修改昵称、管理员登录/退出 |
| `tagbattle.tag` | 标签库首次播种 / 增量补种（含新增标签名）、新建/编辑/删除标签及失败原因 |
| `tagbattle.game` | 单人开局、单人结束、标签池过小 |
| `tagbattle.room` | 房间创建/加入/开始/投票/改票/回合揭晓（含票数与是否平票）/对局结束/移除成员/离开/转让房主/房间解散 |

> 为了避免刷屏：**静态资源、健康检查、房间状态轮询**只在 `LOG_LEVEL=DEBUG` 下记录。想看它们：
> ```bat
> set LOG_LEVEL=DEBUG
> ```

### 常用查看方式
```bash
# 实时跟踪（Windows 可用 Git Bash / PowerShell）
tail -f logs/app.log

# 只看房间相关
grep "tagbattle.room" logs/app.log

# 只看警告和错误
grep -E "WARNING|ERROR" logs/app.log
```

---

## 数据库

SQLite，文件 `tags.db`，两张表：

| 表 | 字段 |
| --- | --- |
| `tags` | `id`、`name`(唯一)、`category`、`description`、`examples` |
| `users` | `id`、`username`(唯一)、`password`(werkzeug 哈希)、`nickname`、`created_at` |

### 改了 `tags_data.py` 之后怎么生效

`init_db()` 是**幂等的增量同步**，按标签名比对：

| 操作 | 生效方式 |
| --- | --- |
| **新增**标签（数据集里有、库里没有） | 直接重启服务即可自动补种，账号与后台编辑都不会丢 |
| **修改**已有标签的描述 / 分类 / 代表角色 | 已存在的条目不会被覆盖 —— 直接去 `/admin` 后台改，或删库重建 |
| **删除**标签 | 在 `/admin` 后台删，或删库重建 |

补种时日志会记下新增了哪些，例如：

```
tagbattle.tag | 标签库增量补充 | added=22 names=后宫,逆后宫,…,百合,BL,性转… total=145
```

需要彻底重建时（会**连带清空账号**）：

```bash
# 停掉服务 → 删库 → 重启
del tags.db
venv\Scripts\python.exe app.py
```

### 分类维度
新增分类要同步改三处，否则前端勾选框和后台配色会缺项：
1. `app.py` 的 `CATEGORY_META`（后端校验 + 后台下拉 + 配色）
2. `static/core.js` 的 `CAT_META`（游戏设置里的分类勾选框）
3. `templates/admin.html` 的 `CAT_COLORS`（后台分类徽章配色）

> 提示：对局与房间状态都存在**内存**里（`games` / `rooms` 两个 dict），**重启服务会全部清空**，这是本地小工具的有意设计。

---

## 已知注意事项

1. **端口被占用**：换端口启动 `set PORT=5001`。
2. **改完 JS/CSS 没生效**：静态资源已加 `Cache-Control: no-store`，但页面里的版本号（当前 `?v=10`）也要一起改，改完刷新即可。
3. **多人模式提示「请先登录」**：多人游戏需要账号，先在 `/multi` 注册/登录。
4. **不要用静态预览直接打开 `templates/*.html`**：模板里有 Jinja 语法，作为纯静态文件打开会加载不到 CSS/JS，请始终通过 Flask 访问（http://127.0.0.1:5000）。
5. **2 人房改票窗口很短**：双方都投完会立即揭晓，改票只在还有人未投时有效；3 人以上更明显。
6. **接口地址规则（重要）**：前端 `static/core.js` 里的 `API_BASE` **默认同源**——页面从哪个 host:port 打开，接口就打到哪里。所以本地 5000、服务器 8087、Nginx 反代都自动成立，**不需要改任何代码**。
   - 早期版本写的是 `location.port === "5000" ? "" : "http://127.0.0.1:5000"`，导致部署到 8087 后**页面在云端、接口却打回本机**，表现为「本地 Flask 一停，线上就玩不了」。已修。
   - 需要强制指向别处时，加一行 `<meta name="api-base" content="http://host:port">` 或 `window.__API_BASE__ = "..."`，优先级高于同源推断。
   - 只有 `file://` 直接双击打开（页面本身没有后端源）时，才回退到 `http://127.0.0.1:5000`。

---

## 前端交互回归测试

`_domtest.js` 是一个无头 DOM 桩（纯 Node，无依赖），用来验证「点卡片 → 打完一局 → 再来一局 → 再点卡片」这类纯前端交互，不需要浏览器：

```bash
node _domtest.js
```

它覆盖的是之前踩过的坑：一局结束后 `busy` 标志没解锁，导致「再来一局」后点击卡片全部失效。改 `static/single.js` 后跑一下，能立刻发现这类"点击没反应"的回归。

还有一个 `_apibase_test.js`，验证 `core.js` 里 `API_BASE` 在各种部署形态下的取值：

```bash
node _apibase_test.js
```

它断言：http/https 下（无论 5000、8087 还是 443 反代）都走**同源**；`file://` 保留本机 5000 回退；`<meta name="api-base">` 覆盖生效。改 `API_BASE` 的逻辑后跑一下，能防止「线上页面把接口打回本机」这类问题复发。

---

## 线上部署（阿里云）

站点已部署到阿里云 ECS，通过 systemd 托管：

| 项目 | 值 |
| --- | --- |
| 公网地址 | `http://121.196.215.246:8087` |
| 服务器目录 | `/opt/tag-battle` |
| 服务名 | `tag-battle` |
| 监听 | `0.0.0.0:8087`（安全组需放行 TCP 8087） |
| 虚拟环境 | `/opt/tag-battle/venv` |
| 数据库 | `/opt/tag-battle/tags.db` |
| 日志 | `/opt/tag-battle/logs/` |

### systemd 单元

`/etc/systemd/system/tag-battle.service`：

```ini
[Unit]
Description=ACGN Tag 大师 (tag-battle) Flask Service
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/tag-battle
Environment=HOST=0.0.0.0
Environment=PORT=8087
Environment=SECRET_KEY=<随机串>
Environment=ADMIN_PASSWORD=admin
Environment=LOG_DIR=/opt/tag-battle/logs
Environment=LOG_LEVEL=INFO
ExecStart=/opt/tag-battle/venv/bin/python /opt/tag-battle/app.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

> ⚠️ `app.py` 里 `HOST` 默认值是 `127.0.0.1`，**必须在服务里显式设成 `0.0.0.0`**，否则外网访问不到。

### 常用运维命令

```bash
systemctl status tag-battle          # 看状态
systemctl restart tag-battle        # 重启
systemctl stop tag-battle           # 停止
journalctl -u tag-battle -f         # 实时看 systemd 日志
tail -f /opt/tag-battle/logs/app.log  # 应用日志
```

### 一键更新（deploy.sh）

改完代码后，在本机项目根目录执行：

```bash
bash deploy.sh            # 同步代码 + 重启（保留数据库和账号）
bash deploy.sh --full     # 额外重建 venv 并重装依赖
```

脚本会自动排除 `venv/ logs/ .git/ __pycache__/ tags.db/ *.log`，所以**服务器上的账号和标签库不会被动到**。

首次部署的等价手工步骤：

```bash
ssh -i <密钥> root@121.196.215.246 "mkdir -p /opt/tag-battle"
scp -i <密钥> tag-battle.tar.gz root@121.196.215.246:/tmp/
ssh -i <密钥> root@121.196.215.246 "tar -xzf /tmp/tag-battle.tar.gz -C /opt/tag-battle"
ssh -i <密钥> root@121.196.215.246 "cd /opt/tag-battle && python3 -m venv venv && ./venv/bin/pip install -r requirements.txt"
# 写 service 文件 → systemctl daemon-reload && systemctl enable --now tag-battle
```

线上验证过的清单：页面 `/`、`/single`、`/multi`、`/admin` 均 200；单人开局与连续选择；双人房间的实时投票人显示、改票同步、房主踢人；管理员建/删标签（已删回 145）。

---

## 技术栈

Python 3.13 + Flask 3.1（SQLite / Jinja2 / werkzeug 安全哈希）+ 原生 HTML/CSS/JS，无任何前端构建步骤。
