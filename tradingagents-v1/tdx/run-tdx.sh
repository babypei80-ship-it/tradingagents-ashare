#!/usr/bin/env bash
set -u

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)" || exit 1
python="${TA_TDX_PYTHON:-${TA_AKSHARE_PYTHON:-}}"
if [[ -z "$python" ]]; then
    if [[ -x "$script_dir/../../.venv/bin/python" ]]; then
        python="$script_dir/../../.venv/bin/python"
    elif [[ -n "${HOME:-}" && -x "$HOME/invest/.venv/bin/python" ]]; then
        python="$HOME/invest/.venv/bin/python"
    else
        python=python3
    fi
fi
if ! command -v -- "$python" >/dev/null 2>&1; then
    printf '%s\n' '{"error":"无法启动通达信桥，请检查 TA_TDX_PYTHON。"}'
    exit 1
fi
exec "$python" -B "$script_dir/tdx_bridge.py" "$@"
