"""风险体检与寻参的研究输出路径。"""
from pathlib import Path

from .config import ROOT

DIST_OUTPUT = ROOT / "results" / "dist_opt_20261130"


def new_destination(output_dir):
    destination = Path(output_dir).resolve()
    results = (ROOT / "results").resolve()
    if destination.is_relative_to(results) and not destination.is_relative_to(
            results / DIST_OUTPUT.name):
        raise ValueError("results 下的研究输出须位于 dist_opt_20261130")
    if destination.is_relative_to(ROOT.parent / "paper"):
        raise ValueError("研究输出目录不能指向模拟盘")
    if destination.exists():
        raise FileExistsError(f"研究输出目录已存在：{destination}")
    return destination
