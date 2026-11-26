#!/usr/bin/env bash
# 生成并装载「每天同步官方定价」的 LaunchAgent（macOS）。
# 幂等：重复执行会先卸载旧的再装新的。
#
# 用法：./install-launchd.sh [--uninstall]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
LABEL="com.dsh-tokcor-pricing-sync"
TARGET="$HOME/Library/LaunchAgents/$LABEL.plist"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$TARGET" 2>/dev/null || true
  rm -f "$TARGET"
  echo "已卸载 $LABEL"
  exit 0
fi

NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || { echo "找不到 node，请先安装 Node.js 20+"; exit 1; }

mkdir -p "$HOME/Library/LaunchAgents" "$DSH_HOME_DIR/logs"
sed -e "s|__NODE__|$NODE_BIN|g" \
    -e "s|__SCRIPT__|$HERE/pricing-sync.mjs|g" \
    -e "s|__REPO__|$HERE|g" \
    -e "s|__DSH_HOME__|$DSH_HOME_DIR|g" \
    "$HERE/launchd/$LABEL.plist.template" > "$TARGET"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$TARGET"
echo "已装载 $TARGET（每天 09:05 / 21:05 同步官方定价）"
echo "立即跑一次：launchctl kickstart -k gui/$(id -u)/$LABEL"
