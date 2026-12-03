import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { webui } from './config.mjs';

const defaults = [
  ['deepseek/deepseek-flash', { inputUsdPerMillion: 0.30, outputUsdPerMillion: 1.20 }],
  ['deepseek/deepseek-v4-pro', { inputUsdPerMillion: 1.32, outputUsdPerMillion: 3.96 }],
];
const basis = '按官方高峰价粗估，实际以 DeepSeek 账单为准；缓存命中和非高峰会更低';

export function createEstimator({ data, inputTokensPerRun = 300000, outputTokensPerRun = 20000 }, log) {
  const prices = new Map(defaults);
  for (const path of new Set([join(webui, 'data', 'pricing.json'), join(data, 'pricing.json')])) {
    try {
      const entries = JSON.parse(readFileSync(path, 'utf8'));
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('报价须为模型报价对象');
      for (const [model, rate] of Object.entries(entries)) {
        const { inputUsdPerMillion, outputUsdPerMillion } = rate ?? {};
        if (![inputUsdPerMillion, outputUsdPerMillion].every((value) => Number.isFinite(value) && value >= 0)) {
          log(`忽略无效的模型报价：${model}`);
          continue;
        }
        prices.set(model, { inputUsdPerMillion, outputUsdPerMillion });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') log(`无法读取模型报价：${error.message}`);
    }
  }

  return (model, count) => {
    const rate = prices.get(model);
    if (!rate) return null;
    const amount = (inputTokensPerRun * rate.inputUsdPerMillion + outputTokensPerRun * rate.outputUsdPerMillion) / 1e6;
    if (!Number.isFinite(amount * count)) return null;
    return {
      perRunUsd: Number(amount.toFixed(10)), totalUsd: Number((amount * count).toFixed(10)),
      inputTokensPerRun, outputTokensPerRun, basis,
    };
  };
}
