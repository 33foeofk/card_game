#!/bin/bash
# ==========================================
#  游戏服务器 - 命令行重启工具
#  用法: bash restart.sh
# ==========================================

SERVER_DIR="/workspace/game-server"
PORT=8000
URL="http://127.0.0.1:$PORT/"

clear
echo "========================================"
echo "   🎮 卡牌对战 - 服务器重启工具"
echo "========================================"
echo ""

# 1. 检查当前状态
echo "🔍 检查服务器状态..."
STATUS=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 "$URL" 2>/dev/null)

if [ "$STATUS" = "200" ]; then
    echo "✅ 服务器当前运行正常 (HTTP $STATUS)"
else
    echo "⚠️  服务器无响应 (HTTP $STATUS)"
fi

# 2. 杀掉旧进程
echo ""
echo "🔫 停止旧进程..."
pkill -9 -f "node server.js" 2>/dev/null && echo "   已终止旧进程" || echo "   没有运行中的进程"
sleep 1

# 3. 重启
echo ""
echo "🚀 启动服务器..."
cd "$SERVER_DIR"
PORT=$PORT nohup node server.js > server.log 2>&1 &
sleep 3

# 4. 验证
NEW_STATUS=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$URL" 2>/dev/null)

echo ""
if [ "$NEW_STATUS" = "200" ]; then
    echo "✅ 重启成功！服务器运行在 http://127.0.0.1:$PORT/"
else
    echo "❌ 启动失败 (HTTP $NEW_STATUS)，请查看日志:"
    echo "   tail -20 $SERVER_DIR/server.log"
fi

echo ""
echo "========================================"
echo "  使用说明:"
echo "  重启: bash restart.sh"
echo "  日志: tail -f $SERVER_DIR/server.log"
echo "  心跳: bash heartbeat.sh &"
echo "========================================"
