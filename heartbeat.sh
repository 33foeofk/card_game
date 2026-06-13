#!/bin/bash
# 守护脚本：每90秒自动重启服务器 + 15秒keepalive
# 保持沙箱活跃 + 服务器永不掉线

URL="http://127.0.0.1:8000/"
LOG="/tmp/heartbeat.log"
SERVER_DIR="/workspace/game-server"
PORT=8000
INTERVAL=90  # 90秒重启一次
KEEPALIVE=15  # 每15秒keepalive

echo "[$(date '+%m-%d %H:%M:%S')] 🔄 守护进程启动（每${INTERVAL}秒重启，${KEEPALIVE}秒心跳）" >> "$LOG"

while true; do
    for ((i=0; i<$((INTERVAL / KEEPALIVE)); i++)); do
        # keepalive: 轻量请求保持沙箱活跃
        STATUS=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 "$URL" 2>/dev/null)
        if [ "$STATUS" != "200" ]; then
            echo "[$(date '+%m-%d %H:%M:%S')] ⚠️ 服务器无响应 (HTTP $STATUS)，重启中..." >> "$LOG"
            pkill -9 -f "node server.js" 2>/dev/null
            sleep 2
            cd "$SERVER_DIR" && PORT=$PORT nohup node server.js > server.log 2>&1 &
            sleep 3
            echo "[$(date '+%m-%d %H:%M:%S')] ✅ 紧急重启完成" >> "$LOG"
        fi
        sleep $KEEPALIVE
    done
    # 定时强制重启
    echo "[$(date '+%m-%d %H:%M:%S')] ⏰ 定时重启中..." >> "$LOG"
    pkill -9 -f "node server.js" 2>/dev/null
    sleep 2
    cd "$SERVER_DIR" && PORT=$PORT nohup node server.js > server.log 2>&1 &
    sleep 3
    NEW_STATUS=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$URL" 2>/dev/null)
    echo "[$(date '+%m-%d %H:%M:%S')] ✅ 重启完成 (HTTP $NEW_STATUS)" >> "$LOG"
done
