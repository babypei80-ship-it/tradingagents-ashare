import { legacySymbol } from './market.mjs';
import { areaChart, candles, clearChart, updatePriceLines } from './spider-charts.mjs';
import { metricRows, metricValue, tradeValue } from './backtest-format.mjs';

const el = (id) => document.getElementById(id);
function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value != null) element.textContent = value;
  if (className) element.className = className;
  return element;
}
function svg(tag, attributes = {}, value) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, content] of Object.entries(attributes)) element.setAttribute(name, content);
  if (value != null) element.textContent = value;
  return element;
}

const decimal = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quantity = new Intl.NumberFormat('zh-CN');
const weightFormat = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 4 });
const quotePrice = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const num = (value) => value == null ? '—' : decimal.format(value);
const yuan = (value) => value == null ? '—' : `${num(value)} 元`;
const pct = (value) => value == null ? '—' : `${num(value * 100)}%`;
const signed = (value, format) => value > 0 ? `+${format(value)}` : format(value);
const trend = (value) => value > 0 ? 'up' : value < 0 ? 'down' : '';
const errorText = (error, fallback) => error?.message || fallback;
const noDailyData = '无本地日线数据';
const asRows = (value) => Array.isArray(value) ? value : [];
const dateText = (date) => date ?? '日期无数据';
const quoteTime = (time) => String(time).padStart(6, '0').replace(/(..)(..)(..)/, '$1:$2:$3');
const liveTime = (time, asOf) => time != null ? quoteTime(time) : asOf ? clock.format(new Date(asOf)) : '时间未知';
const closeBasis = (date) => date ? `非实时，按 ${date} 收盘价` : '非实时，缺少收盘价';
function quoteBasis(quote, asOf) {
  if (quote?.source === 'fake') return '模拟数据（测试）';
  if (quote?.basis === 'snapshot') return `非实时快照 · ${dateText(quote.date)} ${liveTime(quote.time, asOf)} · 仅供查看`;
  if (quote?.source === 'cloud-snapshot') {
    return quote.basis === 'intraday' ? `实时 · 云端快照 ${liveTime(quote.time, asOf)}` :
      quote.fallbackReason || closeBasis(quote.closeDate);
  }
  if (quote?.basis === 'intraday') return `实时 · TQ 快照 ${liveTime(quote.time, asOf)}`;
  return closeBasis(quote?.closeDate);
}
const ruleBasis = (rule) => rule.triggered == null ? (rule.fallbackReason || '等待有效行情') : isIntraday(rule) ?
  `实时 · ${liveTime(rule.basisTime, rule.basisAsOf)}` : closeBasis(rule.basisDate);
const ruleReason = (rule) => rule.fallbackReason ??
  (isIntraday(rule) ? '盘中快照，收盘确认。' : '规则使用本地日线收盘价。');
function titled(element, title) {
  if (title) element.title = title;
  return element;
}
const quoteValues = (quote) => [
  quote?.price == null ? '—' : quotePrice.format(quote.price),
  node('span', signed(quote?.changePct, pct), trend(quote?.changePct)),
  quote?.volume == null ? '—' : `${quantity.format(quote.volume)} ${quote.volumeUnit}`,
  quote?.valid ? (quote.time == null ? quote.date : `${quote.date} ${quoteTime(quote.time)}`) : '—',
];
const levels = { stop_below: '收盘跌破', take_profit_zone: '减仓区间', add_above: '收盘站上' };
const isIntraday = (rule) => rule.basis === 'intraday';
const ruleLabel = (rule) => isIntraday(rule) ? '跌破止损' : (levels[rule.type] ?? rule.type);
const ruleLevel = (rule) => rule.price == null ? `${quotePrice.format(rule.low)}–${quotePrice.format(rule.high)}` : quotePrice.format(rule.price);
const intradayTrigger = '盘中预警 · 待收盘确认';
function ruleState(rule) {
  if (rule.triggered === true) return isIntraday(rule) ? intradayTrigger :
    rule.manualConfirmation ? '收盘条件触发 · 待人工确认' : '收盘确认触发';
  return rule.triggered === false ? '已检查 · 未触发' : '待检查';
}
const ruleTone = (rule) => !rule.triggered ? '' : isIntraday(rule) ? 'intraday-alert' : 'alert';
function alertTotals(rules) {
  const totals = { close: 0, intraday: 0 };
  for (const rule of rules) if (rule.triggered) totals[isIntraday(rule) ? 'intraday' : 'close']++;
  return totals;
}
const totalsText = (counts) => `收盘触发 ${counts?.close ?? 0} · 盘中预警 ${counts?.intraday ?? 0}`;
const hasTriggers = (counts) => counts?.close > 0 || counts?.intraday > 0;
function alertBases(item) {
  return [...new Map(asRows(item?.rules).map((rule) => {
    const text = `${item.code} ${item.name} · ${ruleBasis(rule)}`;
    const title = ruleReason(rule);
    return [`${text}\n${title}`, { text, title }];
  })).values()];
}
const hasAlert = (row) => asRows(row?.rules).some(({ triggered }) => triggered === true);
const quoteColumns = [
  ['price', '最新价', true], ['changePct', '涨跌幅', true], ['volume', '成交量', true],
  ['time', '行情时间', true], ['source', '来源'],
];
const holdingsColumns = [
  ['instrument', '代码 / 名称'], ['cost', '成本', true], ['shares', '股数', true], ...quoteColumns,
  ['marketValue', '市值', true], ['pnl', '浮盈亏', true], ['pnlPct', '浮盈亏率', true], ['valuation', '估值基准'],
  ['stops', '止损线'], ['otherAlerts', '其他触发'],
];
const watchColumns = [
  ['instrument', '代码 / 名称'], ...quoteColumns, ['change', '涨跌额', true], ['history', '近 24 日日线'],
];
const fileNumberColumns = [
  'date', 'start', 'end', 'sessions', 'cash', 'market_value', 'equity', 'nav', 'shares', 'price', 'fee', 'stop', 'mark', 'pnl',
  'total_return', 'annualized_return', 'max_drawdown', 'sharpe', 'trades', 'win_rate', 'profit_loss_ratio', 'open_positions',
  'buy_hold_total_return', 'buy_hold_annualized_return', 'buy_hold_max_drawdown', 'buy_hold_sharpe',
  '买入日', '卖出日', '买入价', '卖出价', '成交价', '股数', '数量', '手续费', '成交金额', '盈亏', '盈亏百分比',
];

function setCell(cell, value) {
  if (value instanceof Element) {
    cell.replaceChildren(value);
    cell.title = value.title ?? '';
  } else {
    cell.textContent = value == null || value === '' ? '—' : value;
    cell.title = '';
  }
}

function table(target, headers, rows, { empty = '无数据', numeric = [], fields = [], codes = [] } = {}) {
  const rendered = [];
  const { scrollTop, scrollLeft } = target;
  if (!rows.length) {
    target.replaceChildren(empty instanceof Element ? empty : node('p', empty, 'spider-empty'));
    return rendered;
  }
  const grid = node('table');
  const focused = target.contains(document.activeElement) ? document.activeElement.dataset.instrument : null;
  const head = grid.createTHead().insertRow();
  for (const label of headers) {
    const header = node('th', label);
    header.scope = 'col';
    head.append(header);
  }
  const body = grid.createTBody();
  const numericColumns = headers.map((header) => numeric.includes(header));
  for (const [index, cells] of rows.entries()) {
    const tr = body.insertRow();
    if (codes[index] !== undefined) tr.dataset.code = codes[index];
    const byField = new Map();
    for (const [column, value] of cells.entries()) {
      const td = tr.insertCell();
      setCell(td, value);
      if (numericColumns[column]) td.classList.add('num');
      if (fields[column]) {
        td.dataset.field = fields[column];
        byField.set(fields[column], td);
      }
    }
    rendered.push({ tr, byField });
  }
  target.replaceChildren(grid);
  if (focused) [...target.querySelectorAll('[data-instrument]')]
    .find((button) => button.dataset.instrument === focused)?.focus({ preventScroll: true });
  target.scrollTop = scrollTop;
  target.scrollLeft = scrollLeft;
  return rendered;
}

function sameRowKeys(previous, next) {
  return previous?.length === next.length && next.every((key, index) => key === previous[index]);
}

const gainsColumn = /盈亏|涨跌|^pnl$|(?:^|_)return$|回报|收益/;
function returnCell(key, value) {
  if (!gainsColumn.test(key) || value == null || value === '' || !Number.isFinite(Number(value))) return value;
  return node('span', value, trend(Number(value)));
}
const formattedCell = ({ text, color }) => color ? node('span', text, color) : text;

function fileTable(id, rows, empty, cell = returnCell) {
  const keys = [...new Set(rows.flatMap(Object.keys))];
  table(el(id), keys, rows.map((row) => keys.map((key) => cell(key, row[key]))), { empty, numeric: fileNumberColumns });
}

function spark(values) {
  const graphic = svg('svg', { class: `spider-spark ${trend(values.at(-1) - values[0])}`, viewBox: '0 0 62 22',
    'aria-hidden': 'true' });
  if (values.length < 2) return '—';
  const low = Math.min(...values);
  const range = Math.max(...values) - low;
  graphic.append(svg('polyline', { points: values.map((value, i) =>
    `${i * 62 / (values.length - 1)},${range ? 20 - (value - low) / range * 18 : 11}`).join(' ') }));
  return graphic;
}

function topology(data) {
  const root = el('spider-map');
  const center = { x: 440, y: 188 };
  const holdings = data.holdings.map((row) => ({ ...row, held: true }));
  const codes = new Set(holdings.map(({ code }) => code));
  const watched = data.watchlist.filter(({ code }) => !codes.has(code));
  const points = [];
  function ring(items, rx, ry, offset) {
    items.forEach((row, index) => {
      const angle = -Math.PI / 2 + (index + offset) * 2 * Math.PI / items.length;
      points.push({ row, x: center.x + rx * Math.cos(angle), y: center.y + ry * Math.sin(angle) });
    });
  }
  ring(holdings, 241, 105, 0);
  ring(watched, 356, 143, .5);
  const elements = [
    svg('ellipse', { cx: center.x, cy: center.y, rx: 241, ry: 105, class: 'spider-ring' }),
    svg('ellipse', { cx: center.x, cy: center.y, rx: 356, ry: 143, class: 'spider-ring' }),
  ];
  for (const { row, x, y } of points) {
    const connection = { x1: center.x, y1: center.y, x2: x, y2: y, pathLength: 100 };
    const value = row.risk?.contribution;
    const contribution = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    const width = 1 + contribution * 7;
    elements.push(svg('line', { ...connection, class: 'spider-wire', 'stroke-width': width }),
      svg('line', { ...connection, class: 'spider-laser', 'stroke-width': width }));
  }
  elements.push(svg('rect', { x: 387, y: 163, width: 106, height: 50, class: 'spider-core' }),
    svg('text', { x: center.x, y: 183 }, '组合'),
    svg('text', { x: center.x, y: 202 }, `${holdings.length} 只持仓`));
  for (const { row, x, y } of points) {
    const mark = svg('rect', { x: x - 6, y: y - 6, width: 12, height: 12,
      class: `spider-node ${row.held && hasAlert(row) ? 'alert' : ''}` });
    mark.append(svg('title', {}, `${row.name} ${row.code} · ${row.held ? '持仓' : '自选'}`));
    elements.push(mark, svg('text', { x, y: y + 26 }, row.code),
      svg('text', { x, y: y - 14, class: `spider-float ${trend(row.pnl)}` },
        row.pnl == null ? row.name ?? row.code : signed(row.pnl, yuan)));
  }
  root.replaceChildren(...elements);
}

function intelligence(data) {
  const { portfolio, holdings, scan, paper, risk, alerts } = data;
  const crowded = holdings.filter(({ weight }) => weight !== null).sort((a, b) => b.weight - a.weight)[0];
  const riskLine = risk.values.find((row) => row['方法'] === '历史模拟' && row['期限（日）'] === '1' && row['置信度（%）'] === '95');
  const diagnoses = holdings.filter(({ diagnosis }) => diagnosis);
  const metrics = [
    ['持仓总览', holdings.length ? `${holdings.length} 只 · ${yuan(portfolio.marketValue)}` : '无数据',
      'watchlist/holdings.csv · 本地日线', data.date],
    ['全市场扫描', scan ? (scan.success ? `${scan.count} 只入选` : `上次扫描未完成 · ${scan.count} 只入选`) : '无数据',
      scan ? `screener/output/${scan.file}` : 'screener/output/latest.json', scan?.date],
    ['个股诊断', diagnoses.length ? diagnoses.map((row) => `${row.name} ${row.diagnosis.level}`).join(' · ') : '无数据',
      'reports/holdings-diagnosis/*-riskguard.md', diagnoses[0]?.diagnosis.date],
    ['情绪', '无数据', '来源文件无数据', null],
    ['仓位', crowded ? `${crowded.name} ${pct(crowded.weight)} / ${pct(crowded.risk?.parity)}` : '无数据',
      '当前 / 风险平价 · holdings.csv · weights.csv', risk.date],
    ['模拟成交', paper.count === null ? '无数据' : `${paper.count} 笔`,
      paper.count ? 'paper/indicator_etf/trades.csv' : 'paper/indicator_etf/trades.csv · nav.csv', paper.date],
    ['风险(VaR)', riskLine ? `历史 1 日 95% · ${yuan(Number(riskLine['VaR金额（元）']))}` : '无数据',
      'holdings_risk/var_cvar.csv', risk.date],
  ];
  const radar = node('article');
  radar.id = 'spider-alert-radar';
  renderAlertRadar(radar, alerts);
  el('spider-intel').replaceChildren(...metrics.map(([label, value, source, date]) => {
    const card = node('article');
    const details = node('small', `${source} · `);
    details.append(node('span', dateText(date), date ? 'num' : ''));
    card.append(node('h2', label), node('strong', value, /\d/.test(value) ? 'num' : ''), details);
    return card;
  }), radar);
  return riskLine;
}

function renderAlertRadar(card, alerts) {
  const hasRules = asRows(alerts?.items).some(item => asRows(item?.rules).length > 0);
  const details = asRows(alerts?.items).flatMap(alertBases).map(({ text, title }) => titled(node('small', text), title));
  const source = node('small', 'config/alerts.json · ');
  source.append(node('span', dateText(alerts.date), alerts.date ? 'num' : ''));
  card.replaceChildren(node('h2', '告警雷达'),
    node('strong', hasRules ? totalsText(alerts.counts) : '无规则', hasTriggers(alerts.counts) ? 'num alert' : 'num'),
    source, ...(alerts.pendingRules ? [node('small', `${alerts.pendingRules} 条规则仍待检查`)] : []), ...details);
}

const planStates = {
  planned: '等待开盘条件', watch: '观察', expired: '已到期', replay: '历史开盘核对', unavailable: '待补数据',
};
const deliveryStates = {
  submitted: '已提交 Windows 通知', failed: '系统通知提交失败', unsupported: '系统通知不可用',
  recorded: '仅记入提醒中心', pending: '通知投递待确认',
  sending: '正在提交', expired: '超过补发时限', uncertain: '提交结果未知，请核对通知中心',
};
const eventBasis = { open: '开盘确认', intraday: '盘中预警', close: '收盘确认' };
const pendingReasons = { 'ma20-break': '趋势破位', expiry: '持满20个交易日到期' };
function paperExitText(position) {
  if (!position) return '—';
  const { pendingExit, exitDate, exitPrice, exitReason, exitSignal, exitBlocked, suspensionGap } = position;
  const details = exitDate ? [exitDate, yuan(exitPrice), exitReason, exitSignal?.alsoExpired && '同日也到期'] :
    pendingExit ? [`${pendingExit.signalDate} 收盘`, pendingReasons[pendingExit.reason], '待次日开盘退出',
      pendingExit.alsoExpired && '同日也到期'] : [];
  if (exitBlocked) details.push(`${exitBlocked.date} ${exitBlocked.reason}，已顺延`);
  if (suspensionGap) details.push(`${suspensionGap} 待停牌复核`);
  return details.filter(Boolean).join(' · ') || '—';
}
const beijingTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function timestamp(value) {
  if (!value) return '时间未知';
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? beijingTime.format(instant) : '时间未知';
}

function uncheckedAlerts(alerts, error) {
  const fallbackReason = errorText(error, '提醒读取失败，请等待下次检查。');
  const items = asRows(alerts?.items).map((item) => ({ ...item, date: null, close: null, rules: asRows(item?.rules).map((rule) => ({
    ...rule, basis: 'close', basisDate: null, basisTime: null, basisAsOf: null, triggered: null, fallbackReason,
  })) }));
  return { ...alerts, items, date: null, count: 0, counts: { intraday: 0, close: 0 }, checkedRules: 0,
    pendingRules: items.reduce((sum, item) => sum + item.rules.length, 0) };
}

function renderHoldingChecks(alerts) {
  const entries = asRows(alerts?.items).flatMap((item) => asRows(item?.rules).map((rule) => ({ item, rule })));
  const checked = alerts.checkedRules ?? entries.filter(({ rule }) => typeof rule.triggered === 'boolean').length;
  const pending = alerts.pendingRules ?? (entries.length - checked);
  el('trade-holding-count').textContent = `持仓规则 · 已检查 ${checked} 条 · 待检查 ${pending} 条 · ${totalsText(alerts.counts)}` +
    (alerts.expectedDate ? ` · 应查收盘日 ${alerts.expectedDate}` : '');
  const rows = entries.map(({ item, rule }) => {
    const shares = rule.shares == null ? '见方案' : `${quantity.format(rule.shares)} 股`;
    const condition = rule.consecutiveCloses > 1 ? `连续 ${rule.consecutiveCloses} 日` : '';
    const basis = rule.triggered == null ? (rule.fallbackReason || '等待有效行情') :
      isIntraday(rule) ? `${rule.basisDate || ''} ${liveTime(rule.basisTime, rule.basisAsOf)} · 盘中` :
      `${dateText(rule.basisDate)} · 收盘`;
    return [`${item.name} ${item.code}`, [ruleLabel(rule), ruleLevel(rule), condition].filter(Boolean).join(' '),
      node('span', ruleState(rule), ruleTone(rule)), basis, shares, rule.manualConfirmation || '—'];
  });
  table(el('trade-holding-rules'), ['持仓', '规则 / 价格（元）', '检查结果', '判定依据', '方案参考股数', '人工确认条件'],
    rows, { empty: alerts.available === false ? '持仓提醒配置不可用。' : '当前没有配置持仓规则。' });
}

function planCard(item, openChart) {
  const card = node('article', null, 'trade-plan-card');
  card.dataset.state = item.state;
  const heading = node('div', null, 'trade-plan-heading');
  heading.append(node('h3', item.name || item.code), node('span', planStates[item.state] || '待核对', 'trade-plan-state'));
  const identity = [item.code, item.rank == null ? null : `榜单第 ${item.rank} 名`,
    item.score == null ? null : `${num(item.score)} 分`, item.strategy, `申万一级 ${item.industry || '行业未知'}`].filter(Boolean);
  card.append(heading, node('small', identity.join(' · ')), node('p', item.reason || '暂无信号说明。'));
  if (item.adjustment?.status === 'unavailable') card.append(node('p', item.adjustment.reason, 'alert'));
  if (item.strategy) card.append(node('p', item.note?.text || item.noteText || '回测说明配置缺失',
    item.note?.negative || (!item.note && item.strategy === '趋势回踩') ? 'alert' : ''));
  if (['planned', 'replay', 'expired'].includes(item.state) && [item.entryCap, item.stop, item.target].some(Number.isFinite)) {
    const prices = node('dl', null, 'trade-plan-prices');
    for (const [label, value] of [['开盘买入上限', item.entryCap], ['参考止损', item.stop], ['参考止盈', item.target]]) {
      const field = node('div');
      field.append(node('dt', label), node('dd', yuan(value), 'num'));
      prices.append(field);
    }
    card.append(prices);
    if (item.state === 'planned') card.append(node('p', '有效日 09:30–09:35 监控买点（北京时间，09:35 起到期）。正式开盘价须高于参考止损，且不超过买入上限。开盘触及涨跌停时跳过。'));
  }
  if (item.replay) {
    const result = { eligible: '开盘条件满足', skipped: '跳过', unverified: '待核对' }[item.replay.status] || '待核对';
    const fields = [item.replay.date, result, item.replay.open == null ? null : `开盘 ${yuan(item.replay.open)}`,
      item.replay.stop == null ? null : `止损参考 ${yuan(item.replay.stop)}`,
      item.replay.target == null ? null : `止盈参考 ${yuan(item.replay.target)}`, item.replay.reason];
    card.append(node('p', `历史核对 · ${fields.filter(Boolean).join(' · ')}`, 'trade-plan-replay'));
  }
  if (Number.isFinite(item.signalClose)) card.append(node('small', `信号日收盘 ${yuan(item.signalClose)}`));
  if (item.research) {
    const r = item.research, details = node('details', null, 'trade-details');
    const label = [`所处行业（财报数据，仅展示） ${r.industry || '行业待核'}`,
      Number.isInteger(r.industryPlanCount) ? `同行计划 ${r.industryPlanCount} 只` : null];
    details.append(node('summary', label.filter(Boolean).join(' · ') + '｜估值与持仓关联'));
    details.append(node('p', `年化市盈率 ${num(r.annualizedPe)} 倍 · 滚动市盈率 ${num(r.ttmPe)} 倍 · 价格日 ${r.valuationDate || '待核'}`));
    details.append(node('p', `每股收益 ${yuan(r.eps)} · 每股经营现金流 ${yuan(r.cashFlowPerShare)} · 报告期 ${r.reportDate || '待核'} · 公告日 ${r.disclosedOn || '待核'}`));
    if (item.shadowRank) details.append(node('p', `研究评分排名第 ${item.shadowRank} 名`));
    if (r.alreadyHeld) details.append(node('p', '持仓台账中已持有此股。'));
    for (const [title, peer] of [['候选', r.relatedCandidate], ['持仓', r.relatedHolding]]) {
      if (peer) details.append(node('p', `与${title}中 ${peer.name}（${peer.code}）的 60 日收益相关系数 ${peer.correlation.toFixed(3)}`));
    }
    for (const note of asRows(r.notes)) details.append(node('small', note));
    card.append(details);
  }
  const symbol = legacySymbol(item.code);
  if (symbol) {
    const link = node('button', '查看日 K 线', 'trade-chart-link');
    link.type = 'button';
    link.setAttribute('aria-label', `查看 ${item.name || item.code} 日 K 线`);
    link.addEventListener('click', () => openChart(symbol));
    card.append(link);
  }
  return card;
}

function renderTradeLimits(limits) {
  const block = el('trade-plan-limits');
  block.hidden = !limits;
  block.replaceChildren();
  if (!limits) return;
  const fields = [['maxDailyEntries', '每日买点'], ['maxPerIndustry', '同行业'], ['maxOpenPositions', '同时在仓'],
    ['positionWeight', '单只权重']];
  const list = node('ul');
  const summary = [];
  for (const [key, label] of fields) {
    const field = limits[key];
    const value = key === 'positionWeight' ? weightFormat.format(field.value) : `最多 ${field.value} 只`;
    summary.push(`${label} ${value}`);
    list.append(node('li', `${label} ${value}（${field.status}）。${field.note}`));
  }
  block.append(node('p', `观察上限（待验证） · ${summary.join(' · ')}`));
  if (limits.message) block.append(node('p', limits.message, 'alert'));
  const detail = node('details');
  detail.append(node('summary', '查看上限口径'), list);
  block.append(detail);
}

function renderTradePlans(result, openChart) {
  const items = asRows(result.items);
  const active = items.filter((item) => item.state === 'planned');
  const states = { ready: '计划已生成', expired: '计划已到期', waiting: '等待日线', unavailable: '暂无可用计划' };
  const meta = [states[result.status] || '计划状态待核对', result.dataDate && `信号日 ${result.dataDate}`,
    result.validOn && `仅 ${result.validOn} 的开盘有效`, items.length ? `${active.length} 只等待开盘条件` : null];
  el('trade-plan-meta').textContent = meta.filter(Boolean).join(' · ');
  const readiness = result.readiness ?? result.refresh?.readiness;
  const counts = readiness?.ready === false ? asRows(readiness.counts).map(({ market, count, min }) =>
    `${market} 文件数 ${count ?? '不可读'}/${min}`).join('、') : '';
  const notices = [result.message, result.refresh?.message, result.refresh?.detail, readiness?.configNote,
    ...asRows(readiness?.issues).filter(issue => !issue.includes('文件数')), counts];
  el('trade-plan-notice').textContent = [...new Set(notices.filter(Boolean))].join('　');
  const industries = Object.entries(result.contextSummary?.industryCounts ?? {}).sort((a, b) => b[1] - a[1]);
  const overlap = result.shadowRanking;
  const source = result.industrySource;
  el('trade-exposure').textContent = [source && `限额行业采用${source.classification}（${source.file}${source.asOf ? '，截至 ' + source.asOf : ''}）。`,
    industries.length && '所处行业分布（财报数据，仅展示） · ' + industries.map(([k, n]) => k + ' ' + n + ' 只').join('，'),
    overlap && `研究评分仅用单日涨幅衡量动量，前 ${items.length} 名与正式榜重合 ${overlap.overlap} 只，可比样本 ${overlap.universe} 只。`,
    result.contextNote].filter(Boolean).join('　');
  if (overlap) {
    for (const item of items) item.shadowRank = overlap.officialRanks?.[item.code];
  }
  renderTradeLimits(result.tradeLimits);
  const ordered = [...active, ...items.filter((item) => item.state !== 'planned')];
  const container = el('trade-plan-list');
  const moreOpen = el('trade-plan-more')?.open ?? false;
  if (!ordered.length) {
    container.replaceChildren(node('p', '目前没有可展示的候选股。', 'spider-empty'));
  } else {
    const grid = node('div', null, 'trade-plan-grid');
    grid.append(...ordered.slice(0, 3).map((item) => planCard(item, openChart)));
    container.replaceChildren(grid);
    if (ordered.length > 3) {
      const more = node('details', null, 'trade-details');
      more.id = 'trade-plan-more';
      more.open = moreOpen;
      const extra = node('div', null, 'trade-plan-grid');
      extra.append(...ordered.slice(3).map((item) => planCard(item, openChart)));
      more.append(node('summary', `展开其余 ${ordered.length - 3} 只候选`), extra);
      container.append(more);
    }
  }
  el('trade-plan-rules').hidden = !items.length && !result.method;
  el('trade-plan-method').textContent = ['分数是原选股榜单的百分制综合评分，排名越靠前分数越高。胜率需另行回测。',
    result.method, '参考止损、止盈按信号日价格估算。历史开盘核对仅记录条件是否满足。'].filter(Boolean).join(' ');
}

function renderTradeMonitor(monitor, confirmGap) {
  const meta = [monitor.running ? '后台监控运行中' : '后台监控未运行',
    monitor.lastCheckedAt ? `最近检查 ${timestamp(monitor.lastCheckedAt)}（北京）` : '尚无检查记录',
    monitor.notification === 'windows' ? 'Windows 通知通道' : '桌面通知不可用'];
  el('trade-monitor-meta').textContent = meta.join(' · ');
  el('trade-monitor-note').textContent = [monitor.status, monitor.deliveryHealth === 'degraded' && '桌面投递需处理',
    ...asRows(monitor.notes)].filter(Boolean).join('　');
  const positions = asRows(monitor.observations);
  const openPositions = positions.filter((p) => p.status === 'open');
  const portfolio = monitor.portfolio;
  el('trade-portfolio').textContent = portfolio ? `在仓 ${portfolio.openCount} 只 · 总权重 ${pct(portfolio.openWeight)} · 已退出累计加权模拟收益 ${signed(portfolio.realizedWeightedReturn, pct)}` : '';
  el('trade-observations').hidden = !positions.length;
  el('trade-observation-count').textContent = `模拟观察仓 · 跟踪中 ${openPositions.length} 只 · 已结束 ${positions.length - openPositions.length} 只`;
  const sorted = [...openPositions, ...positions.filter((p) => p.status !== 'open')];
  table(el('trade-observation-rows'), ['标的', '状态', '建仓日', '权重', '入场参考', '参考止损', '参考目标', '最早可退出', '最近收盘', '退出记录', '模拟变动', '信号来源', '停牌复核'],
    sorted.map((p) => {
      let action = '—';
      if (p.suspensionGap && p.status === 'open') {
        action = node('button', '核实 ' + p.suspensionGap + ' 停牌');
        action.type = 'button';
        action.addEventListener('click', () => confirmGap(p));
      }
      const pending = p.pendingExit;
      return [`${p.name} ${p.code}`, p.status === 'closed' ? '已结束' :
        p.reviewRequired ? `待复核 · ${p.reviewReason || '行情口径待确认'}` : pending ? '待退出' : '跟踪中', p.entryDate,
        pct(p.weight), yuan(p.referencePrice), yuan(p.stop), yuan(p.target), p.sellableFrom,
        p.lastCloseDate ? `${p.lastCloseDate} · ${yuan(p.lastClose)}` : '待收盘数据', paperExitText(p), pct(p.changePct),
        [p.dataDate, p.strategy, p.rank ? '第' + p.rank + '名' : null, Number.isFinite(p.score) ? num(p.score) + '分' : null,
          p.entryAdjustment?.status === 'unavailable' && `入场：${p.entryAdjustment.reason}`,
          p.adjustment?.status === 'unavailable' && `MA20：${p.adjustment.reason}`]
          .filter(Boolean).join(' · ') || '旧记录无归因', action];
    }));
  const events = asRows(monitor.events).slice(0, 10);
  const list = el('trade-monitor-events');
  if (!events.length) {
    list.replaceChildren(node('li', '目前没有记录到触发事件。', 'spider-empty'));
    return;
  }
  list.replaceChildren(...events.map((event) => {
    const entry = node('li');
    const info = [event.date && `交易日 ${event.date}`, eventBasis[event.basis], event.name, event.code,
      Number.isFinite(event.price) ? yuan(event.price) : null,
      ({ local: '本地日线', 'cloud-snapshot': '云端快照', 'tdx-tq': '通达信快照' })[event.source],
      deliveryStates[event.delivery] || '投递状态未知'];
    entry.append(node('strong', event.title || '价位提醒'), node('small', info.filter(Boolean).join(' · ')),
      node('p', event.message), node('small', [`记录于 ${timestamp(event.at)}（北京）`, event.deliveryNote].filter(Boolean).join(' · ')));
    if (event.adjustment?.status === 'unavailable') entry.append(node('small', event.adjustment.reason));
    return entry;
  }));
}

export function createSpider({ request, showPage }) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let motionPreference = true;
  try { motionPreference = localStorage.getItem('ta-spider-motion') !== 'off'; } catch { /* 仅当前页面。 */ }
  let motion;
  let frame;
  let typing;
  let data;
  let homeRequest;
  let tradeRequest;
  let lastTradeRead = 0;
  let ledgerRequest = 0;
  async function loadLedger() {
    const ticket = ++ledgerRequest, selector = el('trade-ledger-date'), selected = selector.value || '';
    try {
      const query = selected ? '&date=' + encodeURIComponent(selected) : '';
      const data = await request('/api/plan-ledger?review=1' + query);
      if (ticket !== ledgerRequest) return;
      const option = (value, label) => { const part = node('option', label); part.value = value; return part; };
      selector.replaceChildren(option('', '最近归档'), ...asRows(data.availableDates).map(d => option(d, d)));
      selector.value = selected;
      const s = data.summary ?? {};
      el('trade-ledger-summary').textContent = data.available ? `${data.date} · 榜单 ${s.candidates} 只 · 有效计划 ${s.planned} 只 · 正式触发 ${s.officialTriggered} 只 · 因上限未建观察 ${s.limitSkipped ?? 0} 只 · 通知已提交 ${s.submitted} 只 · 仅延长窗口合格 ${s.shadowOnly} 只。正式窗口无轮询 ${s.unobserved} 只，缺新鲜报价 ${s.quoteMissing} 只，采样不全 ${s.partial} 只。` : '所选日期尚无已归档候选。';
      const review = data.review;
      const reviewed = new Map(asRows(review?.items).filter(row => row.group === 'official').map(row => [row.code, row]));
      table(el('trade-ledger-rows'), ['候选', '名次 / 得分', '策略', '正式窗口', '延长窗口', '首次合格 / 北京时间', '模拟观察退出'],
        asRows(data.items).map(p => {
          const first = p.firstOfficial ?? p.firstShadow;
          const exit = reviewed.get(p.code);
          return [`${p.name} ${p.code}`, [p.rank, num(p.score)].join(' / '), p.strategy || '观察',
            p.officialLabel || p.stateLabel || '待检查', p.shadowLabel || '—', first ? `${yuan(first.price)} · ${timestamp(first.at)}` : '—',
            [paperExitText(exit?.observationExit ?? p.observationExit),
              Number.isFinite(exit?.realizedNet) && `扣费模拟变动 ${signed(exit.realizedNet, pct)}`].filter(Boolean).join(' · ')];
        }), { empty: '此日暂无候选明细。' });
      el('trade-review-note').textContent = review ? review.method + ' 情景成本为买入 3、卖出 8 个基点，双边滑点各 10 个基点。' : '';
      table(el('trade-review-rows'), ['窗口', '期限', '已测 / 样本', '待到期 / 待核', '平均扣费变动', '相对沪深300（样本）', '最差收盘回撤'],
        asRows(review?.groups).map(g => [({official:'正式提醒', five:'前5分钟合格', extended:'前15分钟合格', incremental:'延长后新增'})[g.group], g.days + ' 日',
          g.measured + ' / ' + g.sample, g.pending + ' / ' + g.missing, pct(g.averageNet),
          pct(g.averageRelative) + '（' + g.relativeCount + '）', pct(g.worstDrawdown)]), { empty: '等待首批可核对的观察。' });
    } catch (error) {
      if (ticket !== ledgerRequest) return;
      el('trade-ledger-summary').textContent = errorText(error, '台账读取失败');
      el('trade-ledger-rows').replaceChildren();
      el('trade-review-rows').replaceChildren();
      el('trade-review-note').textContent = '';
    }
  }
  el('trade-ledger').addEventListener('toggle', () => { if (el('trade-ledger').open) void loadLedger(); });
  el('trade-ledger-date').addEventListener('change', () => void loadLedger());
  async function confirmGap(position) {
    const evidence = window.prompt(`核对 ${position.name} 在 ${position.suspensionGap} 全天停牌后，请填写公告标题或来源。`);
    if (!evidence?.trim()) return;
    try {
      const snapshot = await request('/api/trade-monitor/confirm-suspension', {
        observationId: position.id, date: position.suspensionGap, evidence: evidence.trim() });
      renderTradeMonitor(snapshot, confirmGap);
      monitorSignature = undefined;
    } catch (error) { el('trade-monitor-note').textContent = errorText(error, '停牌确认未保存。'); }
  }
  let planSignature;
  let monitorSignature;
  let lastAlertPoll;
  let chartData;
  let chartController;
  let visibleBars = 120;
  let indices = [];
  let manualSymbol = '';
  let oscillator = 'macd';
  let kAlertCode;
  let kAlertRules;
  let kAlertRows;
  let replay;
  let quotes = new Map();
  let localQuotes = quotes;
  let quoteTimer;
  let quoteRequest;
  let lastQuoteDate;
  let quoteError;
  let quoteAsOf;
  let quoteNotice;
  let symbolOptions;
  const marketTables = new Map();
  const instruments = new Set();
  const revisions = { mini: 0, full: 0, backtest: 0, paper: 0 };

  function effectSettings() {
    motion = motionPreference && !reduced.matches;
    document.documentElement.dataset.motion = motion ? 'on' : 'off';
    el('spider-motion').textContent = motion ? '动效 开' : '动效 关';
    el('spider-motion').setAttribute('aria-pressed', String(motion));
    el('spider-motion').disabled = reduced.matches;
    el('spider-motion').title = reduced.matches ? '已启用系统减少动态效果设置' : '';
    if (!motion && replay) animateDisplay();
  }
  effectSettings();
  reduced.addEventListener('change', effectSettings);
  el('spider-motion').addEventListener('click', () => {
    motionPreference = !motionPreference;
    try { localStorage.setItem('ta-spider-motion', motionPreference ? 'on' : 'off'); } catch { /* 仅当前页面。 */ }
    effectSettings();
  });

  const tick = () => { el('spider-clock').textContent = clock.format(new Date()); };
  tick();
  setInterval(tick, 1000);

  function animateDisplay() {
    cancelAnimationFrame(frame);
    clearInterval(typing);
    const { balance, logs } = replay;
    const money = el('spider-balance');
    const terminal = el('spider-terminal');
    terminal.replaceChildren();
    money.textContent = num(balance);
    if (!motion || el('dashboard-page').hidden) {
      terminal.replaceChildren(...logs.map(({ text, tone, title }) => titled(node('li', text, tone), title)));
      return;
    }
    if (balance != null) {
      const start = performance.now();
      money.textContent = num(0);
      const animate = (now) => {
        const fraction = Math.min((now - start) / 850, 1);
        money.textContent = num(balance * (1 - (1 - fraction) ** 3));
        if (fraction < 1) frame = requestAnimationFrame(animate);
      };
      frame = requestAnimationFrame(animate);
    }
    let index = 0;
    let offset = 0;
    let line;
    typing = setInterval(() => {
      const { text, tone, title } = logs[index];
      if (!offset) {
        line = titled(node('li', '', tone), title);
        terminal.append(line);
      }
      offset += 4;
      line.textContent = text.slice(0, offset);
      if (offset >= text.length) {
        index++;
        offset = 0;
        if (index === logs.length) clearInterval(typing);
      }
    }, 23);
  }

  function rowSymbol(row) {
    if (!row.key) return legacySymbol(row.code);
    const exchange = { XSHG: 'SH', XSHE: 'SZ', XBSE: 'BJ' }[row.key.split(':')[0]];
    return exchange ? `${row.code}.${exchange}` : null;
  }

  function marketLink(row, group) {
    const label = `${row.code} ${row.name ?? ''}`.trim();
    const value = group + '/' + rowSymbol(row);
    if (!instruments.has(value)) return label;
    const button = node('button', label);
    button.type = 'button';
    button.dataset.instrument = value;
    button.addEventListener('click', () => {
      selectInstrument(value);
      showPage('lday');
      open('lday');
      el('spider-symbol').focus();
    });
    return button;
  }

  function filterWatchlist() {
    const saved = marketTables.get('spider-watch');
    if (!saved) return;
    const query = el('spider-watch-filter').value.trim().toLowerCase();
    for (const { tr, row } of saved.entries) tr.hidden = !`${row.key} ${row.name ?? ''}`.toLowerCase().includes(query);
    saved.empty.hidden = saved.entries.some(({ tr }) => !tr.hidden);
  }

  function rowQuote(row) {
    const selected = quotes.get(row.key ? row.quoteCode : row.code);
    if (selected?.valid) return selected;
    const date = row.quote?.date ?? null;
    return { ...row.quote, price: row.quote?.close, source: 'local', valid: date !== null,
      basis: 'close', closeDate: date, fallbackReason: selected?.fallbackReason ?? quoteNotice ??
        '该标的未取得实时行情。' };
  }

  function quoteSource(quote) {
    return quote?.source === 'tdx-tq' ? 'TQ 快照' : quote?.source === 'cloud-snapshot' ? '云端快照' :
      quote?.source === 'fake' ? '模拟数据' :
      quote?.source === 'local' ? '本地日线' : '无数据';
  }

  function quoteCells(row) {
    const quote = rowQuote(row);
    const [price, changePct, volume, time] = quoteValues(quote);
    const reason = quoteError ?? quote.fallbackReason;
    const display = titled(node('span', price), reason);
    display.append(node('small', quoteBasis(quote, quoteAsOf), 'spider-quote-basis'));
    return { price: display, changePct, volume, time, source: titled(node('span', quoteSource(quote)), reason),
      change: node('span', signed(quote.change, num), trend(quote.change)) };
  }

  function syncMarketTable(id, columns, rows, staticCells, dynamicCells) {
    const target = el(id);
    const keys = rows.map(({ code, key }) => JSON.stringify([code, key]));
    const state = marketTables.get(id);
    if (sameRowKeys(state?.keys, keys)) {
      for (const [index, entry] of state.entries.entries()) {
        entry.row = rows[index];
        for (const [field, value] of Object.entries(staticCells(entry.row))) {
          const cell = entry.byField.get(field);
          if (field !== 'instrument' || cell.textContent !== (value instanceof Element ? value.textContent : value)) {
            setCell(cell, value);
          }
        }
      }
      updateMarketCells(state);
      return;
    }
    const empty = node('p', '无数据', 'spider-empty');
    const entries = table(target, columns.map(([, label]) => label), rows.map((row) => {
      const values = { ...staticCells(row), ...dynamicCells(row) };
      return columns.map(([field]) => values[field]);
    }), {
      empty, numeric: columns.filter(([, , numeric]) => numeric).map(([, label]) => label),
      codes: rows.map(({ code }) => code), fields: columns.map(([field]) => field),
    });
    for (const [index, entry] of entries.entries()) entry.row = rows[index];
    if (id === 'spider-watch' && entries.length) {
      empty.hidden = true;
      target.append(empty);
    }
    marketTables.set(id, { keys, entries, dynamicCells, empty });
  }

  function updateMarketCells(state) {
    for (const { row, byField } of state.entries) {
      for (const [field, value] of Object.entries(state.dynamicCells(row))) {
        const cell = byField.get(field);
        if (cell) setCell(cell, value);
      }
    }
  }

  function selectInstrument(value) {
    manualSymbol = '';
    el('spider-k-input').value = '';
    el('spider-symbol').value = value;
  }

  function populateSymbols() {
    const holdings = data?.holdings ?? [];
    const watchlist = data?.watchlist ?? [];
    const listed = new Set([...holdings, ...watchlist].map(rowSymbol));
    const others = [...quotes.values()].filter((row) => !listed.has(rowSymbol(row)));
    const groups = [[holdings, '持仓'], [others, 'ETF'], [watchlist, '自选']];
    const available = groups.map(([rows, group]) => [group, rows.filter((row) => rowQuote(row)?.valid || row.file)
      .map((row) => ({ name: row.name, symbol: rowSymbol(row) })).filter(({ symbol }) => symbol)]);
    const next = JSON.stringify([available, indices]);
    if (symbolOptions === next) return;
    symbolOptions = next;
    instruments.clear();
    for (const [group, rows] of available) for (const { symbol } of rows) instruments.add(group + '/' + symbol);
    for (const id of ['spider-mini-symbol', 'spider-symbol']) {
      const select = el(id);
      const previous = select.value;
      const groups = id === 'spider-symbol' ? [['指数', indices], ...available] : available;
      const options = groups.filter(([, rows]) => rows.length).map(([group, rows]) => {
        const options = node('optgroup');
        options.label = group;
        for (const { symbol, name } of rows) {
          options.append(new Option(`${symbol} ${name ?? ''}`.trim(), group + '/' + symbol));
        }
        return options;
      });
      select.replaceChildren(...options);
      select.disabled = !options.length;
      if (instruments.has(previous) || (id === 'spider-symbol' && indices.some(({ symbol }) => previous === '指数/' + symbol))) {
        select.value = previous;
      } else if (id === 'spider-symbol' && manualSymbol) {
        select.value = '';
      }
    }
  }

  function holdingAlertCells(row) {
    const flags = node('span');
    const stops = asRows(row?.rules).filter(({ type }) => type === 'stop_below');
    for (const rule of stops) {
      const flag = titled(node('span', null, `spider-level ${ruleTone(rule)}`), ruleReason(rule));
      flag.append(node('span', ruleLevel(rule), 'num'), ' ', ruleState(rule));
      flags.append(flag);
    }
    const otherRules = asRows(row?.rules).filter(({ type }) => type !== 'stop_below');
    const other = otherRules.filter(({ triggered }) => triggered);
    const pending = otherRules.filter(({ triggered }) => triggered == null).length;
    const otherState = other.map((rule) => `${levels[rule.type]} ${ruleLevel(rule)} · ${ruleState(rule)}`);
    if (pending) otherState.push(`${pending} 条待检查`);
    return { stops: stops.length ? flags : '无规则',
      otherAlerts: otherState.length ? node('span', otherState.join(' · '), other.length ? 'alert' : '') :
        otherRules.length ? '已检查 · 未触发' : '无规则' };
  }

  function renderMarketTables() {
    syncMarketTable('spider-holdings', holdingsColumns, data.holdings, (row) => {
      const valuation = node('span', row.quote?.date ? '按收盘 ' : '无日线');
      if (row.quote?.date) valuation.append(node('span', row.quote.date, 'num'));
      return { instrument: marketLink(row, '持仓'), cost: quotePrice.format(row.cost), shares: quantity.format(row.shares),
        marketValue: yuan(row.marketValue), pnl: node('span', signed(row.pnl, yuan), trend(row.pnl)),
        pnlPct: node('span', signed(row.pnlPct, pct), trend(row.pnlPct)), valuation };
    }, (row) => ({ ...quoteCells(row), ...holdingAlertCells(row) }));
    syncMarketTable('spider-watch', watchColumns, data.watchlist,
      (row) => ({ instrument: marketLink(row, '自选'), history: spark(row.history) }), quoteCells);
    filterWatchlist();
  }

  function alertLogs(alerts) {
    const rules = asRows(alerts?.items).flatMap((item) => asRows(item?.rules));
    const logs = [{ text: rules.length ? totalsText(alerts.counts) : '无规则', tone: hasTriggers(alerts.counts) ? 'alert' : '' }];
    for (const item of asRows(alerts?.items)) {
      logs.push(...alertBases(item));
      for (const rule of asRows(item?.rules).filter(({ triggered }) => triggered)) {
        const price = isIntraday(rule) ? item.intradayPrice : item.close;
        logs.push({ text: `${item.code} ${item.name} · ${ruleBasis(rule)} · ${ruleState(rule)} ${quotePrice.format(price)} · ${ruleLabel(rule)} ${ruleLevel(rule)}`,
          tone: ruleTone(rule), title: ruleReason(rule) });
      }
    }
    return logs;
  }

  function drawHome() {
    populateSymbols();
    const { holdings, portfolio, risk, alerts, scan, paper } = data;
    const riskLine = intelligence(data);
    renderHoldingChecks(alerts);
    topology(data);
    areaChart(el('spider-balance-chart'), portfolio.replay);
    el('spider-balance-date').textContent = portfolio.replay.length ?
      `回放至 ${portfolio.replay.at(-1).time} · 估值截至 ${dateText(data.date)}` : '无可用回放日线';
    const logs = [{ text: `${dateText(data.date)} | 本地日线 · 不复权；均线 20 / 60 / 200 日` }];
    if (scan?.weights) logs.push({ text: `选股因子权重 | ${Object.entries(scan.weights).map(([key, weight]) => `${key} ${pct(weight)}`).join(' · ')}` });
    if (riskLine) logs.push({ text: `${dateText(risk.date)} | 历史模拟 ${riskLine['样本量']} 日样本 · 1 日 95% VaR ${yuan(Number(riskLine['VaR金额（元）']))} · CVaR ${yuan(Number(riskLine['CVaR金额（元）']))}` });
    for (const text of paper.signals) logs.push({ text: `${dateText(paper.report?.date)} | 模拟盘 ${text}` });
    replay = { balance: portfolio.marketValue, logs: [...logs, ...alertLogs(alerts)], baseLogs: logs };
    animateDisplay();

    const total = el('spider-total-pnl');
    total.textContent = '组合浮盈亏 ' + signed(portfolio.pnl, yuan) + ' · ' + signed(portfolio.pnlPct, pct);
    total.className = `num ${trend(portfolio.pnl)}`;
    renderMarketTables();
    if (quoteError) renderQuoteBadge(null, quoteError);
    el('spider-risk-date').textContent = `风险体检 · ${dateText(risk.date)}`;
    table(el('spider-risk-weights'), ['标的', '风险贡献', '当前权重', '风险平价', '波动率倒数', '最小方差',
      'GARCH 预测日波动', '近 60 日已实现波动', '状态', '估值日'],
    holdings.map((row) => [`${row.code} ${row.name}`, pct(row.risk?.contribution), pct(row.weight),
      pct(row.risk?.parity), pct(row.risk?.inverse), pct(row.risk?.minimum), pct(row.risk?.garch),
      pct(row.risk?.realized), row.risk?.status, dateText(row.risk?.date)]),
    { numeric: ['风险贡献', '当前权重', '风险平价', '波动率倒数', '最小方差', 'GARCH 预测日波动', '近 60 日已实现日波动', '估值日'] });
    table(el('spider-risk'), ['方法', '期限（日）', '置信度（%）', '样本量', 'VaR 比例', 'CVaR 比例', 'VaR 金额', 'CVaR 金额'],
      risk.values.map((row) => [row['方法'], row['期限（日）'], row['置信度（%）'], row['样本量'],
        pct(Number(row.VaR比例)), pct(Number(row.CVaR比例)), yuan(Number(row['VaR金额（元）'])), yuan(Number(row['CVaR金额（元）']))]),
      { numeric: ['期限（日）', '置信度（%）', '样本量', 'VaR 比例', 'CVaR 比例', 'VaR 金额', 'CVaR 金额'] });
  }

  function renderQuoteBadge(result, error) {
    const badge = el('spider-quote-badge');
    if (result?.dataDate) lastQuoteDate = result.dataDate;
    const items = result?.items ?? [];
    const tqRows = items.filter(({ source, basis }) => source === 'tdx-tq' && basis === 'intraday');
    const cloudRows = items.filter(({ source }) => source === 'cloud-snapshot');
    const liveCloud = cloudRows.filter(({ basis }) => basis === 'intraday');
    const fake = items.some(({ source }) => source === 'fake');
    badge.dataset.mode = tqRows.length || liveCloud.length ? 'realtime' : fake ? 'fake' : 'local';
    const fallbackItems = items.filter(({ basis, source }) => basis !== 'intraday' && basis !== 'snapshot' && source !== 'fake');
    const stopDate = (item) => item.source === 'cloud-snapshot' ? item.localCloseDate : item.closeDate;
    const fallbackDetails = fallbackItems.map((item) => {
      const prefix = item.source === 'cloud-snapshot' ? '止损 ' : '';
      return [item.code, prefix + closeBasis(stopDate(item)), item.fallbackReason].filter(Boolean).join(' · ');
    });
    badge.title = [...new Set([result?.notice, result?.session?.reason, error].filter(Boolean)), ...fallbackDetails].join('\n');
    const snapshots = items.filter(({ basis }) => basis === 'snapshot');
    if (snapshots.length) badge.title += '\n' + snapshots.map((item) => `${item.code} · ${quoteBasis(item, result.asOf)}`).join('\n');
    if (error) {
      badge.textContent = '行情读取失败，显示本地日线';
      const date = lastQuoteDate ?? data?.date;
      if (data?.date) badge.append(' · ', node('span', closeBasis(data.date), 'num'));
      if (date && data?.date !== date) badge.append(' · 上次数据日期 ', node('span', date, 'num'));
      return;
    }

    const labels = [];
    const cloud = result?.cloud;
    if (tqRows.length && liveCloud.length) {
      labels.push(`实时 · TQ ${tqRows.length} 只 · 云端 ${liveCloud.length} 只`);
    } else if (tqRows.length) {
      const times = tqRows.map(({ time }) => time).filter((time) => time != null);
      labels.push(`实时 · TQ 快照 ${liveTime(times.length ? Math.max(...times) : null, result.asOf)}`);
      if (!times.length) badge.title += ' · TQ 显示服务端取样时间';
    } else if (liveCloud.length) {
      labels.push(quoteBasis(liveCloud[0], result.asOf));
    }

    const cloudRow = cloudRows.find(({ basis }) => basis !== 'intraday');
    if (cloudRow || (cloud?.usedCache && cloud.stale)) {
      const time = liveTime(cloudRow?.time, cloudRow?.dataTime ?? cloud?.fetchedAt);
      const ageIssue = cloud?.ageMsAbnormal ? 'age_ms 异常' : cloud?.ageMsInvalid ? 'age_ms 缺失或无效' : null;
      const cloudDetails = [cloud?.usedCache ? '使用上次有效快照' : null, ageIssue].filter(Boolean);
      if (cloud?.stale && (result.session?.open !== false || !cloudRow)) {
        const delay = cloud.delayMs == null ? '延迟未知' : `延迟 ${Math.ceil(cloud.delayMs / 1000)} 秒`;
        labels.push(`行情延迟 · 云端快照 ${time}（${[delay, ...cloudDetails].join('，')}）`);
      } else if (cloudRow?.date && result.session?.open === false) {
        const comparison = cloudRow.localCloseDate && cloudRow.date > cloudRow.localCloseDate
          ? `（本地日线截至 ${cloudRow.localCloseDate}）` : '';
        const source = comparison ? '云端快照 ' : '云端快照数据时间 ';
        if (cloud?.usedCache && cloud.stale) cloudDetails.unshift('行情延迟');
        const details = cloudDetails.length ? ` · ${cloudDetails.join('，')}` : '';
        labels.push(`非交易时段 · ${source}${cloudRow.date} ${time}${comparison}${details}`);
      }
    }
    if (fake) labels.push('模拟数据（测试）');
    if (snapshots.length) labels.push(`非实时快照 ${snapshots.length} 只（仅供查看）`);
    const dates = new Set(fallbackItems.map(stopDate));
    const latest = [...dates].filter(Boolean).sort().at(-1);
    const label = dates.size > 1 ? `非实时，按各标的收盘价${latest ? `（最新 ${latest}）` : ''}` : closeBasis(latest);
    if (fallbackItems.length && labels.length) labels.push(`${cloudRow ? '止损 ' : ''}${label}（${fallbackItems.length} 只）`);
    badge.textContent = labels.join(' · ') || `${label}${fallbackItems.length > 1 ? `（${fallbackItems.length} 只）` : ''}`;
  }

  function renderKQuote() {
    const code = kAlertCode;
    const row = code && data && [...data.holdings, ...data.watchlist].find((item) => rowSymbol(item) === chartData?.symbol);
    const quote = code ? row ? rowQuote(row) : quotes.get(code) : null;
    const summary = el('spider-k-quote');
    summary.replaceChildren();
    summary.title = quoteError ?? quote?.fallbackReason ?? '';
    if (!quote?.valid) return;
    const [price, change, volume, time] = quoteValues(quote);
    change.classList.add('num');
    summary.append(`${quoteBasis(quote, quoteAsOf)} · `, node('span', price, 'num'), ' · ', change,
      ' · 成交量 ', node('span', volume, 'num'), ' · ', node('span', time, 'num'));
  }

  function updateAlerts(alerts) {
    if (!alerts) return;
    const byCode = new Map(asRows(alerts?.items).map((item) => [item?.code, item]));
    if (!data) renderHoldingChecks(alerts);
    if (data) {
      const previous = JSON.stringify(data.alerts);
      data.alerts = alerts;
      let topologyChanged = false;
      for (const row of data.holdings) {
        const highlighted = hasAlert(row);
        row.rules = asRows(byCode.get(row.code)?.rules);
        if (hasAlert(row) !== highlighted) topologyChanged = true;
      }
      if (previous !== JSON.stringify(alerts)) {
        renderAlertRadar(el('spider-alert-radar'), alerts);
        renderHoldingChecks(alerts);
        if (topologyChanged) topology(data);
        clearInterval(typing);
        replay.logs = [...replay.baseLogs, ...alertLogs(alerts)];
        const terminal = el('spider-terminal');
        const { scrollTop, scrollLeft } = terminal;
        terminal.replaceChildren(...replay.logs.map(({ text, tone, title }) => titled(node('li', text, tone), title)));
        terminal.scrollTop = scrollTop;
        terminal.scrollLeft = scrollLeft;
      }
    }
    if (kAlertCode) {
      const item = byCode.get(kAlertCode);
      const rules = asRows(item?.rules);
      if (JSON.stringify(kAlertRules) !== JSON.stringify(rules)) {
        const lineSignature = (items) => JSON.stringify(items.map(({ type, price, low, high, triggered }) =>
          [type, price, low, high, triggered]));
        if (chartData) {
          const updateLines = lineSignature(asRows(chartData.alerts)) !== lineSignature(rules);
          chartData.alerts = rules;
          if (updateLines) updatePriceLines(el('spider-k-chart'), rules);
        }
        el('spider-k-note').textContent = item?.note ?? '';
        renderKAlerts(rules);
      }
    }
  }

  function pollQuotes() {
    if (document.hidden || quoteRequest) return quoteRequest;
    clearTimeout(quoteTimer);
    if (!el('dashboard-page').hidden) refreshTradePanels();
    quoteRequest = (async () => {
      const [market, alerts] = await Promise.allSettled([request('/api/quotes'), request('/api/alerts')]);
      const result = market.status === 'fulfilled' ? market.value : null;
      quotes = result ? new Map(result.items.map((item) => [item.code, item])) : localQuotes;
      if (result?.items.every(({ source }) => source === 'local')) {
        localQuotes = quotes;
      } else if (result) {
        const localItems = result.items.filter(({ source }) => source === 'local');
        if (localItems.length) localQuotes = new Map([...localQuotes, ...localItems.map((item) => [item.code, item])]);
      }
      quoteAsOf = result?.asOf;
      quoteNotice = result?.notice;
      quoteError = result ? null : errorText(market.reason, '行情读取失败。');
      renderQuoteBadge(result, quoteError);
      const previousAlerts = lastAlertPoll;
      lastAlertPoll = alerts;
      if (alerts.status === 'fulfilled') {
        updateAlerts(alerts.value);
        if (previousAlerts?.status === 'rejected') renderHoldingChecks(alerts.value);
      } else {
        if (data?.alerts) updateAlerts(uncheckedAlerts(data.alerts, alerts.reason));
        el('trade-holding-count').textContent = '持仓规则 · 本次读取失败，当前触发状态未知';
        el('trade-holding-rules').replaceChildren(node('p', errorText(alerts.reason, '正在等待下次检查。'), 'spider-empty'));
      }
      if (data) {
        populateSymbols();
        for (const state of marketTables.values()) updateMarketCells(state);
      }
      renderKQuote();
      return result?.realtime && result.session.open ? result.refreshSeconds : 60;
    })().then((seconds) => {
      if (!document.hidden) quoteTimer = setTimeout(pollQuotes, seconds * 1000);
    }).finally(() => { quoteRequest = undefined; });
    return quoteRequest;
  }

  document.addEventListener('visibilitychange', () => {
    clearTimeout(quoteTimer);
    if (!document.hidden) pollQuotes();
  });

  function loadHome(refresh = false) {
    if (data && !refresh) return Promise.resolve(data);
    if (homeRequest) return homeRequest;
    el('spider-status').textContent = '正在读取本地数据…';
    const startPoll = lastAlertPoll;
    homeRequest = Promise.resolve().then(() => request('/api/dashboard')).then((result) => {
      if (lastAlertPoll && startPoll !== lastAlertPoll) {
        result.alerts = lastAlertPoll.status === 'fulfilled' ? lastAlertPoll.value : uncheckedAlerts(result.alerts, lastAlertPoll.reason);
        const rules = new Map(asRows(result.alerts?.items).map((item) => [item?.code, asRows(item?.rules)]));
        for (const holding of result.holdings) holding.rules = rules.get(holding.code) || [];
      }
      data = result;
      drawHome();
      el('spider-status').textContent = '';
      return data;
    }).finally(() => { homeRequest = undefined; });
    return homeRequest;
  }

  function openPlanChart(symbol) {
    manualSymbol = symbol;
    el('spider-k-input').value = symbol;
    el('spider-symbol').value = '';
    showPage('lday');
    open('lday');
    el('spider-k-input').focus();
  }

  function refreshTradePanels(force = false) {
    if (tradeRequest) return tradeRequest;
    if (!force && Date.now() - lastTradeRead < 60_000) return;
    lastTradeRead = Date.now();
    const plans = async () => {
      try {
        const result = await request('/api/trade-plans');
        const signature = JSON.stringify(result);
        if (planSignature !== signature) renderTradePlans(result, openPlanChart);
        planSignature = signature;
      } catch (error) {
        planSignature = undefined;
        el('trade-plan-meta').textContent = '选股计划读取失败';
        el('trade-plan-notice').textContent = errorText(error, '请刷新重试。');
        renderTradeLimits(null);
        el('trade-plan-list').replaceChildren();
        el('trade-plan-rules').hidden = true;
      }
    };
    const monitor = async () => {
      try {
        const result = await request('/api/trade-monitor');
        const signature = JSON.stringify(result);
        if (monitorSignature !== signature) renderTradeMonitor(result, confirmGap);
        monitorSignature = signature;
      } catch (error) {
        monitorSignature = undefined;
        el('trade-monitor-meta').textContent = '后台监控状态未知';
        el('trade-monitor-note').textContent = errorText(error, '提醒中心读取失败，请刷新重试。');
        el('trade-portfolio').textContent = '';
        el('trade-monitor-events').replaceChildren();
        el('trade-observations').hidden = true;
      }
    };
    tradeRequest = Promise.all([plans(), monitor(), el('trade-ledger').open ? loadLedger() : null]).finally(() => { tradeRequest = undefined; });
    return tradeRequest;
  }

  async function refreshHome() {
    try {
      await Promise.all([loadHome(true), refreshTradePanels(true), pollQuotes()]);
      await loadKline(true);
    } catch (error) {
      el('spider-status').textContent = errorText(error, '刷新指挥台失败，请重试。');
    }
  }

  async function loadKline(compact = false) {
    const view = compact ? 'mini' : 'full';
    const revision = ++revisions[view];
    const message = el(compact ? 'spider-mini-status' : 'spider-k-status');
    const container = el(compact ? 'spider-mini-chart' : 'spider-k-chart');
    if (!compact) {
      visibleBars = chartController?.visibleBars() ?? visibleBars;
      chartController = undefined;
      chartData = undefined;
      kAlertCode = undefined;
      kAlertRules = undefined;
      el('spider-markers').disabled = true;
      el('spider-k-alerts').setAttribute('aria-busy', 'true');
      el('spider-k-note').textContent = '';
      el('spider-k-radar').textContent = '';
      el('spider-k-basis').textContent = '告警未加载';
      el('spider-k-meta').textContent = '不复权';
      el('spider-k-title').textContent = '日 K 线';
      renderKQuote();
    }
    clearChart(container);
    message.textContent = '正在读取本地日线…';
    try {
      if (compact) await loadHome();
      else if (!indices.length || !data) {
        const [catalog] = await Promise.allSettled([
          indices.length ? Promise.resolve({ items: indices }) : request('/api/index-catalog'), loadHome(),
        ]);
        if (catalog.status === 'fulfilled') indices = catalog.value.items;
        populateSymbols();
      }
      if (revision !== revisions[view]) return;
      const selection = el(compact ? 'spider-mini-symbol' : 'spider-symbol').value;
      const symbol = (!compact && manualSymbol) || selection.split('/').at(-1);
      if (!symbol) {
        message.textContent = compact ? noDailyData : '请选择标的或输入证券代码。';
        if (!compact) renderKAlerts([]);
        return;
      }
      const days = compact ? 250 : el('spider-days').value;
      const query = new URLSearchParams({ symbol, days, live: '0' });
      if (compact) query.set('indicators', 'ma');
      else query.set('ma', '5,10,20,60,200');
      const result = await request(`/api/candles?${query}`);
      if (revision !== revisions[view]) return;
      const last = result.bars.at(-1);
      const { source } = result;
      const code = result.symbol.split('.')[0];
      const usesLegacyAlerts = result.kind !== 'index' && legacySymbol(code) === result.symbol;
      const alert = usesLegacyAlerts ? asRows(data?.alerts?.items).find((item) => item?.code === code) : null;
      const rules = asRows(alert?.rules);
      message.replaceChildren(source.file, ' · 收盘 ', node('span', last.close.toFixed(result.precision), 'num'), ' · ',
        node('span', signed(last.changePct, pct), `num ${trend(last.changePct)}`));
      if (compact) {
        candles(container, result, { compact: true, rules });
        if (result.markers[0]) message.append(` · 标记来源 ${result.markers[0].name}`);
        return;
      }
      if (source.truncatedBefore) message.append(` · 历史自 ${source.truncatedBefore} 起，已舍弃此前 ${source.droppedBars} 根`);
      if (result.notice) message.append(' · ', result.notice);
      el('spider-k-title').textContent = `${result.name} · 日 K 线`;
      el('spider-k-meta').textContent = `不复权 · 数据至 ${source.lastLocalDate}`;
      el('spider-k-alert-panel').hidden = result.kind === 'index';
      el('spider-marker-control').hidden = result.kind === 'index';
      chartData = { ...result, alerts: rules };
      kAlertCode = usesLegacyAlerts ? code : undefined;
      renderKQuote();
      el('spider-k-note').textContent = alert?.note ?? '';
      renderKAlerts(rules);
      const select = el('spider-markers');
      const previous = select.value;
      select.replaceChildren(new Option('关闭', ''), ...result.markers.map(({ id, name }) => new Option(name, id)));
      if (result.markers.some(({ id }) => id === previous)) select.value = previous;
      select.disabled = !result.markers.length;
      chartController = candles(container, result, { rules, visibleBars });
      renderKline();
    } catch (error) {
      if (revision === revisions[view]) {
        message.textContent = errorText(error, '读取日线失败，请重试。');
        if (!compact) renderKAlerts([]);
      }
    }
  }

  function renderKAlerts(rules) {
    kAlertRules = rules;
    const radar = el('spider-k-radar');
    const { close, intraday } = alertTotals(rules);
    radar.replaceChildren(rules.length ? '告警雷达 · ' : '告警雷达 · 无规则');
    if (rules.length) radar.append(
      node('span', `收盘触发 ${close}`, close ? 'num alert' : 'num'), ' · ',
      node('span', `盘中预警 ${intraday}`, intraday ? 'num intraday-alert' : 'num'));
    el('spider-k-basis').textContent = rules.length ? totalsText({ close, intraday }) : '无规则';
    const rows = rules.map((rule) => [ruleLabel(rule), ruleLevel(rule),
      isIntraday(rule) ? '盘中' : rule.consecutiveCloses > 1 ? `连续 ${rule.consecutiveCloses} 日` : '当日收盘',
      rule.shares?.toLocaleString('zh-CN') ?? '见原文',
      node('span', ruleState(rule), ruleTone(rule)),
      titled(node('span', ruleBasis(rule)), ruleReason(rule)),
      node('span', [rule.description, rule.manualConfirmation].filter(Boolean).join(' · '), 'spider-description'),
      rule.source]);
    const keys = rules.map(({ id, type, price, low, high, consecutiveCloses }) =>
      JSON.stringify([kAlertCode, id, type, price, low, high, consecutiveCloses]));
    const target = el('spider-k-alerts');
    if (sameRowKeys(kAlertRows?.keys, keys)) {
      for (const [index, { tr }] of kAlertRows.entries.entries()) {
        for (const [column, value] of rows[index].entries()) setCell(tr.cells[column], value);
      }
    } else {
      const entries = table(target, ['规则', '价位', '检查周期', '参考股数', '状态', '判定基准', '方案原文', '来源'], rows,
        { empty: '无规则', numeric: ['价位', '参考股数'], codes: rules.map(() => kAlertCode) });
      kAlertRows = { keys, entries };
    }
    target.setAttribute('aria-busy', 'false');
  }

  function renderKline() {
    if (!chartController) return;
    const selected = el('spider-markers').value;
    chartController.setMarkers(chartData.markers.find(({ id }) => id === selected));
    chartController.setOptions({ ma200: el('spider-ma200').checked, boll: el('spider-boll').checked, oscillator });
  }

  async function loadBacktest() {
    const revision = ++revisions.backtest;
    const message = el('spider-backtest-status');
    const select = el('spider-backtest');
    const warning = el('spider-backtest-warning');
    warning.replaceChildren();
    message.textContent = '正在读取本地回测…';
    try {
      const id = select.value;
      if (!id) { message.textContent = '无回测数据。'; return; }
      const item = await request(`/api/backtests/${encodeURIComponent(id)}`);
      if (revision !== revisions.backtest) return;
      areaChart(el('spider-backtest-chart'), item.equity);
      message.textContent = item.equity.length ? `${item.equity[0].time} 至 ${item.equity.at(-1).time} · ${item.name}/equity.csv` :
        item.equityError ? '资金曲线无法显示。' : '无资金曲线数据。';
      for (const error of [item.metricsError, item.summaryError, item.equityError, item.tradesError].filter(Boolean)) {
        warning.append(node('div', error));
      }
      if (item.metrics) {
        const rows = metricRows(item.metrics).map(([key, value]) => [key, formattedCell(value)]);
        table(el('spider-backtest-metrics'), ['指标', '数值'], rows, { numeric: ['数值'] });
      } else {
        fileTable('spider-backtest-metrics', item.summary, '无数据', (key, value) => formattedCell(metricValue(key, value)));
      }
      fileTable('spider-backtest-trades', item.trades, '无历史成交。', (key, value) => formattedCell(tradeValue(key, value)));
    } catch (error) {
      if (revision === revisions.backtest) message.textContent = errorText(error, '读取回测结果失败，请重试。');
    }
  }

  async function openBacktests() {
    const select = el('spider-backtest');
    const previous = select.value;
    try {
      const { items } = await request('/api/backtests');
      select.replaceChildren(...items.map(({ id, name, summary }) => new Option(`${name}${summary ? ' · 汇总' : ''}`, id)));
      select.disabled = !items.length;
      select.value = items.some(({ id }) => id === previous) ? previous : items.find(({ equity }) => equity)?.id ?? items[0]?.id ?? '';
      await loadBacktest();
    } catch (error) {
      el('spider-backtest-status').textContent = errorText(error, '读取回测列表失败，请重试。');
    }
  }

  async function openPaper() {
    const revision = ++revisions.paper;
    const message = el('spider-paper-status');
    message.textContent = '正在读取本地模拟盘…';
    try {
      const item = await request('/api/paper');
      if (revision !== revisions.paper) return;
      areaChart(el('spider-paper-chart'), asRows(item.equity));
      message.textContent = item.date ? `数据日期 ${item.date}` : '无模拟盘净值数据。';
      fileTable('spider-paper-nav', asRows(item.nav).filter(({ date }) => date === item.date));
      fileTable('spider-paper-positions', asRows(item.positions), item.positionsAvailable ? '无模拟持仓。' : '无持仓文件。');
      fileTable('spider-paper-trades', asRows(item.trades), item.tradesAvailable ? '无模拟成交。' : '无成交文件。');
      el('spider-paper-report-date').textContent = item.report ? `${item.report.file} · ${dateText(item.report.date)}` : '';
      el('spider-paper-report').textContent = item.report?.markdown ?? '无报告。';
    } catch (error) {
      if (revision === revisions.paper) message.textContent = errorText(error, '读取模拟盘失败，请重试。');
    }
  }

  el('spider-refresh').addEventListener('click', refreshHome);
  el('spider-watch-filter').addEventListener('input', filterWatchlist);
  el('spider-mini-symbol').addEventListener('change', () => loadKline(true));
  el('spider-symbol').addEventListener('change', () => {
    selectInstrument(el('spider-symbol').value);
    loadKline();
  });
  el('spider-days').addEventListener('change', () => loadKline());
  el('spider-k-search').addEventListener('submit', (event) => {
    event.preventDefault();
    const symbol = el('spider-k-input').value.trim().toUpperCase();
    if (!symbol) return;
    const select = el('spider-symbol');
    const match = [...select.options].find(({ value }) => value.endsWith('/' + symbol));
    if (match) selectInstrument(match.value);
    else {
      manualSymbol = symbol;
      select.value = '';
    }
    loadKline();
  });
  for (const id of ['spider-ma200', 'spider-boll', 'spider-markers']) el(id).addEventListener('change', renderKline);
  for (const name of ['macd', 'kdj', 'rsi']) el('spider-' + name).addEventListener('click', () => {
    oscillator = name;
    for (const indicator of ['macd', 'kdj', 'rsi']) {
      el('spider-' + indicator).setAttribute('aria-pressed', String(indicator === oscillator));
    }
    renderKline();
  });
  const kChart = el('spider-k-chart');
  const resetKline = () => chartController?.reset();
  kChart.addEventListener('dblclick', resetKline);
  el('spider-k-reset').addEventListener('click', resetKline);
  kChart.addEventListener('keydown', (event) => {
    if (event.key !== 'PageUp' && event.key !== 'PageDown') {
      chartController?.keydown(event);
      return;
    }
    const selected = el('spider-symbol').selectedOptions[0];
    const next = event.key === 'PageUp' ? selected?.previousElementSibling : selected?.nextElementSibling;
    if (next) {
      selectInstrument(next.value);
      loadKline();
    }
    event.preventDefault();
  });
  el('spider-backtest').addEventListener('change', loadBacktest);

  function open(page) {
    if (page === 'dashboard') return refreshHome();
    if (page === 'lday') return loadKline();
    if (page === 'backtests') return openBacktests();
    if (page === 'paper') return openPaper();
  }
  return { open };
}
