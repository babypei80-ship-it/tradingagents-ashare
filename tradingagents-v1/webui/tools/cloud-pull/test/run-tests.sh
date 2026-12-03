#!/usr/bin/env bash
set -euo pipefail
test_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -z "${TA_TEST_PYTHON:-}" ]]; then
    search_dir="$test_dir"
    while [[ "$search_dir" != / ]]; do
        if [[ -x "$search_dir/.venv/bin/python" ]]; then
            TA_TEST_PYTHON="$search_dir/.venv/bin/python"
            break
        fi
        search_dir="$(dirname "$search_dir")"
    done
    TA_TEST_PYTHON="${TA_TEST_PYTHON:-python3}"
fi
if ! command -v "$TA_TEST_PYTHON" >/dev/null; then
    printf '找不到测试用 Python：%s。请设置 TA_TEST_PYTHON。\n' "$TA_TEST_PYTHON" >&2
    exit 1
fi
if [[ -z "${TA_TEST_PWSH:-}" ]]; then
    TA_TEST_PWSH="$(command -v pwsh || true)"
fi
if [[ -z "${TA_TEST_PWSH:-}" ]] || ! command -v "$TA_TEST_PWSH" >/dev/null; then
    printf '%s\n' '找不到测试用 pwsh。请设置 TA_TEST_PWSH，或将 pwsh 加入 PATH。' >&2
    exit 1
fi
export TA_TEST_PWSH
export TZ=UTC
printf '%s\n' '未验证（需 Windows）：WSH 隐藏启动与退出码、计划任务与启动项看门狗、SetConsoleCtrlHandler、Windows OpenSSH 和 Job Object 清理。'
"$TA_TEST_PWSH" -NoProfile -File "$test_dir/check.ps1"
if "$TA_TEST_PYTHON" -B "$test_dir/mock-test.py"; then
    exit 0
else
    result=$?
    if [[ "$result" -eq 77 ]]; then
        printf '%s\n' '离线检查通过，已跳过 TCP 测试。'
    else
        exit "$result"
    fi
fi
