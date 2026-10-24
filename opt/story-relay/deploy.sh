#!/usr/bin/env bash
# 故事接龙 · 一键部署到阿里云 https://www.opliterature.com/storyrelay/
# 用法：bash deploy.sh            # 同步代码并重启（保留 story_relay.db 与上传封面）
#       bash deploy.sh --full     # 连 venv 一起重建（首次 / 改了 requirements.txt）
set -e
KEY="C:/Users/haoquan/Desktop/OPlitertureClub/XP/remote-deploy.pem"
HOST="root@121.196.215.246"
APP="/opt/story-relay"
cd "$(dirname "$0")"

echo "[1/5] 打包（排除运行态产物）"
tar czf /tmp/sr.tgz --exclude='.venv' --exclude='__pycache__' --exclude='story_relay.db' \
    --exclude='_l1test.py' --exclude='*.pyc' --exclude='*.bak*' \
    --exclude='static/uploads/covers' app.py requirements.txt templates static

echo "[2/5] 上传"
scp -o StrictHostKeyChecking=no -i "$KEY" /tmp/sr.tgz "$HOST:/root/sr.tgz"
rm -f /tmp/sr.tgz

echo "[3/5] 解压${1:+（$1）}"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "
  [ -d $APP/static/uploads/covers ] || mkdir -p $APP/static/uploads/covers
  [ "\$1" = '--full' ] && rm -rf $APP/venv
  tar xzf /root/sr.tgz -C $APP
  rm -f /root/sr.tgz
  cd $APP
  [ -d venv ] || python3 -m venv venv
  ./venv/bin/pip install -q -r requirements.txt
  systemctl restart story-relay && sleep 1
  systemctl is-active story-relay" _ "$1"

echo "[4/5] 健康检查"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "
  curl -s -o /dev/null -w 'local /storyrelay/ -> %{http_code}\n' http://127.0.0.1:8088/storyrelay/
  curl -s http://127.0.0.1:8088/storyrelay/healthz"

echo "[5/5] 完成 —— https://www.opliterature.com/storyrelay/"
