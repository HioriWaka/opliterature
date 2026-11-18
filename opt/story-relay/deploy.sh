#!/usr/bin/env bash
# 故事接龙 · 一键部署到阿里云 https://www.opliterature.com/storyrelay/
# 用法：bash deploy.sh            # 同步代码并重启（保留 story_relay.db 与上传封面）
#       bash deploy.sh --full     # 连 venv 一起重建（首次 / 改了 requirements.txt）
#
# 连接参数从环境变量读，不再写死在脚本里：
#   OP_KEY   私钥路径（默认 C:/devtools/remote-deploy.pem）
#   OP_HOST  登录地址（默认 root@121.196.215.246）
set -euo pipefail

: "${OP_KEY:=C:/devtools/remote-deploy.pem}"
: "${OP_HOST:=root@121.196.215.246}"

KEY="$OP_KEY"
HOST="$OP_HOST"
APP="/opt/story-relay"
cd "$(dirname "$0")"

if [ ! -f "$KEY" ]; then
  echo "❌ 找不到私钥：$KEY" >&2
  echo "   用 OP_KEY=<私钥路径> OP_HOST=<user@host> bash deploy.sh 指定" >&2
  exit 1
fi

# accept-new：首次连接记住指纹，之后指纹变化直接失败（原 StrictHostKeyChecking=no 永不校验）
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -i "$KEY")
FULL="${1:-}"

echo "[1/5] 打包（排除运行态产物）"
tar czf /tmp/sr.tgz --exclude='.venv' --exclude='__pycache__' --exclude='story_relay.db' \
    --exclude='story_relay.db-wal' --exclude='story_relay.db-shm' \
    --exclude='_l1test.py' --exclude='_*test*' --exclude='*.pyc' --exclude='*.bak*' \
    --exclude='.sr_secret' \
    --exclude='static/uploads/covers' app.py requirements.txt templates static

echo "[2/5] 上传"
scp "${SSH_OPTS[@]}" /tmp/sr.tgz "$HOST:/root/sr.tgz"
rm -f /tmp/sr.tgz

echo "[3/5] 解压${FULL:+（$FULL）}"
ssh "${SSH_OPTS[@]}" "$HOST" "
  set -e
  [ -d $APP/static/uploads/covers ] || mkdir -p $APP/static/uploads/covers
  if [ '$FULL' = '--full' ]; then rm -rf $APP/venv; fi
  tar xzf /root/sr.tgz -C $APP
  rm -f /root/sr.tgz
  cd $APP
  [ -d venv ] || python3 -m venv venv
  ./venv/bin/pip install -q -r requirements.txt
  systemctl restart story-relay
  sleep 2
  systemctl is-active story-relay"

echo "[4/5] 健康检查"
ssh "${SSH_OPTS[@]}" "$HOST" "
  curl -s -o /dev/null -w 'local /storyrelay/ -> %{http_code}\n' http://127.0.0.1:8088/storyrelay/
  curl -s http://127.0.0.1:8088/storyrelay/healthz; echo"

echo "[5/5] 完成 —— https://www.opliterature.com/storyrelay/"
