import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { tradingDayOffset } from '../lib/calendar.mjs';
import { analyzePlan, buildTradePlans, evaluatePlanOpen } from '../lib/trade-plans.mjs';
import { readStrategyNotes, readTradeLimits } from '../lib/trade-config.mjs';
import { financeRecords, gpRecords } from './fixtures/adjust.mjs';

const dataDate = '2026-11-30', validOn = '2026-12-01';
const context = { dataDate, validOn, allowReplay: false, expired: false };
const cents = (n) => Math.round(n * 100) / 100;

function sample(pullback = false) {
  const dates = [dataDate];
  // Only the 70-session indicator window needs this year's official calendar.
  for (let i = 1; i < 75; i++) dates.unshift(tradingDayOffset(dates[0], -1));
  while (dates.length < 251) {
    const prev = new Date(dates[0]);
    prev.setUTCDate(prev.getUTCDate() - 1);
    if (prev.getUTCDay() === 0) prev.setUTCDate(prev.getUTCDate() - 2);
    else if (prev.getUTCDay() === 6) prev.setUTCDate(prev.getUTCDate() - 1);
    dates.unshift(prev.toISOString().slice(0, 10));
  }
  const bars = dates.map((date, i) => {
    const close = cents(10 + i * 0.013 + (pullback ? (i % 2 ? -0.11 : 0.11) : 0));
    return { date, open: cents(close - 0.02), close, high: cents(close + 0.04), low: cents(close - 0.08),
      volume: 1000000, amount: 150000000 };
  });
  const last = bars.at(-1);
  if (!pullback) Object.assign(last, { close: cents(last.close + 0.45), high: cents(last.close + 0.55), volume: 2500000 });
  else bars.at(-2).low = cents(bars.at(-2).low - 0.18);
  const row = { code: '600428', name: '测试股票', key: 'XSHG:600428', rank: 1, total: 75, close: last.close };
  return { bars, row };
}

test('breakout and pullback have independent conditions and ATR risk budgets', () => {
  for (const pullback of [false, true]) {
    const { bars, row } = sample(pullback);
    const item = analyzePlan(row, bars, context);
    assert.equal(item.strategy, pullback ? '趋势回踩' : '放量突破');
    assert.equal(item.state, 'planned');
    assert.equal(item.metrics.volumeRatio, Number((bars.at(-1).volume /
      (bars.slice(-20).reduce((sum, b) => sum + b.volume, 0) / 20)).toFixed(4)));
    let wilder = bars[0].high - bars[0].low;
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i], previous = bars[i - 1].close;
      const tr = Math.max(b.high - b.low, Math.abs(b.high - previous), Math.abs(b.low - previous));
      wilder = (wilder * 13 + tr) / 14;
    }
    assert.ok(Math.abs(item.atr14 - wilder) < 1e-10);
    assert.equal(item.entryCap, Math.floor(Math.round(row.close * 100) * 105 / 100) / 100);
    const risk = Math.min(2 * item.atr14, row.close * 0.08);
    assert.equal(item.stop, cents(row.close - risk));
    assert.equal(item.target, cents(row.close + 2 * risk));
  }
});

test('future bars do not affect candidates; replay only uses the designated full session', () => {
  const { row, bars } = sample();
  const setup = analyzePlan(row, bars, context);
  const open = cents(row.close + 0.04);
  const later = { ...bars.at(-1), date: validOn, open, close: open, high: cents(open + 0.9), low: cents(open - 0.9) };
  assert.deepEqual(analyzePlan(row, [...bars, later], context), setup);
  const past = { ...context, expired: true, allowReplay: true };
  const replay = analyzePlan(row, [...bars, later], past);
  assert.equal(replay.state, 'replay');
  assert.equal(replay.replay.open, open);
  assert.equal(replay.replay.status, 'eligible');
  assert.equal(replay.replay.stop, cents(open - Math.min(2 * setup.atr14, open * 0.08)));
  assert.ok(later.low < replay.replay.stop && later.high > replay.replay.target);
  assert.equal(replay.replay.exit, undefined);
  assert.equal(analyzePlan(row, [...bars, { ...later, low: 4 }], past).replay.status, 'unverified');
  assert.equal(analyzePlan(row, [...bars, { ...later, date: '2026-12-02' }], past).state, 'expired');
  assert.equal(analyzePlan(row, [...bars, { ...later, volume: 0 }], past).replay.status, 'unverified');
});

test('low volume or no pattern leaves an observation; missing history and discontinuities never qualify', () => {
  const { row, bars } = sample();
  const modified = bars.map((b) => ({ ...b }));
  modified.at(-1).volume = 1;
  assert.equal(analyzePlan(row, modified, context).state, 'watch');
  modified.at(-1).volume = 0;
  assert.equal(analyzePlan(row, modified, context).state, 'unavailable');
  assert.equal(analyzePlan(row, bars.slice(1), context).state, 'unavailable');
  assert.equal(analyzePlan(row, bars.slice(0, -1), context).state, 'unavailable');
  assert.equal(analyzePlan({ ...row, close: row.close + 1 }, bars, context).state, 'unavailable');
  const withGap = bars.filter((_, i) => i !== bars.length - 20);
  withGap.unshift({ ...bars[0], date: '2024-12-01' });
  assert.match(analyzePlan(row, withGap, context).reason, /缺口/);
  const discontinuity = structuredClone(bars);
  discontinuity.at(-20).low *= 0.5;
  assert.match(analyzePlan(row, discontinuity, context).reason, /价格断点/);
  assert.equal(analyzePlan({ ...row, name: 'XD测试' }, bars, context).state, 'unavailable');
  assert.equal(analyzePlan({ ...row, code: '688123' }, bars, context).state, 'unavailable');
});

test('live open must agree with official previous close and price bands', () => {
  const { bars, row } = sample(), plan = analyzePlan(row, bars, context);
  const quote = { open: row.close, prevClose: row.close };
  assert.equal(evaluatePlanOpen(plan, quote).status, 'eligible');
  assert.equal(evaluatePlanOpen(plan, { ...quote, open: plan.entryCap }).status, 'eligible');
  assert.equal(evaluatePlanOpen(plan, { ...quote, open: plan.entryCap + 0.01 }).status, 'skipped');
  assert.equal(evaluatePlanOpen(plan, { ...quote, open: plan.stop }).status, 'skipped');
  assert.equal(evaluatePlanOpen(plan, { ...quote, prevClose: row.close - 0.01 }).status, 'unverified');
  assert.equal(evaluatePlanOpen(plan, { open: row.close }).status, 'unverified');
  assert.equal(evaluatePlanOpen(plan, { ...quote, open: plan.entryCap, upperLimit: plan.entryCap }).status, 'skipped');
  assert.equal(evaluatePlanOpen(plan, { ...quote, open: row.close, upperLimit: -1 }).status, 'unverified');
});

test('normal filesystem entry verifies run provenance, close date, publication time and expiry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ta-plan-test-'));
  try {
    const { row, bars } = sample();
    const conf = { screenerDir: join(root, 'ranks'), vipdoc: join(root, 'vipdoc'), tdxCw: join(root, 'cw') };
    conf.dailyReadinessFile = join(root, 'daily-readiness.json');
    const indexFiles = ['sh/lday/sh000001.day', 'sz/lday/sz399001.day'];
    await writeFile(conf.dailyReadinessFile, JSON.stringify({ shMin: 2, szMin: 1, bjMin: 1, indexFiles }));
    const path = dataDate + '/runs/' + 'a'.repeat(32) + '/top20.json';
    const weights = { trend: 0.25, momentum: 0.25, quality: 0.25, value: 0.25, flow: 0 };
    const data = { dataDate, generatedAt: dataDate + 'T18:00:00+08:00', status: 'success', weights, disclaimer: '研究',
      priceSource: 'tdx-local', sourceDates: { price: dataDate, valuation: dataDate, financial: dataDate, flow: null },
      rows: [{ ...row, listDate: '2002-01-01', changePct: 1, turnoverCny: 150000000, pe: 10, pb: 1, marketCap: null,
        scores: weights, missing: [] }] };
    const write = async (name, content) => {
      const dest = join(conf.screenerDir, name);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, JSON.stringify(content));
    };
    const save = async (fixture) => {
      const meta = { dataDate, generatedAt: data.generatedAt };
      await write('latest.json', { ...meta, status: 'success', path });
      await write(path, data);
      await write(join(dirname(path), 'run.json'), { ...meta, success: true, fixture });
    };
    await save(false);
    const buf = Buffer.alloc(32 * bars.length);
    for (const [i, b] of bars.entries()) {
      const pos = i * 32;
      buf.writeUInt32LE(Number(b.date.replaceAll('-', '')), pos);
      ['open', 'high', 'low', 'close'].forEach((k, j) => buf.writeUInt32LE(Math.round(b[k] * 100), pos + (j + 1) * 4));
      buf.writeFloatLE(b.amount, pos + 20);
      buf.writeUInt32LE(b.volume, pos + 24);
    }
    const file = join(conf.vipdoc, 'sh', 'lday', 'sh600428.day');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, buf);
    for (const name of [...indexFiles, 'bj/lday/bj899050.day']) {
      const target = join(conf.vipdoc, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, buf.subarray(-32));
    }
    const before = new Date('2026-12-01T09:00:00+08:00');
    const initial = await buildTradePlans(conf, before);
    assert.equal(initial.items[0].state, 'planned');
    assert.equal(initial.items[0].adjustment.status, 'unavailable');
    assert.match(initial.items[0].adjustment.reason, /复权数据缺失，按未复权计算/);
    assert.equal(initial.items[0].industry, '交通运输');
    assert.equal(initial.industrySource.count, 5917);
    assert.match(initial.industrySource.source, /申万宏源研究所/);
    assert.equal(initial.industrySource.asOf, '2026-12-01');
    assert.equal(initial.items[0].note.cumulativeReturn, 0.0575);
    assert.equal(initial.items[0].note.benchmark.cumulativeReturn, 0.1548);
    assert.match(initial.items[0].note.text, /沪深300历史成分回测.*\+5.75%.*−27.33%.*371 笔/);
    assert.equal(initial.tradeLimits.maxDailyEntries.value, 3);
    assert.equal(initial.tradeLimits.fallback, false);
    await mkdir(conf.tdxCw);
    await writeFile(join(conf.tdxCw, 'gpsh600428.dat'), gpRecords([[30, 20261130, 0, 1], [30, 20261201, 999, 0]]));
    await writeFile(join(conf.tdxCw, 'gpcw20260930.dat'), financeRecords(20260930, [[row.code, 10_000]]));
    const splitHistory = Buffer.from(buf);
    for (let index = 0; index < bars.length - 1; index++) {
      for (const key of [4, 8, 12, 16]) {
        const pos = index * 32 + key;
        splitHistory.writeUInt32LE(buf.readUInt32LE(pos) * 2, pos);
      }
    }
    await writeFile(file, splitHistory);
    const [adjusted] = (await buildTradePlans(conf, before)).items;
    assert.equal(adjusted.state, 'planned');
    assert.equal(adjusted.adjustment.status, 'ok');
    assert.deepEqual(adjusted.adjustment.events.map(({ date, factor }) => [date, factor]), [[dataDate, 0.5]]);
    for (const key of ['signalClose', 'entryCap', 'stop', 'target', 'metrics']) assert.deepEqual(adjusted[key], initial.items[0][key]);
    const tradeConfigDir = join(root, 'config');
    await mkdir(tradeConfigDir);
    const configFile = (name) => join(tradeConfigDir, name);
    const unavailable = (await buildTradePlans({ ...conf, tradeConfigDir }, before));
    assert.equal(unavailable.items[0].note, null);
    assert.equal(unavailable.items[0].industry, '行业未知');
    assert.equal(unavailable.items[0].noteText, '回测说明配置缺失');
    assert.equal(unavailable.tradeLimits.fallback, true);
    assert.match(unavailable.tradeLimits.message, /已使用默认值/);
    await Promise.all([
      writeFile(configFile('strategy-notes.json'), '损坏'),
      writeFile(configFile('trade-limits.json'), '{"maxDailyEntries":{}}'),
      writeFile(configFile('industry-map.json'), JSON.stringify({ map: { '600428': { industry: '交通运输' } } })),
    ]);
    const corrupt = await buildTradePlans({ ...conf, tradeConfigDir }, before);
    assert.equal(corrupt.items[0].state, 'planned');
    assert.equal(corrupt.items[0].industry, '交通运输');
    assert.equal(corrupt.items[0].noteText, '回测说明配置缺失');
    assert.equal(corrupt.tradeLimits.maxOpenPositions.value, 5);
    assert.equal(corrupt.tradeLimits.positionWeight.value, 0.2);
    await writeFile(configFile('industry-map.json'), '损坏');
    assert.equal((await buildTradePlans({ ...conf, tradeConfigDir }, before)).items[0].industry, '行业未知');
    assert.equal((await buildTradePlans(conf, new Date('2026-12-01T09:34:59+08:00'))).items[0].state, 'planned');
    assert.equal((await buildTradePlans(conf, new Date('2026-12-01T09:35:00+08:00'))).items[0].state, 'expired');
    assert.equal((await buildTradePlans(conf, new Date('2026-12-01T15:00:00+08:00'))).items[0].state, 'expired');
    await save(true);
    assert.equal((await buildTradePlans(conf, before)).status, 'unavailable');
    data.generatedAt = '2026-12-01T10:30:00+08:00';
    await save(false);
    assert.equal((await buildTradePlans(conf, new Date('2026-12-01T10:31:00+08:00'))).status, 'unavailable');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('回测数字和标记来自配置，更新策略说明后无需重启', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ta-strategy-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const examples = readStrategyNotes();
  const { source, period, benchmark, universe } = examples['趋势回踩'];
  assert.equal(source, 'historical HS300 constituent backtest (example summary)');
  assert.match(examples['趋势回踩'].text, /历史回测负收益.*2023-11-28 至 2026-11-27.*沪深300历史成分回测.*−19.43%.*−41.58%.*−0.25.*529 笔.*\+15.48%/);
  const replacement = { source, period, universe, benchmark, strategies: {
    '趋势回踩': { ...examples['趋势回踩'], cumulativeReturn: 0.02, label: '更新回测', negative: false },
  } };
  const path = join(dir, 'strategy-notes.json');
  assert.deepEqual(readStrategyNotes(dir), {});
  await writeFile(path, JSON.stringify(replacement));
  assert.match(readStrategyNotes(dir)['趋势回踩'].text, /更新回测.*\+2.00%/);
  assert.doesNotMatch(readStrategyNotes(dir)['趋势回踩'].text, /历史回测负收益/);
  replacement.strategies['趋势回踩'].negative = true;
  await writeFile(path, JSON.stringify(replacement));
  assert.deepEqual(readStrategyNotes(dir), {});
  assert.equal(readTradeLimits(dir).maxPerIndustry.status, '待验证');
});
