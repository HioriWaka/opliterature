# novel-reader-api —— 已废弃（DEPRECATED）

这个目录是主站早期的一套**独立数据存储服务**，跑在 `127.0.0.1:8085`，有自己的
`data.json`（`{editData, userWorks, deleted}`），和现在主站用的
`opt/novel-reader/assets/novel-data.js` + `assets/content/*.json` **完全不通**。

## 为什么留着而不是直接删

`data.json` 里可能还留着旧版编辑器的历史草稿（当前这份只有 1 条「未命名作品」），
删目录等于删数据，所以文件先保留，但**不再被视为站点的一部分**：

- 前端没有任何代码请求 8085（已全仓检索确认，只有 `server.py` 自己和 README 提到）。
- `etc/systemd/system/novel-reader-api.service` 已在 2026-11 的部署里停用并 disabled；
  仓库里保留该 unit 只是为了将来需要抄回历史数据时能一键起回来。
- 根 `README.md` 的应用表里已把它标为「已停用」。

## 如果你确实需要旧数据

```bash
# 线上（数据在 /opt/novel-reader-api/data.json）
grep -o '"id":"[^"]*"' /opt/novel-reader-api/data.json | sort -u

# 把某个旧作品导入现在的目录（在仓库根执行，需要主站是 initial 管理员登录态）
# 旧结构 work.chapters[].paras 与现在的 contents 结构一致，可直接走 /api/work 提交
```

确认不需要之后，可以整目录删除：

```bash
git rm -r opt/novel-reader-api
ssh root@<host> 'systemctl disable --now novel-reader-api 2>/dev/null;
                 tar czf /opt/backups/novel-reader-api-$(date +%F).tgz -C /opt novel-reader-api &&
                 rm -rf /opt/novel-reader-api'
```
