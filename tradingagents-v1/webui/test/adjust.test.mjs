import assert from 'node:assert/strict';
import { access, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adjustBars, adjustDailyWindow, exRightsEvents } from '../lib/adjust.mjs';
import { readConfig } from '../lib/config.mjs';
import { readLday } from '../lib/lday.mjs';
import { financeRecords, gpRecords } from './fixtures/adjust.mjs';

const code = '600519';
const bar = (date, close, volume = 100) => ({ date, open: close, high: close, low: close, close, volume, amount: 1000 });

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tdx-adjust-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gp = (records) => writeFile(join(dir, 'gpsh600519.dat'), gpRecords(records));
  const cw = (stamp, records) => writeFile(join(dir, `gpcw${stamp}.dat`), financeRecords(stamp, records));
  return { dir, gp, cw };
}

test('派现、送转、同日多条累加和多日因子连乘，绕过无效或同日股本', async (t) => {
  const { dir, gp, cw } = await fixture(t);
  await Promise.all([
    gp([[30, 20250902, 6, 0], [30, 20250904, 0, 30], [30, 20250902, 4, 0], [31, 20250902, 999, 999]]),
    cw(20250904, [[code, 1]]),
    cw(20250902, [[code, 0]]),
    cw(20250831, [['600000', 100_000]]),
    cw(20250830, [[code, 100_000]]),
  ]);
  const bars = [bar('2025-09-01', 10), bar('2025-09-02', 9), bar('2025-09-03', 9), bar('2025-09-04', 2.25)];
  const { bars: prices, adjustment } = await adjustDailyWindow(dir, code, bars);
  assert.equal(adjustment.status, 'ok');
  assert.deepEqual(adjustment.events.map(({ date, cashPerShare, bonusPerShare, factor, shares }) =>
    [date, cashPerShare, bonusPerShare, factor, shares]), [
    ['2025-09-02', 1, 0, 0.9, 100_000], ['2025-09-04', 0, 3, 0.25, 100_000],
  ]);
  for (const key of ['open', 'high', 'low', 'close']) assert.deepEqual(prices.map(b => b[key]), [2.25, 2.25, 2.25, 2.25]);
  for (const key of ['volume', 'amount']) assert.deepEqual(prices.map(b => b[key]), bars.map(b => b[key]));
  assert.equal(prices.at(-1), bars.at(-1));
  assert.equal(bars[0].close, 10);
});

test('类型 30 的零日期记录与有效除权混存时只应用有效事件', async (t) => {
  const { dir, gp, cw } = await fixture(t);
  await gp([[30, 0, 999, 999], [30, 20250902, 10, 0]]);
  await cw(20250831, [[code, 100_000]]);
  const bars = [bar('2025-09-01', 10), bar('2025-09-02', 9)];
  assert.deepEqual(await exRightsEvents(dir, code), [{ date: '2025-09-02', cashTotal: 10, bonusTotal: 0 }]);
  const result = await adjustDailyWindow(dir, code, bars);
  assert.equal(result.adjustment.status, 'ok');
  assert.equal(result.adjustment.events.length, 1);
  assert.equal(result.adjustment.events[0].factor, 0.9);
  assert.deepEqual(result.bars.map(({ close }) => close), [9, 9]);
});

test('仅有类型 30 的零日期记录时视为无事件', async (t) => {
  const { dir, gp } = await fixture(t);
  await gp([[30, 0, 999, 999]]);
  const bars = [bar('2025-09-01', 10), bar('2025-09-02', 9)];
  const result = await adjustDailyWindow(dir, code, bars);
  assert.equal(result.bars, bars);
  assert.deepEqual(result.adjustment, { status: 'none', events: [], reason: null });
});

test('窗口外事件不参与；首日事件需要前一根有效日线；因子大于 1 或为 0 时整窗回退', async () => {
  const bars = [bar('2025-09-02', 9), bar('2025-09-03', 9)];
  const event = { date: bars[0].date, cashTotal: 10, bonusTotal: 0 };
  const prior = bar('2025-09-01', 10);
  const shares = () => 100_000;
  assert.equal((await adjustBars(bars, [{ ...event, date: '2025-09-04' }])).adjustment.status, 'none');
  assert.equal((await adjustBars(bars, [event], shares)).adjustment.status, 'unavailable');
  const result = await adjustBars(bars, [event], shares, prior);
  assert.equal(result.adjustment.status, 'ok');
  assert.equal(result.adjustment.events[0].factor, 0.9);
  assert.deepEqual(result.bars, bars);
  for (const cashTotal of [-1, 100]) {
    const fallback = await adjustBars(bars, [{ ...event, cashTotal }], shares, prior);
    assert.equal(fallback.bars, bars);
    assert.equal(fallback.adjustment.status, 'unavailable');
    assert.match(fallback.adjustment.reason, /超出/);
  }
});

test('缺少、截断或越界的文件安全回退，有效文件在窗口内无事件时为 none', async (t) => {
  const { dir, gp, cw } = await fixture(t);
  const bars = [bar('2025-09-01', 10), bar('2025-09-02', 9)];
  const run = () => adjustDailyWindow(dir, code, bars);
  assert.match((await run()).adjustment.reason, /复权数据缺失，按未复权计算/);
  await gp([[30, 20250903, 10, 0]]);
  assert.equal((await run()).adjustment.status, 'none');
  await gp([[30, 20250902, 10, 0], [31, 20250902, 0, 0]]);
  assert.match((await run()).adjustment.reason, /有效总股本/);
  await cw(20250831, [[code, 100_000]]);
  assert.equal((await run()).adjustment.status, 'ok');
  await writeFile(join(dir, 'gpcw20250831.dat'), financeRecords(20250831, [[code, 100_000]]).subarray(0, -1));
  assert.match((await run()).adjustment.reason, /股本文件/);
  await writeFile(join(dir, 'gpsh600519.dat'), Buffer.alloc(14));
  assert.equal((await run()).adjustment.status, 'unavailable');
  await assert.rejects(async () => exRightsEvents(dir, '../600519'), /股票代码无效/);
  if (process.platform !== 'win32') {
    const outside = await fixture(t);
    await outside.gp([]);
    await rm(join(dir, 'gpsh600519.dat'));
    await symlink(join(outside.dir, 'gpsh600519.dat'), join(dir, 'gpsh600519.dat'));
    assert.equal((await run()).adjustment.status, 'unavailable');
  }
});

test('其他无效日期或非有限金额仍使除权除息文件安全回退', async (t) => {
  const bars = [bar('2025-09-01', 10), bar('2025-09-02', 9)];
  for (const invalid of [[30, 20251301, 10, 0], [30, 20250902, NaN, 0], [30, 0, 0, Infinity]]) {
    const { dir, gp } = await fixture(t);
    await gp([[30, 20250902, 10, 0], invalid]);
    await assert.rejects(exRightsEvents(dir, code), /日期或金额无效/);
    assert.equal((await adjustDailyWindow(dir, code, bars)).adjustment.status, 'unavailable');
  }
});

test('派现缺口在未复权 MA20 下误判破位，按窗口末日复权后等于均线', async (t) => {
  const { dir, gp, cw } = await fixture(t);
  await gp([[30, 20250920, 5, 0], [30, 20250921, 50, 0]]);
  await cw(20250831, [[code, 100_000]]);
  const bars = Array.from({ length: 20 }, (_, i) => bar(`2025-09-${String(i + 1).padStart(2, '0')}`, i < 19 ? 10 : 9.5));
  const ma20 = (window) => window.reduce((sum, b) => sum + b.close, 0) / 20;
  const adjusted = await adjustDailyWindow(dir, code, bars);
  assert.ok(bars.at(-1).close < ma20(bars));
  assert.equal(adjusted.bars.at(-1).close, ma20(adjusted.bars));
  assert.deepEqual(adjusted.adjustment.events.map(({ date }) => date), ['2025-09-20']);
});

test('财务目录优先用环境变量，其余按平台选取默认目录', () => {
  const investRoot = join(tmpdir(), 'test-invest');
  const vipdoc = join(investRoot, 'vipdoc');
  const env = { TA_INVEST_ROOT: investRoot, TA_TDX_VIPDOC: vipdoc };
  assert.equal(readConfig([], env, 'linux').tdxCw, join(vipdoc, 'cw'));
  assert.equal(readConfig([], env, 'win32').tdxCw, join(investRoot, '..', 'tdx-data', 'cw'));
  const tdxCw = join(investRoot, 'override');
  assert.equal(readConfig([], { ...env, TA_TDX_CW: tdxCw }, 'win32').tdxCw, tdxCw);
});

test('只读抽查贵州茅台 2025-12-19 每股派现和因子', async (t) => {
  const vipdoc = process.env.TA_TDX_VIPDOC || join('tdx-data', 'vipdoc'), cw = join(vipdoc, 'cw');
  try { await access(join(cw, 'gpsh600519.dat')); }
  catch (error) {
    if (error.code === 'ENOENT') return t.skip('真实贵州茅台除权除息文件不存在');
    throw error;
  }
  const { bars } = await readLday(vipdoc, code);
  const end = bars.findIndex((b) => b.date === '2025-12-19');
  assert.ok(end > 0);
  const { adjustment } = await adjustDailyWindow(cw, code, bars.slice(end - 1, end + 1));
  assert.equal(adjustment.status, 'ok', adjustment.reason);
  const [event] = adjustment.events;
  assert.equal(event.date, '2025-12-19');
  assert.ok(Math.abs(event.cashPerShare - 23.957) < 0.001, String(event.cashPerShare));
  assert.ok(Math.abs(event.factor - 0.98322) < 0.001, String(event.factor));
});
