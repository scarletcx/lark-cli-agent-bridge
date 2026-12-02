#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
AGENT_DIR="$HOME/Library/LaunchAgents"
PLIST="$AGENT_DIR/com.hechao.lark-agent-bridge.plist"

if [ ! -f "$ROOT/bridge/config.json" ]; then
  echo "缺少 $ROOT/bridge/config.json"
  echo "请先: cp $ROOT/bridge/config.example.json $ROOT/bridge/config.json 并填写"
  exit 1
fi

mkdir -p "$AGENT_DIR"
sed "s|__INSTALL_DIR__|$ROOT|g" "$ROOT/scripts/macos/com.hechao.lark-agent-bridge.plist" > "$PLIST"

launchctl unload "$PLIST" >/dev/null 2>&1 || true
launchctl load "$PLIST"

echo "已安装并启动: com.hechao.lark-agent-bridge"
echo "查看: launchctl list | grep lark-agent-bridge"
echo "停止: launchctl unload $PLIST"
