#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────
# ACGN Tag 大师 —— 一键部署 / 更新到阿里云服务器
#
# 用法:
#   bash deploy.sh           # 只同步代码并重启（默认，保留数据库与账号）
#   bash deploy.sh --full    # 连同依赖一起重装（首次部署或改了 requirements.txt）
#
# 连接参数全部从环境变量读，不再写死在脚本里（写死 = 换机器就 deploy 不了，
# 且密钥路径会被提交进仓库）。缺省值仅用于「本机原本就能跑」的老环境：
#   OP_KEY    私钥路径   （默认 C:/devtools/remote-deploy.pem）
#   OP_HOST   登录地址   （默认 root@121.196.215.246）
# 例：
#   OP_KEY=~/.ssh/id_ed25519 OP_HOST=admin@203.0.113.10 bash deploy.sh
# ─────────────────────────────────────────────────────────
set -euo pipefail

: "${OP_KEY:=C:/devtools/remote-deploy.pem}"
: "${OP_HOST:=root@121.196.215.246}"

KEY="$OP_KEY"
HOST="$OP_HOST"
REMOTE_DIR="/opt/tag-battle"
SERVICE="tag-battle"
PORT="${PORT:-8087}"
FULL=0
[ "${1:-}" = "--full" ] && FULL=1

if [ ! -f "$KEY" ]; then
  echo "❌ 找不到私钥：$KEY" >&2
  echo "   用 OP_KEY=<私钥路径> OP_HOST=<user@host> bash deploy.sh 指定" >&2
  exit 1
fi

# 主机指纹：首次连接自动接受（accept-new），之后一旦指纹变化就硬失败。
# 原来的 StrictHostKeyChecking=no 是「永不校验」，中间人换掉服务器也照连。
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -i "$KEY")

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

echo "==> 2/5 上传到 $HOST"
ssh "${SSH_OPTS[@]}" "$HOST" "mkdir -p $REMOTE_DIR"
scp "${SSH_OPTS[@]}" "$TARBALL" "$HOST:/tmp/tb.tar.gz"

echo "==> 3/5 解压覆盖（保留 tags.db 与 logs）"
ssh "${SSH_OPTS[@]}" "$HOST" \
  "tar -xzf /tmp/tb.tar.gz -C $REMOTE_DIR && rm -f /tmp/tb.tar.gz && ls $REMOTE_DIR"

if [ "$FULL" = "1" ]; then
  echo "==> 3.5/5 重建虚拟环境并安装依赖"
  ssh "${SSH_OPTS[@]}" "$HOST" \
    "cd $REMOTE_DIR && python3 -m venv venv && ./venv/bin/pip install -q --upgrade pip && ./venv/bin/pip install -q -r requirements.txt && ./venv/bin/python -c 'import flask;print(\"flask\", flask.__version__)'"
fi

echo "==> 4/5 重启服务 $SERVICE"
ssh "${SSH_OPTS[@]}" "$HOST" \
  "systemctl daemon-reload && systemctl enable $SERVICE >/dev/null 2>&1; systemctl restart $SERVICE && sleep 3 && systemctl is-active $SERVICE"

echo "==> 5/5 健康检查"
ssh "${SSH_OPTS[@]}" "$HOST" \
  "curl -s -o /dev/null -w '  /            %{http_code}\n' http://127.0.0.1:$PORT/; \
   curl -s -o /dev/null -w '  /api/health  %{http_code}\n' http://127.0.0.1:$PORT/api/health; \
   curl -s http://127.0.0.1:$PORT/api/health; echo"

rm -f "$TARBALL"
echo
echo "✅ 完成：$HOST:$PORT"
