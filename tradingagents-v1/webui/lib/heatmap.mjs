import { access } from 'node:fs/promises';
import { loadHqCache, formatYyyymmdd } from './tdx-hq-cache.mjs';
import { marketFor, readLatestQuote } from './lday.mjs';
import { HttpError } from './security.mjs';

export const HEATMAP_VIEWS = ['industry', 'concept', 'region'];
const disclaimer = '仅供研究，不保证收益';
const poolSize = 64;

async function mapPool(items, limit, fn) {
  const result = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const current = index++;
      result[current] = await fn(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) || 0 }, worker));
  return result;
}

function stockName(cache, code) {
  return cache.names.get(code) || '';
}

function fundamentals(cache, code) {
  const rec = cache.base.records.get(code);
  const ltag = rec?.LTAG;
  const dy = rec?.DY == null || rec.DY === '' ? '' : (Number.isFinite(Number(rec.DY)) ? String(Number(rec.DY)) : String(rec.DY).trim());
  return {
    ltag: Number.isFinite(ltag) && ltag > 0 ? ltag : null,
    gxrq: formatYyyymmdd(rec?.GXRQ),
    dy,
  };
}

async function enrich(cache, vipdoc, items, incomplete) {
  const quotes = await mapPool(items, poolSize, async (item) => {
    const market = item.market || marketFor(item.code);
    const quote = market ? await readLatestQuote(vipdoc, item.code, market) : null;
    return { item, market, quote };
  });
  const ready = [];
  for (const { item, market, quote } of quotes) {
    const name = stockName(cache, item.code);
    const { ltag, gxrq, dy } = fundamentals(cache, item.code);
    if (!market) {
      incomplete.push({ code: item.code, name, reason: '无法识别市场' });
      continue;
    }
    if (ltag == null) {
      incomplete.push({ code: item.code, name, reason: '无流通A股 LTAG' });
      continue;
    }
    if (!quote) {
      incomplete.push({ code: item.code, name, reason: '无本地日线' });
      continue;
    }
    if (quote.changePct == null || !(quote.close > 0)) {
      incomplete.push({ code: item.code, name, reason: '日线不足以上一收盘计算涨跌幅' });
      continue;
    }
    ready.push({
      code: item.code, name, market, close: quote.close, changePct: quote.changePct,
      date: quote.date, marketCap: ltag * 10000 * quote.close, gxrq, dy, ltag,
    });
  }
  return ready;
}

function uniqueIncomplete(rows) {
  const seen = new Set();
  const list = [];
  for (const row of rows) {
    const key = `${row.code}\0${row.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(row);
  }
  return list.sort((a, b) => a.code.localeCompare(b.code) || a.reason.localeCompare(b.reason));
}

function packSectors(groups, stocks) {
  const byCode = new Map(stocks.map((row) => [row.code, row]));
  const sectors = [];
  for (const group of groups) {
    const members = [];
    for (const code of group.codes) {
      const stock = byCode.get(code);
      if (!stock) continue;
      members.push({
        ...stock,
        sectorId: group.id,
        sectorName: group.name,
      });
    }
    if (!members.length) continue;
    members.sort((a, b) => b.marketCap - a.marketCap);
    const marketCap = members.reduce((sum, row) => sum + row.marketCap, 0);
    const changePct = marketCap
      ? members.reduce((sum, row) => sum + row.marketCap * row.changePct, 0) / marketCap
      : null;
    sectors.push({
      id: group.id, name: group.name, indexCode: group.indexCode || '',
      marketCap, changePct, stocks: members,
    });
  }
  sectors.sort((a, b) => b.marketCap - a.marketCap);
  return sectors;
}

function dateSummary(sectors) {
  const dates = [];
  const gxrq = [];
  for (const sector of sectors) {
    for (const stock of sector.stocks) {
      if (stock.date) dates.push(stock.date);
      if (stock.gxrq) gxrq.push(stock.gxrq);
    }
  }
  const counted = new Map();
  for (const date of dates) counted.set(date, (counted.get(date) || 0) + 1);
  const ranked = [...counted.entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]));
  const quoteDate = ranked[0]?.[0] ?? null;
  const mismatched = quoteDate ? dates.filter((date) => date !== quoteDate).length : 0;
  const quoteDateNote = !quoteDate ? '没有可用于计算涨跌幅的日线。'
    : mismatched ? `日线日期以出现最多的 ${quoteDate} 为准，另有 ${mismatched} 只股票的日线日期不同。`
      : `日线数据日期为 ${quoteDate}。`;
  const min = gxrq.length ? gxrq.reduce((a, b) => (a < b ? a : b)) : null;
  const max = gxrq.length ? gxrq.reduce((a, b) => (a > b ? a : b)) : null;
  return {
    quoteDate,
    quoteDateNote,
    ltagAsOf: {
      min, max,
      note: min || max
        ? `流通A股 LTAG 资料日期来自 base.dbf 的 GXRQ，区间 ${min ?? '—'} 至 ${max ?? '—'}，可能滞后于行情。`
        : '未读到有效的 LTAG 资料日期（GXRQ）。',
    },
  };
}

function industryGroups(cache) {
  const buckets = new Map();
  const ungrouped = [];
  for (const row of cache.hy) {
    if (!row.tCode) {
      ungrouped.push(row);
      continue;
    }
    const list = buckets.get(row.tCode) ?? [];
    list.push(row);
    buckets.set(row.tCode, list);
  }
  const groups = [...buckets.entries()].map(([id, rows]) => {
    const meta = cache.zs.industries.get(id);
    return { id, name: meta?.name || id, indexCode: meta?.indexCode || '', codes: rows.map((row) => row.code), rows };
  });
  groups.sort((a, b) => a.id.localeCompare(b.id));
  return { groups, ungrouped };
}

function conceptGroups(cache) {
  return cache.blocks.filter((block) => block.kind === 'concept').map((block) => ({
    id: block.key,
    name: block.name,
    indexCode: block.indexCode,
    codes: block.members.map((row) => row.code),
    rows: block.members,
  }));
}

function regionGroups(cache) {
  const buckets = new Map();
  const ungrouped = [];
  for (const row of cache.hy) {
    const { dy } = fundamentals(cache, row.code);
    const meta = dy ? cache.zs.regions.get(dy) : null;
    if (!meta) {
      ungrouped.push({ ...row, dy });
      continue;
    }
    const list = buckets.get(meta.dy) ?? [];
    list.push(row);
    buckets.set(meta.dy, list);
  }
  const groups = [...buckets.entries()].map(([id, rows]) => {
    const meta = cache.zs.regions.get(id);
    return { id, name: meta.name, indexCode: meta.indexCode, codes: rows.map((row) => row.code), rows };
  });
  groups.sort((a, b) => Number(a.id) - Number(b.id));
  return { groups, ungrouped };
}

export async function buildHeatmap({ hqCacheDir, vipdoc, view = 'industry' }) {
  if (!HEATMAP_VIEWS.includes(view)) throw new HttpError(400, 'view 须为 industry、concept 或 region。');
  if (typeof hqCacheDir !== 'string' || !hqCacheDir) throw new HttpError(503, '通达信行情缓存不可用。');
  try {
    await access(hqCacheDir);
  } catch {
    throw new HttpError(503, '通达信行情缓存不可用。');
  }
  const cache = await loadHqCache(hqCacheDir);
  const incomplete = [];
  let groups;
  let extra = [];
  if (view === 'industry') {
    ({ groups, ungrouped: extra } = industryGroups(cache));
    for (const row of extra) {
      incomplete.push({ code: row.code, name: stockName(cache, row.code), reason: '无行业分类' });
    }
  } else if (view === 'concept') {
    groups = conceptGroups(cache);
  } else {
    ({ groups, ungrouped: extra } = regionGroups(cache));
    for (const row of extra) {
      incomplete.push({
        code: row.code, name: stockName(cache, row.code),
        reason: row.dy ? `无地区对照（DY=${row.dy}）` : '无地区分类',
      });
    }
  }
  const universe = [];
  const seen = new Set();
  for (const group of groups) {
    for (const row of group.rows) {
      if (seen.has(row.code)) continue;
      seen.add(row.code);
      universe.push(row);
    }
  }
  const stocks = await enrich(cache, vipdoc, universe, incomplete);
  const sectors = packSectors(groups, stocks);
  const { quoteDate, quoteDateNote, ltagAsOf } = dateSummary(sectors);
  return {
    view, quoteDate, quoteDateNote, ltagAsOf, disclaimer,
    sectors, incomplete: uniqueIncomplete(incomplete),
  };
}
