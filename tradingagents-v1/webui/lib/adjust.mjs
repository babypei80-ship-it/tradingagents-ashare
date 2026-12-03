import { open, readdir, stat } from 'node:fs/promises';
import { isDate, marketFor } from './lday.mjs';
import { safePath } from './safe-path.mjs';

const gpCache = new Map();
const financeCache = new Map();
const maxReaders = 4;
let activeReaders = 0;
const waiting = [];

async function limitedRead(work) {
  if (activeReaders < maxReaders) activeReaders++;
  else await new Promise((ready) => waiting.push(ready));
  try {
    return await work();
  } finally {
    if (waiting.length) waiting.shift()();
    else activeReaders--;
  }
}

function dateFromStamp(stamp) {
  const s = String(stamp);
  return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6);
}

async function cachedFile(dir, name, cache, limit, maxSize, parse) {
  return limitedRead(async () => {
    const path = await safePath(dir, name);
    if (!path) throw new Error('通达信数据文件路径无效。');
    const info = await stat(path, { bigint: true });
    if (!info.isFile() || info.size > maxSize) throw new Error('通达信数据文件类型或大小无效。');
    const key = JSON.stringify([path, name]);
    const signature = ({ dev, ino, size, mtimeNs, ctimeNs }) => `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    const identity = signature(info);
    const entry = cache.get(key);
    cache.delete(key);
    if (entry?.identity === identity) {
      cache.set(key, entry);
      return entry.result;
    }
    const result = (async () => {
      const file = await open(path, 'r');
      try {
        const buffer = Buffer.alloc(Number(info.size));
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) throw new Error('通达信数据文件已截断。');
          offset += bytesRead;
        }
        if (signature(await file.stat({ bigint: true })) !== identity) {
          throw new Error('通达信数据文件读取期间发生变化。');
        }
        return parse(buffer);
      } finally {
        await file.close();
      }
    })();
    const fresh = { identity, result };
    cache.set(key, fresh);
    if (cache.size > limit) cache.delete(cache.keys().next().value);
    try {
      return await result;
    } catch (error) {
      if (cache.get(key) === fresh) cache.delete(key);
      throw error;
    }
  });
}

function parseEvents(buffer) {
  const recordSize = 13;
  if (buffer.length % recordSize) throw new Error('除权除息文件记录已截断。');
  const byDate = new Map();
  for (let offset = 0; offset < buffer.length; offset += recordSize) {
    if (buffer[offset] !== 30) continue;
    const stamp = buffer.readUInt32LE(offset + 1);
    const cashTotal = buffer.readFloatLE(offset + 5), bonusTotal = buffer.readFloatLE(offset + 9);
    if (!Number.isFinite(cashTotal) || !Number.isFinite(bonusTotal)) {
      throw new Error('除权除息记录日期或金额无效。');
    }
    if (stamp === 0) continue;
    const date = dateFromStamp(stamp);
    if (!isDate(date)) throw new Error('除权除息记录日期或金额无效。');
    const event = byDate.get(date) ?? { date, cashTotal: 0, bonusTotal: 0 };
    event.cashTotal += cashTotal;
    event.bonusTotal += bonusTotal;
    byDate.set(date, event);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function exRightsEvents(cwDir, code) {
  const market = marketFor(code);
  if (!cwDir || !market) throw new Error('通达信财务目录或股票代码无效。');
  return cachedFile(cwDir, `gp${market}${code}.dat`, gpCache, 512, 16 * 1024 ** 2, parseEvents);
}

function parseShares(buffer, period) {
  const headerSize = 20, indexSize = 11, fn238Offset = (238 - 1) * 4;
  if (buffer.length < headerSize || dateFromStamp(buffer.readUInt32LE(2)) !== period) {
    throw new Error('财务文件头或报告期无效。');
  }
  const count = buffer.readUInt16LE(6), size = buffer.readUInt32LE(12);
  const recordsStart = headerSize + count * indexSize;
  if (buffer.length !== recordsStart + count * size || (count && (!size || size % 4))) {
    throw new Error('财务文件索引或记录长度无效。');
  }
  const shares = new Map();
  for (let i = 0; i < count; i++) {
    const index = headerSize + i * indexSize;
    const code = buffer.toString('latin1', index, index + 6);
    const offset = buffer.readUInt32LE(index + 7);
    if (!/^\d{6}$/.test(code) || offset < recordsStart || offset + size > buffer.length ||
        (offset - recordsStart) % size) {
      throw new Error('财务文件证券代码或记录偏移无效。');
    }
    if (size < fn238Offset + 4) continue;
    const value = buffer.readFloatLE(offset + fn238Offset);
    if (Number.isFinite(value) && value > 0) shares.set(code, value);
  }
  return shares;
}

function createSharesLookup(cwDir, code) {
  let reports;
  return async (date) => {
    reports ??= limitedRead(() => readdir(cwDir)).then((names) => names.flatMap((name) => {
      const match = /^gpcw(\d{8})\.dat$/.exec(name);
      const period = match && dateFromStamp(match[1]);
      return isDate(period) ? [{ name, period }] : [];
    }).sort((a, b) => b.period.localeCompare(a.period)));
    for (const { name, period } of await reports) {
      if (period >= date) continue;
      const records = await cachedFile(cwDir, name, financeCache, 32, 64 * 1024 ** 2,
        (buffer) => parseShares(buffer, period));
      if (records.has(code)) return records.get(code);
    }
    return null;
  };
}

function unavailable(bars, events, reason) {
  return { bars, adjustment: { status: 'unavailable', events,
    reason: `复权数据缺失，按未复权计算。${reason}` } };
}

// 日线按日期升序。窗口首日除权时，可另传窗口之前最近的有效日线。
export async function adjustBars(bars, events, sharesLookup, previousBar) {
  if (!events) return unavailable(bars, [], '除权除息文件缺失、损坏或不可读。');
  const first = bars[0]?.date, last = bars.at(-1)?.date;
  const inWindow = events.filter(({ date }) => date >= first && date <= last);
  if (!inWindow.length) return { bars, adjustment: { status: 'none', events: [], reason: null } };

  const applied = [];
  let prior = previousBar, index = 0;
  for (const event of inWindow) {
    const { date, cashTotal, bonusTotal } = event;
    while (index < bars.length && bars[index].date < date) {
      const bar = bars[index++];
      if (Number.isFinite(bar.close) && bar.close > 0 && bar.volume > 0) prior = bar;
    }
    if (!(prior?.date < date && Number.isFinite(prior.close) && prior.close > 0 && prior.volume > 0)) {
      return unavailable(bars, inWindow, `${date} 缺少有效除权前收盘价。`);
    }
    let shares;
    try {
      shares = await sharesLookup(date);
    } catch {
      return unavailable(bars, inWindow, `${date} 的财务股本文件缺失、损坏或不可读。`);
    }
    if (!Number.isFinite(shares) || shares <= 0) {
      return unavailable(bars, inWindow, `${date} 缺少除权日前的有效总股本。`);
    }
    const cashPerShare = cashTotal * 1e4 / shares;
    const bonusPerShare = bonusTotal * 1e4 / shares;
    const previousClose = prior.close;
    const denominator = previousClose * (1 + bonusPerShare);
    const factor = (previousClose - cashPerShare) / denominator;
    if (!(denominator > 0 && factor > 0 && factor <= 1)) {
      return unavailable(bars, inWindow, `${date} 的复权因子超出 (0, 1]。`);
    }
    applied.push({ ...event, shares, cashPerShare, bonusPerShare, previousClose, factor });
  }

  const adjusted = bars.slice();
  let factor = 1, eventIndex = applied.length - 1;
  for (let i = bars.length - 1; i >= 0; i--) {
    const bar = bars[i];
    while (eventIndex >= 0 && applied[eventIndex].date > bar.date) factor *= applied[eventIndex--].factor;
    if (factor === 0) return unavailable(bars, inWindow, '复权因子连乘超出数值范围。');
    if (factor === 1) continue;
    adjusted[i] = { ...bar };
    for (const key of ['open', 'high', 'low', 'close']) {
      if (key in bar) adjusted[i][key] *= factor;
    }
  }
  return { bars: adjusted, adjustment: { status: 'ok', events: applied, reason: null } };
}

export async function adjustDailyWindow(cwDir, code, bars, previousBar) {
  let events;
  try {
    events = await exRightsEvents(cwDir, code);
  } catch {
    return adjustBars(bars, null);
  }
  return adjustBars(bars, events, createSharesLookup(cwDir, code), previousBar);
}
