# 部署脚本与运维资产

这里放的是**线上真实在跑的东西**的源文件，以及本次优化（对应 `服务器部署面勘察报告.md`）用到的执行脚本。

原则：**仓库里的 `etc/`、`usr/`、`scripts/` 与线上逐字节一致**。改线上之前先改这里，再上传；不要只在服务器上 `vi`。

## 目录结构

```
etc/
  nginx/
    sites-available/novel-reader     现役站点配置（129 行）
    conf.d/op-limit.conf             限流 zone（op_auth: 10r/m；op_page 已删）
    snippets/op-proxy.conf           反代公共头，5 个 location include
  systemd/system/
    novel-reader.service             gunicorn 127.0.0.1:8086（单 worker + 8 线程）
    story-relay.service              gunicorn 127.0.0.1:8088
    tag-battle.service               gunicorn 127.0.0.1:8087
    ai-qa-assistant.service          gunicorn 127.0.0.1:5077（timeout 300s，SSE）
    novel-reader-watchdog.service/.timer   每 3 分钟探四站健康端点
    op-prune-backups.service/.timer        每周收敛备份
    novel-reader-api.service         **已 disabled**，保留仅供追溯
  logrotate.d/novel-reader-watchdog        watchdog 日志周轮转（含 su root root）
usr/local/bin/
  novel-reader-watchdog.sh           四站探活 + nginx 检查
  op-prune-backups                   备份保留策略
scripts/
  cleanup-batch1.sh                  第 1 批：删 .bak/.backup/__pycache__/调试残留
  nginx-cleanup-batch2.sh            第 2 批：nginx 死配置清理
  harden-batch3.sh                   第 3 批：8086 只听本机 / journald 上限 / 密钥 / watchdog
  install-gunicorn-batch4d.sh        第 4 批：四站切 gunicorn + systemd 加固
  install-prune-backups.sh           装备份保留策略 + timer
  export-live-truth.sh               从线上导出「权威版本」（配置 + 代码）
  export-live-assets.sh              从线上导出正文/封面/公告图
  sync-assets-from-live.py           把导出的资产覆盖进仓库（以线上为准）
  audit-deployment.sh                部署面体检（磁盘/服务/端口/缓存/限流/告警）
```

## 部署方式

所有脚本都遵守同一套（因为 Windows 写出来的文件带 CRLF）：

```bash
# 本地
scp -i C:\devtools\remote-deploy.pem scripts/xxx.sh root@121.196.215.246:/tmp/
scp -i C:\devtools\remote-deploy.pem opt/novel-reader/app.py root@121.196.215.246:/tmp/app.py.new

# 远端
ssh -i C:\devtools\remote-deploy.pem root@121.196.215.246 \
    "sed -i 's/\r\$//' /tmp/xxx.sh; bash /tmp/xxx.sh"
```

`sed -i 's/\r$//'` 不是可选项：CRLF 会让 bash 报 `$'\r': command not found`。

改完代码用 `systemctl reload <服务>` 而不是 `restart`——gunicorn 收到 SIGHUP 会起新 worker、等旧 worker 排空在途请求再退出。实测 reload 期间持续打 226 次请求，0 失败。

## 密钥与环境变量

全部走 `/etc/op-secrets/<name>.env`（root:root 600），systemd 用 `EnvironmentFile=` 读，**不做 shell 展开**，所以 `ADMIN_PASSWORD_HASH=scrypt:...$...` 里的 `$` 是安全的；但如果你在 shell 里 `source` 这个文件，`$` 会被展开成变量——调试时只 `grep` 不要 `source`。

| 文件 | 键 |
|---|---|
| `novel-reader.env` | `NOVEL_SECRET`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL` |
| `ai-qa-assistant.env` | `PORT`/`HOST`/`APP_BASE`/`OPENAI_*`/`MAX_TOKENS`/`TEMPERATURE`/`API_TIMEOUT`/`MAIN_SITE` |
| `story-relay.env` | `SR_SECRET`/`HOST`/`PORT`/`APP_BASE`/`MAIN_SITE_ME` |
| `tag-battle.env` | `SECRET_KEY`/`ADMIN_PASSWORD_HASH`/`TAGBATTLE_DB`/`HOST`/`PORT`/`APP_BASE`/`LOG_DIR`/`LOG_LEVEL`/`COOKIE_SECURE` |

**`/opt/novel-reader/.secret_key` 已经删除**（它曾是 git 首批提交里的明文值）。现在 `_load_secret()` 只认 `NOVEL_SECRET` 环境变量；既没有变量也没有文件时会临时生成并在 journal 里留一条 warning。清 git 历史要用 `git filter-repo`，删文件本身不够。

## 端口约定

| 端口 | 服务 | 绑定 |
|---|---|---|
| 80/443 | nginx | 0.0.0.0 |
| 8086 | novel-reader | **127.0.0.1** |
| 8087 | tag-battle | 127.0.0.1 |
| 8088 | story-relay | 127.0.0.1 |
| 5077 | ai-qa-assistant | 127.0.0.1 |

全部只听本机，对外一律经 nginx。改 unit 时别把 `--bind` 写成 `0.0.0.0`——那会绕过 nginx 的安全头与限流。

## 为什么 gunicorn 只能 `--workers 1`

四个站都有进程内状态，多 worker 会直接算错或丢数据：

- `novel-reader`：`LOCK` 只保护单进程；账号表与作品目录是整份 JSON 读改写
- `tag-battle`：`games` / `rooms` 是模块级 dict，房间号不跨进程
- `ai-qa-assistant`：`_ID_CACHE` 与对话上下文在进程内
- `story-relay`：`_MAIN_CACHE` / `_AUTH_HITS` 同上

并发靠 `--threads 8` 承接。

## 定时任务

| timer | 频率 | 做什么 |
|---|---|---|
| `novel-reader-watchdog.timer` | 每 3 分钟 | 探四站健康端点 + nginx；异常则重启对应服务（443 只记日志，因为重启会断 WebSocket） |
| `op-prune-backups.timer` | 每周 | `/opt/backups` 最近 30 天全留、更早每月 1 条；`content-backups` 删 14 天前 |
| `certbot.timer` | 每日 | 证书续期 |

## 缓存策略（四档）

`_cache_policy`（`opt/novel-reader/app.py`）按路径分四档：

| 路径 | Cache-Control | 为什么 |
|---|---|---|
| `/assets/<文件>?v=...`（在白名单里的单文件资源） | `public, max-age=2592000, immutable` | 带版本戳，内容一变戳就变 |
| `/assets/covers/`、`/assets/content/`、`/assets/ann/` | `no-cache` | 文件名固定、内容会变，必须回源验证 |
| HTML 页面 | `no-cache` | 随时可能发布新版本 |
| `/api/`、`/stylecheck/api/` | `no-store` | 含账号态或一次性生成的内容 |

改前端资源记得 bump 页面上的 `?v=`，否则 `immutable` 会让老版本卡在浏览器里 30 天。
