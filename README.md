# OP 文学社（OP Literature Club）

OP 文学社线上站点 **<https://www.opliterature.com>** 的部署镜像与源代码仓库。

本仓库对应阿里云 ECS（`121.196.215.246`，Ubuntu 24.04）上 `/opt` 的实际运行内容：
改这里的代码 → 推送到 GitHub → 上传服务器并重启服务，即可完成线上更新。

- GitHub：<https://github.com/HioriWaka/opliterature>
- 域名：<https://www.opliterature.com>

---

## 站点组成

| 应用 | systemd 服务 | 端口（均只监听本机） | 对外路径 |
|---|---|---|---|
| **novel-reader** 主站（阅读器 + Flask API + 后台 + archive 子站） | `novel-reader.service` | `127.0.0.1:8086` | `/`、`/work/*`、`/author/*`、`/me`、`/shelf`、`/stylecheck/`、`/archive/`、`/admin`、`/archive/admin` |
| **tag-battle** ACGN Tag 大师（小游戏） | `tag-battle.service` | `127.0.0.1:8087` | `/tagbattle/` |
| **story-relay** 故事接龙 | `story-relay.service` | `127.0.0.1:8088` | `/storyrelay/` |
| **ai-qa-assistant** OP娘 AI 问答 | `ai-qa-assistant.service` | `127.0.0.1:5077` | `/qa/` |
| novel-reader-api（已废弃，仅留档） | `novel-reader-api.service`（已 disabled） | `127.0.0.1:8085` | — |

> 所有服务都是单 worker、多线程（gunicorn `--workers 1 --threads 8`），因为四个应用都有进程内状态与整份 JSON 读改写。
> 探活端点：主站 `/health`、tag-battle `/api/health`、story-relay `/healthz`、ai-qa `/health`。

### 主站功能

- 在线阅读：书架 `/`、作品详情与章节 `/work/<作品id>`、`/work/<作品id>/<章号>`、作者主页 `/author/<笔名>`、个人主页 `/me`、书架 `/shelf`
- 搜索、文风鉴定 `/stylecheck/`（与主站共用索引）
- 账号体系：注册 / 登录 / 退出，角色分 `initial`（初始管理员）、`certified`（认证管理员）、`regular`（普通用户）
- 评分（1–10 分，每账号一票可改）、评论、创作者协议、个人主页精选作品
- 创作者后台 `/edit.html`、创作后台（作品评分明细与修改记录）
- **后台管理面板 `/admin`**（仅 `initial` 可访问）：书籍评分记录、用户操作记录（审计流水）、注册账号与密码哈希、找回密码审批、子站账号（只读）、CSV 导出
- 找回密码：登录框「重置密码」提交申请 → 初始管理员在后台核实并同意 → 生成一次性临时密码（只显示一次）→ 用户登录后被要求修改密码

### 作品档案子站 `/archive/`（archive）

以作品轨道为入口的独立页面风格阅读 / 索引 / 编辑界面，与主站共用同一份作品库、账号和 API：

- `/archive/`：作品轨道首页；移动端默认进入作品索引
- `/archive/author/<笔名>`、`/archive/me`：独立的作者主页 / 个人主页
- `/archive/admin`：archive 风格的综合后台（与 `/admin` 同权限、同数据）
- 支持登录 / 注册 / 忘记密码 / 修改密码、评分、评论、编辑作品、自动同步
- 无封面作品直接显示书名文字封面，不再出现空白占位
- 关于页标语为 **OP Literature Club**

> 注：仓库里另有 `artfronted` 分支，保存早期纯静态的「作品档案」演示版（localStorage 账号与数据，演示密码 `op2026`），
> 现役的 `/archive/` 已并入主站 `main`。

---

## 仓库结构

```
.
├── opt/
│   ├── novel-reader/          主站：app.py（含 /archive 路由）、adminpanel.py、admin.html、
│   │                          index.html、edit.html、stylecheck.html、archive/、assets/、searchindex.py、stylematch.py
│   ├── ai-qa-assistant/       OP娘 AI 问答（app.py、guard.py、prompt、模板、静态资源）
│   ├── tag-battle/            ACGN Tag 大师（Flask + SQLite）
│   ├── story-relay/           故事接龙（Flask + SQLite）
│   └── novel-reader-api/      【已废弃】早期独立 API，见 DEPRECATED.md
├── etc/
│   ├── nginx/                 nginx 站点配置、限流 zone、反代公共头
│   ├── systemd/system/        systemd unit 与定时器（watchdog、备份清理）
│   └── logrotate.d/           日志轮转
├── usr/local/bin/             watchdog 脚本、备份保留脚本
├── scripts/                   部署 / 同步 / 体检脚本（说明见 scripts/README.md）
├── proposals/                 本地 OP娘故障切换等提案（非线上必需）
├── var/                       本地运行数据镜像（.gitignore 已忽略）
├── requirements.txt           本地验证用的最小依赖集合
├── .gitignore                 密钥、环境文件、运行数据与本地临时目录
└── README.md
```

各应用自己的说明：

- [opt/novel-reader/DEPLOY-README.md](opt/novel-reader/DEPLOY-README.md) — 主站部署说明
- [opt/tag-battle/README.md](opt/tag-battle/README.md)
- [opt/ai-qa-assistant/README.md](opt/ai-qa-assistant/README.md)
- [scripts/README.md](scripts/README.md) — 运维脚本、端口、缓存、密钥约定

---

## 部署

### 前置约定

- 服务器：`root@121.196.215.246`（Ubuntu 24.04）
- SSH 私钥放在本机 ASCII 路径（如 `C:\devtools\remote-deploy.pem`），不要使用中文路径
- 本机 Windows 调用 `ssh` / `scp` 用 Git 自带版本：`C:\devtools\Git\usr\bin\ssh.exe`、`C:\devtools\Git\usr\bin\scp.exe`
- 服务端文件属主为 `admin:admin`，安装用 `install -o admin -g admin -m 644`

### 标准流程

1. **本地自检**：Python `py_compile`、JS `node --check`、关键特征串检查
2. **上传到暂存目录**：`/opt/_deploy_<feature>/`，不要直接覆盖线上
3. **备份线上文件**：`/opt/backups/<feature>-<YYYYmmdd-HHMMSS>/`
4. **服务端校验**：在服务器上再跑一次 `py_compile` / `node --check`
5. **`install` 覆盖**：保持属主与权限
6. **重启 + 验证**：`systemctl restart novel-reader` → `is-active` → 内部 `/health` → 公网页面与特征串 → `md5sum` 对比

```bash
# 主站更新（示例）
scp -i C:/devtools/remote-deploy.pem opt/novel-reader/app.py root@121.196.215.246:/opt/_deploy/app.py
ssh -i C:/devtools/remote-deploy.pem root@121.196.215.246 \
  "install -o admin -g admin -m 644 /opt/_deploy/app.py /opt/novel-reader/app.py && systemctl restart novel-reader"
```

> 改了 `app.py` 必须重启服务；改了模板或静态资源则要同步提升页面里的 `?v=` 版本号。
> 上传后务必 `md5sum` 对一次，防止传输截断。

### 回滚

```bash
# 备份目录保留原相对路径，例如 /opt/backups/archive-sync-20261231-231058/novel-reader/app.py
install -o admin -g admin -m 644 /opt/backups/<feature>-<ts>/novel-reader/app.py /opt/novel-reader/app.py
systemctl restart novel-reader
```

---

## 安全与密钥

- **密钥不入库**：`.env`、`opt/*/.env`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa*`、`id_ed25519*`、`.git-credentials`、`etc/op-secrets/` 均已在 `.gitignore` 中
- **运行数据不入库**：`var/`（账号表、评论、修改记录、审计流水、找回密码请求）、`*.db`、`logs/`、`data/`、`opt/*/logs/`、`__pycache__/` 均已忽略
- **线上密钥**统一走 `/etc/op-secrets/<service>.env`（root:root 600），由 systemd `EnvironmentFile=` 注入；仓库只保留 `opt/ai-qa-assistant/.env.example` 作为配置模板（占位值不是真实密钥）
- **密码**以 scrypt 加盐哈希存储，不可逆；后台只展示哈希三段，提供「重置密码」与「找回密码审批」，初始管理员账号不可在面板重置
- **后台权限**：`/admin`、`/archive/admin` 与面板接口均要求 `initial` 角色，否则返回 403；界面不下发页面本体
- **审计流水**：`/var/lib/novel-reader/audit.log`（JSONL，追加写），覆盖登录、注册、评分、评论、作品增删改、权限变更、后台操作等
- **初始管理员**是唯一管理入口；请妥善保管其密码，并保持服务器 SSH 密钥与 GitHub 令牌只在本机安全位置保存，不要写进仓库
- 历史中曾出现过的 `.secret_key`、`accounts.json`、`access.json` 等文件已从 `main` 历史中清除，请不要重新提交

---

## 常见坑

1. **同域多个 Flask 应用会互相覆盖 `session` cookie**：每个子应用必须设置独立的 `SESSION_COOKIE_NAME`（tag-battle 已改为 `tagbattle_session`）
2. **改 Python 要重启，改模板也要重启**（Flask 缓存模板）；改静态资源要 bump `?v=`
3. **打包要排除运行态文件**：`venv`、`logs`、`__pycache__`、`*.pyc`、`tags.db`、`story_relay.db`、`var/`
4. **同一 endpoint 不要同时注册 `/x` 与 `/x/`**，否则 `/x` 会被 308 重定向；统一用一条规则 + `strict_slashes=False`
5. **子页资源用绝对路径 `/assets/...`**，否则在 `/work/x` 下会 404
6. **gunicorn 只能单 worker**：四个服务都有进程内状态，`--threads 8` 承接并发
7. **移动端输入框字号不足 16px 会触发 iOS 放大**，样式里已统一处理

---

## 本地开发与自检

```bash
python -m py_compile opt/novel-reader/app.py opt/novel-reader/adminpanel.py
node --check opt/novel-reader/assets/app.js
node --check opt/novel-reader/archive/app.js
```

本地起临时服务时，请把 `ACCOUNTS_FILE`、`COMMENT_FILE`、`CHANGELOG_FILE` 等指向临时目录，不要读写线上数据；
本地测试脚本位于 `_local-test/`（已被 `.gitignore` 忽略）。
