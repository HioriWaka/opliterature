# opliterature 部署镜像

本目录是阿里云 ECS（`121.196.215.246`）上 `/opt` 的**本地一一镜像**。
改这里的代码 → 上传 → 重启服务，即可完成线上更新。

```
opliterature-deploy/
├── opt/
│   ├── novel-reader/       主站 OP文学社阅读器（静态页 + Flask API）
│   ├── novel-reader-api/   【已废弃】主站早期独立 API 服务，见 DEPRECATED.md
│   ├── tag-battle/         ACGN Tag 大师（标签对决小游戏）
│   ├── story-relay/        故事接龙 Story Relay（多人协作续写）
│   └── ai-qa-assistant/    OP娘 AI 问答（/qa/）
├── etc/                    systemd unit / nginx 配置备份
├── var/                    运行数据
└── requirements.txt
```

## 五个应用

| 应用 | systemd 服务 | 监听端口 | 对外访问 |
|---|---|---|---|
| novel-reader | `novel-reader.service` | `0.0.0.0:8086`（`PORT` 可覆盖） | `https://www.opliterature.com/` |
| 作品档案（novel-reader 的 `/archive/`） | 同 `novel-reader.service` | `127.0.0.1:8086` | `https://www.opliterature.com/archive/` |
| tag-battle | `tag-battle.service` | `127.0.0.1:8087` | `https://www.opliterature.com/tagbattle/` |
| story-relay | `story-relay.service` | `127.0.0.1:8088` | `https://www.opliterature.com/storyrelay/` |
| ai-qa-assistant | `ai-qa-assistant.service` | `127.0.0.1:5077` | `https://www.opliterature.com/qa/` |
| novel-reader-api | `novel-reader-api.service` | `127.0.0.1:8085` | **已废弃**，仅本机；unit 已 disabled |

> 五个 unit 文件现在都在 `etc/systemd/system/` 里，可直接从仓库重建部署。
> 需要注入的密钥统一走 `EnvironmentFile=-/etc/op-secrets/<service>.env`，
> 不再依赖被 git 跟踪的 `.secret_key` / `access.json` / `accounts.json`。
>
> 探活端点已统一：主站 `/health`、tag-battle `/api/health`、story-relay `/healthz`、
> ai-qa `/health`，全部返回 `{status, service, ...}`（tag-battle / story-relay 额外保留 `ok`）。

nginx 关键路由（`/etc/nginx/sites-available/novel-reader`）：

```nginx
location /              { proxy_pass http://127.0.0.1:8086; }   # 主站
location /qa/           { proxy_pass http://127.0.0.1:5077/; }  # AI 问答（带尾斜杠，剥前缀）
location /tagbattle/    { proxy_pass http://127.0.0.1:8087/; }  # 小游戏（带尾斜杠，剥前缀）
location /storyrelay/   { proxy_pass http://127.0.0.1:8088/; }  # 写作接龙（带尾斜杠，剥前缀）
```

六个 location 的公共请求头已抽到 `etc/nginx/snippets/op-proxy.conf`，新增子应用只需
`include` 一行 + 自己补一条 `X-Forwarded-Prefix`。
（`/dtc/` → 8090 那段已注释：线上从来没有这个服务，访问只会 502。）

限流 zone 定义在 `etc/nginx/conf.d/op-limit.conf`（`limit_req_zone` 必须写在 `http{}` 里，
不能放进 `server{}` 的站点配置）。

各应用自己的详细说明见：`opt/tag-battle/README.md`、`opt/novel-reader/DEPLOY-README.md`。

### 作品档案 `/archive/`

`opt/novel-reader/archive/` 是一套**纯静态**的轨道式作品陈列子站，由 novel-reader 自己
（`archive_route()`）按白名单直出静态文件，不另起进程、不新增 nginx location ——
主站 `location /` 已经覆盖这个前缀。

- 数据：`archive/data/novels.js`（20 部作品目录）、`archive/data/content/<id>.js`（按需注入正文）、
  `archive/data/site.js`（账号种子 / 创作者协议 / 评论种子）、`archive/data/themes.json`（封面主色）。
- 账号与权限完全在前端 localStorage 里（`auth.js` + `account.js`），演示口令 `op2026`，
  与主站 Flask 账号体系**互不影响**。
- 主题与主站共用同一个键 `localStorage['skd_theme']`（`light` / `dark`），
  所以主站换主题后进 `/archive/` 会保持一致，反之亦然。
- **新增静态资源必须同时改两处**：`ARCHIVE_ALLOWED_FILES`（顶层单文件）或
  `ARCHIVE_ASSET_DIRS`（`assets/<sub>/`、`data/`、`data/content/` 下的扩展名白名单），
  否则一律 404。匹配用**最长前缀**，`data/content/x.js` 不会被更短的 `data` 规则吃掉。
- 页面内引用资源一律写绝对路径 `/archive/...`；写成相对路径 `./xxx` 在子路径下会 404。
- 线上更新流程见下方「日常更新」，目录整体覆盖即可：

```bash
# 本地产物 → 服务器（archive 目录整体替换）
scp -r opt/novel-reader/archive root@121.196.215.246:/opt/novel-reader/
ssh root@121.196.215.246 'chown -R admin:admin /opt/novel-reader/archive'
# 只改了 archive/ 下的静态文件时不需要重启服务；改了 app.py 才需要
systemctl restart novel-reader
```

## 日常更新

```bash
# 小游戏（在项目目录内）
cd opt/tag-battle && bash deploy.sh          # 同步代码并重启，保留 tags.db
bash deploy.sh --full                        # 连 venv 一起重建

# 写作接龙（在项目源码目录 E:\新建文件夹\vibe\op文学社\story-relay 内）
bash deploy.sh                               # 同步代码并重启，保留 story_relay.db 与上传封面
bash deploy.sh --full                        # 连 venv 一起重建

# 主站
scp opt/novel-reader/... root@121.196.215.246:/opt/novel-reader/
ssh root@121.196.215.246 "systemctl restart novel-reader.service"
```

上传后一定 `md5sum` 对一次，防止 tar/scp 静默截断。

## 三个必须记住的坑

1. **同域多 Flask 应用会抢 `session` cookie。**
   主站和小游戏都是 Flask，默认 cookie 都叫 `session`，同域同路径会互相覆盖，导致"登了小游戏主站就掉线"。
   已在 tag-battle 里改名规避：`app.config["SESSION_COOKIE_NAME"] = "tagbattle_session"`。
   **以后在这个域名下新增任何 Flask 子应用，都必须设独立的 `SESSION_COOKIE_NAME`。**

2. **改模板必须重启服务。** Flask 会缓存模板，只传文件不重启 = 线上没变化。
   静态资源改了也要 bump 版本号（`?v=14` → `?v=15`），否则用户浏览器拿缓存。

3. **打包必须排除运行态产物**：`venv logs __pycache__ *.pyc tags.db`。
   尤其 `tags.db` —— 不排除会把线上用户数据冲成本地测试数据。

## 反向同步（线上 → 本地）

本地源码常落后于线上，要重建镜像时从服务器拉真身，别从别处拷：

```powershell
ssh -i <pem> root@121.196.215.246 "cd /opt/tag-battle && tar czf /tmp/tb.tgz \
  --exclude=venv --exclude=__pycache__ --exclude=logs --exclude=tags.db --exclude='*.pyc' ."
scp -i <pem> root@121.196.215.246:/tmp/tb.tgz C:\Users\<you>\tb.tgz
tar.exe -xzf C:\Users\<you>\tb.tgz -C opt\tag-battle
```

## 待清理

- `opt/tag-battle/` 下 `_apibase_test.js`、`_domtest.js`、`_roomtest.py`、`_servertest.py`、
  `_restarttest.py`、`_restart_servertest.py`、`_subpathtest.py` 是联调期留下的临时脚本，线上也在，可择机一并删除。
- `opt/novel-reader/` 下 `apply-backup1.html`、`_zipdir.js`、`*.bak-*` 同为历史残留。
