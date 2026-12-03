import datetime as dt
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse

TEST_TOKEN = secrets.token_urlsafe(32)
CODES = ["600519.SH", "000001.SZ", "510300.SH", "510500.SH", "159915.SZ"]
TOOLS = Path(__file__).resolve().parents[1]
PWSH = shutil.which(os.environ.get("TA_TEST_PWSH") or "pwsh")
if not PWSH:
    raise SystemExit("找不到测试用 pwsh。请设置 TA_TEST_PWSH，或将 pwsh 加入 PATH。")
FETCHED_AT = "2026-12-01T13:26:54.752+08:00"
DATA = {
    code: {
        "Now": "4.123" if code == "510300.SH" else "8.12",
        "LastClose": "8.07",
        "Volume": "142087",
        "Amount": "11482.45",
        "名称": '样本：包含 "data": { }, 逗号与反斜杠 \\',
        "单元素": ["单个"],
        **{field: ["1", "2", "3", "4", "5"] for field in ("Buyp", "Sellp", "Buyv", "Sellv")},
    }
    for code in CODES
}
RAW_DATA = json.dumps(DATA, ensure_ascii=False, indent=2).replace("单个", r"\u5355\u4e2a")


def body(age=458, data=RAW_DATA):
    return (f'{{"fetched_at":"{FETCHED_AT}","age_ms":{age},'
            f'"data":{data},"cache_hit":false}}').encode("utf-8")


class MockHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if (url.path != "/snapshot_batch" or url.query != "codes=" + ",".join(CODES)
                or self.headers.get("Authorization") != "Bearer " + TEST_TOKEN):
            self.send_error(400)
            return
        mode = self.server.mode
        if mode in ("401", "500"):
            # 恶意错误信息也不得进入拉取器的日志或状态。
            self.send_error(int(mode), TEST_TOKEN)
            return
        if mode == "timeout":
            time.sleep(7)
            return
        if mode == "stop-pending":
            self.server.pending_request.set()
            self.server.release_request.wait(timeout=8)
            return
        response = {
            "stale": body(age=5000),
            "empty": body(data="{}"),
            "partial": body()[:-10],
            "limit": body(age=3000),
        }.get(mode, body())
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        if mode == "slow-body":
            self.wfile.write(response[:10])
            self.wfile.flush()
            time.sleep(7)
            return
        self.wfile.write(response)


def extract_data(snapshot):
    remaining = snapshot.decode("utf-8").split('"data": ', 1)[1]
    _, end = json.JSONDecoder().raw_decode(remaining)
    return remaining[:end]


def run(server, directory):
    config = directory / "config.json"
    token = directory / "fake-token"
    token.write_text("  " + TEST_TOKEN + "\n", encoding="utf-8")
    output = directory / "output" / "snapshot-latest.json"
    config.write_text(json.dumps({"TokenPath": str(token), "OutputPath": "output/snapshot-latest.json"}),
                      encoding="utf-8")
    runtime = directory / "TradingAgents" / "cloud-snapshot"
    state_path = runtime / "state.json"
    env = dict(os.environ, LOCALAPPDATA=str(directory), TZ="UTC", HTTP_PROXY="http://127.0.0.1:1",
               NO_PROXY="")
    port = server.server_port
    assert port not in (18765, 4188, 4190, 8123, 8790, 8791, 1080)
    command = [PWSH, "-NoProfile", "-File", str(TOOLS / "cloud-pull.ps1"),
               "-Once", "-ConfigPath", str(config), "-BaseUrl", f"http://127.0.0.1:{port}"]

    def call(mode, expected=0):
        server.mode = mode
        proc = subprocess.run(command, env=env, capture_output=True, timeout=12, text=True)
        assert TEST_TOKEN not in proc.stdout + proc.stderr
        assert proc.returncode == expected, (
            mode, proc.returncode, proc.stderr, state_path.read_text() if state_path.exists() else None
        )
        return json.loads(state_path.read_text(encoding="utf-8"))

    before = dt.datetime.now(dt.timezone.utc)
    state = call("success")
    after = dt.datetime.now(dt.timezone.utc)
    original = output.read_bytes()
    assert not original.startswith(b"\xef\xbb\xbf")
    snapshot = json.loads(original)
    assert set(snapshot) == {"pulled_at", "fetched_at", "age_ms", "cache_hit", "source", "codes", "data"}
    assert re.fullmatch(r".*T\d\d:\d\d:\d\d\.\d{3}\+08:00", snapshot["pulled_at"])
    assert before <= dt.datetime.fromisoformat(snapshot["pulled_at"]) <= after
    assert snapshot["fetched_at"] == FETCHED_AT and snapshot["age_ms"] == 458 and snapshot["cache_hit"] is False
    assert snapshot["source"] == "通达信量化模拟 TQ get_market_snapshot_batch"
    assert snapshot["codes"] == CODES and snapshot["data"] == DATA
    assert extract_data(original) == RAW_DATA
    assert state["last_ok"] == snapshot["pulled_at"] and state["fails"] == 0 and state["tunnel_pid"] is None
    print("模拟 HTTP：成功快照的字段、毫秒/+08:00、UTF-8、原始 data 和数组验证通过", flush=True)

    failures = {
        "401": "HTTP 401",
        "500": "HTTP 500",
        "timeout": "请求超时",
        "slow-body": "请求超时",
        "stale": "数据过旧",
        "empty": "data 为空",
        "partial": "响应 JSON 无法解析",
        "missing-token": "token 文件不存在",
    }
    for count, (mode, reason) in enumerate(failures.items(), 1):
        if mode == "missing-token":
            token.unlink()
        start = time.monotonic()
        failure = call(mode, 1)
        if mode in ("timeout", "slow-body"):
            assert 4.8 <= time.monotonic() - start < 7, mode
        assert failure["fails"] == count and failure["last_ok"] == snapshot["pulled_at"]
        assert failure["last_error"] and reason in failure["last_error_reason"], (mode, failure)
        assert output.read_bytes() == original, mode
    token.write_text(TEST_TOKEN, encoding="utf-8")
    assert call("limit")["fails"] == 0
    assert json.loads(output.read_bytes())["age_ms"] == 3000
    assert output.read_bytes() != original
    assert not list(directory.rglob("*.tmp"))
    status = subprocess.run([PWSH, "-NoProfile", "-File", str(TOOLS / "cloud-pull.ps1"),
                             "-Status", "-ConfigPath", str(config)], env=env,
                            capture_output=True, timeout=10, check=True, text=True)
    assert "快照年龄" in status.stdout and "token 文件不存在" in status.stdout
    assert TEST_TOKEN not in status.stdout + status.stderr
    logs = list((runtime / "logs").glob("cloud-pull-*.log"))
    assert logs
    for path in [state_path, *logs]:
        text = path.read_text(encoding="utf-8")
        assert TEST_TOKEN not in text and RAW_DATA not in text
    print(f"模拟 HTTP：{len(failures)} 个失败场景通过，旧快照保留，状态和日志无测试 token", flush=True)
    print("恢复与替换：age_ms=3000 接受，连续失败计数归零，状态命令通过", flush=True)
    subprocess.run(["node", str(TOOLS / "test/check-webui.mjs"), str(output)], check=True)



    server.mode = "stop-pending"
    server.pending_request = threading.Event()
    server.release_request = threading.Event()
    with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as request:
        try:
            assert server.pending_request.wait(timeout=8), "未观察到进行中的 HTTP 请求"
            (runtime / "stop.request").touch()
            stdout, stderr = request.communicate(timeout=2)
            assert request.returncode == 0 and TEST_TOKEN not in stdout + stderr
            stopped = json.loads(state_path.read_bytes())
            assert stopped["clean_exit"] and stopped["last_exit_reason"] == "stop_requested"
        finally:
            server.release_request.set()
            if request.poll() is None:
                request.kill()
                request.communicate(timeout=5)
    print("模拟 HTTP：进行中的请求可在 2 秒内取消并有序退出", flush=True)


def run_offline(directory):
    config = directory / "config.json"
    config.write_text(json.dumps({"TokenPath": "missing-test-token", "OutputPath": "offline.json"}),
                      encoding="utf-8")
    (directory / "response.json").write_bytes(body())
    env = dict(os.environ, LOCALAPPDATA=str(directory), TZ="UTC")
    subprocess.run([PWSH, "-NoProfile", "-File", str(TOOLS / "test/check-snapshot.ps1"), str(directory)],
                   env=env, check=True)
    output = directory / "offline.json"
    original = output.read_bytes()
    assert not original.startswith(b"\xef\xbb\xbf")
    snapshot = json.loads(original)
    assert snapshot["data"] == DATA and snapshot["codes"] == CODES
    assert extract_data(original) == RAW_DATA
    subprocess.run(["node", str(TOOLS / "test/check-webui.mjs"), str(output)], check=True)
    # 缺 token 时在 HTTP 初始化前就应返回。这里无需监听任何端口。
    failed = subprocess.run([PWSH, "-NoProfile", "-File", str(TOOLS / "cloud-pull.ps1"), "-Once",
                             "-ConfigPath", str(config), "-BaseUrl", "http://127.0.0.1:1"],
                            env=env, capture_output=True, timeout=10, text=True)
    runtime = directory / "TradingAgents" / "cloud-snapshot"
    state = json.loads((runtime / "state.json").read_bytes())
    assert failed.returncode == 1 and state["fails"] == 1, (failed.stderr, state)
    assert state["last_error_reason"] == "token 文件不存在" and output.read_bytes() == original
    assert TEST_TOKEN not in failed.stdout + failed.stderr
    assert not list(directory.rglob("*.tmp"))
    status = subprocess.run([PWSH, "-NoProfile", "-File", str(TOOLS / "status.ps1"), "-ConfigPath", str(config)],
                            env=env, capture_output=True, timeout=10, check=True, text=True)
    assert "快照年龄" in status.stdout and "token 文件不存在" in status.stdout
    assert TEST_TOKEN not in status.stdout + status.stderr
    print("缺 token：请求前终止，状态命令可读，旧快照保留", flush=True)


def run_lifecycle(directory):
    directory.mkdir()
    runtime = directory / "TradingAgents" / "cloud-snapshot"
    runtime.mkdir(parents=True)
    config = directory / "配置 含空格.json"
    config.write_text(json.dumps({"TokenPath": "missing-test-token"}), encoding="utf-8")
    state_path = runtime / "state.json"
    old_heartbeat = "2026-12-01T14:20:00.000+08:00"
    state_path.write_text(json.dumps({
        "clean_exit": False, "heartbeat_at": old_heartbeat, "restart_count": 3, "puller_pid": 123456,
    }), encoding="utf-8")
    env = dict(os.environ, LOCALAPPDATA=str(directory), TZ="UTC")
    command = [PWSH, "-NoProfile", "-File", str(TOOLS / "cloud-pull.ps1"),
               "-ConfigPath", str(config), "-BaseUrl", "http://127.0.0.1:1"]

    def logs():
        return "".join(path.read_text(encoding="utf-8") for path in (runtime / "logs").glob("*.log"))

    with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as first:
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                state = json.loads(state_path.read_bytes())
                if state.get("puller_pid") == first.pid:
                    break
                assert first.poll() is None, first.communicate()
                time.sleep(0.05)
            else:
                raise AssertionError("等待主实例启动超时")
            assert state["clean_exit"] is False and state["restart_count"] == 4
            assert state["last_exit_reason"] == "abnormal（推测：控制台被关闭/进程被终止）"
            assert state["heartbeat_at"] != old_heartbeat
            log = logs()
            assert "上次异常退出" in log and "123456" in log and old_heartbeat in log
            assert f"启动（PID {first.pid}，启动方式 manual，版本 " in log
            lock = json.loads((runtime / "instance.lock").read_bytes())
            assert lock["pid"] == first.pid and lock["start_ticks"] == state["puller_start_ticks"]

            duplicate = subprocess.run(command + ["-Once"], env=env, capture_output=True, timeout=10, text=True)
            assert duplicate.returncode == 2, duplicate.stderr
            assert "已有实例在运行" in logs()
            assert json.loads(state_path.read_bytes())["puller_pid"] == first.pid

            status_command = [PWSH, "-NoProfile", "-File", str(TOOLS / "status.ps1"), "-ConfigPath", str(config)]
            status = subprocess.run(status_command, env=env, capture_output=True, timeout=10, check=True, text=True)
            assert re.search(rf"拉取进程 PID（运行中）\s*[:：]\s*{first.pid}\b", status.stdout), status.stdout
            for field in ("实例锁文件", "实例锁记录启动时间", "累计异常重启次数", "上次心跳", "上次退出原因",
                          "上次退出码", "上次退出时间", "LastRunTime", "LastTaskResult", "NumberOfMissedRuns"):
                assert field in status.stdout, field

            request_at = time.monotonic()
            (runtime / "stop.request").touch()
            stdout, stderr = first.communicate(timeout=2)
            assert time.monotonic() - request_at < 2
            assert first.returncode == 0, stderr
            stopped = json.loads(state_path.read_bytes())
            assert stopped["clean_exit"] is True and stopped["restart_count"] == 4
            assert stopped["last_exit_reason"] == "stop_requested" and stopped["last_exit_code"] == 0
            assert stopped["last_exit_at"] and stopped["puller_pid"] is None
            assert "原因 stop_requested，退出码 0，运行 " in logs()
            assert TEST_TOKEN not in "".join([logs(), stdout, stderr, duplicate.stdout, duplicate.stderr,
                                              status.stdout, status.stderr, state_path.read_text(encoding="utf-8")])
        finally:
            if first.poll() is None:
                first.kill()
                first.communicate(timeout=5)
    print("生命周期：单实例退出码 2、2 秒内正常停止、异常重启计数、状态字段及诊断无测试 token 通过", flush=True)


def run_webui_start(directory):
    directory.mkdir()
    source = TOOLS.parents[2] / "windows" / "start-webui.ps1"
    start = directory / "start-webui.ps1"
    shutil.copyfile(source, start)
    webui = directory / "webui"
    helper = webui / "tools" / "cloud-pull"
    helper.mkdir(parents=True)
    shutil.copyfile(TOOLS / "common.ps1", helper / "common.ps1")
    (webui / "server.mjs").write_text(
        "console.log(JSON.stringify(process.env.TA_QUOTES_CLOUD_SNAPSHOT || ''));\n", encoding="utf-8"
    )
    alerts = directory / "alerts.json"
    alerts.write_text("{}", encoding="utf-8")
    env = dict(os.environ, LOCALAPPDATA=str(directory), TZ="UTC")
    env.pop("TA_QUOTES_CLOUD_SNAPSHOT", None)
    command = [PWSH, "-NoProfile", "-File", str(start), "-NoBrowser",
               "-InvestRoot", str(directory), "-Vipdoc", str(directory), "-AlertConfig", str(alerts)]

    def check(expected):
        proc = subprocess.run(command, env=env, capture_output=True, timeout=10, check=True, text=True)
        assert ("云端快照：已启用" if expected else "云端快照：未启用") in proc.stdout
        assert json.loads(proc.stdout.splitlines()[-1]) == expected

    check("")
    runtime = directory / "TradingAgents" / "cloud-snapshot"
    runtime.mkdir(parents=True)
    check(str(runtime / "snapshot-latest.json"))
    custom = directory / "other" / "custom.json"
    custom.parent.mkdir()
    config = directory / "custom-config.json"
    config.write_text(json.dumps({"OutputPath": str(custom)}), encoding="utf-8")
    (runtime / "config-path.txt").write_text(str(config), encoding="utf-8")
    check(str(custom))
    env["TA_QUOTES_CLOUD_SNAPSHOT"] = str(directory / "override.json")
    check(env["TA_QUOTES_CLOUD_SNAPSHOT"])
    print("WebUI 启动：目录缺失、默认路径、安装配置路径、显式变量优先，共 4 个场景通过", flush=True)


with tempfile.TemporaryDirectory(prefix="cloud-pull-offline-") as tmp:
    run_offline(Path(tmp))
    run_webui_start(Path(tmp) / "installed")
    run_lifecycle(Path(tmp) / "lifecycle")

with tempfile.TemporaryDirectory(prefix="cloud-pull-test-") as tmp:
    try:
        mock = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
    except PermissionError:
        print("未验证：沙箱禁止创建 TCP 套接字，随机端口模拟 HTTP 测试未运行。", flush=True)
        raise SystemExit(77)
    with mock:
        server_thread = threading.Thread(target=mock.serve_forever, daemon=True)
        server_thread.start()
        try:
            run(mock, Path(tmp))
        finally:
            mock.shutdown()
            server_thread.join()
