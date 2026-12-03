#!/usr/bin/env bash
# TradingAgents 隔离启动包装
# - 配置目录固定为本目录下 config/，只用官方 `key <名称>` 命令存下的密钥
# - 清掉环境里的模型/提供方密钥，避免误用其他付费模型
# - 关闭会话同步和更新检查；不修改全局 npm、PATH、HOME
# - 会调用模型的用法默认拒绝，需显式设 TA_ALLOW_MODEL=1
set -euo pipefail
BASE="$(cd "$(dirname "$0")" && pwd)"
MAIN="$BASE/repo/dist/cli/main.js"
CRED="$BASE/config/credentials.json"

safe_file() {
  local f="$1" want="$2"
  [ -f "$f" ] && [ ! -L "$f" ] || { echo "$f 不存在或是符号链接" >&2; return 1; }
  [ "$(stat -c '%u' "$f")" = "$(id -u)" ] || { echo "$f 不属于当前用户" >&2; return 1; }
  local p; p=$(stat -c '%a' "$f")
  [ "$p" = "$want" ] || { echo "$f 权限是 $p，应为 $want" >&2; return 1; }
}

[ -f "$MAIN" ] && [ ! -L "$MAIN" ] && [ "$(stat -c '%u' "$MAIN")" = "$(id -u)" ] \
  || { echo "$MAIN 不存在、是符号链接或不属于当前用户；请先在 repo 里 npm ci --ignore-scripts && npm run build" >&2; exit 1; }
safe_file "$CRED" 600 || { echo "请用官方 key 命令重新保存密钥" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0])>=22?0:1)' \
  || { echo "需要 Node.js 22 或更高" >&2; exit 1; }

no_model() {
  local a; for a in "$@"; do case "$a" in ""|*" "*) return 1 ;; esac; done
  case "$*" in
    "--version"|"--help"|"-h"|"sync status"|"sync off"|"sessions") return 0 ;;
  esac
  [ "$#" -eq 2 ] && [ "$1" = "key" ] && return 0
  [ "$#" -ge 3 ] && [ "$#" -le 4 ] && [ "$1" = "sessions" ] && [ "$2" = "delete" ] \
    && [ "${3#-}" = "$3" ] && { [ "$#" -eq 3 ] || [ "$4" = "--yes" ]; } && return 0
  return 1
}
if ! no_model "$@" && [ "${TA_ALLOW_MODEL:-}" != "1" ]; then
  echo "该用法会调用大模型并可能产生费用，或不在放行清单内。确认后用 TA_ALLOW_MODEL=1 $0 ... 运行。" >&2
  exit 3
fi

export TRADINGAGENTS_HOME="$BASE/config"
export TRADINGAGENTS_NO_UPDATE_CHECK=1
export TRADINGAGENTS_SYNC=off
# 清除当前进程中常见的模型密钥变量，只用 credentials.json
unset TAURIC_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DEEPSEEK_API_KEY OPENROUTER_API_KEY
unset XAI_API_KEY GOOGLE_API_KEY

exec node "$MAIN" "$@"
