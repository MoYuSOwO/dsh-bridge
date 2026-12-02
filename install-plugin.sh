#!/usr/bin/env bash
# 兼容入口：转调跨平台 Node 安装器 install-plugin.mjs
# 用法：bash install-plugin.sh [--dry-run]
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SRC/install-plugin.mjs" "$@"
