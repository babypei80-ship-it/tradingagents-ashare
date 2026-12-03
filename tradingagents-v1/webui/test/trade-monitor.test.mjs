import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTradeMonitor } from '../lib/trade-monitor.mjs';
import { tradingDayOffset } from '../lib/calendar.mjs';
import { readStrategyNotes, readTradeLimits } from '../lib/trade-config.mjs';
import { reviewPlanLedger } from '../lib/plan-review.mjs';
import { financeRecords, gpRecords } from './fixtures/adjust.mjs';

const plan = { code: '000601', name: '示例', state: 'planned', atr14: 0.3, signalClose: 10,
  stop: 9.4, target: 11.2, entryCap: 10.5 };
const noAlerts = { available: true, planDate: '2026-11-30', items: [] };
const noAdjustment = { status: 'none', events: [], reason: null };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'trade-monitor-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'gpsz000601.dat'), gpRecords([]));
  const f = { stamp: new Date('2026-12-01T09:31:00+08:00'), quote: {}, batch: noAlerts, notices: [],
    bars: {}, plans: [plan], fail: false, latestCodes: [], byCode: {} };
  const options = { config: { data: dir, tradeConfigDir: dir, tdxCw: dir }, platform: 'win32', now: () => f.stamp,
    loadPlans: async () => {
      const date = new Date(+f.stamp + 8 * 3600_000).toISOString().slice(0, 10);
      const dataDate = tradingDayOffset(date, -1);
      return { validOn: date, dataDate, status: 'ready', generatedAt: dataDate + 'T18:00:00+08:00', items: f.plans };
    },
    loadQuotes: async (items) => {
      f.latestCodes = items.map((item) => item.code);
      const local = new Date(+f.stamp + 8 * 3600_000).toISOString();
      const time = Number(local.slice(11, 19).replaceAll(':', ''));
      const codes = new Set([...items, ...f.batch.items].map(({ code }) => code));
      return { items: [...codes].map((code) => ({ code, price: 10.1, open: 10.05, prevClose: 10, volume: 80, valid: true,
        realtime: true, basis: 'intraday', date: local.slice(0, 10), source: 'tdx-tq', dataTime: f.stamp.toISOString(),
        time, tradeTime: time, ...f.quote, ...f.byCode[code] })) };
    },
    loadAlerts: async () => f.batch,
    loadBar: async (_code, date) => f.bars[date],
    notify: async (notice) => { if (f.fail) throw new Error('disabled'); f.notices.push(notice); } };
  f.create = () => createTradeMonitor(options);
  f.monitor = f.create(); f.dir = dir;
  return f;
}

test('an observed opening creates a separate paper reference and only one durable notification', async (t) => {
  const f = await fixture(t);
  await Promise.all([f.monitor.tick(), f.monitor.tick(), f.create().tick()]);
  assert.equal(f.notices.length, 1);
  const restarted = f.create(), snapshot = await restarted.tick();
  assert.equal(snapshot.events.length, 1);
  assert.equal(snapshot.events[0].delivery, 'submitted');
  assert.equal(snapshot.observations[0].marketOpen, 10.05);
  assert.equal(snapshot.observations[0].referencePrice, 10.1);
  assert.equal(snapshot.observations[0].sellableFrom, '2026-12-02');
  assert.equal(f.notices.length, 1);
  f.stamp = new Date('2026-12-01T13:11:00+08:00'); f.quote.price = 9;
  assert.equal((await restarted.tick()).observations[0].status, 'open');
  f.bars['2026-12-01'] = { date: '2026-12-01', close: 10.2, volume: 200 };
  f.stamp = new Date('2026-12-02T09:40:00+08:00');
  f.quote = { price: 9.4, prevClose: 10.2 };
  const exit = await restarted.tick();
  assert.deepEqual(f.latestCodes, [plan.code]);
  assert.equal(exit.observations[0].exitPrice, 9.4);
  assert.equal(exit.observations[0].lastClose, 10.2);
  assert.equal(exit.events[0].kind, 'paper-stop');
  assert.equal(exit.events[0].delivery, 'submitted');
  assert.equal((await f.create().tick()).events.length, 2);
});

test('a missed day is reconciled using dated closes and does not send a stale desktop sale', async (t) => {
  const f = await fixture(t);
  await f.monitor.tick();
  f.bars['2026-12-01'] = { date: '2026-12-01', close: 10.4, volume: 100 };
  f.bars['2026-12-02'] = { date: '2026-12-02', close: 11.31, volume: 80 };
  f.stamp = new Date('2026-12-03T15:30:00+08:00');
  const out = await f.create().tick();
  assert.equal(out.observations[0].exitDate, '2026-12-02');
  assert.equal(out.observations[0].exitBasis, 'close');
  assert.equal(out.events[0].kind, 'paper-target');
  assert.equal(out.events[0].delivery, 'recorded');
  assert.equal(f.notices.length, 1);
});

test('old, unverified, nonexistent and out-of-band quotes never create entry events', async (t) => {
  const f = await fixture(t);
  for (const quote of [{ open: null }, { source: 'fake' }, { price: 10.51 }, { open: 11 }, { open: 9.3 },
    { price: 9.4 }, { tradeTime: 91600 }, { volume: 0 }, { realtime: false }, { prevClose: 10.5 },
    { dataTime: '2026-11-30T01:31:00Z' }, { source: 'cloud-snapshot', tradeTime: null, delayMs: 0 },
    { triggerEligible: false }]) {
    f.quote = quote;
    assert.deepEqual((await f.monitor.tick()).events, [], JSON.stringify(quote));
  }
  f.quote = {};
  f.stamp = new Date('2026-12-01T09:35:00+08:00');
  assert.equal((await f.monitor.tick()).events.length, 0);
  f.stamp = new Date('2026-10-01T09:31:00+08:00');
  assert.equal((await f.monitor.tick()).events.length, 0);
});

test('paper exits require a tradable quote and matching reference after a completed day', async (t) => {
  const f = await fixture(t);
  await f.monitor.tick();
  f.bars['2026-12-01'] = { date: '2026-12-01', close: 10, volume: 100 };
  f.stamp = new Date('2026-12-02T10:30:00+08:00');
  for (const quote of [{ price: 9, prevClose: 10 }, { price: 9.4, prevClose: 10, volume: 0 },
    { price: 9.4, prevClose: 10, suspended: true }]) {
    f.quote = quote;
    const out = await f.monitor.tick();
    assert.equal(out.observations[0].status, 'open');
  }
  f.quote = { price: 9.35, prevClose: 9.8 };
  assert.equal((await f.monitor.tick()).observations[0].reviewRequired, true);
  f.quote = { price: 9.35, prevClose: 10 };
  assert.equal((await f.create().tick()).observations[0].status, 'open');
  assert.equal(f.notices.length, 1);
});

test('holdings keep distinct live and close triggers, manual conditions and fallback checks', async (t) => {
  const f = await fixture(t); f.plans = [];
  f.stamp = new Date('2026-12-01T09:15:00+08:00'); await f.monitor.tick();
  f.stamp = new Date('2026-12-01T10:15:00+08:00');
  f.quote.price = 9.2;
  const item = { code: plan.code, name: plan.name, date: '2026-11-30', close: 9.1, rules: [
    { type: 'stop_below', price: 9.5, triggered: true, basis: 'intraday', basisDate: '2026-12-01' },
    { type: 'take_profit_zone', low: 9, high: 9.3, manualConfirmation: '次日复核均线', triggered: true,
      basis: 'close', basisDate: '2026-11-30' }] };
  f.batch = { available: true, planDate: '2026-11-30', items: [item] };
  const live = await f.monitor.tick();
  assert.deepEqual(live.events.map((item) => item.kind), ['intraday-stop']);
  assert.match(live.events[0].message, /收盘确认/);
  f.stamp = new Date('2026-12-01T17:00:00+08:00');
  assert.equal((await f.monitor.tick()).events.length, 1);
  item.date = '2026-12-01';
  for (const rule of item.rules) Object.assign(rule, { basis: 'close', basisDate: item.date });
  f.fail = true;
  const eod = await f.monitor.tick();
  assert.equal(eod.events.length, 3);
  assert.ok(eod.events.slice(0, 2).every((item) => item.delivery === 'failed'));
  assert.match(eod.events.find((item) => item.kind === 'close-profit').message, /人工确认.*次日复核均线/);
  assert.match(eod.events[0].message, /可卖数量/);
  f.fail = false;
  assert.equal((await f.create().tick()).events.length, 3);
  assert.equal(f.notices.length, 1);
});

test('startup close only records the baseline; corrupt state cannot dispatch', async (t) => {
  const f = await fixture(t);
  f.stamp = new Date('2026-12-01T19:00:00+08:00');
  f.batch = { available: true, planDate: '2026-11-30', items: [{ code: plan.code, name: plan.name,
    date: '2026-12-01', close: 9, rules: [{ type: 'stop_below', price: 9.4, triggered: true,
      basis: 'close', basisDate: '2026-12-01' }] }] };
  assert.equal((await f.monitor.tick()).events[0].delivery, 'recorded');
  await writeFile(join(f.dir, 'trade-monitor.json'), '!');
  f.batch.items[0].rules[0].price = 9.5;
  assert.match((await f.monitor.tick()).status, /失败/);
  assert.equal(f.notices.length, 0);
});

const stopPlan = (code, rank, strategy) => ({ ...plan, code, rank, strategy,
  note: strategy ? readStrategyNotes()[strategy] : null });
const bar = (date, close = 10, open = close, volume = 100) =>
  ({ date, open, close, low: Math.min(open, close), high: Math.max(open, close), volume });
const at = (f, day, time) => { f.stamp = new Date(day + 'T' + time + '+08:00'); };
const setBars = (f, origin, first, last, close = 10) => {
  for (let i = first; i <= last; i++) {
    const day = tradingDayOffset(origin, i);
    f.bars[day] = bar(day, close);
  }
};
const simulate = (code, overrides = {}) => ({ id: '旧仓' + code, code, name: '旧仓', status: 'open',
  entryDate: '2026-11-30', sellableFrom: '2026-12-01', referencePrice: 10.1, stop: 9.5,
  target: 11.3, ...overrides });
const seed = async (f, observations, date = '2026-11-02') => {
  await writeFile(join(f.dir, 'trade-monitor.json'), JSON.stringify({ version: 1, date, ids: [], events: [], observations }));
  f.monitor = f.create();
};

test('同轮按榜位计入每日上限，跨轮按首次触发时序，重启后跳过事件去重', async (t) => {
  const f = await fixture(t);
  const codes = ['000601', '000602', '000603', '000605', '000606'];
  const map = { [codes[0]]: { industry: '银行' }, [codes[3]]: { industry: '电子' } };
  await writeFile(join(f.dir, 'industry-map.json'), JSON.stringify({ map }));
  f.plans = [stopPlan(codes[0], 10), stopPlan(codes[1], 1)];
  f.byCode[codes[1]] = { price: 10.51 };
  await f.monitor.tick();
  f.plans = [stopPlan(codes[4], 4), stopPlan(codes[3], 3), stopPlan(codes[2], 2, '放量突破'), stopPlan(codes[1], 1, '趋势回踩'), ...f.plans];
  f.byCode = {};
  at(f, '2026-12-01', '09:32:00');
  const snapshot = await f.create().tick();
  assert.deepEqual(snapshot.observations.map((obs) => obs.code), [codes[2], codes[1], codes[0]]);
  assert.deepEqual(snapshot.events.filter(({ kind }) => kind === 'limit-skip').map(({ code }) => code), [codes[4], codes[3]]);
  assert.deepEqual(snapshot.events.find(({ code }) => code === codes[4]).limits.map(({ key, count }) => [key, count]),
    [['maxDailyEntries', 3], ['maxPerIndustry', 2]]);
  assert.equal(snapshot.events.find(({ code }) => code === codes[3]).delivery, 'recorded');
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1].message, /历史回测负收益.*2023-11-28 至 2026-11-27.*−19.43%.*−41.58%.*−0.25.*529 笔/);
  assert.match(f.notices[1].message, /放量突破.*\+5.75%.*−27.33%.*371 笔/);
  assert.match(f.notices[1].message, /另有 2 只因上限未建观察/);
  assert.equal((await f.create().tick()).events.length, 5);
  assert.equal(f.notices.length, 2);
  at(f, '2026-12-02', '09:31:00');
  f.bars['2026-12-01'] = bar('2026-12-01');
  f.plans = [stopPlan(codes[3], 1)];
  const tomorrow = await f.create().tick();
  assert.equal(tomorrow.events[0].kind, 'entry');
  assert.equal(tomorrow.observations[0].entryDate, '2026-12-02');
});

test('配置权重和行业应用于新仓，已有仓位计入在仓和行业上限，跳过单独只记记录', async (t) => {
  const f = await fixture(t);
  const limits = readTradeLimits();
  limits.maxOpenPositions.value = 3;
  limits.maxPerIndustry.value = 1;
  limits.positionWeight.value = 0.35;
  await writeFile(join(f.dir, 'trade-limits.json'), JSON.stringify(limits));
  const map = { '000601': { industry: '银行' }, '000602': { industry: '银行' }, '000603': { industry: '电子' } };
  await writeFile(join(f.dir, 'industry-map.json'), JSON.stringify({ map }));
  await seed(f, [simulate('000602', { weight: 0.4 }), simulate('000605'),
    simulate('000606', { status: 'closed', weight: 0.3, changePct: 0.1 })]);
  await f.monitor.tick();
  assert.equal(f.notices.length, 0);
  assert.deepEqual(f.monitor.read().events[0].limits.map(({ key, count }) => [key, count]), [['maxPerIndustry', 1]]);
  f.plans = [stopPlan('000607', 2), stopPlan('000603', 1, '放量突破')];
  at(f, '2026-12-01', '09:32:00');
  const out = await f.monitor.tick();
  assert.equal(out.observations[0].weight, 0.35);
  assert.equal(out.observations[0].industry, '电子');
  assert.equal(out.portfolio.openCount, 3);
  assert.ok(Math.abs(out.portfolio.openWeight - 0.95) < 1e-12);
  assert.equal(out.portfolio.realizedWeightedReturn, 0.03);
  assert.deepEqual(out.events[0].limits.map(({ key, count }) => [key, count]), [['maxPerIndustry', 1], ['maxOpenPositions', 3]]);
  assert.match(f.notices[0].message, /放量突破.*\+5.75%.*−27.33%.*371 笔.*\+15.48%/);
});

test('已有五个跨日仓位时，上限事件只记录且不会弹通知', async (t) => {
  const f = await fixture(t);
  f.plans = [stopPlan(plan.code, 1, '趋势回踩')];
  await seed(f, ['000602', '000603', '000605', '000606', '000607'].map((code) => simulate(code)));
  await f.monitor.tick();
  assert.equal(f.notices.length, 0);
  const { events, portfolio } = f.monitor.read();
  assert.equal(events[0].title, '因上限未建观察');
  assert.deepEqual(events[0].limits.map(({ key, count }) => [key, count]), [['maxPerIndustry', 5], ['maxOpenPositions', 5]]);
  assert.equal(portfolio.openCount, 5);
  assert.equal(portfolio.openWeight, 1);
  const entry = f.monitor.readLedger().items[0];
  assert.equal(entry.official, 'limit-skip');
  assert.deepEqual(entry.limitSkip.limits, events[0].limits);
  assert.equal(entry.officialEvent, null);
});

test('超限台账按榜位记录，递交失败后合并补发仍带回踩回测与超限只数', async (t) => {
  const f = await fixture(t);
  f.plans = [stopPlan('000603', 3, '放量突破'), stopPlan('000602', 2, '放量突破'), stopPlan('000601', 1, '趋势回踩')];
  // 财报行业彼此不同。缺申万映射时，三只仍进入同一限额组。
  f.plans.forEach((p, i) => { p.research = { industry: ['银行', '电子', '交通运输'][i] }; });
  at(f, '2026-12-01', '09:29:00');
  await f.monitor.tick();
  at(f, '2026-12-01', '09:31:00');
  f.fail = true;
  const failed = await f.monitor.tick();
  const skipped = failed.events.find(e => e.kind === 'limit-skip');
  const entries = failed.events.filter(e => e.kind === 'entry');
  assert.equal(skipped.code, '000603');
  assert.equal(skipped.batchId, undefined);
  assert.ok(entries.every(e => e.delivery === 'failed'));
  assert.deepEqual(failed.observations.map(o => o.code), ['000602', '000601']);
  f.fail = false;
  at(f, '2026-12-01', '09:31:16');
  f.monitor = f.create();
  await f.monitor.tick();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].batchId, entries[0].batchId);
  assert.match(f.notices[0].message, /补交通知.*历史回测负收益.*2023-11-28 至 2026-11-27.*−19.43%.*−41.58%.*−0.25.*529 笔/);
  assert.match(f.notices[0].message, /另有 1 只因上限未建观察/);
  const ledger = f.monitor.readLedger('2026-12-01');
  assert.equal(ledger.summary.limitSkipped, 1);
  assert.equal(ledger.summary.officialTriggered, 2);
  assert.equal(ledger.summary.submitted, 2);
  assert.match(ledger.items[0].officialLabel, /因上限未建观察.*行业未知.*当前 2 只，上限 2 只/);
  assert.ok(ledger.items[0].firstOfficial);
  const review = await reviewPlanLedger({}, ledger, f.monitor.read(), f.stamp, async () => ({ bars: [] }));
  assert.ok(review.items.some(i => i.code === skipped.code && i.group === 'five'));
  assert.ok(!review.items.some(i => i.code === skipped.code && i.group === 'official'));
});

test('旧退出明细轮换时累计加权收益保留，重启可读', async (t) => {
  const f = await fixture(t);
  const archived = Array.from({ length: 249 }, (_, index) => simulate(String(100000 + index), { status: 'closed' }));
  archived.push(simulate('000602', { status: 'closed', changePct: 0.1 }));
  await seed(f, archived);
  const snapshot = await f.monitor.tick();
  assert.equal(snapshot.observations.length, 250);
  assert.equal(snapshot.observations.some(({ code }) => code === '000602'), false);
  assert.equal(snapshot.portfolio.realizedWeightedReturn, 0.2 * 0.1);
  assert.deepEqual(f.create().read().portfolio, snapshot.portfolio);
});

test('买入日收盘跌破含当日的 MA20，次日使用新鲜正式开盘价，优先于止损', async (t) => {
  const f = await fixture(t);
  f.plans = [stopPlan(plan.code, 1, '趋势回踩')];
  await f.monitor.tick();
  const day = '2026-12-01', next = '2026-12-02';
  setBars(f, day, -19, -1);
  f.bars[day] = bar(day, 9.9);
  // 未来的日线不能参与当天 MA20。
  f.bars[next] = bar(next, 11);
  at(f, day, '15:10:00');
  let out = await f.monitor.tick();
  assert.deepEqual(out.observations[0].pendingExit, { reason: 'ma20-break', signalDate: day, adjustment: noAdjustment });
  assert.deepEqual(f.monitor.readLedger(day).items[0].observationExit.pendingExit, out.observations[0].pendingExit);
  f.monitor = f.create();
  at(f, next, '09:29:00');
  await f.monitor.tick();
  at(f, next, '09:31:00');
  f.quote = { open: 9.3, price: 9.25, prevClose: 9.9, tradeTime: 92500 };
  assert.equal((await f.monitor.tick()).observations[0].status, 'open');
  f.quote.tradeTime = 93100;
  out = await f.monitor.tick();
  assert.equal(out.observations[0].exitPrice, 9.3);
  assert.equal(out.observations[0].exitBasis, 'open');
  assert.equal(out.observations[0].pendingExit, null);
  assert.equal(out.events[0].kind, 'paper-ma20-break');
  assert.deepEqual(out.events[0].adjustment, noAdjustment);
  assert.match(out.events[0].title, /趋势破位，次日开盘退出/);
  assert.match(out.events[0].message, /开盘已触及止损，待退出信号优先/);
  assert.equal(out.portfolio.openCount, 0);
  assert.equal(out.portfolio.realizedWeightedReturn, 0.2 * (9.3 / 10.1 - 1));
  const ledger = f.create().readLedger(day);
  assert.equal(ledger.items[0].observationExit.exitKind, 'paper-ma20-break');
  const review = await reviewPlanLedger({}, ledger, { observations: [] }, f.stamp, async () => ({ bars: [] }));
  assert.match(review.items.find(i => i.group === 'official').observationExit.exitReason, /趋势破位/);
  assert.equal(review.items.find(i => i.group === 'official').observationExit.exitBasis, 'open');
});

test('MA20 消除派现缺口，缺 gp 时按未复权触发并标记观察和退出事件', async (t) => {
  const day = '2026-12-01', next = '2026-12-02';
  for (const available of [true, false]) {
    const f = await fixture(t);
    const gpFile = join(f.dir, 'gpsz000601.dat');
    if (available) {
      await writeFile(gpFile, gpRecords([[30, 20261201, 5, 0], [30, 20261202, 100, 0]]));
      await writeFile(join(f.dir, 'gpcw20260930.dat'), financeRecords(20260930, [[plan.code, 100_000]]));
    } else {
      await rm(gpFile);
    }
    await f.monitor.tick();
    setBars(f, day, -19, -1);
    f.bars[day] = bar(day, 9.5);
    at(f, day, '15:10:00');
    const [obs] = (await f.monitor.tick()).observations;
    if (available) {
      assert.equal(obs.pendingExit, null);
      assert.equal(obs.adjustment.status, 'ok');
      assert.deepEqual(obs.adjustment.events.map(({ date }) => date), [day]);
    } else {
      assert.equal(obs.pendingExit.reason, 'ma20-break');
      assert.equal(obs.adjustment.status, 'unavailable');
      assert.match(obs.adjustment.reason, /复权数据缺失，按未复权计算/);
      at(f, next, '09:31:00');
      f.quote = { open: 9.55, price: 9.55, prevClose: 9.5 };
      const { events } = await f.monitor.tick();
      assert.equal(events[0].kind, 'paper-ma20-break');
      assert.deepEqual(events[0].adjustment, obs.adjustment);
    }
  }
});

test('第20个交易日收盘到期，等于 MA20 不算破位，离线以完整日线的开盘价补核', async (t) => {
  const f = await fixture(t);
  const day = '2026-11-02', signal = tradingDayOffset(day, 19), next = tradingDayOffset(day, 20);
  await seed(f, [simulate(plan.code, { entryDate: day, sellableFrom: tradingDayOffset(day, 1) })]);
  setBars(f, day, -19, 20, 10.11);
  at(f, tradingDayOffset(day, 18), '16:00:00');
  assert.equal((await f.monitor.tick()).observations[0].pendingExit, null);
  at(f, signal, '16:00:00');
  assert.deepEqual((await f.monitor.tick()).observations[0].pendingExit, { reason: 'expiry', signalDate: signal, adjustment: noAdjustment });
  f.bars[next] = bar(next, 10.4, 9.9);
  at(f, tradingDayOffset(day, 21), '16:00:00');
  const out = await f.create().tick();
  assert.equal(out.observations[0].exitDate, next);
  assert.equal(out.observations[0].exitPrice, 9.9);
  assert.equal(out.events[0].kind, 'paper-expiry');
  assert.match(out.events[0].title, /持满20个交易日到期，次日开盘退出/);
  assert.equal(out.events[0].delivery, 'recorded');
  assert.equal(f.notices.length, 0);
});

test('同时破位与到期保留破位原因及到期标记，开盘一字跌停及停牌后继续顺延', async (t) => {
  const f = await fixture(t);
  const day = '2026-11-02', signal = tradingDayOffset(day, 19);
  const blocked = tradingDayOffset(day, 20), suspended = tradingDayOffset(day, 21), next = tradingDayOffset(day, 22);
  await seed(f, [simulate(plan.code, { entryDate: day, sellableFrom: tradingDayOffset(day, 1) })]);
  setBars(f, day, -19, 19);
  f.bars[signal] = bar(signal, 9.8);
  f.bars[blocked] = bar(blocked, 8.82);
  f.bars[suspended] = bar(suspended, 8.82, 8.82, 0);
  f.bars[next] = bar(next, 9.1, 9);
  at(f, blocked, '09:31:00');
  f.quote = { price: 8.82, open: 8.82, prevClose: 9.8 };
  const blockedOut = await f.monitor.tick();
  assert.equal(blockedOut.observations[0].exitBlocked.date, blocked);
  assert.deepEqual(blockedOut.observations[0].pendingExit, { reason: 'ma20-break', signalDate: signal,
    alsoExpired: true, adjustment: noAdjustment });
  at(f, suspended, '16:00:00');
  const halted = await f.create().tick();
  assert.equal(halted.observations[0].exitBlocked.date, suspended);
  assert.equal(halted.observations[0].lastCloseDate, blocked);
  assert.equal(halted.observations[0].suspensionGap, suspended);
  at(f, next, '16:00:00');
  const restarted = f.create();
  assert.equal((await restarted.tick()).observations[0].status, 'open');
  restarted.confirmSuspension(halted.observations[0].id, suspended, '离线样例：交易所停牌公告');
  const out = await f.create().tick();
  assert.equal(out.observations[0].exitDate, next);
  assert.equal(out.observations[0].exitPrice, 9);
  assert.equal(out.observations[0].exitSignal.alsoExpired, true);
  assert.equal(out.observations[0].suspensionGap, null);
  assert.equal(out.observations[0].exitBlocked.reason, '已核实全天停牌');
  assert.match(out.events[0].message, /同日也到期.*已顺延/);
});

test('同日盘中止损、收盘止损和收盘目标均优先于收盘破位或到期', async (t) => {
  const day = '2026-11-02', signal = tradingDayOffset(day, 19), previous = tradingDayOffset(day, 18);
  for (const [basis, closing, triggerPrice, kind] of [['intraday', 9.4, 9.4, 'paper-stop'],
    ['close', 9.4, null, 'paper-stop'], ['close', 10.5, null, 'paper-target']]) {
    const f = await fixture(t);
    await seed(f, [simulate(plan.code, { entryDate: day, sellableFrom: tradingDayOffset(day, 1), ...(kind === 'paper-target' && { target: 10.45 }) })]);
    setBars(f, day, -19, 18);
    f.bars[signal] = bar(signal, closing);
    at(f, previous, '16:00:00');
    await f.monitor.tick();
    at(f, signal, basis === 'intraday' ? '10:00:00' : '15:30:00');
    if (triggerPrice) f.quote = { price: triggerPrice };
    const out = await f.monitor.tick();
    assert.equal(out.events[0].kind, kind);
    assert.equal(out.observations[0].exitBasis, basis);
    assert.equal(out.observations[0].pendingExit, null);
  }
});

test('旧观察在最近已记录的收盘补查新规则，并保留待补核的开盘', async (t) => {
  const f = await fixture(t);
  const entry = '2026-11-30', signal = '2026-12-01', next = '2026-12-02';
  await seed(f, [simulate(plan.code, { entryDate: entry, lastCloseDate: signal, lastClose: 9.9 })]);
  setBars(f, signal, -19, -1);
  f.bars[signal] = bar(signal, 9.9);
  f.bars[next] = { date: next, close: 9.2, volume: 100 };
  at(f, next, '16:00:00');
  const missing = await f.monitor.tick();
  assert.equal(missing.observations[0].status, 'open');
  assert.deepEqual(missing.observations[0].pendingExit, { reason: 'ma20-break', signalDate: signal, adjustment: noAdjustment });
  f.bars[next] = bar(next, 9.2, 9.85);
  const out = await f.create().tick();
  assert.equal(out.events[0].exitReason, '趋势破位，次日开盘退出');
  assert.equal(out.observations[0].exitPrice, 9.85);
});
