import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createCloudSnapshot, defaultCloudStaleMs } from './cloud-snapshot.mjs';
import { latestQuote, marketFor, readLday } from './lday.mjs';
import { latestDate, readHoldings } from './research-files.mjs';
import { HttpError } from './security.mjs';
import { createTqBridge, withinQuoteBudget } from './tq-bridge.mjs';
import { marketMoment } from './calendar.mjs';

const adapters = new Set(['auto', 'tq', 'cloud-snapshot', 'fake', 'local']);
const cloudSource = 'cloud-snapshot';
const cacheMs = 3000;
const shanghai = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function readQuotesSettings(directory, env) {
  const settings = JSON.parse(readFileSync(join(directory, 'config', 'quotes.json'), 'utf8').replace(/^\uFEFF/, ''));
  const { etfs, refreshSeconds, timeoutMs = 10000, bridgeMode = 'persistent', cloudStaleMs = defaultCloudStaleMs } = settings;
  const adapter = env.TA_QUOTES_ADAPTER ?? settings.adapter;
  if (!adapters.has(adapter) || !Array.isArray(etfs) || !etfs.every((code) => typeof code === 'string' && marketFor(code)) ||
      !Number.isInteger(refreshSeconds) || refreshSeconds < 3 || refreshSeconds > 60 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000 ||
      !Number.isInteger(cloudStaleMs) || cloudStaleMs < 10000 || cloudStaleMs > 300000 ||
      !['persistent', 'oneshot'].includes(bridgeMode)) {
    throw new Error('行情配置无效，请检查 config/quotes.json。');
  }
  return { adapter, etfs, refreshSeconds, timeoutMs: Math.max(8000, timeoutMs), bridgeMode, cloudStaleMs,
    fixture: env.TA_QUOTES_FAKE_FIXTURE ? resolve(env.TA_QUOTES_FAKE_FIXTURE) : undefined };
}

function shanghaiParts(now) {
  return Object.fromEntries(
    shanghai.formatToParts(now).map(({ type, value }) => [type, value]),
  );
}

function marketClock(now) {
  const { date, time, session, knownCalendar } = marketMoment(now);
  const period = ['continuous', 'close-auction'].includes(session) ? (time < '12:00:00' ? 'am' : 'pm') : null;
  const reason = !knownCalendar ? '交易日历待更新' : period ? '交易时段' : '非交易时段';
  return { date, period, session: { open: period !== null, reason } };
}

function displayTime(time) {
  return String(time).padStart(6, '0').replace(/(..)(..)(..)/, '$1:$2:$3');
}

export function parseShanghaiTime(hour, minute, second) {
  const parts = [hour, minute, second];
  if (parts.some((part) => typeof part !== 'string' || part.length < 1 || part.length > 2 || /\D/.test(part))) return null;
  const [h, m, s] = parts.map(Number);
  if (h > 23 || m > 59 || s > 59) return null;
  return { label: parts.map((part) => part.padStart(2, '0')).join(':'), value: h * 10000 + m * 100 + s };
}

export function tradingSession(now) {
  return marketClock(now).session;
}

const etfNames = { '510300': '沪深300ETF', '510500': '中证500ETF', '159915': '创业板ETF' };
const exchanges = { XSHG: 'sh', XSHE: 'sz', XBSE: 'bj' };

async function quoteSymbols(invest, watchlist, etfs) {
  const ledger = await readHoldings(invest);
  const symbols = new Map();
  function add(code, name) {
    const market = marketFor(code);
    if (!market) return;
    const row = symbols.get(code);
    if (row) {
      row.name ||= name || null;
    } else if (symbols.size < 50) {
      symbols.set(code, { code, name: name || null, symbol: `${code}.${market.toUpperCase()}` });
    }
  }
  for (const row of ledger) add(row['代码'], row['名称']);
  for (const code of etfs) add(code, etfNames[code]);
  for (const { key, name } of watchlist) {
    const [exchange, code] = key.split(':');
    if (exchanges[exchange] && exchanges[exchange] === marketFor(code)) add(code, name);
  }
  return [...symbols.values()];
}

function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function quoteTime(value) {
  const clock = typeof value === 'string' && value.trim().match(/(?:^|[T ])(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
  const time = clock ? Number(clock[1] + clock[2] + clock[3]) : number(value);
  return Number.isInteger(time) && time > 0 && time <= 235959 &&
    Math.floor(time / 100) % 100 < 60 && time % 100 < 60 ? time : null;
}

function vendorDay(value) {
  const match = String(value ?? '').match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})(?:$|[ T])/);
  return match ? match.slice(1, 4).join('-') : null;
}

export function freshTrade(row, stamp, limitMs) {
  if (!(row.tradeTime && row.volume > 0 && row.amount > 0)) return false;
  const moment = marketMoment(stamp);
  if (moment.session !== 'continuous' || row.date !== moment.date || (row.vendorDate && row.vendorDate !== moment.date)) return false;
  const sourceTime = new Date(row.date + 'T' + displayTime(row.tradeTime) + '+08:00');
  const age = +stamp - +sourceTime;
  return marketMoment(sourceTime).session === moment.session && age >= -5000 && age <= limitMs;
}

// Some TQ servers omit the time of the last trade. A rise in both cumulative
// counters between two distinct snapshots bounds a trade to that interval.
export function tradeClockTracker() {
  const ticks = new Map();
  return (rows, captured, now, limitMs) => {
    if (!Number.isFinite(captured) || captured > +now || +now - captured > limitMs) return rows;
    const clock = marketMoment(new Date(captured));
    if (clock.session !== 'continuous') return rows;
    for (const [id, saved] of ticks) if (captured - saved.stamp > limitMs * 2) ticks.delete(id);
    return rows.map(row => {
      if (!row.valid || row.date !== clock.date || (row.vendorDate && row.vendorDate !== clock.date) ||
          row.tradeTime || !(row.volume > 0 && row.amount > 0)) return row;
      const id = row.source + ':' + row.code;
      const previous = ticks.get(id);
      if (previous && previous.stamp > captured) return row;
      let bound = previous?.bound ?? null;
      const period = clock.time < '12:00:00' ? 'am' : 'pm';
      const sameSession = previous && previous.date === clock.date && previous.period === period;
      if (!previous || !sameSession || captured - previous.stamp > limitMs || row.prevClose !== previous.prevClose ||
          row.volume < previous.volume || row.amount < previous.amount) bound = null;
      else if (captured > previous.stamp && row.volume > previous.volume && row.amount > previous.amount) bound = previous.stamp;
      ticks.set(id, { date: clock.date, period, stamp: captured, bound,
        prevClose: row.prevClose, volume: row.volume, amount: row.amount });
      if (bound === null || +now - bound > limitMs) return row;
      const tradeTime = Number(marketMoment(new Date(bound)).time.replaceAll(':', ''));
      return { ...row, tradeTime, time: row.time ?? tradeTime, timeBasis: 'volume-interval',
        observedFrom: new Date(bound).toISOString(), observedTo: new Date(captured).toISOString() };
    });
  };
}

function emptyQuote(entry, source) {
  return { code: entry.code, name: entry.name, price: null, prevClose: null, change: null, changePct: null,
    volume: null, volumeUnit: null, amount: null, time: null, date: null, source, valid: false };
}

function cloudQuantity(value, code, field, anomalies) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const quantity = number(value);
  if (quantity !== null && quantity >= 0) return quantity;
  anomalies?.push({ code, field, reason: quantity === null ? 'invalid-number' : 'negative' });
  return null;
}

function snapshotItems(codes, data, source, date, cloudTime, anomalies) {
  const cloud = source === cloudSource;
  const single = !cloud && codes.length === 1 && Object.hasOwn(data, 'Now');
  const items = codes.map((entry) => {
    const row = single ? data : data[entry.symbol];
    const item = emptyQuote(entry, source);
    const vendorName = row?.Name ?? row?.StockName ?? row?.name;
    if (!cloud && !item.name && typeof vendorName === 'string') {
      item.name = Array.from(vendorName.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 100).join('') || null;
    }
    const price = number(row?.Now);
    const prevClose = number(row?.LastClose);
    const volume = cloud ? cloudQuantity(row?.Volume, entry.code, 'volume', anomalies) : number(row?.Volume);
    const amount = cloud ? cloudQuantity(row?.Amount, entry.code, 'amount', anomalies) : number(row?.Amount);
    if (!(price > 0 && prevClose > 0) || (!cloud && (
      (row?.ErrorId !== '0' && row?.ErrorId !== 0) || volume === null || volume < 0 || amount === null || amount < 0
    ))) return item;
    const change = price - prevClose;
    const changePct = change / prevClose;
    if (!Number.isFinite(changePct)) return item;
    const tradeTime = quoteTime(row.RefreshTime) ?? quoteTime(row.RefreshNum);
    const vendorDate = vendorDay(row.TradeDate ?? row.Date ?? row.RefreshTime);
    const open = number(row.Open);
    return { ...item, price, prevClose, change, changePct, volume, volumeUnit: '手', amount,
      open: open > 0 ? open : null, tradeTime, vendorDate,
      time: cloud ? cloudTime : tradeTime, date, valid: true };
  });
  return { items, time: items.reduce((time, item) => Math.max(time, item.time ?? 0), 0) || null };
}

const noSnapshot = '通达信未返回有效行情，请确认量化模拟客户端已启动并登录。';
const invalidSnapshot = '该标的未取得有效 TQ 现价。';
const fakeReason = '模拟数据（测试），止损使用本地收盘价。';
const invalidCloud = '该标的未取得有效云端快照。';

export function indexValidQuotes(items = []) {
  const rows = new Map();
  for (const item of items) if (item.valid && !rows.has(item.code)) rows.set(item.code, item);
  return rows;
}

export function countQuoteSources(items) {
  const sources = { 'tdx-tq': 0, [cloudSource]: 0, local: 0, fake: 0 };
  for (const { source } of items) if (Object.hasOwn(sources, source)) sources[source]++;
  return sources;
}

function datedRow(item, fields) {
  const dataTime = item.date && item.source === 'local' ? `${item.date}T15:00:00+08:00` :
    item.date && item.time !== null ? `${item.date}T${displayTime(item.time)}+08:00` : null;
  return { ...item, dataTime, realtime: fields.basis === 'intraday', ...fields };
}

function quoteAsOf(items, sources, stamp, fetchedAt) {
  const cloudTime = Date.parse(fetchedAt);
  if (!sources[cloudSource] || !Number.isFinite(cloudTime)) return new Date(stamp).toISOString();
  let oldest = cloudTime;
  for (const { source, dataTime } of items) {
    if (source === cloudSource) continue;
    const time = Date.parse(dataTime);
    if (Number.isFinite(time)) oldest = Math.min(oldest, time);
    else if (source === 'tdx-tq') oldest = Math.min(oldest, +stamp);
  }
  return new Date(oldest).toISOString();
}

export function tdxTqAdapter(config, { now = () => new Date(), ...options } = {}) {
  const bridge = config.tdxBridge ?? resolve(config.root, 'tdx', 'tdx_bridge.py');
  const client = createTqBridge(config, bridge, options);
  return { name: 'tdx-tq', debug: client.debug, close: client.close, retire: client.retire,
    budgetMs: client.budgetMs, async snapshot(codes, inSession, deadline) {
    const payload = await client.snapshot(codes.map(({ symbol }) => symbol), inSession, deadline);
    return snapshotItems(codes, payload.data, 'tdx-tq', marketClock(now()).date);
  } };
}

export function fakeAdapter(fixture, now = () => new Date()) {
  return { name: 'fake', async snapshot(codes) {
    try {
      const data = JSON.parse(await readFile(fixture, 'utf8'));
      const rows = data?.data ?? data;
      if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error();
      return snapshotItems(codes, rows, 'fake', marketClock(now()).date);
    } catch {
      throw new HttpError(422, '无法读取模拟行情 fixture，请检查 TA_QUOTES_FAKE_FIXTURE 和 JSON 格式。');
    }
  } };
}

function localAdapter(vipdoc) {
  return { name: 'local', async snapshot(codes) {
    const items = await Promise.all(codes.map(async (entry) => {
      const item = emptyQuote(entry, 'local');
      const { bars } = await readLday(vipdoc, entry.code).catch((error) => {
        if (error instanceof HttpError) return { bars: [] };
        throw error;
      });
      const quote = latestQuote(bars);
      if (!quote) return item;
      const { volume, amount } = bars.at(-1);
      const fund = /^(5|1[568])/.test(entry.code);
      return { ...item, price: quote.close, prevClose: bars.at(-2)?.close ?? null, change: quote.change,
        changePct: quote.changePct, volume, volumeUnit: fund ? '份' : '股', amount: number(amount), date: quote.date, valid: true };
    }));
    return { items, time: null };
  } };
}

export function createQuotes(config, { now = () => new Date(), execute, redact, platform = process.platform } = {}) {
  const settings = config.quotes;
  const invest = config.investRoot ?? resolve(config.root, '..');
  const bridge = config.tdxBridge ?? resolve(config.root, 'tdx', 'tdx_bridge.py');
  const local = localAdapter(config.vipdoc ?? join(invest, 'tdx-data', 'current', 'vipdoc'));
  const tq = tdxTqAdapter(config, { now, execute, redact, platform });
  const fake = fakeAdapter(settings.fixture, now);
  const cloud = createCloudSnapshot(settings.cloudSnapshot ?? join(invest, 'tdx-data', 'snapshot-latest.json'), settings.cloudStaleMs);
  const cache = new Map();
  const verifyClock = tradeClockTracker();
  let tail = Promise.resolve();

  function tqSnapshot(codes, initial, deadline) {
    const key = [initial.date, initial.period, ...codes.map(({ symbol }) => symbol).sort()].join('|');
    const run = tail.then(async () => {
      const started = now();
      const current = marketClock(started);
      if (current.date !== initial.date || current.period !== initial.period) return { clock: current };
      if (performance.now() >= deadline) return { notice: '通达信桥读取行情超时。' };
      for (const [id, entry] of cache) {
        if (+started >= entry.expires || +started < entry.stamp) cache.delete(id);
      }
      if (cache.has(key)) return cache.get(key);
      let result;
      try {
        const snapshot = await tq.snapshot(codes, () => {
          const clock = marketClock(now());
          return clock.date === initial.date && clock.period === initial.period;
        }, deadline);
        result = snapshot.items.some(({ valid }) => valid) ? { snapshot } : { notice: noSnapshot };
      } catch (error) {
        result = { notice: error instanceof HttpError ? error.message : noSnapshot };
      }
      const finished = now();
      const clock = marketClock(finished);
      if (clock.date !== initial.date || clock.period !== initial.period) {
        tq.retire();
        return { clock };
      }
      const entry = { ...result, stamp: +finished, expires: +finished + cacheMs };
      if (performance.now() < deadline) cache.set(key, entry);
      return entry;
    });
    tail = run.catch(() => {});
    return withinQuoteBudget(run, deadline).catch((error) => ({
      notice: error instanceof HttpError ? error.message : noSnapshot,
    }));
  }

  function response(adapter, clock, items, stamp, notice, cloudRead, cloudStatus, debug, anomalies) {
    const sources = countQuoteSources(items);
    const live = { tq: 0, cloud: 0 };
    for (const { source, basis } of items) {
      if (basis !== 'intraday') continue;
      if (source === tq.name) live.tq++;
      if (source === cloudSource) live.cloud++;
    }
    const realtime = live.tq + live.cloud > 0;
    const mixed = Object.values(sources).filter(Boolean).length > 1;
    const mode = mixed ? 'mixed' : realtime ? 'realtime' : adapter;
    return { mode, realtime, live, session: clock.session, adapter,
      refreshSeconds: settings.refreshSeconds, asOf: quoteAsOf(items, sources, stamp, cloudStatus.fetchedAt),
      dataDate: latestDate(items.map(({ date }) => date)), notice, items, sources, cloud: cloudStatus,
      basis: realtime ? 'intraday' : 'close', closeDate: latestDate(items.map(({ closeDate }) => closeDate)),
      ...(debug && { debug: { ...tq.debug(), cloudSnapshot: {
        file: cloud.file, exists: cloudRead?.exists ?? null, parseResult: cloudRead?.parseResult ?? null,
        ageMs: cloudRead?.snapshot?.ageMs ?? null, ...cloudStatus,
        anomalies: anomalies ?? [],
        items: items.map(({ code, source, dataTime }) => ({ code, source, dataTime })),
      } } }),
    };
  }

  function closeRow(item, fallbackReason) {
    return datedRow(item, { basis: 'close', closeDate: item.date,
      fallbackReason: item.valid ? fallbackReason : `${fallbackReason} 本地收盘价不可用。` });
  }

  async function quotes(watchlist = [], { forAlerts = false, debug = false } = {}) {
    const deadline = performance.now() + tq.budgetMs;
    let clock = marketClock(now());
    if (!clock.session.open) tq.retire();
    const choice = settings.adapter;
    const codes = await quoteSymbols(invest, watchlist, settings.etfs);
    if (choice === 'fake') {
      const [closes, snapshot] = await Promise.all([local.snapshot(codes), forAlerts ? null : fake.snapshot(codes)]);
      const items = snapshot ? snapshot.items.map((item, index) => datedRow(item, {
        basis: 'close', closeDate: closes.items[index].date, fallbackReason: fakeReason,
      })) : closes.items.map((item) => closeRow(item, fakeReason));
      return response(fake.name, clock, items, now(), fakeReason, null, cloud.status(null), debug);
    }

    const cloudEnabled = choice !== 'local';
    let reason;
    let tqResult;
    if (!clock.session.open) reason = clock.session.reason;
    else if (choice === 'local') reason = '行情适配器配置为本地日线（local）。';
    else if (choice === 'auto' && platform !== 'win32') reason = '自动模式在非 Windows 环境跳过 TQ。';
    else if (choice === 'auto' && !(await stat(bridge).catch(() => null))?.isFile()) reason = '未找到通达信行情桥。';
    if (!reason && choice !== cloudSource) {
      tqResult = codes.length ? await tqSnapshot(codes, clock, deadline) : { notice: '没有可请求 TQ 行情的标的。' };
      reason = tqResult.notice;
    }
    const cloudRead = cloudEnabled ? await cloud.read() : null;
    const stamp = now();
    const current = marketClock(stamp);
    if (current.date !== clock.date || current.period !== clock.period) {
      tq.retire();
      tqResult = null;
      reason = current.session.reason;
    }
    clock = current;
    const cloudStatus = cloud.status(cloudRead, stamp, clock.session.open);
    const tqChecked = verifyClock(tqResult?.snapshot?.items ?? [], tqResult?.stamp, stamp, settings.cloudStaleMs);
    const tqRows = indexValidQuotes(tqChecked.filter(row => freshTrade(row, stamp, settings.cloudStaleMs)));
    const remaining = codes.filter(({ code }) => !tqRows.has(code));
    let cloudRows = new Map();
    let cloudNotice = null;
    let cloudDateTime;
    const anomalies = debug ? [] : undefined;
    // Invalid ages in session and over-limit ages set stale=true in cloud.status, so they cannot be live.
    const cloudLive = clock.session.open && cloudStatus.stale === false && Date.parse(cloudStatus.fetchedAt) <= +stamp + 5000;
    const staleCache = cloudStatus.usedCache && cloudStatus.stale;
    if (cloudStatus.available) {
      const { year, month, day, hour, minute, second } = shanghaiParts(new Date(cloudStatus.fetchedAt));
      const date = `${year}-${month}-${day}`;
      const time = parseShanghaiTime(hour, minute, second);
      const timeLabel = time?.label ?? '时间未知';
      cloudDateTime = `${date} ${timeLabel}`;
      const ageIssue = cloudStatus.ageMsAbnormal || cloudStatus.ageMsInvalid;
      if (!clock.session.open) {
        cloudNotice = `非交易时段 · 云端快照数据时间 ${cloudDateTime}`;
        if (ageIssue || cloudStatus.usedCache) cloudNotice += ` · ${cloudStatus.reason}`;
      } else if (cloudStatus.stale) {
        cloudNotice = staleCache || ageIssue ? cloudStatus.reason :
          `行情延迟 · 云端快照 ${timeLabel}（延迟 ${Math.ceil(cloudStatus.delayMs / 1000)} 秒）`;
      }
      const { items } = snapshotItems(remaining, cloudRead.snapshot.data, cloudSource, date, time?.value ?? null, anomalies);
      cloudRows = indexValidQuotes(cloudLive
        ? verifyClock(items, Date.parse(cloudStatus.fetchedAt), stamp, settings.cloudStaleMs) : items);
    }

    const rowLive = row => cloudLive && row && (!forAlerts || freshTrade(row, stamp, settings.cloudStaleMs));
    const needClose = remaining.filter(({ code }) => !rowLive(cloudRows.get(code)));
    const { items: closes } = await local.snapshot(needClose);
    const closeByCode = new Map(closes.map((item) => [item.code, item]));
    const unavailableCloud = cloudStatus.available ? invalidCloud : cloudEnabled ? cloudStatus.reason : null;
    const reasons = (...parts) => parts.filter(Boolean).join(' ');
    const defaultReason = reasons(reason, unavailableCloud);
    const items = codes.map(({ code }) => {
      const tqRow = tqRows.get(code);
      if (tqRow) return datedRow(tqRow, { basis: 'intraday', triggerEligible: true, closeDate: null, fallbackReason: null });
      const row = cloudRows.get(code);
      const close = closeByCode.get(code);
      const localCloseDate = close?.date ?? null;
      const usable = rowLive(row);
      const older = row && !usable && localCloseDate && row.date <= localCloseDate;
      const newer = row && !cloudLive && localCloseDate && row.date > localCloseDate;
      // Alerts may only use cloudLive prices. Otherwise the local close supplies the stop basis.
      if (row && !older && (!forAlerts || usable)) {
        const comparison = newer ? `云端快照 ${cloudDateTime}（本地日线截至 ${localCloseDate}）` : null;
        return datedRow(row, { basis: usable ? 'intraday' : 'snapshot', triggerEligible: !!usable && freshTrade(row, stamp, settings.cloudStaleMs), closeDate: usable ? null : localCloseDate,
          ...(!cloudLive && { localCloseDate }), dataTime: cloudStatus.fetchedAt, delayMs: cloudStatus.delayMs,
          fallbackReason: comparison ? reasons(cloudNotice, comparison) : cloudNotice });
      }
      const fallback = row ? reasons(older && '已有同日或更新的本地收盘。', !usable && forAlerts && '个股报价时间或成交量未通过时效核对。', cloudNotice) : unavailableCloud;
      return closeRow(close, reasons(tqRows.size ? invalidSnapshot : reason, fallback));
    });
    const realtime = items.some((item) => item.realtime);
    const usedCloud = items.some(({ source }) => source === cloudSource);
    const adapter = tqRows.size ? tq.name : usedCloud ? cloudSource : local.name;
    const delayed = remaining.length > 0 && cloudStatus.stale ?
      (clock.session.open ? cloudNotice : cloudStatus.reason) : null;
    const unavailable = remaining.length > 0 ? cloudRead?.reason : null;
    let notice = delayed ?? unavailable ?? tqResult?.notice ?? (usedCloud ? cloudNotice : null);
    if (!notice && realtime && needClose.length) notice = '部分标的未取得有效盘中快照。';
    if (!notice && !realtime) {
      const fallbacks = items.filter(({ fallbackReason }) => fallbackReason).sort((a, b) => a.code.localeCompare(b.code));
      notice = fallbacks[0]?.fallbackReason ?? defaultReason;
    }
    return response(adapter, clock, items, usedCloud ? stamp : tqResult?.stamp ?? stamp,
      notice, cloudRead, cloudStatus, debug, anomalies);
  }
  return Object.assign(quotes, { debug: tq.debug, close: tq.close });
}
