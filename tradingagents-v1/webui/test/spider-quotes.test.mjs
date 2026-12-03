import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { readStrategyNotes, readTradeLimits } from '../lib/trade-config.mjs';

test('quote polling keeps the same rows, filter, focus and scroll while updating prices and bases', async (t) => {
  const sourceUrl = new URL('../public/js/spider.mjs', import.meta.url);
  const source = (await readFile(sourceUrl, 'utf8'))
    .replace(/^import .*spider-charts\.mjs';$/m, 'const areaChart = () => {}, candles = () => {}, clearChart = () => {}, updatePriceLines = () => {};')
    .replace('./market.mjs', new URL('./market.mjs', sourceUrl).href)
    .replace('./backtest-format.mjs', new URL('./backtest-format.mjs', sourceUrl).href);
  const { createSpider } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

  const elements = new Map();
  const timers = new Map();
  let timerId = 0;
  const document = {
    hidden: false, documentElement: { dataset: {}, scrollTop: 310 },
    getElementById(id) {
      for (const root of elements.values()) {
        const match = root.findById(id);
        if (match) return match;
      }
      if (!elements.has(id)) elements.set(id, new Element(id));
      return elements.get(id);
    },
    createElement: (tag) => new Element(tag),
    createElementNS: (_namespace, tag) => new Element(tag),
    addEventListener() {},
  };
  class Element {
    children = [];
    dataset = {};
    handlers = {};
    attributes = {};
    classList = { add: (...classes) => { this.className += ' ' + classes.join(' '); } };
    className = '';
    scrollTop = 0;
    scrollLeft = 0;
    value = '';
    hidden = false;
    constructor(tag) { this.tag = tag; }
    get textContent() {
      return this.children.map((child) => typeof child === 'string' ? child : child.textContent).join('');
    }
    set textContent(value) { this.children = [String(value)]; }
    get cells() { return this.children; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) {
      if (this.children.some((child) => child instanceof Element && child.contains(document.activeElement))) {
        document.activeElement = null;
      }
      this.children = children;
      this.scrollTop = 0;
      this.scrollLeft = 0;
    }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(event, handler) { this.handlers[event] = handler; }
    contains(element) {
      return element === this || this.children.some((child) => child instanceof Element && child.contains(element));
    }
    findById(id) {
      if (this.id === id) return this;
      for (const child of this.children) {
        const match = child instanceof Element && child.findById(id);
        if (match) return match;
      }
    }
    querySelectorAll(selector) {
      assert.equal(selector, '[data-instrument]');
      return this.children.filter((child) => child instanceof Element)
        .flatMap((child) => [...(child.dataset.instrument ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    focus() { document.activeElement = this; }
    child(tag) { const child = new Element(tag); this.append(child); return child; }
    createTHead() { return this.child('thead'); }
    createTBody() { return this.child('tbody'); }
    insertRow() { return this.child('tr'); }
    insertCell() { return this.child('td'); }
  }
  t.after(() => {
    for (const [name, previous] of globals) {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    }
  });
  const globals = new Map();
  for (const [name, value] of Object.entries({
    document, Element,
    Option: class extends Element { constructor(text, value) { super('option'); this.textContent = text; this.value = value; } },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    setInterval: () => 0, clearInterval: () => {}, cancelAnimationFrame: () => {},
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  const reason = '通达信桥读取行情超时。';
  const date = '2026-11-27';
  const rule = { type: 'stop_below', price: 10, triggered: true, basis: 'close', basisDate: date, fallbackReason: reason };
  let alerts = { items: [{ code: '000001', name: '样例', date, close: 9, rules: [rule] }],
    count: 1, counts: { close: 1, intraday: 0 }, date };
  const liveAlerts = { ...alerts, count: 0, counts: { close: 0, intraday: 0 },
    items: [{ ...alerts.items[0], intradayPrice: 12, rules: [{
      type: 'stop_below', price: 10, triggered: false, basis: 'intraday', basisDate: '2026-11-30', basisTime: 100001,
    }] }] };
  const stock = { code: '000001', name: '样例', cost: 10, shares: 100, marketValue: 900, pnl: -100, pnlPct: -.1,
    quote: { close: 9, date }, rules: [rule] };
  const watch = { key: 'XSHE:000001', quoteCode: '000001', code: '000001', name: '样例', history: [9], quote: stock.quote };
  let price = 12;
  let local = false;
  let cloud = null;
  let quoteFailure = false;
  let alertFailure = false;
  let planFailure = false;
  let planOverride;
  let malformedAlerts;
  let planReads = 0;
  let monitorReads = 0;
  const notes = readStrategyNotes();
  const plan = { code: '000001', name: '计划样例', rank: 2, score: 81.23, state: 'planned',
    industry: '银行', strategy: '放量突破', note: notes['放量突破'],
    research: { industry: '财报中的银行业', industryPlanCount: 1 },
    reason: '收盘突破前20日高点。', signalClose: 11, entryCap: 11.5, stop: 10.5, target: 12 };
  const tradePlans = { status: 'ready', dataDate: date, validOn: '2026-11-30',
    industrySource: { classification: '申万一级', file: 'industry-map.json', asOf: '2026-12-01' },
    contextSummary: { industryCounts: { '财报中的银行业': 1 } },
    tradeLimits: readTradeLimits('/缺少配置的测试目录'), items: [
    { ...plan, code: '000002', name: '观察样例', state: 'watch', reason: '等待趋势确认', score: 89, rank: 1,
      industry: '行业未知', strategy: '趋势回踩', note: notes['趋势回踩'] }, plan,
    { ...plan, code: '000003', state: 'unavailable', note: null, noteText: '回测说明配置缺失' },
    { ...plan, code: '000004', state: 'replay', replay: { status: 'skipped', reason: '开盘超过上限' } },
  ], method: '按有效日正式开盘价核对。', refresh: { message: '已生成本地榜单' } };
  let watchlist = [watch];
  const spider = createSpider({ showPage() {}, async request(path) {
    if (path === '/api/plan-ledger?review=1') {
      return { available: true, date, items: [
        { ...plan, officialLabel: '因上限未建观察 · 银行同行业上限（当前 2 只，上限 2 只）' },
        { ...plan, name: '退出样例', code: '000003' },
      ], summary: { limitSkipped: 1 }, review: { items: [
        { code: '000003', group: 'official', realizedNet: 0.02, observationExit: { exitDate: '2026-11-30',
          exitPrice: 10, exitReason: '持满20个交易日到期，次日开盘退出' } },
      ] } };
    }
    if (path === '/api/trade-plans') {
      planReads++;
      if (planFailure) throw new Error('计划不可读');
      return planOverride ?? tradePlans;
    }
    if (path === '/api/trade-monitor') {
      monitorReads++;
      return { running: true, lastCheckedAt: '2026-11-30T02:01:02Z', notification: 'windows',
        status: '盘中监控中', events: [{ at: '2026-11-30T02:00:01Z', date: '2026-11-30', code: '000001',
          name: '计划样例', title: '盘中止损预警', price: 9.5, basis: 'intraday', delivery: 'submitted' }],
        portfolio: { openCount: 1, openWeight: 0.2, realizedWeightedReturn: 0.03 },
        observations: [{ code: plan.code, name: plan.name, entryDate: date, referencePrice: 10, stop: 9,
          target: 12, sellableFrom: '2026-11-30', status: 'open', weight: 0.2,
          pendingExit: { reason: 'ma20-break', signalDate: date, alsoExpired: true },
          exitBlocked: { date: '2026-11-30', reason: '开盘处于跌停价' } },
        { code: '000002', entryDate: date, status: 'closed', exitDate: '2026-11-30', exitPrice: 10,
          exitReason: '持满20个交易日到期，次日开盘退出' }], notes: [] };
    }
    if (path === '/api/dashboard') return { date, alerts: malformedAlerts ?? (local ? alerts : liveAlerts),
      holdings: [{ ...stock, rules: (local ? alerts : liveAlerts).items[0].rules }], watchlist, risk: { values: [] },
      portfolio: { replay: [] }, paper: { count: null, signals: [] } };
    if (path === '/api/alerts') {
      if (alertFailure) throw new Error('提醒响应超时');
      return malformedAlerts ?? (local ? alerts : liveAlerts);
    }
    if (path === '/api/quotes' && quoteFailure) throw new Error('行情读取失败');
    if (path === '/api/quotes' && cloud) {
      const realtime = cloud.realtime ?? !cloud.notice;
      return {
        mode: 'local', realtime: realtime || !!cloud.extraItems?.some(({ basis }) => basis === 'intraday'),
        dataDate: '2026-11-30', cloud: cloud.status,
        asOf: '2026-11-30T02:00:01Z', refreshSeconds: 5, session: { open: cloud.open, reason: '样例时段' },
        notice: cloud.notice, items: [{ code: stock.code, price: 9.5, changePct: -.05, valid: true,
          time: 100001, source: 'cloud-snapshot', basis: cloud.basis ?? (realtime ? 'intraday' : 'close'),
          date: '2026-11-30', closeDate: realtime ? null : '2026-11-30', localCloseDate: realtime ? null : date,
          fallbackReason: cloud.notice }, ...(cloud.extraItems ?? [])],
      };
    }
    if (path === '/api/quotes') return {
      mode: local ? 'realtime' : 'local', realtime: !local, dataDate: local ? date : '2026-11-30', closeDate: local ? date : null,
      asOf: '2026-11-30T02:00:01Z', refreshSeconds: 5, session: { open: true, reason: '交易时段' }, notice: local ? reason : null,
      items: [{ code: stock.code, price: local ? 9 : price, changePct: .1, valid: true, time: local ? null : 100001,
        source: local ? 'local' : 'tdx-tq', basis: local ? 'close' : 'intraday', closeDate: local ? date : null,
        date: local ? date : '2026-11-30', fallbackReason: local ? reason : null }],
    };
    if (path === '/api/index-catalog') return { items: [{ symbol: '000001.SH', name: '上证指数' }] };
    if (path.startsWith('/api/candles?')) {
      const symbol = new URL(path, 'http://localhost').searchParams.get('symbol');
      const index = symbol === '000001.SH';
      return { symbol, name: index ? '上证指数' : stock.name, kind: index ? 'index' : 'stock',
        precision: 2, bars: [{ ...stock.quote, changePct: -0.1 }], markers: [],
        source: { file: index ? 'sh000001.day' : 'sz000001.day', lastLocalDate: date } };
    }
    throw new Error(path);
  } });

  await spider.open('dashboard');
  const panel = (id) => document.getElementById(id);
  const planCards = panel('trade-plan-list');
  assert.match(panel('trade-plan-meta').textContent, /仅 2026-11-30 的开盘有效 · 1 只等待开盘条件/);
  assert.match(panel('trade-plan-notice').textContent, /已生成本地榜单/);
  assert.match(planCards.children[0].children[0].textContent, /计划样例.*榜单第 2 名.*81.23 分.*开盘买入上限11.50 元/s);
  assert.match(planCards.children[0].children[0].textContent, /银行.*\+5.75%.*−27.33%.*371 笔/);
  assert.match(planCards.children[0].children[1].textContent, /行业未知.*历史回测负收益.*−19.43%.*−0.25.*529 笔/);
  assert.match(planCards.children[0].children[1].textContent, /2023-11-28 至 2026-11-27.*−41.58%/);
  assert.match(planCards.textContent, /所处行业（财报数据，仅展示） 财报中的银行业/);
  assert.match(panel('trade-exposure').textContent, /申万一级（industry-map\.json，截至 2026-12-01）.*所处行业分布（财报数据，仅展示）/);
  assert.match(planCards.textContent, /回测说明配置缺失/);
  assert.match(panel('trade-plan-limits').textContent, /待验证.*每日买点 最多 3 只.*同行业 最多 2 只.*同时在仓 最多 5 只.*单只权重 20%.*已使用默认值/);
  assert.match(panel('trade-plan-limits').textContent, /同行业未平仓与当日已新建合计/);
  assert.doesNotMatch(planCards.children[0].children[1].textContent, /开盘买入上限/);
  assert.match(planCards.textContent, /其余 1 只候选.*历史开盘核对.*跳过.*开盘超过上限/s);
  assert.match(panel('trade-monitor-meta').textContent, /后台监控运行中.*10:01:02（北京）/);
  assert.match(panel('trade-monitor-events').textContent, /盘中预警.*9.50 元.*已提交 Windows 通知/);
  assert.match(panel('trade-observation-rows').textContent, /趋势破位.*待次日开盘退出.*同日也到期.*已顺延/);
  assert.match(panel('trade-observation-rows').textContent, /持满20个交易日到期，次日开盘退出/);
  assert.match(panel('trade-portfolio').textContent, /总权重 20.00%.*已退出累计加权模拟收益 \+3.00%/);
  panel('trade-ledger-date').handlers.change();
  await Promise.resolve();
  assert.match(panel('trade-ledger-rows').textContent, /因上限未建观察.*当前 2 只.*持满20个交易日到期.*扣费模拟变动 \+2.00%/);
  assert.match(panel('trade-holding-count').textContent, /已检查 1 条 · 待检查 0 条/);
  const watchTable = document.getElementById('spider-watch');
  const holdings = document.getElementById('spider-holdings');
  const filter = document.getElementById('spider-watch-filter');
  const rowOf = (table) => table.children[0].children[1].children[0];
  const field = (row, name) => row.cells.find((cell) => cell.dataset.field === name);
  const watchRow = rowOf(watchTable);
  const holdingRow = rowOf(holdings);
  const intel = document.getElementById('spider-intel');
  const holdingsCard = intel.children[0];
  assert.equal(watchRow.dataset.code, '000001');
  assert.match(field(watchRow, 'price').textContent, /^12\.00/);
  filter.value = '样例';
  filter.handlers.input();
  filter.focus();
  watchTable.scrollTop = 120;
  watchTable.scrollLeft = 90;
  holdings.scrollTop = 35;
  const nextTick = async (delay = 5000) => {
    const [id, timer] = [...timers.entries()].at(-1);
    assert.equal(timer.delay, delay);
    timers.delete(id);
    await timer.callback();
  };
  price = 13.25;
  await nextTick();
  assert.deepEqual([planReads, monitorReads], [1, 1]);
  assert.equal(rowOf(watchTable), watchRow);
  assert.equal(intel.children[0], holdingsCard);
  assert.equal(rowOf(holdings), holdingRow);
  assert.equal(filter.value, '样例');
  assert.equal(document.activeElement, filter);
  assert.equal(watchTable.scrollTop, 120);
  assert.equal(watchTable.scrollLeft, 90);
  assert.equal(holdings.scrollTop, 35);
  assert.equal(document.documentElement.scrollTop, 310);
  assert.match(field(watchRow, 'price').textContent, /^13\.25实时 · TQ 快照 10:00:01/);
  assert.match(field(holdingRow, 'price').textContent, /^13\.25/);

  const badge = document.getElementById('spider-quote-badge');
  cloud = { open: true, notice: null };
  await nextTick();
  assert.match(field(watchRow, 'price').textContent, /^9\.50实时 · 云端快照 10:00:01/);
  assert.equal(field(watchRow, 'source').textContent, '云端快照');
  assert.equal(badge.textContent, '实时 · 云端快照 10:00:01');
  cloud.extraItems = [{ code: '000002', source: 'tdx-tq', basis: 'intraday', time: 100005 }];
  await nextTick();
  assert.equal(badge.textContent, '实时 · TQ 1 只 · 云端 1 只');

  cloud.realtime = false;
  cloud.status = { stale: true, usedCache: true, delayMs: 33380 };
  cloud.notice = '云端读取重试';
  await nextTick();
  assert.match(badge.textContent, /^实时 · TQ 快照 10:00:05 · 行情延迟 · 云端快照 10:00:01（延迟 34 秒，使用上次有效快照）/);
  assert.match(badge.textContent, /（1 只）$/);
  assert.ok(field(watchRow, 'price').textContent.endsWith(cloud.notice));
  cloud = { open: false, realtime: false, notice: '' };
  await nextTick();
  assert.match(badge.textContent, /^非交易时段 · 云端快照 2026-11-30 10:00:01（本地日线截至 2026-11-27）/);
  assert.equal(rowOf(watchTable), watchRow);
  assert.equal(watchTable.scrollTop, 120);
  assert.equal(filter.value, '样例');

  cloud = { open: true, realtime: false, notice: '', extraItems: [
    { code: '000002', source: 'local', basis: 'close', closeDate: date },
    { code: '000003', source: 'fake', basis: 'close', fallbackReason: '模拟' },
  ] };
  await nextTick(60000);
  assert.match(badge.textContent, /非实时，按 2026-11-27 收盘价.*（2 只）$/);
  assert.deepEqual(badge.title.split('\n').filter((line) => /^\d{6} · /.test(line)), [
    '000001 · 止损 非实时，按 2026-11-27 收盘价', '000002 · 非实时，按 2026-11-27 收盘价',
  ]);
  assert.doesNotMatch(badge.textContent + badge.title + field(watchRow, 'price').textContent, /undefined|null/);
  assert.match(field(watchRow, 'price').textContent, /非实时，按 2026-11-30 收盘价/);
  cloud.basis = 'snapshot';
  await nextTick(60000);
  assert.match(field(watchRow, 'price').textContent, /非实时快照 · 2026-11-30 10:00:01 · 仅供查看/);
  assert.match(badge.textContent, /非实时快照 1 只（仅供查看）/);
  assert.doesNotMatch(badge.title, /000001 · 止损 非实时，按/);

  cloud = null;
  local = true;
  await nextTick(60000);
  assert.equal(rowOf(watchTable), watchRow);
  assert.equal(intel.children[0], holdingsCard);
  assert.match(field(watchRow, 'price').textContent, /非实时，按 2026-11-27 收盘价/);
  assert.equal(field(watchRow, 'price').title, reason);
  assert.match(document.getElementById('spider-quote-badge').textContent, /非实时，按 2026-11-27 收盘价/);
  for (const id of ['spider-terminal', 'spider-intel']) {
    const content = document.getElementById(id).textContent;
    assert.match(content, /收盘触发 1 · 盘中预警 0/);
    assert.match(content, /非实时，按 2026-11-27 收盘价/);
  }

  document.getElementById('spider-symbol').value = '持仓/000001.SZ';
  await spider.open('lday');
  assert.equal(document.getElementById('spider-k-basis').textContent, '收盘触发 1 · 盘中预警 0');
  const ruleTable = document.getElementById('spider-k-alerts');
  assert.match(ruleTable.textContent, /非实时，按 2026-11-27 收盘价/);
  const originalRule = rowOf(ruleTable);
  ruleTable.scrollTop = 44;
  ruleTable.scrollLeft = 17;
  alerts = { ...alerts, items: [{ ...alerts.items[0], rules: [{ ...rule, basisDate: '2026-11-26' }] }] };
  await nextTick(60000);
  assert.equal(rowOf(ruleTable), originalRule);
  alerts = { ...alerts, items: [{ ...alerts.items[0], rules: [{ ...rule, price: 9.75 }] }] };
  await nextTick(60000);
  const changedRule = rowOf(ruleTable);
  assert.notEqual(changedRule, originalRule);
  assert.equal(changedRule.cells[1].textContent, '9.75');
  assert.equal(ruleTable.scrollTop, 44);
  assert.equal(ruleTable.scrollLeft, 17);

  alerts.items.push({ ...alerts.items[0], code: '000002' });
  document.getElementById('spider-symbol').value = '自选/000002.SZ';
  await spider.open('lday');
  assert.notEqual(rowOf(ruleTable), changedRule);
  assert.equal(rowOf(ruleTable).dataset.code, '000002');
  assert.equal(ruleTable.scrollTop, 44);

  document.getElementById('spider-symbol').value = '指数/000001.SH';
  await spider.open('lday');
  assert.equal(document.getElementById('spider-k-alert-panel').hidden, true);
  assert.equal(document.getElementById('spider-marker-control').hidden, true);
  assert.equal(document.getElementById('spider-k-quote').textContent, '');
  assert.match(document.getElementById('spider-k-title').textContent, /上证指数/);

  watchlist = [{ ...watch, key: 'XSHE:000002', quoteCode: '000002', code: '000002', name: '样例二',
    quote: { ...watch.quote, close: 8.25 } }];
  await spider.open('dashboard');
  assert.notEqual(rowOf(watchTable), watchRow);
  assert.equal(rowOf(watchTable).dataset.code, '000002');
  assert.match(field(rowOf(watchTable), 'price').textContent, /^8\.25/);
  assert.equal(filter.value, '样例');
  assert.equal(document.activeElement, filter);
  assert.equal(watchTable.scrollTop, 120);
  assert.equal(watchTable.scrollLeft, 90);
  watchlist = [...watchlist, watch];
  await spider.open('dashboard');
  // The mixed response updates only the local row. A failed poll shows both cached closes.
  cloud = { open: true, notice: null, extraItems: [{
    code: '000002', price: 8.75, valid: true, source: 'local', basis: 'close', closeDate: date,
  }] };
  await nextTick(60000);
  assert.match(field(rowOf(watchTable), 'price').textContent, /^8\.75/);
  assert.match(field(rowOf(holdings), 'price').textContent, /^9\.50/);
  quoteFailure = true;
  await nextTick();
  assert.match(field(rowOf(watchTable), 'price').textContent, /^8\.75/);
  assert.match(field(rowOf(holdings), 'price').textContent, /^9\.00/);

  const beforeReorder = rowOf(watchTable);
  watchlist.reverse();
  await spider.open('dashboard');
  assert.notEqual(rowOf(watchTable), beforeReorder);
  assert.equal(rowOf(watchTable).dataset.code, '000001');
  assert.equal(watchTable.scrollTop, 120);
  filter.value = '无匹配';
  filter.handlers.input();
  assert.equal(rowOf(watchTable).hidden, true);
  assert.equal(watchTable.children[1].hidden, false);
  watchlist = [];
  await spider.open('dashboard');
  filter.handlers.input();
  assert.equal(watchTable.children.length, 1);
  assert.equal(watchTable.children[0].textContent, '无数据');
  assert.equal(watchTable.children[0].hidden, false);
  assert.equal(filter.value, '无匹配');
  planFailure = true;
  alertFailure = true;
  await spider.open('dashboard');
  assert.match(panel('trade-plan-meta').textContent, /读取失败/);
  assert.equal(panel('trade-plan-list').textContent, '');
  assert.match(panel('trade-monitor-meta').textContent, /后台监控运行中/);
  assert.match(panel('trade-holding-count').textContent, /失败|待检查 [1-9]/);
  assert.doesNotMatch(field(rowOf(holdings), 'stops').textContent, /收盘确认触发/);
  alertFailure = false;
  await nextTick(60000);
  assert.match(panel('trade-holding-count').textContent, /待检查 0 条/);
  planFailure = false;
  planOverride = { status: 'waiting', items: [], message: '等待 Invest-TDX-Daily-Fetch 数据就绪（北京时间 20:00）',
    readiness: { ready: false, issues: ['sh/lday/sh000001.day 末条日期 2026-11-26，要求 2026-11-27'],
      counts: [{ market: 'bj', count: 10, min: 200 }], configNote: '日线就绪配置缺失或损坏，已使用默认值。' } };
  alertFailure = true;
  malformedAlerts = { items: { 异常: true }, counts: { close: 0, intraday: 0 } };
  await spider.open('dashboard');
  assert.match(panel('trade-plan-notice').textContent, /Invest-TDX-Daily-Fetch.*默认值.*sh000001.day.*2026-11-26.*bj 文件数 10\/200/);
  assert.match(panel('trade-holding-count').textContent, /待检查 0 条/);
  alertFailure = false;
  malformedAlerts.items = [{ code: '000001', rules: { 异常: true } }];
  planOverride = { status: 'unavailable', items: [],
    message: '需补 2027 年交易日历。2026-12-31 信号日无法确认下一交易日，未生成次日计划。' };
  await spider.open('dashboard');
  assert.match(panel('trade-plan-notice').textContent, /需补 2027 年交易日历.*未生成次日计划/);
  assert.match(panel('trade-holding-count').textContent, /待检查 0 条/);
});
