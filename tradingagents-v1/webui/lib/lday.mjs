import { open, readFile, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { safePath } from './safe-path.mjs';
import { HttpError } from './security.mjs';
import { marketFor } from '../public/js/market.mjs';

export { marketFor };

export function isDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function priceScale(market, code) {
  // Match the price scales in tdx/tdx_bridge.py.
  const thousandths = { sh: /^(5|11|12|13)/, sz: /^(10|11|12|15|16|18)/ };
  return thousandths[market]?.test(code) ? 1000 : 100;
}

export function isIndex(market, code) {
  return /^(sh000|sz399|bj899)\d{3}$/.test(market + code);
}

function recordDate(buffer, offset) {
  const day = String(buffer.readUInt32LE(offset));
  return `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
}

export async function readLastLdayDate(root, code, market) {
  const file = await safePath(root, join(market, 'lday', `${market}${code}.day`));
  if (!file) return null;
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size < 32 || size % 32) return null;
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, 4, size - 32);
    const date = bytesRead === 4 && recordDate(buffer, 0);
    return isDate(date) ? date : null;
  } finally {
    await handle.close();
  }
}

function parseRecords(buffer, scale, index) {
  if (buffer.length % 32) throw new Error('日线记录长度无效。');
  const bars = new Map();
  const records = buffer.length / 32;
  let droppedBars = 0;
  for (let i = index ? records - 1 : 0; i >= 0 && i < records; i += index ? -1 : 1) {
    const offset = i * 32;
    const date = recordDate(buffer, offset);
    const [open, high, low, close] = [4, 8, 12, 16].map((position) => buffer.readUInt32LE(offset + position) / scale);
    if (!isDate(date) || bars.has(date) || low <= 0 || low > Math.min(open, close) || high < Math.max(open, close)) {
      if (!index || bars.size < 250) throw new Error('日线日期或价格无效。');
      droppedBars = i + 1;
      break;
    }
    bars.set(date, { date, open, high, low, close,
      amount: buffer.readFloatLE(offset + 20), volume: buffer.readUInt32LE(offset + 24) });
  }
  const ordered = [...bars.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { bars: ordered, truncatedBefore: droppedBars ? ordered[0].date : null, droppedBars };
}

export function parseLday(buffer, scale = 100) {
  return parseRecords(buffer, scale, false).bars;
}

const cache = new Map();
const cacheLimit = 64;

export async function readLday(root, code, market = marketFor(code)) {
  if (!/^\d{6}$/.test(code ?? '') || !['sh', 'sz', 'bj'].includes(market)) {
    throw new HttpError(400, '证券代码无效或不支持本地日线。');
  }
  try {
    const name = join(market, 'lday', `${market}${code}.day`);
    const file = await safePath(root, name);
    const info = file && await stat(file);
    if (!info?.isFile()) throw new HttpError(404, '无本地日线。');
    const key = JSON.stringify([file, name]);
    const previous = cache.get(key);
    cache.delete(key);
    if (previous?.mtime === info.mtimeMs && previous.size === info.size) {
      cache.set(key, previous);
      return await previous.result;
    }
    const scale = priceScale(market, code);
    const result = readFile(file).then((buffer) => ({
      ...parseRecords(buffer, scale, isIndex(market, code)), file: name.replaceAll(sep, '/'), priceScale: scale,
    }));
    const entry = { mtime: info.mtimeMs, size: info.size, result };
    cache.set(key, entry);
    if (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
    try {
      return await result;
    } catch (error) {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new HttpError(404, '无本地日线。');
    throw new HttpError(422, '本地日线无法读取。');
  }
}

export function latestQuote(bars) {
  if (!bars.length) return null;
  const { date, close } = bars.at(-1);
  const previous = bars.at(-2)?.close;
  return { date, close, change: previous === undefined ? null : close - previous,
    changePct: previous === undefined ? null : (close - previous) / previous };
}

export async function readLatestQuote(root, code, market = marketFor(code)) {
  if (!/^\d{6}$/.test(code ?? '') || !['sh', 'sz', 'bj'].includes(market)) return null;
  try {
    const name = join(market, 'lday', `${market}${code}.day`);
    const file = await safePath(root, name);
    if (!file) return null;
    const handle = await open(file, 'r');
    try {
      const { size } = await handle.stat();
      if (size < 32 || size % 32) return null;
      const length = size >= 64 ? 64 : 32;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      if (bytesRead !== length) return null;
      const scale = priceScale(market, code);
      const bars = [];
      for (let i = 0; i < length / 32; i++) {
        const offset = i * 32;
        const date = recordDate(buffer, offset);
        const [openPrice, high, low, close] = [4, 8, 12, 16].map((position) => buffer.readUInt32LE(offset + position) / scale);
        if (!isDate(date) || low <= 0 || low > Math.min(openPrice, close) || high < Math.max(openPrice, close)) return null;
        bars.push({ date, open: openPrice, high, low, close,
          amount: buffer.readFloatLE(offset + 20), volume: buffer.readUInt32LE(offset + 24) });
      }
      for (const bar of bars) {
        if (!Number.isFinite(bar.amount) || bar.amount < 0) return null;
        if (!Number.isFinite(bar.volume) || bar.volume < 0) return null;
      }
      if (bars.length === 2) {
        const [prev, next] = bars;
        if (!(typeof prev.date === 'string' && typeof next.date === 'string')) return null;
        if (!(next.date > prev.date)) return null;
      }
      return latestQuote(bars);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export function movingAverages(bars, days) {
  return Object.fromEntries([20, 60, 200].map((window) => {
    let total = 0;
    const points = [];
    for (let index = 0; index < bars.length; index++) {
      total += bars[index].close;
      if (index >= window) total -= bars[index - window].close;
      if (index >= window - 1) points.push({ time: bars[index].date, value: total / window });
    }
    const first = bars.at(-days)?.date ?? bars[0]?.date;
    return [window, points.filter(({ time }) => time >= first)];
  }));
}
