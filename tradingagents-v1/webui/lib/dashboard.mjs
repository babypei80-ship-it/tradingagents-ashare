import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { resolveAlertConfig } from './config.mjs';
import { isDate, latestQuote, marketFor, movingAverages, readLday } from './lday.mjs';
import { csv, latestDate, localText, numeric, readHoldings } from './research-files.mjs';
import { latestScreener, screenerRuns } from './screener.mjs';
import { isInside, safePath } from './safe-path.mjs';
import { HttpError } from './security.mjs';
import { isTradingDay, marketMoment, tradingDayOffset } from './calendar.mjs';
import { dailyRankingBlock } from './daily-readiness.mjs';

const riskDir = join('strategy', 'results', 'holdings_risk');
const diagnosisDir = join('reports', 'holdings-diagnosis');
const alertsFile = 'config/alerts.json';
const alertBytes = 1024 * 1024;
const noDailyData = '无本地日线数据';
const watchlistMarkets = { XSHE: 'sz', XSHG: 'sh', XBSE: 'bj' };

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalText = (value) => value == null || typeof value === 'string';
const positive = (value) => Number.isFinite(value) && value > 0;
const validityFields = ['validFrom', 'validUntil', 'validThrough', 'expiresOn'];
const datesValid = (value) => validityFields.every((key) => value[key] == null || isDate(value[key]));
const inPeriod = (spec, day) => (!spec.validFrom || spec.validFrom <= day) &&
  ['validUntil', 'validThrough', 'expiresOn'].every((key) => !spec[key] || spec[key] >= day);

async function activeHoldings(invest) {
  try {
    const text = await localText(invest, join('watchlist', 'holdings.csv'), true);
    if (!text?.trim()) return null;
    const rows = csv(text, { strict: true, headers: (h) => h.includes('代码') && h.includes('股数') });
    if (!rows.every((r) => /^\d{6}$/.test(r['代码']) && Number.isSafeInteger(numeric(r['股数'])) &&
        numeric(r['股数']) >= 0)) return null;
    return new Set(rows.filter((r) => numeric(r['股数']) > 0).map((r) => r['代码']));
  } catch { return null; }
}

function validRule(rule) {
  if (!object(rule) || !datesValid(rule) || !optionalText(rule.description) || !optionalText(rule.source) ||
      !optionalText(rule.manualConfirmation) ||
      (rule.shares != null && (!Number.isSafeInteger(rule.shares) || rule.shares < 0))) return false;
  if (rule.type === 'stop_below') return positive(rule.price);
  if (rule.type === 'take_profit_zone') return positive(rule.low) && positive(rule.high) && rule.low <= rule.high;
  const { consecutiveCloses = 1 } = rule;
  return rule.type === 'add_above' && positive(rule.price) &&
    Number.isSafeInteger(consecutiveCloses) && consecutiveCloses > 0;
}

async function readAlertConfig(invest, path) {
  let file;
  let text;
  try {
    // An explicit override may select a file in a separate configuration directory.
    const external = !isInside(invest, path);
    const target = await safePath(external ? dirname(path) : invest, external ? basename(path) : relative(invest, path));
    if (!target) throw new HttpError(422, '提醒配置路径超出允许目录。');
    file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = await file.stat();
    if (!info.isFile()) throw new HttpError(422, '提醒配置必须是普通文件。');
    if (info.size > alertBytes) throw new HttpError(422, '提醒配置超过 1 MB。');
    const buffer = Buffer.allocUnsafe(alertBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > alertBytes) throw new HttpError(422, '提醒配置超过 1 MB。');
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw new HttpError(422, '无法读取提醒配置，请检查文件权限和 UTF-8 编码。');
  } finally {
    await file?.close();
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(422, '提醒配置不是有效的 JSON。');
  }
  if (!object(data) || !datesValid(data) || data.version !== 1 || !optionalText(data.source) ||
      (data.dataDate != null && !isDate(data.dataDate)) || !Array.isArray(data.items) ||
      !data.items.every((item) => object(item) && datesValid(item) && typeof item.code === 'string' && /^\d{6}$/.test(item.code) &&
        typeof item.name === 'string' && item.name.trim() && optionalText(item.note) &&
        Array.isArray(item.rules) && item.rules.every(validRule))) {
    throw new HttpError(422, '提醒配置结构无效，请检查版本、标的和价位规则。');
  }
  return data;
}

export function triggered(rule, bars) {
  const close = bars.at(-1).close;
  if (rule.type === 'stop_below') return Number.isFinite(rule.price) && close < rule.price;
  if (rule.type === 'take_profit_zone') {
    return Number.isFinite(rule.low) && Number.isFinite(rule.high) && close >= rule.low && close <= rule.high;
  }
  if (rule.type === 'add_above') {
    const { consecutiveCloses: count = 1 } = rule;
    return Number.isFinite(rule.price) && Number.isInteger(count) && count > 0 && bars.length >= count &&
      bars.slice(-count).every((bar) => bar.close > rule.price);
  }
  return false;
}

function isIntradayQuote(quote) {
  return quote?.valid === true && quote.triggerEligible === true && quote.basis === 'intraday' &&
    ['tdx-tq', 'cloud-snapshot'].includes(quote.source) && positive(quote.price);
}

export function evaluateAlert(rule, bars, quote, fallbackReason) {
  if (rule.type === 'stop_below' && isIntradayQuote(quote)) {
    return { triggered: quote.price < rule.price, basis: 'intraday', basisDate: quote.date ?? null, basisTime: quote.time ?? null };
  }
  const reason = fallbackReason === null && !quote ? null : fallbackReason ?? quote?.fallbackReason ??
    (quote?.source === 'fake' ? '模拟行情不用于盘中止损。' : '该标的未取得有效盘中行情。');
  return { triggered: bars.length ? triggered(rule, bars) : null, basis: 'close', basisDate: bars.at(-1)?.date ?? null,
    ...(rule.type === 'stop_below' && reason && { fallbackReason: reason }) };
}

export function portfolio(holdings, histories) {
  const priced = holdings.length > 0 && holdings.every(({ marketValue }) => marketValue !== null);
  const marketValue = priced ? holdings.reduce((sum, row) => sum + row.marketValue, 0) : null;
  const cost = holdings.length ? holdings.reduce((sum, row) => sum + row.costBasis, 0) : null;
  holdings.forEach((row) => { row.weight = marketValue ? row.marketValue / marketValue : null; });
  const others = histories.slice(1).map((bars) => new Map(bars.map(({ date, close }) => [date, close])));
  const replay = (histories[0] ?? []).flatMap(({ date, close }) => {
    const closes = [close, ...others.map((map) => map.get(date))];
    return closes.every((price) => price !== undefined) ? [
      { time: date, value: closes.reduce((sum, price, index) => sum + price * holdings[index].shares, 0) },
    ] : [];
  }).slice(-250);
  return { cost, marketValue, pnl: priced ? marketValue - cost : null,
    pnlPct: priced && cost ? (marketValue - cost) / cost : null, replay };
}

export function createDashboard(config, research, realtimeQuotes = async () => null, now = () => new Date()) {
  const invest = config.investRoot ?? resolve(config.root, '..');
  const vipdoc = config.vipdoc ?? join(invest, 'tdx-data', 'current', 'vipdoc');
  const alertConfig = config.alertConfig ?? resolveAlertConfig(invest);

  function session() {
    const loads = new Map();
    function load(code) {
      if (!loads.has(code)) loads.set(code, readLday(vipdoc, code));
      return loads.get(code);
    }
    const optional = async (code) => load(code).catch((error) => {
      if (error instanceof HttpError) return { file: null, bars: [] };
      throw error;
    });

    async function alerts(day, watchlist) {
      const data = await readAlertConfig(invest, alertConfig);
      const counts = { close: 0, intraday: 0 };
      const moment = marketMoment(now());
      const expectedDate = day ?? moment.expectedCloseDate;
      if (data === null) return { available: false, date: expectedDate, expectedDate, counts, count: 0, checkedRules: 0, pendingRules: 0, items: [] };
      const [held, live] = await Promise.all([activeHoldings(invest), day ? null : realtimeQuotes(watchlist)]);
      const effectiveDay = day ?? moment.date;
      const suppressed = [];
      const prices = new Map(live?.items.map((item) => [item.code, item]));
      const active = data.items.filter((item) => {
        const reason = !held ? '持仓台账待核实' : !held.has(item.code) ? '当前持仓无该股票' :
          !inPeriod(data, effectiveDay) || !inPeriod(item, effectiveDay) ? '方案不在有效期内' : null;
        if (reason) suppressed.push({ code: item.code, name: item.name, reason });
        return !reason;
      });
      const items = await Promise.all(active.map(async (item) => {
        const { bars, file } = await optional(item.code);
        const window = bars.filter(({ date }) => expectedDate && date <= expectedDate);
        const latest = window.at(-1);
        const checked = latest && latest.date === expectedDate && isTradingDay(expectedDate) &&
          latest.volume > 0 && latest.amount > 0 && (!data.dataDate || expectedDate >= data.dataDate) &&
          (!day || (moment.expectedCloseDate && day <= moment.expectedCloseDate));
        const marketQuote = prices.get(item.code);
        const quote = live?.realtime === true && (!data.dataDate || data.dataDate < moment.date) ? marketQuote : null;
        const fallback = live ? marketQuote?.fallbackReason ??
          (live.realtime ? marketQuote ? null : '该标的不在实时行情范围内。' :
            live.notice ?? '当前无实时行情。') : null;
        const rules = item.rules.map((rule) => {
          if (!inPeriod(rule, effectiveDay)) return { ...rule, triggered: null, basis: 'close', basisDate: null,
            inactive: true, fallbackReason: '规则不在有效期内' };
          const count = rule.consecutiveCloses ?? 1;
          const consecutive = rule.type !== 'add_above' || (window.length >= count &&
            window.slice(-count).every((bar, index) => bar.volume > 0 && bar.amount > 0 &&
              bar.date === tradingDayOffset(expectedDate, index + 1 - count)));
          const result = evaluateAlert(rule, checked && consecutive ? window : [], quote, fallback);
          if (result.basisDate && ![data, item, rule].every((s) => inPeriod(s, result.basisDate)))
            return { ...rule, triggered: null, basis: 'close', basisDate: null, fallbackReason: '行情日期不在规则有效期内' };
          return { ...rule, ...result, ...(result.basis === 'intraday' && { basisAsOf: live.asOf }) };
        });
        const intraday = quote && rules.some(({ basis }) => basis === 'intraday');
        return { ...item, file, date: checked ? latest.date : null, close: checked ? latest.close : null,
          ...(intraday && { intradayPrice: quote.price, intradayDate: quote.date }), rules };
      }));
      for (const { rules } of items) for (const rule of rules) if (rule.triggered) counts[rule.basis]++;
      const rules = items.flatMap(item => item.rules).filter((r) => !r.inactive);
      const checkedRules = rules.filter(rule => rule.triggered !== null).length;
      return { available: true, source: alertsFile, plan: data.source, planDate: data.dataDate,
        ...Object.fromEntries(validityFields.filter((k) => data[k]).map((k) => [k, data[k]])),
        holdingsVerified: held !== null, suppressed,
        expectedDate, checkedRules, pendingRules: rules.length - checkedRules, date: expectedDate,
        counts, count: counts.close + counts.intraday, items };
    }

    async function lday(code, days, date, watchlist) {
      const [{ file, bars, priceScale }, checks] = await Promise.all([load(code), alerts(date, watchlist)]);
      const window = date ? bars.filter((bar) => bar.date <= date) : bars;
      const visible = days > 0 && (!date || window.at(-1)?.date === date) ? window.slice(-days) : [];
      const empty = visible.length === 0;
      const securityAlerts = checks.items.find((item) => item.code === code);
      return { code, file, priceScale, bars: visible, last: empty ? null : latestQuote(window),
        averages: movingAverages(empty ? [] : window, days), empty, ...(empty && { message: noDailyData }),
        alerts: securityAlerts?.rules ?? [], alertNote: securityAlerts?.note ?? null,
        markers: empty ? [] : await research.markers(code, visible[0].date) };
    }

    async function dashboard(watchlist) {
      const [allHoldings, risk, checks, paper, scan] = await Promise.all([
        readHoldings(invest),
        readRisk(invest),
        alerts(null, watchlist),
        research.paper(),
        readScan({ ...config, vipdoc }, now()),
      ]);
      const ledger = allHoldings.filter((row) => numeric(row['股数']) !== 0);
      const histories = await Promise.all(ledger.map((row) => optional(row['代码'])));
      const holdings = await Promise.all(ledger.map(async (row, index) => {
        const code = row['代码'];
        const shares = numeric(row['股数']);
        const cost = numeric(row['成本']);
        if (shares === null || cost === null || shares <= 0 || cost <= 0) {
          throw new HttpError(422, '持仓 CSV 的成本或股数无效。');
        }
        const { bars, file } = histories[index];
        const quote = latestQuote(bars);
        const marketValue = quote ? quote.close * shares : null;
        const costBasis = cost * shares;
        const pnl = marketValue === null ? null : marketValue - costBasis;
        const diagnosisFile = /^\d{6}$/.test(code) ? join(diagnosisDir, `${code}-riskguard.md`) : null;
        const diagnosis = diagnosisFile ? await localText(invest, diagnosisFile) : null;
        const level = diagnosis?.match(/风险等级(?:结论)?[：:=＝]\s*(中高|中低|极高|低|中|高)/)?.[1];
        return { code, name: row['名称'], cost, shares, costBasis, marketValue, pnl,
          pnlPct: pnl === null ? null : pnl / costBasis, file, quote, joined: row['加入日期'],
          rules: checks.items.find((item) => item.code === code)?.rules ?? [],
          risk: risk.stocks[code] ?? null, diagnosis: level ? {
            level, file: diagnosisFile.replaceAll(sep, '/'),
            date: diagnosis.match(/行情日期[\s*|：:]*(\d{4}-\d{2}-\d{2})/)?.[1] ?? null,
          } : null };
      }));
      const selfSelected = await Promise.all(watchlist.map(async ({ key, name, addedAt }) => {
        const [exchange, code] = /^(XSHE|XSHG|XBSE):\d{6}$/.test(key) ? key.split(':') : [null, key];
        const matchingMarket = exchange !== null && watchlistMarkets[exchange] === marketFor(code);
        const { bars, file } = matchingMarket ? await optional(code) : { bars: [], file: null };
        return { key, code, name, addedAt, file, quoteCode: matchingMarket ? code : null, quote: latestQuote(bars),
          history: bars.slice(-24).map(({ close }) => close) };
      }));
      const portfolioSummary = portfolio(holdings, histories.map(({ bars }) => bars));
      const empty = ![...holdings, ...selfSelected].some(({ quote }) => quote);
      return { date: latestDate(holdings.map(({ quote }) => quote?.date)),
        empty, ...(empty && { message: noDailyData }),
        holdings, watchlist: selfSelected, portfolio: portfolioSummary, risk: { date: risk.date, values: risk.values },
        alerts: checks, counts: checks.counts, scan, paper: {
          count: paper.tradesAvailable ? paper.trades.length : null,
          date: latestDate(paper.trades.map(({ date }) => date)) ?? paper.date,
          last: paper.trades.at(-1) ?? null,
          signals: (paper.report?.markdown.match(/^## 今日信号\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '')
            .split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2)),
          report: paper.report && { file: paper.report.file, date: paper.report.date },
        } };
    }

    return { dashboard, alerts, lday };
  }

  return session;
}

async function readScan(config, stamp) {
  const directory = config.screenerDir;
  try {
    const result = await latestScreener(directory, true);
    if (await dailyRankingBlock(config, stamp, result)) return null;
    return { count: result.rows.length, date: result.dataDate, file: result.file, success: true, weights: result.weights };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    const { runs: [run] } = await screenerRuns(directory, true);
    return run && !(await dailyRankingBlock(config, stamp, run)) ?
      { count: run.count, date: run.dataDate, success: run.success, file: run.file } : null;
  }
}

async function readRisk(root) {
  const [values, contributions, weights, volatility] = await Promise.all(
    ['var_cvar', 'contributions', 'weights', 'volatility']
      .map(async (name) => csv(await localText(root, join(riskDir, `${name}.csv`)))),
  );
  const stocks = Object.create(null);
  for (const row of contributions) {
    (stocks[row['代码']] ??= {}).contribution = numeric(row['方差贡献占比']);
  }
  for (const row of weights) {
    Object.assign(stocks[row['代码']] ??= {}, {
      parity: numeric(row['风险平价']), inverse: numeric(row['波动率倒数']), minimum: numeric(row['最小方差']),
    });
  }
  for (const row of volatility) {
    Object.assign(stocks[row['代码']] ??= {}, { date: row['估值日'], garch: numeric(row.GARCH预测日波动),
      realized: numeric(row['近60日已实现日波动']), status: row['状态'] });
  }
  return { stocks, values, date: latestDate(volatility.map((row) => row['估值日'])) };
}
