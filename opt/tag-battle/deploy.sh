#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────
# ACGN Tag 大师 —— 一键部署 / 更新到阿里云服务器
#
# 用法:
#   bash deploy.sh           # 只同步代码并重启（默认，保留数据库与账号）
#   bash deploy.sh --full    # 连同依赖一起重装（首次部署或改了 requirements.txt）
#
# 前置条件: 本机可用 ssh / scp（Git Bash、WSL、Linux、macOS 均可）
# ─────────────────────────────────────────────────────────
set -euo pipefail

HOST_IP="121.196.215.246"
SSH_USER="root"
KEY="C:/Users/haoquan/Desktop/OPlitertureClub/XP/remote-deploy.pem"
REMOTE_DIR="/opt/tag-battle"
SERVICE="tag-battle"
PORT="8087"
FULL=0
[ "${1:-}" = "--full" ] && FULL=1

# 脚本自身所在目录 = 项目根目录
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARBALL="/tmp/tag-battle-$(date +%Y%m%d-%H%M%S).tar.gz"

echo "==> 1/5 打包项目（排除 venv / logs / .git / tags.db / 测试脚本 / __pycache__）"
# 必须排除 _*test*：_roomtest.py 之类会改写模块全局 DB 并重建库，
# 一旦被发到生产目录并被人手滑执行，会直接覆盖线上的 tags.db。
tar -czf "$TARBALL" \
  --exclude='venv' --exclude='logs' --exclude='.git' \
  --exclude='__pycache__' --exclude='tags.db' --exclude='*.log' \
  --exclude='_*test*' --exclude='_domtest.js' \
  -C "$SRC" .
echo "    $(du -h "$TARBALL" | cut -f1)  $TARBALL"

echo "==> 2/5 上传到 $SSH_USER@$HOST_IP"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$SSH_USER@$HOST_IP" "mkdir -p $REMOTE_DIR"
scp -o StrictHostKeyChecking=no -i "$KEY" "$TARBALL" "$SSH_USER@$HOST_IP:/tmp/tb.tar.gz"

echo "==> 3/5 解压覆盖（保留 tags.db 与 logs）"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$SSH_USER@$HOST_IP" \
  "tar -xzf /tmp/tb.tar.gz -C $REMOTE_DIR && rm -f /tmp/tb.tar.gz && ls $REMOTE_DIR"

if [ "$FULL" = "1" ]; then
  echo "==> 3.5/5 重建虚拟环境并安装依赖"
  ssh -o StrictHostKeyChecking=no -i "$KEY" "$SSH_USER@$HOST_IP" \
    "cd $REMOTE_DIR && python3 -m venv venv && ./venv/bin/pip install -q --upgrade pip && ./venv/bin/pip install -q -r requirements.txt && ./venv/bin/python -c 'import flask;print(\"flask\", flask.__version__)'"
fi

echo "==> 4/5 重启服务 $SERVICE"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$SSH_USER@$HOST_IP" \
  "systemctl daemon-reload && systemctl enable $SERVICE >/dev/null 2>&1; systemctl restart $SERVICE && sleep 3 && systemctl is-active $SERVICE"

echo "==> 5/5 健康检查"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$SSH_USER@$HOST_IP" \
  "curl -s -o /dev/null -w '  /            %{http_code}\n' http://127.0.0.1:$PORT/; \
   curl -s -o /dev/null -w '  /api/health  %{http_code}\n' http://127.0.0.1:$PORT/api/health; \
   curl -s http://127.0.0.1:$PORT/api/health; echo"

rm -f "$TARBALL"
echo
echo "✅ 完成：http://$HOST_IP:$PORT"
