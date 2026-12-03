"""八组固定配置的本地通达信方向预测实验。"""
import argparse
import os
from pathlib import Path

import numpy as np
import pandas as pd

from .data import Standardizer, load_samples, split_samples
from .models import Conv1d, MLP, Optimizer, logloss, sigmoid

SEED = 20261130
DEFAULT_OUTPUT = Path(__file__).resolve().parents[1] / "results" / "dl_basics_20261130"
DEFAULT_HOLDINGS = Path(os.environ.get("TA_HOLDINGS", "watchlist/holdings.csv"))
RATES = {"SGD": 0.05, "Momentum": 0.01, "Adam": 0.003}
CONFIGS = [
    (f"MLP-{optimizer}-{mode}", optimizer, mode, False, False)
    for optimizer in RATES for mode in ("raw", "std")
] + [
    ("MLP-Adam-std-BN", "Adam", "std", True, False),
    ("Conv1d-Adam-std", "Adam", "std", False, True),
]


def predictions(model, x):
    # 固定尺寸分块评估，推理始终使用训练期的 BatchNorm 统计。
    return np.concatenate([sigmoid(model.forward(x[i:i + 512])[0])
                           for i in range(0, len(x), 512)])


def metric(name, epoch, split, code, p, y):
    return {
        "config": name, "epoch": epoch, "split": split, "code": code,
        "n": len(y), "accuracy": float(np.mean((p >= 0.5) == y)),
        "logloss": logloss(p, y),
    }


def experiment(train, valid, window, epochs, batch_size, seed):
    x_train, x_valid = (part[list(range(window))].to_numpy() for part in (train, valid))
    y_train, y_valid = (part["target"].to_numpy() for part in (train, valid))
    standardizer = Standardizer(x_train)
    standardized = (standardizer.transform(x_train), standardizer.transform(x_valid))
    codes = valid["code"].to_numpy()
    masks = {code: codes == code for code in dict.fromkeys(codes)}
    rows = []
    for name, optimizer, mode, bn, conv in CONFIGS:
        # 每组重用同一随机种子，MLP 初始化及批次次序可直接比较。
        rng = np.random.default_rng(seed)
        model = Conv1d(rng) if conv else MLP(window, rng, batchnorm=bn)
        updater = Optimizer(optimizer, model.params, RATES[optimizer])
        batching_rng = np.random.default_rng(seed)
        xt, xv = standardized if mode == "std" else (x_train, x_valid)
        for epoch in range(1, epochs + 1):
            order = batching_rng.permutation(len(xt))
            for start in range(0, len(order), batch_size):
                batch = order[start:start + batch_size]
                logits, cache = model.forward(xt[batch], training=True)
                updater.update(model.params, model.backward(logits, y_train[batch], cache))
            pv = predictions(model, xv)
            rows.append(metric(name, epoch, "train", "ALL", predictions(model, xt), y_train))
            rows.append(metric(name, epoch, "valid", "ALL", pv, y_valid))
        rows.extend(metric(name, epochs, "valid", code, pv[mask], y_valid[mask])
                    for code, mask in masks.items())
        print(f"{name}: accuracy={rows[-len(masks)-1]['accuracy']:.4f}", flush=True)

    prevalence = float(y_train.mean())
    for name, value in (("majority", float(prevalence > 0.5)), ("train-prevalence", prevalence)):
        p = np.full(len(valid), value)
        rows.append(metric(name, 0, "valid", "ALL", p, y_valid))
        rows.extend(metric(name, 0, "valid", code, p[mask], y_valid[mask])
                    for code, mask in masks.items())
    return pd.DataFrame(rows)


def plot_curves(metrics, path):
    import matplotlib
    matplotlib.use("Agg")
    from matplotlib import pyplot as plt

    fig, axes = plt.subplots(2, 2, figsize=(13, 8), layout="constrained")
    curves = metrics[(metrics["epoch"] > 0) & (metrics["code"] == "ALL")]
    for (name, split), group in curves.groupby(["config", "split"], sort=False):
        column = 0 if split == "train" else 1
        for row, field in enumerate(("logloss", "accuracy")):
            ax = axes[row, column]
            ax.plot(group["epoch"], group[field], label=name)
            ax.set(title=f"{split.title()} {field}", xlabel="Epoch")
            ax.grid(alpha=0.25)
    axes[0, 0].legend(fontsize=8)
    fig.savefig(path, dpi=140)
    plt.close(fig)


def write_report(path, metrics, train, valid, coverage, args):
    final = metrics[(metrics["split"] == "valid") & metrics["epoch"].isin([0, args.epochs])]
    overall = final[final["code"] == "ALL"].set_index("config")
    best = overall.loc[[config[0] for config in CONFIGS], "accuracy"].idxmax()
    best_loss = overall.loc[[config[0] for config in CONFIGS], "logloss"].idxmin()
    advantage = overall.loc[best, "accuracy"] - overall.loc["majority", "accuracy"]
    loss_advantage = overall.loc["train-prevalence", "logloss"] - overall.loc[best_loss, "logloss"]
    lines = [
        "# 深度学习 10 个概念 · 通达信日线实验", "",
        "这是研究实验，结果仅用于学习和比较，不能作为交易信号或投资建议。", "",
        "## 数据与切分", "",
        "| 标的 | 本地日线起始 | 本地日线结束 | 日线条数 | 训练样本 | 验证样本 |",
        "|---|---|---|---:|---:|---:|",
    ]
    for code, start, end, count in coverage:
        lines.append(f"| {code} | {start} | {end} | {count} | "
                     f"{int((train['code'] == code).sum())} | {int((valid['code'] == code).sum())} |")
    lines += [
        "",
        f"训练标签日 {train['label_date'].min():%Y-%m-%d} 至 {train['label_date'].max():%Y-%m-%d}，"
        f"共 {len(train)} 条，正类占 {train['target'].mean():.2%}。"
        f"验证标签日 {valid['label_date'].min():%Y-%m-%d} 至 {valid['label_date'].max():%Y-%m-%d}，"
        f"共 {len(valid)} 条，正类占 {valid['target'].mean():.2%}。",
        "",
        f"每个样本使用截至当日收盘的最近 {args.window} 个日收益（从旧到新）。开盘相对前收的绝对缺口"
        "达到 5% 时用收盘/开盘 − 1，否则用收盘/前收 − 1，阈值按整数分比较。"
        "这是与 risk_check 一致的跳空近似口径，可能同时截去真实市场跳空，无法精确识别公司行动。"
        "标签取该标的下一条日线的同口径收益，收益大于零为正类，零收益归负类。",
        "",
        "训练标签日截至 2024-12-31。验证集按标签日落在 2025 年交易日划分，"        f"本批实际为 {valid['label_date'].min():%Y-%m-%d} 至 {valid['label_date'].max():%Y-%m-%d}。"
        "上表日线条数为本地文件全长（可含 2026 年），样本只用到 2025-12-31。"
        "跨年窗口会使用 2024 年末已经可得的行情，不是把验证年收益放入训练特征。"
        "八个标的合并训练并共享权重。合计指标按样本计算。",
        "",
        "## 模型与基准", "",
        f"固定种子 {args.seed}，每组 {args.epochs} 轮，批量上限 {args.batch_size}。"
        "MLP 使用 16 个 Tanh 隐藏单元和带偏置的 Sigmoid 输出。Conv1d 使用长度 3 的 8 个卷积核、"
        "Tanh 和全局均值池化，再接带偏置的 Sigmoid。SGD、Momentum、Adam 学习率依次为 0.05、0.01、0.003。",
        "输入标准化逐滞后位用训练集拟合。BN 在 Tanh 前按隐藏维度归一化，评估固定使用训练批次的指数移动均值和方差。",
        "训练用数值稳定的 logits 交叉熵，表中的 logloss 按裁剪后的概率计算。模型用 0.5 判正，"
        "多数类基准使用训练多数类别的 0/1 概率（平票取负类），因此一旦判错，logloss 会接近 −log(裁剪下限)，约十几，不能与模型软概率 logloss 直接比较；"
        "公平对照请看按训练正类比例给出恒定概率的比例基准。",
        "",
        "| 配置 | 验证准确率 | 验证 logloss |",
        "|---|---:|---:|",
    ]
    for name, row in overall.iterrows():
        lines.append(f"| {name} | {row.accuracy:.2%} | {row.logloss:.6f} |")
    per_code = final[final["code"] != "ALL"].pivot(index="config", columns="code", values="accuracy")
    codes = [code for code, *_ in coverage]
    per_code = per_code.reindex(index=overall.index, columns=codes)
    lines += ["", "## 分标的验证准确率", "",
              "| 配置 | " + " | ".join(codes) + " |",
              "|---|" + "---:|" * len(codes)]
    for name, row in per_code.iterrows():
        lines.append(f"| {name} | " + " | ".join(f"{value:.2%}" if pd.notna(value) else "—"
                                                for value in row) + " |")
    lines += [
        "", "## 结论", "",
        f"末轮验证准确率最高的是 {best}，相对多数类基准差 {advantage * 100:+.2f} 个百分点。"
        f"末轮验证 logloss 最低的是 {best_loss}，训练比例基准的 logloss 减去该值为 {loss_advantage:+.6f}。",
        "本实验没有证明显著优于基准。窗口重叠、标的同日相关，且八组配置在同一验证年比较，"
        "这些差值只作描述。标的由当前持仓与指定 ETF 决定，存在事后选样局限。",
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=SEED, help="官方实验固定 20261130，也可另指定以便稳健性复核")
    parser.add_argument("--window", type=int, default=20)
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--batch-size", type=int, default=128)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    if args.window < 3 or args.epochs < 1 or args.batch_size < 2 or args.seed < 0:
        parser.error("窗口至少 3，轮数至少 1，批量至少 2，种子须为非负整数")
    if args.output_dir.resolve() != DEFAULT_OUTPUT.resolve():
        parser.error(f"结果只能写入 {DEFAULT_OUTPUT.resolve()}")
    if args.output_dir.exists():
        parser.error(f"输出目录已存在：{args.output_dir}")

    samples, coverage = load_samples(DEFAULT_HOLDINGS, args.window)
    train, valid = split_samples(samples)
    if train.empty or valid.empty:
        parser.error("训练集或验证集为空，请检查日线覆盖日期与窗口")
    metrics = experiment(train, valid, args.window, args.epochs, args.batch_size, args.seed)
    args.output_dir.mkdir(exist_ok=False)
    metrics.to_csv(args.output_dir / "metrics.csv", index=False)
    plot_curves(metrics, args.output_dir / "training-curves.png")
    write_report(args.output_dir / "results.md", metrics, train, valid, coverage, args)


if __name__ == "__main__":
    main()
