# A 股投资研究工具预览（TradingAgents 补丁 + 本地 WebUI + 策略）

这是一份**本地预览目录**，用于查看准备开源的软件内容。它还不是公开 Git 仓库，也没有配置远程地址。

上游 [TradingAgents](https://github.com/TauricResearch/TradingAgents) 与本预览中的原创代码均按 [Apache License 2.0](LICENSE) 授权，版权与致谢见 [NOTICE](NOTICE)。

## 这里有什么

- `tradingagents-v1/patches/`：A 股交易场所映射、AKShare 数据、情绪辩论、诊断与风控补丁。
- `tradingagents-v1/webui/`：本地网页界面（行情、热图、选股、模拟观察等）。
- `tradingagents-v1/screener/`、`tradingagents-v1/tdx/`：选股与通达信只读桥。
- `tradingagents-v1/windows/`：Windows 安装、启动和隐藏窗口启动脚本。
- `tradingagents-v1/webui/tools/cloud-pull/`：经 SSH 本地转发读取服务器快照的 Windows 拉取器。示例配置全是占位符，需改成你自己的主机和代码。
- `strategy/`：模拟盘与回测相关源码和测试（不含结果和本地数据）。
- `ak_cn.py`：AKShare 封装。默认本机直连；可选使用你已经启动的本地代理，不会启动任何外部代理或转发脚本。

## 这里没有什么

密钥、本机持仓、研究报告、行情数据包、模拟盘账本、私有服务器地址和账号、上游 TradingAgents 与 qlib 的完整源码。完整排除清单见 `预览说明.md`。

## 快速开始（网页）

需要 Node.js 22 或更高版本。通达信日线需自行放到本地 `tdx-data/vipdoc` 一类目录，并在启动参数或配置中指向该路径。

```bash
cd tradingagents-v1/webui
node server.mjs
```

然后在浏览器打开 `http://127.0.0.1:8787/`。Windows 也可用 `windows/start-webui.ps1`，若要避免弹出控制台窗口，使用同目录的 `start-webui-hidden.vbs`。

## 策略测试

在已安装 `requirements.txt` 的虚拟环境中：

```bash
python -m unittest discover -s strategy/tests -v
```

本预览不包含本地日线缓存和回测结果，部分依赖数据文件的测试可能无法在空白目录下通过。
