"""小型 NumPy 二分类网络及手写梯度。"""
import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

EPS = 1e-12


def sigmoid(z):
    return np.exp(-np.logaddexp(0, -z))


def logloss(probability, y):
    p = np.clip(probability, EPS, 1 - EPS)
    return float(-np.mean(y * np.log(p) + (1 - y) * np.log1p(-p)))


def training_loss(logits, y):
    # 稳定计算未裁剪的 BCE，梯度为 sigmoid(logits) - y。
    return float(np.mean(np.logaddexp(0, np.where(y == 1, -logits, logits))))


class MLP:
    def __init__(self, width, rng, hidden=16, batchnorm=False):
        self.params = {
            "w": rng.normal(size=(width, hidden)) / np.sqrt(width),
            "b": np.zeros(hidden),
            "out": rng.normal(size=hidden) / np.sqrt(hidden),
            "bias": np.zeros(1),
        }
        self.batchnorm = batchnorm
        if batchnorm:
            self.params.update(gamma=np.ones(hidden), beta=np.zeros(hidden))
            self.running_mean = np.zeros(hidden)
            self.running_var = np.ones(hidden)

    def forward(self, x, training=False):
        p = self.params
        z = x @ p["w"] + p["b"]
        normalized = inverse_std = None
        if self.batchnorm:
            if training:
                mean, var = z.mean(axis=0), z.var(axis=0)
                self.running_mean = 0.9 * self.running_mean + 0.1 * mean
                self.running_var = 0.9 * self.running_var + 0.1 * var
            else:
                mean, var = self.running_mean, self.running_var
            inverse_std = 1 / np.sqrt(var + 1e-5)
            normalized = (z - mean) * inverse_std
            z = normalized * p["gamma"] + p["beta"]
        hidden = np.tanh(z)
        return hidden @ p["out"] + p["bias"], (x, hidden, normalized, inverse_std)

    def backward(self, logits, y, cache):
        """对训练模式的前向结果应用链式法则。"""
        x, hidden, normalized, inverse_std = cache
        delta = (sigmoid(logits) - y) / len(y)
        grads = {"out": hidden.T @ delta, "bias": np.array([delta.sum()])}
        dz = delta[:, None] * self.params["out"] * (1 - hidden**2)
        if self.batchnorm:
            grads["gamma"] = (dz * normalized).sum(axis=0)
            grads["beta"] = dz.sum(axis=0)
            dn = dz * self.params["gamma"]
            # 从归一化梯度中扣除批均值和批方差的贡献。
            dz = inverse_std * (dn - dn.mean(axis=0) - normalized * (dn * normalized).mean(axis=0))
        grads.update(w=x.T @ dz, b=dz.sum(axis=0))
        return grads


class Conv1d:
    def __init__(self, rng, kernel_size=3, channels=8):
        self.params = {
            "kernel": rng.normal(size=(kernel_size, channels)) / np.sqrt(kernel_size),
            "b": np.zeros(channels),
            "out": rng.normal(size=channels) / np.sqrt(channels),
            "bias": np.zeros(1),
        }

    def forward(self, x, training=False):
        p = self.params
        windows = sliding_window_view(x, len(p["kernel"]), axis=1)
        hidden = np.tanh(windows @ p["kernel"] + p["b"])
        pooled = hidden.mean(axis=1)
        return pooled @ p["out"] + p["bias"], (windows, hidden, pooled)

    def backward(self, logits, y, cache):
        windows, hidden, pooled = cache
        delta = (sigmoid(logits) - y) / len(y)
        # 均值池化将每个通道的梯度等分给所有窗口位置。
        dh = delta[:, None, None] * self.params["out"] / hidden.shape[1]
        dz = dh * (1 - hidden**2)
        return {
            "out": pooled.T @ delta,
            "bias": np.array([delta.sum()]),
            "kernel": np.einsum("ntk,ntc->kc", windows, dz),
            "b": dz.sum(axis=(0, 1)),
        }


class Optimizer:
    def __init__(self, name, params, lr):
        self.name, self.lr, self.step = name, lr, 0
        self.first = {key: np.zeros_like(value) for key, value in params.items()}
        self.second = {key: np.zeros_like(value) for key, value in params.items()}

    def update(self, params, grads):
        self.step += 1
        for key, g in grads.items():
            # SGD: θ ← θ - ηg。
            direction = g
            if self.name == "Momentum":
                # v ← 0.9v + g，θ ← θ - ηv。
                self.first[key] = 0.9 * self.first[key] + g
                direction = self.first[key]
            elif self.name == "Adam":
                # m ← β₁m + (1-β₁)g，v ← β₂v + (1-β₂)g²。
                # m̂ = m/(1-β₁ᵗ)，v̂ = v/(1-β₂ᵗ)，θ ← θ - ηm̂/(√v̂ + ε)。
                self.first[key] = 0.9 * self.first[key] + 0.1 * g
                self.second[key] = 0.999 * self.second[key] + 0.001 * g**2
                m = self.first[key] / (1 - 0.9**self.step)
                v = self.second[key] / (1 - 0.999**self.step)
                direction = m / (np.sqrt(v) + 1e-8)
            params[key] -= self.lr * direction
