import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readQuotesSettings } from './quotes.mjs';

export const version = '1.0.1';
export const webui = fileURLToPath(new URL('..', import.meta.url));
export const defaultModel = 'deepseek/deepseek-flash';
export const costNotice = '发起分析会调用大模型并按模型计费，费用由 DeepSeek 账户承担。请确认后再发起分析。';

function integer(value, name, min, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} 必须是 ${min} 至 ${max} 之间的整数。`);
  }
  return number;
}

export function resolveAlertConfig(investRoot, override) {
  return override ? resolve(override) : resolve(investRoot, 'tradingagents-v1', 'webui', 'config', 'alerts.json');
}

export function readConfig(args = [], env = process.env, platform = process.platform) {
  const { values } = parseArgs({ args, options: { port: { type: 'string' } } });
  const root = resolve(env.TA_WEBUI_ROOT || resolve(webui, '..'));
  const investRoot = resolve(env.TA_INVEST_ROOT || resolve(root, '..'));
  const windowsMirror = resolve(investRoot, '..', 'tdx-data', 'vipdoc');
  const vipdoc = env.TA_TDX_VIPDOC ? resolve(env.TA_TDX_VIPDOC) :
    platform === 'win32' && statSync(windowsMirror, { throwIfNoEntry: false })?.isDirectory()
      ? windowsMirror : resolve(investRoot, 'tdx-data', 'current', 'vipdoc');
  const hqCache = env.TA_TDX_HQ_CACHE ? resolve(env.TA_TDX_HQ_CACHE) : resolve(investRoot, 'tdx-hq-cache');
  const venvPython = resolve(investRoot, '.venv', 'Scripts', 'python.exe');
  const tdxPython = env.TA_TDX_PYTHON?.trim() ? env.TA_TDX_PYTHON :
    env.TA_AKSHARE_PYTHON?.trim() ? env.TA_AKSHARE_PYTHON :
    platform === 'win32' ? (statSync(venvPython, { throwIfNoEntry: false })?.isFile() ? venvPython : 'python') : 'python3';
  return {
    port: integer(values.port ?? env.TA_WEBUI_PORT ?? '8787', '端口', 1, 65535),
    root, investRoot,
    vipdoc,
    hqCache,
    tdxCw: env.TA_TDX_CW ? resolve(env.TA_TDX_CW) :
      platform === 'win32' ? resolve(investRoot, '..', 'tdx-data', 'cw') : resolve(vipdoc, 'cw'),
    alertConfig: resolveAlertConfig(investRoot, env.TA_ALERT_CONFIG),
    quotes: {
      ...readQuotesSettings(webui, env),
      cloudSnapshot: resolve(env.TA_QUOTES_CLOUD_SNAPSHOT || resolve(investRoot, 'tdx-data', 'snapshot-latest.json')),
    },
    data: resolve(env.TA_WEBUI_DATA || resolve(webui, 'data')),
    screenerDir: resolve(env.TA_WEBUI_SCREENER_DIR || resolve(webui, '..', 'screener', 'output')),
    tdxBridge: env.TA_TDX_BRIDGE ? resolve(env.TA_TDX_BRIDGE) : undefined,
    tdxPython,
    cli: env.TA_WEBUI_CLI,
    klineFixture: env.TA_WEBUI_KLINE_FIXTURE ? resolve(env.TA_WEBUI_KLINE_FIXTURE) : undefined,
    timeout: integer(env.TA_WEBUI_JOB_TIMEOUT_MS ?? '1800000', '任务超时', 1, 2147483647),
    historyMax: integer(env.TA_WEBUI_HISTORY_MAX ?? '200', '历史条数', 1, Number.MAX_SAFE_INTEGER),
    inputTokensPerRun: integer(env.TA_WEBUI_EST_INPUT_TOKENS ?? '300000', '估算输入 token 数', 0, Number.MAX_SAFE_INTEGER),
    outputTokensPerRun: integer(env.TA_WEBUI_EST_OUTPUT_TOKENS ?? '20000', '估算输出 token 数', 0, Number.MAX_SAFE_INTEGER),
    models: [...new Set([
      defaultModel, 'deepseek/deepseek-v4-pro',
      ...(env.TA_WEBUI_MODELS ?? '').split(',').map((model) => model.trim()).filter(Boolean),
    ])],
    token: randomBytes(32).toString('hex'),
  };
}
