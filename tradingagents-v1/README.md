# TradingAgents（A 股补丁与本地工具）

本目录不包含上游完整源码。请先克隆 [Tauric Research / TradingAgents](https://github.com/TauricResearch/TradingAgents) 的 `v1.0.1` 标签（提交 `121265d`），再按顺序应用 `patches/` 中的补丁。

## 安装上游并打补丁

```bash
git clone https://github.com/TauricResearch/TradingAgents.git repo
cd repo
git checkout v1.0.1
git apply --check ../patches/0001-a-share-venue-mapping.patch
git apply ../patches/0001-a-share-venue-mapping.patch
git apply --check ../patches/0002-a-share-akshare-data.patch
git apply ../patches/0002-a-share-akshare-data.patch
git apply --check ../patches/0003-a-share-sentiment-debate.patch
git apply ../patches/0003-a-share-sentiment-debate.patch
git apply --check ../patches/0004-a-share-diagnosis-riskguard.patch
git apply ../patches/0004-a-share-diagnosis-riskguard.patch
npm ci --ignore-scripts
npm run build
```

复制补丁时请保持 LF 换行，否则 `git apply` 可能失败。

## 密钥

使用官方命令保存密钥，例如 `key tauric` 或 `key deepseek`。密钥只应写在本机 `config/credentials.json`（权限 600），不要提交到 Git，也不要写进脚本或文档。调用会消耗模型额度的命令前，请先确认费用。

Linux 可用 `./run.sh` 启动。该包装脚本会把配置目录指到本目录下的 `config/`，并清掉当前进程里的模型密钥环境变量，避免误用其他提供方。首次使用前请先创建 `config/` 并用官方命令写入密钥。会调用模型的用法需要显式设置 `TA_ALLOW_MODEL=1`。

Windows 安装见 `windows/README.md`。网页界面见 `webui/README.md`。
