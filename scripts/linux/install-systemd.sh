#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="$UNIT_DIR/lark-agent-bridge.service"

if [ ! -f "$ROOT/bridge/config.json" ]; then
  echo "缺少 $ROOT/bridge/config.json"
  echo "请先: cp $ROOT/bridge/config.example.json $ROOT/bridge/config.json 并填写"
  exit 1
fi

mkdir -p "$UNIT_DIR"
sed "s|__INSTALL_DIR__|$ROOT|g" "$ROOT/scripts/linux/lark-agent-bridge.service" > "$UNIT"

systemctl --user daemon-reload
systemctl --user enable --now lark-agent-bridge.service

echo "已安装并启动: lark-agent-bridge"
echo "查看状态: systemctl --user status lark-agent-bridge"
echo "查看日志: journalctl --user -u lark-agent-bridge -f"
echo "停止:     systemctl --user stop lark-agent-bridge"
echo "卸载:     systemctl --user disable --now lark-agent-bridge"
echo
echo "如需注销后仍保持运行: loginctl enable-linger $USER"
