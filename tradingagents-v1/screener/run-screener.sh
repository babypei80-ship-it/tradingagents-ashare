#!/usr/bin/env bash
set -u
set -o pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)" || exit 1
python="${TA_SCREENER_PYTHON:-${TA_AKSHARE_PYTHON:-}}"
if [[ -z "$python" ]]; then
    if [[ -n "${HOME:-}" && -x "$HOME/invest/.venv/bin/python" ]]; then
        python="$HOME/invest/.venv/bin/python"
    elif [[ -x "$script_dir/../../.venv/bin/python" ]]; then
        python="$script_dir/../../.venv/bin/python"
    else
        python=python3
    fi
fi
mkdir -p -- "$script_dir/output" || exit 1
# Forward all CLI options and preserve Python status through the logging pipeline.
PYTHONIOENCODING=utf-8 "$python" "$script_dir/screener.py" "$@" 2>&1 | tee -a "$script_dir/output/screener.log"
statuses=("${PIPESTATUS[@]}")
if (( statuses[0] != 0 )); then
    exit "${statuses[0]}"
fi
exit "${statuses[1]}"
