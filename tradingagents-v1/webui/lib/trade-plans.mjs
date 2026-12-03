import { dirname, join } from 'node:path';
import { adjustDailyWindow } from './adjust.mjs';
import { marketMoment, tradingCalendar, tradingDayOffset } from './calendar.mjs';
import { checkDailyReadiness, dailyWaitingMessage } from './daily-readiness.mjs';
import { computeIndicators, sma } from './indicators.mjs';
import { marketFor, readLday } from './lday.mjs';
import { localText } from './research-files.mjs';
import { latestScreener } from './screener.mjs';
import { industryFor, readIndustryConfig, readStrategyNotes, readTradeLimits, strategyNoteText } from './trade-config.mjs';

const method = '按最新榜单前20名筛选沪深主板和创业板。放量突破和趋势回踩采用以信号日为基准的通达信前复权日线，处理已核实口径的派现和送转。量比为当日量除以含当天的20日均量，RSI14和ATR14采用Wilder平滑。新股票池及数据口径未经组合回测，榜单分数是因子得分。次一交易日开盘后5分钟内以正式开盘价核对，估算止损距离取2倍ATR与参考价8%的较小值，止盈取两倍止损距离。';
const stock = /^(?:60[0135]|00[0123]|30[01])\d{3}$/;
const positive = (value) => Number.isFinite(value) && value > 0;
const fen = (price) => Math.round((price + Number.EPSILON) * 100);
const decimals = (n) => Number(n.toFixed(4));
const mean = (bars, key) => bars.reduce((sum, b) => sum + b[key], 0) / bars.length;
const marketTime = (day, hhmm) => Date.parse(day + 'T' + hhmm + ':00+08:00');
const activeBar = (bar) => positive(bar?.amount) && positive(bar?.volume);

function limits(code, reference) {
  const percent = code.startsWith('30') ? 20 : 10;
  return { upper: Math.round(fen(reference) * (100 + percent) / 100) / 100,
    lower: Math.round(fen(reference) * (100 - percent) / 100) / 100 };
}

export function riskPrices(price, atr) {
  const distance = Math.min(2 * atr, price * 0.08);
  return { stop: fen(price - distance) / 100, target: fen(price + 2 * distance) / 100 };
}

export function evaluatePlanOpen(plan, quote, { requireReference = true } = {}) {
  const { open, prevClose, upperLimit, lowerLimit } = quote ?? {};
  const result = { status: 'unverified', open: positive(open) ? open : null, stop: null, target: null };
  if (!stock.test(plan?.code ?? '') || ![plan?.stop, plan?.entryCap, plan?.atr14, plan?.signalClose, open].every(positive)) {
    return { ...result, reason: '缺少有效计划或当日正式开盘价。' };
  }
  if (requireReference && !positive(prevClose)) return { ...result, reason: '缺少当行情日的前收参考价。' };
  if (positive(prevClose) && fen(prevClose) !== fen(plan.signalClose)) {
    return { ...result, reason: '前收参考价与信号收盘价不一致，需核查除权除息或行情口径。' };
  }
  if ([upperLimit, lowerLimit].some((v) => v != null && !positive(v)) ||
      (upperLimit != null && upperLimit <= plan.signalClose) || (lowerLimit != null && lowerLimit >= plan.signalClose)) {
    return { ...result, reason: '行情涨跌停价与参考价冲突。' };
  }
  const { upper, lower } = limits(plan.code, plan.signalClose);
  if (open >= (upperLimit ?? upper) || open <= (lowerLimit ?? lower)) {
    return { ...result, status: 'skipped', reason: '开盘触及或越过涨跌停边界，放弃当日计划。' };
  }
  if (open > plan.entryCap || open <= plan.stop) {
    return { ...result, status: 'skipped', reason: open > plan.entryCap ? '正式开盘价高于开盘上限，放弃追价。' : '开盘已到达或跌破预估止损，计划失效。' };
  }
  return { ...result, status: 'eligible', ...riskPrices(open, plan.atr14),
    reason: '正式开盘价符合计划区间，止损和目标以此开盘价重算。' };
}

function planItem(row) {
  return { code: row.code, name: row.name, rank: row.rank, score: row.total, strategy: null, state: 'unavailable',
    reason: '', signalClose: null, entryCap: null, stop: null, target: null, atr14: null, metrics: null, replay: null, adjustment: null };
}

function windowProblem(bars, code) {
  if (bars.length < 251) return '信号日前的日线少于250根。';
  const recent = bars.slice(-70);
  for (const [index, b] of recent.entries()) {
    if (!activeBar(b)) return '近70根日线存在停牌或缺少有效量额。';
    if (!index) continue;
    const previous = recent[index - 1];
    if (tradingDayOffset(previous.date, 1) !== b.date) return '近70根日线有交易日缺口，需核对停复牌或数据完整性。';
    const bounds = limits(code, previous.close);
    if (b.low < bounds.lower - 0.011 || b.high > bounds.upper + 0.011) {
      return '日线出现异常价格断点，需核对除权除息、特殊交易状态或数据质量。';
    }
  }
  return null;
}

function signalMetrics(bars) {
  const bar = bars.at(-1);
  const prev = bars.at(-2);
  const recent = bars.slice(-251);
  const { ma, rsi } = computeIndicators(recent, { names: ['ma', 'rsi'], params: { ma: [20, 60], rsi: [14] } });
  const tr = recent.map((b, i) => {
    const prior = recent[i - 1]?.close ?? b.close;
    return Math.max(b.high - b.low, Math.abs(b.high - prior), Math.abs(b.low - prior));
  });
  const metrics = { ma20: ma[20].at(-1), ma60: ma[60].at(-1), previousHigh20: Math.max(...bars.slice(-21, -1).map((b) => b.high)),
    volumeRatio: bar.volume / mean(bars.slice(-20), 'volume'), rsi14: rsi[14].at(-1), turnover20: mean(bars.slice(-20), 'amount'),
    atr14: sma(tr, 14, 1).at(-1), changePct: 100 * (bar.close / prev.close - 1) };
  const { ma20, ma60, previousHigh20, volumeRatio, rsi14 } = metrics;
  const trend = bar.close > ma20 && ma20 > ma60;
  const breakout = trend && ma20 > ma[20].at(-6) && bar.close > previousHigh20 && volumeRatio >= 1.5 && metrics.changePct < 9.5;
  const pullback = trend && ma60 > ma[60].at(-11) && prev.low <= ma[20].at(-2) * 1.01 &&
    bar.close > bar.open && rsi14 >= 40 && rsi14 <= 65;
  return { metrics, breakout, pullback };
}

export function analyzePlan(row, allBars, context, adjusted) {
  const item = planItem(row);
  const { dataDate, validOn, expired, allowReplay } = context;
  if (!stock.test(row.code) || row.key?.slice(0, 4) !== ({ sh: 'XSHG', sz: 'XSHE' })[marketFor(row.code)] ||
      /ST|退|^(XD|XR|DR)/i.test(row.name)) return { ...item, reason: '超出策略股票范围或名称含风险、除权除息标记。' };
  const last = allBars.findLast((b) => b.date <= dataDate);
  if (last?.date !== dataDate) return { ...item, reason: '缺少榜单当日的本地日线。' };
  if (!positive(row.close) || fen(last.close) !== fen(row.close)) return { ...item, reason: '榜单与本地日线收盘价不一致。' };
  item.signalClose = last.close;
  item.adjustment = adjusted?.adjustment ?? null;
  const bars = adjusted?.bars ?? allBars.filter((b) => b.date <= dataDate);
  const problem = windowProblem(bars, row.code);
  if (problem) return { ...item, reason: problem };
  const { metrics, breakout, pullback } = signalMetrics(bars);
  item.metrics = Object.fromEntries(Object.entries(metrics).map(([key, val]) => [key, decimals(val)]));
  item.atr14 = metrics.atr14;
  if (metrics.turnover20 < 100_000_000 || !positive(metrics.atr14)) return { ...item, state: 'watch', reason: '20日均成交额不足1亿元或ATR14无有效波幅。' };
  if (!breakout && !pullback) {
    const trend = last.close > metrics.ma20 && metrics.ma20 > metrics.ma60;
    const reason = trend ? '趋势向上，突破或回踩确认条件尚未同时满足。' : '收盘、MA20与MA60尚未形成所需多头排列。';
    return { ...item, state: 'watch', reason };
  }
  item.strategy = breakout ? '放量突破' : '趋势回踩';
  item.entryCap = Math.floor(fen(last.close) * 105 / 100) / 100;
  Object.assign(item, riskPrices(last.close, metrics.atr14));
  if (item.stop >= last.close || item.target <= last.close) return { ...item, state: 'watch', reason: '风险距离小于可区分的价位。' };
  const evidence = breakout ? ('收盘突破前20日高点' + metrics.previousHigh20.toFixed(2) + '，量比' + metrics.volumeRatio.toFixed(2) + '。') :
    ('前一日回踩MA20，当日收阳并站回MA20，RSI14为' + metrics.rsi14.toFixed(1) + '。');
  const next = allowReplay && allBars.find((b) => b.date === validOn);
  if (next) {
    const { lower, upper } = limits(row.code, last.close);
    let check;
    if (!activeBar(next) || next.low < lower - 0.011 || next.high > upper + 0.011) {
      check = { status: 'unverified', open: null, stop: null, target: null,
        reason: '当日缺少有效成交，或价格超出常规限幅，需核对除权和交易状态。' };
    } else {
      check = evaluatePlanOpen(item, { open: next.open }, { requireReference: false });
    }
    return { ...item, state: 'replay', reason: evidence + '历史日线核对，不代表实际成交。',
      replay: { ...check, date: validOn, reason: check.reason + ' 仅按未复权日线模拟，未核对当日除权参考价、盘口及成交。' } };
  }
  let timing = '仅在指定交易日核对正式开盘价。';
  if (expired) timing = allowReplay ? '开盘提醒窗口已结束，缺少该日完整K线，无法回放。' : '开盘提醒窗口已结束，等待完整收盘日线核对。';
  return { ...item, state: expired ? 'expired' : 'planned', reason: evidence + timing };
}

export async function buildTradePlans(config, now = new Date()) {
  const dir = config.tradeConfigDir;
  const tradeLimits = readTradeLimits(dir);
  const strategyNotes = readStrategyNotes(dir);
  const { map: industries, industrySource } = readIndustryConfig(dir);
  const base = { dataDate: null, generatedAt: null, validOn: null, status: 'unavailable', method, tradeLimits, industrySource, items: [] };
  const calendar = config.calendar ?? tradingCalendar;
  const calendarState = calendar.calendarStatus();
  if (calendarState.status !== 'ready') return { ...base, calendar: calendarState, message: calendarState.message };
  let scan, run;
  try {
    scan = await latestScreener(config.screenerDir, true);
    Object.assign(base, { dataDate: scan.dataDate, generatedAt: scan.generatedAt });
    run = JSON.parse(await localText(config.screenerDir, join(dirname(scan.file), 'run.json'), true));
  } catch { return { ...base, message: '未读取到可验证的榜单及运行记录。' }; }
  const { dataDate, generatedAt } = scan;
  const { date: validOn, ...next } = calendar.resolveTradingDay(dataDate, 1);
  base.validOn = validOn;
  if (next.status !== 'ready') return { ...base, calendar: next,
    message: `${next.message}。${dataDate} 信号日无法确认下一交易日，未生成次日计划。` };
  if (!calendar.isTradingDay(dataDate) || !validOn) return { ...base, message: '交易日历未能确认信号日或有效交易日。' };
  if (run?.fixture !== false || run.dataDate !== dataDate || !run.success || run.generatedAt !== generatedAt ||
      scan.status !== 'success' || scan.sourceDates?.price !== dataDate ||
      Object.values(scan.sourceDates).some((date) => date && date > dataDate)) {
    return { ...base, message: '榜单来源、数据日期或运行状态未达到正式信号条件。' };
  }
  const published = Date.parse(generatedAt);
  if (published < marketTime(dataDate, '15:00') || published >= marketTime(validOn, '09:30') || published > +now) {
    return { ...base, message: '榜单必须在信号日收盘后、下一交易日开盘前已经生成。' };
  }
  const expired = +now >= marketTime(validOn, '09:35');
  // 跨过北京时间零点后，仍须核对即将生效的信号，历史复盘继续使用已归档数据。
  const { date: today, time } = marketMoment(now, calendar);
  if (!expired || dataDate === today || (validOn === today && time < '15:00:00')) {
    const readiness = await checkDailyReadiness(config, dataDate);
    if (!readiness.ready) return { ...base, status: 'waiting', validOn: null, readiness, message: dailyWaitingMessage };
  }
  base.runId = /(?:^|[\\/])runs[\\/]([\da-f]{32})[\\/]top\d+\.json$/i.exec(scan.file)?.[1] ?? null;
  if (scan.shadowRanking) base.shadowRanking = scan.shadowRanking;
  const context = { dataDate, validOn, expired, allowReplay: +now >= marketTime(validOn, '15:00') };
  const items = await Promise.all(scan.rows.slice(0, 20).map(async (row) => {
    let item;
    try {
      const { bars } = await readLday(config.vipdoc, row.code);
      const end = bars.findLastIndex((b) => b.date <= dataDate) + 1;
      const start = Math.max(0, end - 251);
      let adjusted;
      if (bars[end - 1]?.date === dataDate && end - start === 251) {
        let prior = start - 1;
        while (prior >= 0 && !activeBar(bars[prior])) prior--;
        adjusted = await adjustDailyWindow(config.tdxCw, row.code, bars.slice(start, end), bars[prior]);
      }
      item = analyzePlan(row, bars, context, adjusted);
    } catch { item = { ...planItem(row), reason: '本地日线缺失、损坏或不可读。' }; }
    const note = strategyNotes[item.strategy] ?? null;
    return { ...item, industry: industryFor(industries, item.code), note,
      noteText: item.strategy && !note ? strategyNoteText(item.strategy, note) : null };
  }));
  const plans = items.filter((i) => i.state === 'planned').length;
  return { ...base, status: expired ? 'expired' : 'ready', items, message: expired ?
    '该榜单的下一交易日开盘提醒窗口已结束，请查看最新收盘榜单。' :
    (plans ? '有' + plans + '只符合收盘条件，等待有效日正式开盘核对。' : '本轮没有通过全部条件的开盘计划。') };
}
