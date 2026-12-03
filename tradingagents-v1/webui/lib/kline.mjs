import { readFile } from 'node:fs/promises';
import { HttpError } from './security.mjs';

const cacheTtl = 5 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;
const calendarDay = (timestamp) => new Date(timestamp).toISOString().slice(0, 10);
const numberOrNull = (value) => Number.isFinite(value) ? value : null;

function resultOf(symbol, days, { key, name, bars, source, asOf }) {
  const daily = bars.map(({ date, open, high, low, close, volume }) => ({
    date, open: numberOrNull(open), high: numberOrNull(high), low: numberOrNull(low),
    close: numberOrNull(close), volume: numberOrNull(volume),
  }));
  const latest = daily.at(-1);
  if (!latest) throw new Error('数据源未返回日线。');
  const previous = daily.at(-2)?.close ?? null;
  const change = latest.close === null || previous === null ? null : latest.close - previous;
  return {
    symbol, key: key ?? symbol, name: name ?? null, bars: daily.slice(-days),
    last: { close: latest.close, change, changePct: change === null || !previous ? null : change / previous * 100,
      date: latest.date },
    source: source ?? null, asOf: asOf ?? latest.date,
  };
}

export function createKline(lookup, fixturePath) {
  const cache = new Map();

  async function load(symbol, days) {
    if (fixturePath) {
      const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
      if (await lookup.normalize(fixture.symbol ?? fixture.key) !== symbol) {
        throw new Error('本地行情样例没有该标的。');
      }
      return resultOf(symbol, days, fixture);
    }
    const now = Date.now();
    // Leave room for weekends, market holidays and the previous close, even when requesting one bar.
    const window = { from: calendarDay(now - (days * 2 + 14) * dayMs), to: calendarDay(now) };
    const { priceHistory } = await lookup.data();
    const { data, source } = await priceHistory.daily(symbol, window);
    return resultOf(symbol, days, {
      key: data.instrument?.key, name: lookup.nameFor(symbol) ?? data.instrument?.name, bars: data.bars,
      source, asOf: data.coverage.through,
    });
  }

  return async (input, days) => {
    try {
      const symbol = await lookup.normalize(input);
      const cacheKey = JSON.stringify([symbol, days]);
      const cached = cache.get(cacheKey);
      if (cached && cached.expires > Date.now()) return await cached.result;
      const entry = { expires: Infinity, result: load(symbol, days) };
      cache.delete(cacheKey);
      cache.set(cacheKey, entry);
      if (cache.size > 512) cache.delete(cache.keys().next().value);
      try {
        const result = await entry.result;
        entry.expires = Date.now() + cacheTtl;
        return result;
      } catch (error) {
        if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
        throw error;
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `获取日线行情失败：${error.message}`);
    }
  };
}
