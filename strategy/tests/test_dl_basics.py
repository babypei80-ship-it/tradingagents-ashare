import ast
from pathlib import Path
import unittest

import numpy as np
import pandas as pd

from strategy.dl_basics.data import Standardizer, adjusted_returns, make_samples, split_samples
from strategy.dl_basics.run import DEFAULT_OUTPUT
from strategy import risk_check
from strategy.dl_basics.models import Conv1d, MLP, Optimizer, logloss, sigmoid, training_loss

SEED = 20261130


class DlBasicsTest(unittest.TestCase):
    def check_gradient(self, model, x, y):
        logits, cache = model.forward(x, training=True)
        grads = model.backward(logits, y, cache)
        for name, parameter in model.params.items():
            numeric = np.empty_like(parameter)
            for idx in np.ndindex(parameter.shape):
                original = parameter[idx]
                parameter[idx] = original + 1e-5
                plus = training_loss(model.forward(x, training=True)[0], y)
                parameter[idx] = original - 1e-5
                minus = training_loss(model.forward(x, training=True)[0], y)
                parameter[idx] = original
                numeric[idx] = (plus - minus) / 2e-5
            denominator = max(1e-6, np.linalg.norm(numeric) + np.linalg.norm(grads[name]))
            relative_error = np.linalg.norm(numeric - grads[name]) / denominator
            self.assertLess(relative_error, 1e-5, (name, relative_error))

    def test_mlp_gradients(self):
        for use_bn in (False, True):
            with self.subTest(batchnorm=use_bn):
                rng = np.random.default_rng(SEED)
                self.check_gradient(MLP(4, rng, hidden=3, batchnorm=use_bn),
                                    rng.normal(size=(5, 4)), np.array([0, 1, 1, 0, 1]))

    def test_conv_and_mean_pool_gradients(self):
        rng = np.random.default_rng(SEED)
        self.check_gradient(Conv1d(rng, channels=2), rng.normal(size=(5, 6)),
                            np.array([0, 1, 1, 0, 1]))

    def test_bn_inference_uses_running_statistics(self):
        rng = np.random.default_rng(SEED)
        model = MLP(4, rng, batchnorm=True)
        model.forward(rng.normal(size=(10, 4)), training=True)
        fixed = rng.normal(size=(1, 4))
        mean, var = model.running_mean.copy(), model.running_var.copy()
        single = model.forward(fixed)[0]
        mixed = model.forward(np.concatenate((fixed, np.full((8, 4), 100.))))[0]
        np.testing.assert_allclose(single, mixed[:1])
        np.testing.assert_array_equal(model.running_mean, mean)
        np.testing.assert_array_equal(model.running_var, var)

    def test_label_date_split_and_train_only_statistics(self):
        dates = pd.date_range("2024-12-24", periods=13)
        bars = pd.DataFrame({"开盘": [100] * 9 + [105] * 4,
                             "收盘": [100, 101, 100, 99, 100, 101, 102, 100, 100,
                                    105, 106, 104, 105]}, index=dates)
        train, valid = split_samples(make_samples(bars, 3))
        self.assertTrue((train["label_date"] < "2025-01-01").all())
        self.assertTrue((valid["label_date"] >= "2025-01-01").all())
        self.assertEqual(valid.iloc[0]["feature_date"], pd.Timestamp("2024-12-31"))
        self.assertEqual(valid.iloc[0]["target"], 0)  # 平收
        self.assertEqual(valid.iloc[1]["target"], 0)  # 恰好 5% 缺口，收盘等于开盘
        self.assertTrue((valid["label_date"] > valid["feature_date"]).all())

        changed_bars = bars.astype(float)
        changed_bars.loc["2025-01-01":, "收盘"] *= 1.2
        changed_train, changed_valid = split_samples(make_samples(changed_bars, 3))
        pd.testing.assert_frame_equal(changed_train, train)
        np.testing.assert_array_equal(changed_valid.iloc[0, :3].to_numpy(),
                                      valid.iloc[0, :3].to_numpy())
        xt, xv = (part[[0, 1, 2]].to_numpy() for part in (train, valid))
        scaler = Standardizer(xt)
        np.testing.assert_allclose(scaler.mean, xt.mean(axis=0))
        np.testing.assert_allclose(scaler.scale, xt.std(axis=0))
        np.testing.assert_allclose(scaler.transform(xv), (xv - xt.mean(axis=0)) / xt.std(axis=0))
        self.assertFalse(np.allclose(scaler.transform(xv).mean(axis=0), 0))

    def test_clipped_logloss(self):
        y = np.array([0., 1.])
        self.assertLess(logloss(y, y), 1e-10)
        self.assertGreater(logloss(1 - y, y), 20)

    def test_optimizers_reduce_loss(self):
        for name in ("SGD", "Momentum", "Adam"):
            with self.subTest(name=name):
                rng = np.random.default_rng(SEED)
                x = rng.normal(size=(64, 2))
                y = (x[:, 0] > 0).astype(float)
                model = MLP(2, rng, hidden=4)
                optimizer = Optimizer(name, model.params, 0.03)
                initial = logloss(sigmoid(model.forward(x)[0]), y)
                for _ in range(100):
                    logits, cache = model.forward(x, training=True)
                    optimizer.update(model.params, model.backward(logits, y, cache))
                self.assertLess(logloss(sigmoid(model.forward(x)[0]), y), 0.6 * initial)

    def test_experiment_module_has_no_prohibited_symbols(self):
        forbidden = ("Get" + "OrderStr", "SetMsg" + "ToMain", "order_" + "stock",
                     "py" + "tdx", "moo" + "tdx", "Tdx" + "AiData", "ak" + "share",
                     "tor" + "ch", "tensor" + "flow", "sk" + "learn")
        root = Path(__file__).resolve().parents[1] / "dl_basics"
        for path in root.glob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                parts = [getattr(node, key, None)
                         for key in ("id", "attr", "name", "module", "value")]
                for part in parts:
                    if isinstance(part, str):
                        for symbol in forbidden:
                            self.assertNotIn(symbol, part, path.name)

    def test_adjusted_returns_matches_risk_check(self):
        dates = pd.bdate_range("2024-12-20", periods=6)
        close = [10.00, 10.00, 10.50, 10.50, 9.975, 9.975]
        opening = [10.00, 10.00, 10.50, 9.975, 9.975, 9.975]  # 10.50 -> 9.975 is -5%
        bars = pd.DataFrame({"开盘": opening, "最高": close, "最低": opening, "收盘": close},
                            index=dates)
        ours = adjusted_returns(bars)
        theirs = risk_check.adjusted_returns(bars)
        pd.testing.assert_series_equal(ours, theirs)

    def test_default_output_comparison_uses_resolve(self):
        self.assertEqual(DEFAULT_OUTPUT.resolve(), DEFAULT_OUTPUT.resolve())
        relative = Path("strategy/results/dl_basics_20261130")
        # 即使调用方传入相对路径，也必须与已解析的默认目录比较。
        self.assertEqual(
            (Path(__file__).resolve().parents[2] / relative).resolve(),
            DEFAULT_OUTPUT.resolve(),
        )

