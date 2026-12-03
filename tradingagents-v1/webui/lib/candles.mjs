import { readFile } from 'node:fs/promises';
import { isIndex, marketFor, readLday } from './lday.mjs';
import { computeIndicators, defaultParams, indicatorNames } from './indicators.mjs';
import { readHoldings } from './research-files.mjs';
import { HttpError } from './security.mjs';

const indexFile = new URL('../config/indices.json', import.meta.url);
const exchangeKeys = { sh: 'XSHG', sz: 'XSHE', bj: 'XBSE' };
const etfNames = { '510300.SH': '沪深300ETF', '510500.SH': '中证500ETF', '159915.SZ': '创业板ETF' };

export async function listIndices() {
  const items = JSON.parse(await readFile(indexFile, 'utf8'));
  const valid = Array.isArray(items) && items.length <= 12 && items.every((item) => {
    const match = /^(\d{6})\.(SH|SZ|BJ)$/.exec(item?.symbol);
    return match && isIndex(match[2].toLowerCase(), match[1]) && typeof item.name === 'string' && item.name.trim();
  });
  if (!valid || new Set(items.map(({ symbol }) => symbol)).size !== items.length) {
    throw new HttpError(422, '指数配置无效，最多支持 12 个不同的指数。');
  }
  return items.map(({ symbol, name }) => ({ symbol, name }));
}

function security(input) {
  const match = /^(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(input?.trim().toUpperCase());
  if (!match) throw new HttpError(400, 'symbol 须为六位代码，可带 .SH、.SZ 或 .BJ 后缀。');
  const [, code, suffix] = match;
  const inferred = marketFor(code);
  const market = suffix?.toLowerCase() ?? inferred;
  if (!market || code === '000000' || (!suffix && isIndex(market, code))) {
    throw new HttpError(400, '代码无效或缺少指数的交易所后缀。');
  }
  const index = isIndex(market, code);
  const etf = /^(sh5[168]|sz15)/.test(market + code);
  return { code, market, symbol: `${code}.${market.toUpperCase()}`, kind: index ? 'index' : etf ? 'etf' : 'stock',
    legacyMatch: !index && market === inferred };
}

function boundedNumber(value, name, min, max, decimal = false) {
  const allowed = decimal ? /^\d+(?:\.\d+)?$/ : /^\d+$/;
  const number = Number(value);
  if (!allowed.test(value) || number < min || number > max) {
    throw new HttpError(400, `${name} 参数须在 ${min}–${max} 范围内。`);
  }
  return number;
}

function indicatorOptions(query) {
  const names = [...new Set((query.get('indicators') ?? indicatorNames.join(',')).split(','))];
  if (names.some((name) => !indicatorNames.includes(name))) throw new HttpError(400, 'indicators 含未知指标。');
  const stdMode = query.get('stdMode') ?? 'sample';
  if (!['sample', 'population'].includes(stdMode)) throw new HttpError(400, 'stdMode 须为 sample 或 population。');
  const params = {};
  for (const [name, defaults] of Object.entries(defaultParams)) {
    const raw = query.get(name);
    if (raw === null) {
      params[name] = defaults;
      continue;
    }
    const parts = raw.split(',');
    const variableLength = name === 'ma' || name === 'rsi';
    if (variableLength ? parts.length > (name === 'ma' ? 5 : 3) : parts.length !== defaults.length) {
      throw new HttpError(400, `${name} 参数个数无效。`);
    }
    params[name] = parts.map((part, i) => {
      if (name === 'boll' && i === 1) return boundedNumber(part, name, 0.1, 10, true);
      return boundedNumber(part, name, name === 'boll' ? 2 : 1, 250);
    });
    if ((name === 'macd' && params.macd[0] >= params.macd[1]) ||
        (variableLength && new Set(params[name]).size !== parts.length)) {
      throw new HttpError(400, `${name} 参数组合无效。`);
    }
  }
  return { names, stdMode, params };
}

// Each cached file retains the last full-history calculation for its parameters.
const calculations = new WeakMap();

export function createCandles({ vipdoc, investRoot }, research) {
  return async function candles(query, watchlist) {
    const { code, market, symbol, kind, legacyMatch } = security(query.get('symbol'));
    if ((query.get('period') ?? 'day') !== 'day') throw new HttpError(400, 'period 仅支持 day。');
    const requested = query.get('adjust') ?? 'none';
    if (!['none', 'front'].includes(requested)) throw new HttpError(400, 'adjust 须为 none 或 front。');
    const days = boundedNumber(query.get('days') ?? '250', 'days', 1, 1500);
    const tail = boundedNumber(query.get('tail') ?? String(days), 'tail', 1, 1500);
    if (!['0', '1'].includes(query.get('live') ?? '1')) throw new HttpError(400, 'live 须为 0 或 1。');
    const options = indicatorOptions(query);
    const local = await readLday(vipdoc, code, market);
    const { bars: history, file, priceScale, truncatedBefore, droppedBars } = local;
    if (!history.length) throw new HttpError(422, '本地日线文件为空。');

    const computedFrom = history[0].date;
    const computedBars = history.length;
    const start = Math.max(0, computedBars - Math.min(days, tail));
    const bars = history.slice(start).map((bar, i) => {
      const prevClose = history[start + i - 1]?.close;
      return { ...bar, live: false, changePct: prevClose === undefined ? null : (bar.close - prevClose) / prevClose };
    });
    const key = JSON.stringify(options);
    let cached = calculations.get(local);
    if (cached?.key !== key) {
      cached = { key, values: computeIndicators(history, options) };
      calculations.set(local, cached);
    }
    const indicators = Object.fromEntries(Object.entries(cached.values).map(([name, lines]) => [
      name, { ...Object.fromEntries(Object.entries(lines).map(([line, values]) => [
        line, Array.isArray(values) ? bars.map(({ date }, i) => ({ time: date, value: values[start + i] })) : values,
      ])), computedFrom, computedBars },
    ]));

    const markerRequest = legacyMatch ? research.markers(code, bars[0].date) : [];
    const nameRequest = kind === 'index'
      ? listIndices().then((items) => items.find((item) => item.symbol === symbol)?.name)
      : legacyMatch
        ? readHoldings(investRoot).then((holdings) => holdings.find((row) => row['代码'] === code)?.['名称'])
        : undefined;
    const [localName, markers] = await Promise.all([nameRequest, markerRequest]);
    const name = localName ?? watchlist.find(({ key }) => key === `${exchangeKeys[market]}:${code}`)?.name ??
      etfNames[symbol] ?? symbol;
    return {
      symbol, name, kind, priceScale, precision: priceScale === 1000 ? 3 : 2,
      adjust: { requested, applied: 'none', ...(requested === 'front' &&
        { reason: kind === 'index' ? '指数不复权' : 'P1 未接入前复权' }) },
      bars, live: { included: false, reason: 'P1 未接入盘中拼接', source: null, dataTime: null, delayMs: null, stale: null },
      indicators, params: options.params, markers,
      source: { file, lastLocalDate: history.at(-1).date, computedFrom, computedBars, truncatedBefore, droppedBars },
      notice: kind === 'index' ? '指数成交量按本地日线原值显示，单位待核对。' : null,
    };
  };
}
