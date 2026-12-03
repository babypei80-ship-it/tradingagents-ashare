import { basename, dirname, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { marketMoment, tradingDayOffset } from './calendar.mjs';
import { isDate, readLday } from './lday.mjs';
import { csv, localText, readHoldings } from './research-files.mjs';
import { latestScreener } from './screener.mjs';
import { safePath } from './safe-path.mjs';

const observed = (value) => value !== '' && value != null && Number.isFinite(Number(value)) ? Number(value) : null;
const positive = (v) => Number.isFinite(v) && v > 0;
const ratio = (a, b) => positive(a) && positive(b) ? a / b : null;
const round = (v, digits = 4) => v === null ? null : Number(v.toFixed(digits));
const codePattern = /^\d{6}$/;
const counts = (values) => Object.fromEntries([...new Set(values)].map(v => [v, values.filter(x => x === v).length]));
let financialCache;

function financialLookup(raw, day) {
  const rows = new Map();
  for (const item of csv(raw)) {
    const code = item['股票代码'];
    const published = item['最新公告日期'];
    if (codePattern.test(code) && isDate(published) && published <= day &&
        (!rows.has(code) || rows.get(code)['最新公告日期'] < published)) rows.set(code, item);
  }
  return rows;
}

async function fetchFinancial(config, scan, runId) {
  const attempt = dirname(scan.file);
  const freezeName = join(attempt, 'financial-context.json');
  const frozenPath = await safePath(config.screenerDir, freezeName).catch(() => null);
  const stamp = frozenPath ? (await stat(frozenPath)).mtimeMs : null;
  const key = JSON.stringify([config.screenerDir, scan.file, stamp]);
  if (financialCache?.key === key) return financialCache.value;
  const [raw, meta, archived] = await Promise.all([
    localText(config.screenerDir, join(scan.dataDate, 'raw', runId, 'financial.csv'), true),
    localText(config.screenerDir, join(attempt, 'run.json'), true),
    frozenPath ? localText(config.screenerDir, freezeName, true) : null,
  ]);
  const run = JSON.parse(meta);
  if (run?.fixture !== false || run.success !== true || run.generatedAt !== scan.generatedAt ||
      run.dataDate !== scan.dataDate) throw new Error('榜单批次不匹配');
  let frozen = null;
  if (archived) {
    try {
      const v = JSON.parse(archived);
      const captured = new Date(v.capturedAt);
      if (v.version === 1 && v.runId === runId && Array.isArray(v.fields) && v.rows && !Array.isArray(v.rows) &&
          Number.isFinite(+captured) && marketMoment(captured).date <= scan.dataDate &&
          v.reportDate?.replaceAll('-', '') === run.reportPeriod && isDate(v.reportDate) &&
          v.source === 'gpcw' + run.reportPeriod + '.dat') frozen = v;
    } catch { /* Other fields and all official plans remain available. */ }
  }
  const p = String(run.reportPeriod ?? '');
  const period = p.slice(0, 4) + '-' + p.slice(4, 6) + '-' + p.slice(6, 8);
  const value = { rows: financialLookup(raw, scan.dataDate), frozen, period: isDate(period) ? period : null };
  financialCache = { key, value };
  return value;
}

function dailyReturns(bars, dates) {
  const data = new Map(bars.map(b => [b.date, b]));
  const selected = dates.map(day => data.get(day));
  if (!selected.every(b => b && positive(b.close) && positive(b.amount) && positive(b.volume))) return null;
  return selected.slice(1).map((bar, i) => bar.close / selected[i].close - 1);
}

function pearson(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return null;
  const mean = (v) => v.reduce((sum, x) => sum + x, 0) / v.length;
  const am = mean(a), bm = mean(b);
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - am, y = b[i] - bm;
    xy += x * y; xx += x * x; yy += y * y;
  }
  return xx > 0 && yy > 0 ? Math.min(1, Math.max(-1, xy / Math.sqrt(xx * yy))) : null;
}

function closest(code, peers, returns, excludeSelf = true) {
  let best = null;
  for (const item of peers) {
    if (excludeSelf && item.code === code) continue;
    const correlation = pearson(returns.get(code), returns.get(item.code));
    if (correlation !== null && (!best || correlation > best.correlation)) best = { ...item, correlation };
  }
  return best && { code: best.code, name: best.name, correlation: round(best.correlation) };
}

function rollingProfit(archive, item, day) {
  const values = archive?.rows?.[item.code];
  if (!Array.isArray(values) || values.length !== archive.fields.length) return null;
  const six = values[archive.fields.indexOf(314)];
  if (!Number.isInteger(six) || six < 10000 || six > 991231) return null;
  const stamp = String(six).padStart(6, '0');
  const date = archive.reportDate.slice(0, 2) + stamp.slice(0, 2) + '-' + stamp.slice(2, 4) + '-' + stamp.slice(4);
  if (!isDate(date) || date < archive.reportDate || date >= day) return null;
  const profit = values[archive.fields.indexOf(308)];
  return Number.isFinite(profit) && profit !== 0 ? { cny: profit * 10000, date } : null;
}

/** Research presentation only. The list and ordering used to dispatch signals are untouched. */
export async function enrichTradePlans(config, plans) {
  if (!plans?.items?.length || !isDate(plans.dataDate)) return plans;
  const day = plans.dataDate;
  let scan;
  try { scan = await latestScreener(config.screenerDir, true); } catch { return plans; }
  if (scan.dataDate !== day || scan.generatedAt !== plans.generatedAt) return plans;
  const runId = basename(dirname(scan.file));
  const facts = await fetchFinancial(config, scan, runId).catch(() => ({rows:new Map(), frozen:null, period:null}));
  const holdings = await readHoldings(config.investRoot).catch(() => []);
  const held = holdings.filter(r => codePattern.test(r['代码']) && positive(observed(r['股数'])) &&
    (!r['加入日期'] || (isDate(r['加入日期']) && r['加入日期'] <= day)))
    .map(r => ({ code:r['代码'], name:r['名称'] }));
  const candidates = plans.items.filter(i => i.strategy && i.entryCap != null);
  const stocks = new Map(scan.rows.map(r => [r.code, r]));
  const groups = new Map([...facts.rows].map(([code,row]) => [code, row['所处行业']?.trim() || null]));
  const industryCounts = counts(candidates.map(r => groups.get(r.code)).filter(Boolean));
  const dates = [day];
  for (let i = 0; i < 60; i++) dates.unshift(tradingDayOffset(dates[0], -1));
  const returns = new Map();
  if (dates.every(Boolean)) await Promise.all([...new Set([...plans.items,...held].map(r => r.code))].map(async code => {
    try { returns.set(code, dailyReturns((await readLday(config.vipdoc, code)).bars, dates)); }
    catch { returns.set(code, null); }
  }));
  const items = plans.items.map(item => {
    const stock = stocks.get(item.code) ?? {};
    const row = facts.rows.get(item.code);
    const industry = groups.get(item.code) ?? null;
    const disclosedOn = row?.['最新公告日期'] ?? null;
    const published = !!facts.period && !!disclosedOn && disclosedOn < day && disclosedOn >= facts.period;
    const eps = published ? observed(row['每股收益']) : null;
    const cashFlowPerShare = published ? observed(row['每股经营现金流量']) : null;
    const quarters = facts.period ? Number(facts.period.slice(5,7)) / 3 : null;
    const annualizedPe = [1,2,3,4].includes(quarters) && eps !== null ? ratio(stock.close, eps * 4 / quarters) : null;
    const rolling = rollingProfit(facts.frozen, item, day);
    const ttmPe = ratio(stock.marketCap, rolling?.cny);
    const relatedCandidate = closest(item.code, candidates, returns);
    const relatedHolding = closest(item.code, held, returns, false);
    const notes = [];
    if (!published) notes.push('缺少可核实且早于信号日披露的每股财务数据。');
    if (!rolling) notes.push('缺少该批次可用的滚动归母利润。');
    else if (!ttmPe) notes.push('滚动利润或市值非正、缺失，滚动市盈率暂不列示。');
    if (eps > 0 && cashFlowPerShare !== null && cashFlowPerShare < 0 && industry && !/银行|金融|证券|保险/.test(industry))
      notes.push('累计盈利为正、经营现金流为负，可结合存货和回款情况复核。');
    if (!returns.get(item.code)) notes.push('缺少连续60日有效日收益，相关性未计算。');
    return { ...item, research: { industry, industryPlanCount: industry ? industryCounts[industry] ?? 0 : null,
      relatedCandidate, relatedHolding, alreadyHeld: held.some(h => h.code === item.code),
      annualizedPe: round(annualizedPe), ttmPe: round(ttmPe), eps, cashFlowPerShare, ttmProfitCny: rolling?.cny ?? null,
      reportDate:facts.period, disclosedOn, ttmDisclosedOn:rolling?.date ?? null, capturedAt:facts.frozen?.capturedAt ?? null,
      valuationDate:day, notes } };
  });
  return { ...plans, items, contextSummary: { runId, plannedCount:candidates.length, industryCounts,
    industrySource: '所处行业（财报数据，仅展示）',
    holdingCount:held.length, correlationDays:60, correlationStart:dates[1] ?? null, correlationEnd:day,
    correlationBasis:'未复权收盘价的同交易日日收益；使用当前持仓台账，排除晚于信号日加入的股票' } };
}
