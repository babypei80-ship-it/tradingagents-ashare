import json
import os
from pathlib import Path
import sys
import time

ledger = Path(__file__).with_name("processes.jsonl")
scenario = json.loads(Path(__file__).with_name("scenario.json").read_text())
command = sys.argv[1]
prior = [json.loads(line) for line in ledger.read_text().splitlines()] if ledger.exists() else []
starts = sum(row[0] == "tq-serve" for row in prior)


def log(*record):
    with ledger.open("a", encoding="utf-8") as output:
        print(json.dumps(record), file=output)


def reply(codes, **extra):
    tick = dict(ErrorId="0", RefreshNum=scenario.get("time", "100000"), Now="9.5", LastClose="10", Volume="1250", Amount="1174500", Name="平安银行")
    return dict(source="tdx-tq", data={code: tick for code in codes}, **extra)


def emit(payload, marked=False, encoding="utf-8"):
    prefix = "@@TA-JSON@@ " if marked else ""
    sys.stdout.buffer.write((prefix + json.dumps(payload, ensure_ascii=False) + "\n").encode(encoding))
    sys.stdout.buffer.flush()


log(command, os.getpid(), sys.argv[2:])
if command == "tq-serve":
    if scenario.get("legacy"):
        emit({"error": "argument command: invalid choice: 'tq-serve'"})
        sys.exit(2)
    if starts < scenario.get("crashes", 0):
        sys.exit(7)
    for line in sys.stdin:
        request = json.loads(line)
        if request["op"] == "exit":
            log("exit")
            if scenario.get("stallExit"):
                time.sleep(30)
            break
        assert request["op"] == "snapshot"
        log("snapshot", request["codes"])
        seen = ["snapshot", request["codes"]] in prior
        if request["codes"][0] == "000009.SZ" and not seen:
            time.sleep(30)
        if request["codes"][0] == "000008.SZ" and not seen:
            sys.exit(9)
        emit(reply(request["codes"], id=request["id"], elapsedMs=1), marked=True)
    log("eof")
elif command == "tq-snapshot":
    # An open, unwritten stdin pipe would block here.
    assert sys.stdin.read() == ""
    if scenario.get("buffer"):
        sys.stderr.buffer.write(b"x" * (4 * 1024 * 1024 + 1))
    if scenario.get("exit"):
        emit({"error": "private plugin failure"})
        sys.exit(7)
    if scenario.get("innerTimeout"):
        emit({"error": "通达信插件调用超时。请先打开并登录通达信客户端（量化模拟），再重试。"})
        sys.exit(1)
    time.sleep(scenario.get("delay", 0))
    assert sys.argv[-2] == "--timeout"
    if scenario.get("noise"):
        emit({"source": "tdx-tq", "data": {}})
        print('token="keep private" key:also-private', file=sys.stderr)
    encoding = scenario.get("encoding", "utf-8")
    emit(reply(sys.argv[2:-2]), marked=scenario.get("noise", False), encoding=encoding)
    if scenario.get("noise"):
        sys.stdout.buffer.write("TQ数据连接已关闭\n".encode(encoding))
