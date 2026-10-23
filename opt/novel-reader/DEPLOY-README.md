# novel-reader 部署说明（阿里云 ECS · 静态站点）

本包是「OP文学社阅读器」纯前端站点的发布内容，可整体部署到阿里云 ECS（或其他任意支持静态 HTTP 的服务器）上。

## 包含的页面
- `index.html` —— 书架 / 详情 / 阅读器主站
- `edit.html` —— 文章编辑页（需管理员态 `skd_admin==='1'` 才能进入）
- `apply-backup1.html` —— 一次性运维工具页：将浏览器数据恢复为「备份1」（常规编辑界面已无备份入口）
- `assets/` —— 全部 JS / CSS / 站点源数据（`novel-data.js` 含 11 部作品初始内容）

## 注意事项（重要）
1. **数据在浏览器本地**。本站的「书架/章节/封面」改动只存在访问者浏览器的 `localStorage`（键 `skd_edit_data` / `skd_user_works` 等）。服务器上不会保存任何用户编辑——每个访客打开都是 11 部作品的初始状态。
2. **编辑锁定**。直接打开 `edit.html` 会被锁（除非此前在主站以管理员身份进入过、留下 `skd_admin`）。全新访客默认只读。
3. `apply-backup1.html` 会清空当前浏览器里的编辑覆盖键，使该访客的站点回到初始状态。它只影响点击者自己的浏览器，不影响服务器或其他人。

---

## 部署步骤（两种方式任选）

### 方式 A：python 静态服务（最简单，ECS 自带 python3）
```bash
# 1. 上传本 zip 到 ECS，例如 /opt/novel-reader/
#    scp novel-reader-deploy.zip user@<你的ECS公网IP>:/opt/novel-reader/
# 2. 解压
mkdir -p /opt/novel-reader && cd /opt/novel-reader
unzip novel-reader-deploy.zip

# 3. 起静态服务（端口 8080，后台常驻）
cd /opt/novel-reader
nohup python3 -m http.server 8080 --bind 0.0.0.0 > /opt/novel-reader/server.log 2>&1 &
```
- 阿里云控制台**安全组**需放行入方向 TCP `8080`（或你改的端口）。
- 浏览器访问 `http://<ECS公网IP>:8080/` 即可。

### 方式 B：nginx（生产推荐）
```bash
# 假设包已解压到 /opt/novel-reader
# /etc/nginx/conf.d/novel-reader.conf:
server {
    listen 80;
    server_name your.domain.com;   # 或留空用 IP
    root /opt/novel-reader;
    index index.html;
    location / {
        try_files $uri $uri/ /index.html;
    }
    # 让 .html/.js/.css 以正确 MIME 返回
    types { text/html html; application/javascript js; text/css css; }
}
```
```bash
sudo nginx -t && sudo systemctl reload nginx
# 安全组放行 80（及 443 若启用 HTTPS）
```

### HTTPS（可选）
用 certbot 申请免费证书：`sudo certbot --nginx -d your.domain.com`，自动把上面 80 端口升级 443。

---

## 卸载 / 更新
- 更新：重新上传新 zip、解压覆盖 `/opt/novel-reader` 即可。
- 停止 python 服务：`pkill -f "http.server 8080"`。
- 完全移除：`rm -rf /opt/novel-reader`。

---
生成时间：2026-07-14
