import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isTradingDay, marketMoment, tradingDayOffset } from '../lib/calendar.mjs';
import { readConfig } from '../lib/config.mjs';
import { createDashboard } from '../lib/dashboard.mjs';
import { createQuotes } from '../lib/quotes.mjs';
import { syntheticLday } from './research.test.mjs';

test('Shanghai calendar crosses the published year boundary and fails closed for unknown calendars', () => {
  assert.equal(tradingDayOffset('2025-12-31', 1), '2026-01-05');
  assert.equal(tradingDayOffset('2026-01-05', -1), '2025-12-31');
  assert.equal(tradingDayOffset('2026-09-30', 1), '2026-10-08');
  assert.equal(tradingDayOffset('2026-10-03', -1), '2026-09-30');
  for (const day of ['2026-01-04', '2026-02-23', '2026-02-30', '2099-01-05']) assert.equal(isTradingDay(day), false);
  assert.equal(tradingDayOffset('2099-01-05', -1), null);
  const moment = (local) => marketMoment(new Date(local + '+08:00'));
  assert.deepEqual([moment('2026-01-05T09:22:00').session, moment('2026-01-05T09:22:00').expectedCloseDate],
    ['open-auction', '2025-12-31']);
  assert.equal(moment('2026-01-05T12:00:00').session, 'outside');
  assert.equal(moment('2026-01-05T14:56:59').session, 'continuous');
  assert.equal(moment('2026-01-05T14:57:00').session, 'close-auction');
  assert.equal(moment('2026-01-05T14:59:59').expectedCloseDate, '2025-12-31');
  assert.equal(moment('2026-01-05T15:00:00').expectedCloseDate, '2026-01-05');
  assert.equal(moment('2099-01-05T10:00:00').knownCalendar, false);
});

test('closing checks require the requested session, the rule creation date, and consecutive trading days', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'session-alerts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = readConfig([], { TA_INVEST_ROOT: dir, TA_TDX_VIPDOC: join(dir, 'bars'), TA_ALERT_CONFIG: join(dir, 'rules.json') });
  const barsDir = join(config.vipdoc, 'sz', 'lday');
  await mkdir(join(dir, 'watchlist'), { recursive: true });
  await writeFile(join(dir, 'watchlist', 'holdings.csv'), '代码,股数\n000001,100\n');
  await mkdir(barsDir, { recursive: true });
  const levels = [{ type: 'stop_below', price: 11 }, { type: 'add_above', price: 8, consecutiveCloses: 3 }];
  const rows = [[20261126, 910], [20261130, 999], [20261201, 950]];
  await writeFile(join(barsDir, 'sz000001.day'), syntheticLday(rows));
  await writeFile(config.alertConfig, JSON.stringify({ version: 1, dataDate: '2026-11-27',
    items: [{ code: '000001', name: '样例', rules: levels }] }));
  let clock = new Date('2026-12-01T11:00:00+08:00');
  const read = (day) => createDashboard(config, {}, async () => null, () => clock)().alerts(day);
  const states = (result) => result.items[0].rules.map((r) => r.triggered);
  assert.deepEqual(states(await read('2026-11-26')), [null, null], '方案尚未形成');
  assert.deepEqual(states(await read('2026-11-27')), [null, null], '缺当天日线');
  assert.deepEqual(states(await read('2026-12-01')), [null, null], '本地文件已有当天记录但仍未收盘');
  const intraday = await read();
  assert.equal(intraday.expectedDate, '2026-11-30');
  assert.deepEqual(states(intraday), [true, null]);
  assert.deepEqual([intraday.checkedRules, intraday.pendingRules], [1, 1]);
  clock = new Date('2026-12-01T15:01:00+08:00');
  assert.deepEqual(states(await read()), [true, null], '连续收盘之间缺少交易日');
  await writeFile(join(barsDir, 'sz000001.day'), syntheticLday([...rows, [20261127, 910]]));
  assert.deepEqual(states(await read()), [true, true]);
  clock = new Date('2026-12-02T15:01:00+08:00');
  const missing = await read();
  assert.deepEqual(states(missing), [null, null], '旧收盘不能充作当日有效');
  assert.deepEqual([missing.count, missing.checkedRules, missing.pendingRules], [0, 0, 2]);
});

test('a fresh cloud file only makes individually current trading ticks eligible for alerts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'per-ticker-alerts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'quotes.json');
  const config = readConfig([], { TA_INVEST_ROOT: dir, TA_TDX_VIPDOC: join(dir, 'bars'),
    TA_QUOTES_ADAPTER: 'cloud-snapshot', TA_QUOTES_CLOUD_SNAPSHOT: file });
  config.quotes.etfs = [];
  const moment = new Date('2026-11-30T10:00:00+08:00');
  const ticks = [
    { RefreshTime: '10:00:00', TradeDate: '20261130' }, { RefreshNum: '095929' }, { RefreshNum: '100006' },
    {}, { RefreshNum: '100000', TradeDate: '20261127' }, { RefreshNum: '100000', Volume: 0 },
  ];
  const codes = ticks.map((_, i) => String(i + 1).padStart(6, '0'));
  const data = Object.fromEntries(ticks.map((tick, i) => [codes[i] + '.SZ',
    { Now: 8, LastClose: 9, Volume: 100, Amount: 80000, ...tick }]));
  await writeFile(file, JSON.stringify({ fetched_at: moment.toISOString(), age_ms: 0, data }));
  const quotes = createQuotes(config, { now: () => moment });
  t.after(() => quotes.close());
  const watchlist = codes.map((code) => ({ key: 'XSHE:' + code }));
  const market = await quotes(watchlist);
  assert.deepEqual(market.items.map((r) => r.triggerEligible === true), [true, false, false, false, false, false]);
  const alarms = await quotes(watchlist, { forAlerts: true });
  assert.equal(alarms.items[0].basis, 'intraday');
  assert.ok(alarms.items.slice(1).every((r) => r.source === 'local' && r.price === null));
  await writeFile(file, JSON.stringify({ fetched_at: '2026-11-30T10:01:00+08:00', age_ms: 0, data }));
  assert.ok((await quotes(watchlist, { forAlerts: true })).items.every((r) => r.triggerEligible !== true));
});
