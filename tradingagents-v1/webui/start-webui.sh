#!/usr/bin/env bash
set -euo pipefail

webui=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

# 请在当前环境自行设置必要变量，不要把密钥写进仓库或本脚本。
unset TA_ALLOW_MODEL
unset DEEPSEEK_API_KEY OPENAI_API_KEY TAURIC_API_KEY
unset TDX_SNAPSHOT_TOKEN SNAPSHOT_TOKEN

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || { echo "需要 Node.js 22 或更高版本" >&2; exit 1; }
exec node "$webui/server.mjs" "$@"
