import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDashboard } from '../lib/dashboard.mjs';
import { createTradeMonitor } from '../lib/trade-monitor.mjs';
import { readTradeLimits } from '../lib/trade-config.mjs';

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ta-monitor-r3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('holdings, root/item/rule validity gate both intraday and close checks; unreadable ledger fails closed', async (t) => {
  const dir = await directory(t), day = '2026-12-01', code = '600100';
  const config = { investRoot: dir, vipdoc: join(dir, 'vipdoc'), alertConfig: join(dir, 'alerts.json') };
  const holdings = join(dir, 'watchlist/holdings.csv');
  await mkdir(join(dir, 'watchlist'));
  await mkdir(join(config.vipdoc, 'sh/lday'), { recursive: true });
  const buf = Buffer.alloc(32);
  [20261201, 920, 950, 900, 920].forEach((n, i) => buf.writeUInt32LE(n, i * 4));
  buf.writeFloatLE(10000, 20); buf.writeUInt32LE(1000, 24);
  await writeFile(join(config.vipdoc, 'sh/lday/sh600100.day'), buf);
  let stamp;
  const live = async () => ({ realtime: true, items: [{ code, date: day, source: 'tdx-tq', valid: true,
    triggerEligible: true, basis: 'intraday', price: 9.2 }] });
  const dashboard = createDashboard(config, {}, live, () => stamp)();
  for (const [owner, cutoff, branch, expected] of [
    ['600100,100', day, 'root', 1], ['600101,100', day, 'root', 0],
    ['600100,0', day, 'root', 0], ['600100,100', '2026-11-30', 'root', 0],
    ['600100,100', '2026-11-30', 'item', 0], ['600100,100', '2026-11-30', 'rule', 0],
  ]) {
    await writeFile(holdings, '代码,股数\n' + owner + '\n');
    const rule = { type: 'stop_below', price: 9.5 };
    const item = { code, name: '样例', rules: [rule] };
    const root = { version: 1, dataDate: '2026-11-29', items: [item] };
    ({ root, rule, item })[branch].validUntil = cutoff;
    await writeFile(config.alertConfig, JSON.stringify(root));
    stamp = new Date(day + 'T10:31:00+08:00');
    assert.equal((await dashboard.alerts(null, [])).count, expected);
    stamp = new Date(day + 'T16:00:00+08:00');
    assert.equal((await dashboard.alerts(day, [])).count, expected);
  }
  await writeFile(holdings, 'not-the-holdings-header\n1\n');
  const result = await dashboard.alerts(day, []);
  assert.equal(result.holdingsVerified, false); assert.equal(result.count, 0);
  await writeFile(holdings, '代码,名称,股数,成本\n600100,样例,0,10\n');
  config.screenerDir = join(dir, 'screener'); await mkdir(config.screenerDir);
  const ui = createDashboard(config, { paper: async () => ({ trades: [] }) }, async () => null, () => stamp)();
  const overview = await ui.dashboard([]);
  assert.equal(overview.holdings.length, 0); assert.equal(overview.alerts.count, 0);
});

async function monitorFixture(t) {
  const dir = await directory(t);
  const plan = { code: '000001', name: '样例', state: 'planned', strategy: '趋势回踩', rank: 4, score: 82,
    atr14: 0.3, signalClose: 10, stop: 9.4, target: 11.2, entryCap: 10.5 };
  const batch = { validOn: '2026-12-01', dataDate: '2026-11-30', generatedAt: '2026-11-30T20:30:00+08:00', items: [plan] };
  const m = { stamp: new Date('2026-12-01T09:31:00+08:00'), fail: false, sends: 0, prices: {}, bars: {} };
  m.plans = batch;
  m.set = (time) => { m.stamp = new Date(time + '+08:00'); };
  m.make = () => createTradeMonitor({ config: { data: dir, tradeConfigDir: dir }, platform: 'win32', intervalMs: 15000, now: () => m.stamp,
    loadPlans: async () => batch, loadAlerts: async () => ({ available: true, items: [], planDate: batch.dataDate }),
    loadBar: async (_code, day) => m.bars[day], notify: async (notice) => {
      m.sends++; m.notice = notice; if (m.fail) throw Error('mock');
    },
    loadQuotes: async () => {
      const local = new Date(+m.stamp + 28800000).toISOString(), time = local.slice(11, 19);
      return { items: batch.items.map(({code}) => ({ code, source: 'tdx-tq', date: local.slice(0, 10), basis: 'intraday',
        valid: true, realtime: true, volume: 80, amount: 100000, time, tradeTime: time, dataTime: m.stamp.toISOString(),
        price: 10.1, open: 10.05, prevClose: 10, ...m.prices })) };
    } });
  m.file = join(dir, 'trade-monitor.json');
  return m;
}

test('failure remains visible, temporary failures retry with the same durable batch only while eligible', async (t) => {
  const f = await monitorFixture(t); f.fail = true;
  const failed = await f.make().tick();
  assert.equal(failed.events[0].deliveryAttempts, 1);
  assert.equal(failed.deliveryHealth, 'degraded');
  assert.deepEqual(['strategy', 'rank', 'score', 'dataDate'].map((k) => failed.observations[0][k]),
    ['趋势回踩', 4, 82, '2026-11-30']);
  f.fail = false; f.set('2026-12-01T09:31:20');
  f.prices = { price: 10.6 }; await f.make().tick(); assert.equal(f.sends, 1);
  f.prices = {}; const out = await f.make().tick(); await f.make().tick();
  assert.equal(f.sends, 2);
  assert.equal(out.events[0].delivery, 'submitted'); assert.equal(out.events[0].batchId, failed.events[0].batchId);
  assert.equal(out.events[0].deliveryAttempts, 2); assert.equal(out.events.length, 1);
  assert.equal(out.deliveryHealth, 'ready');
});

test('09:35 expires an undelivered entry, interrupted submission remains uncertain and cannot be duplicated', async (t) => {
  const f = await monitorFixture(t); f.fail = true;
  await f.make().tick(); f.set('2026-12-01T09:35:01');
  assert.equal((await f.make().tick()).events[0].delivery, 'expired');
  const data = JSON.parse(await readFile(f.file, 'utf8'));
  Object.assign(data.events[0], { delivery: 'sending', deliveryTriedAt: '2026-12-01T01:31:00Z' });
  await writeFile(f.file, JSON.stringify(data)); f.fail = false;
  const next = await f.make().tick();
  assert.equal(next.events[0].delivery, 'uncertain'); assert.equal(f.sends, 1);
});

test('twenty triggers share one batch; recovery across workers submits its 20 members once within the deadline', async (t) => {
  const f = await monitorFixture(t), template = f.plans.items[0];
  f.plans.items = Array.from({length: 20}, (_, index) => ({ ...template, code: String(index + 1).padStart(6, '0') }));
  const limits = readTradeLimits();
  for (const key of ['maxDailyEntries', 'maxPerIndustry', 'maxOpenPositions']) limits[key].value = 20;
  await writeFile(join(dirname(f.file), 'trade-limits.json'), JSON.stringify(limits));
  f.fail = true; const initial = await f.make().tick();
  assert.equal(initial.events.length, 20); assert.equal(f.sends, 1);
  assert.equal(new Set(initial.events.map((e) => e.batchId)).size, 1);
  f.fail = false; f.set('2026-12-01T09:31:16');
  await Promise.all([f.make().tick(), f.make().tick()]);
  const final = await f.make().tick();
  assert.ok(final.events.every((e) => e.delivery === 'submitted' && e.deliveryAttempts === 2));
  assert.equal(f.sends, 2); assert.match(f.notice.message, /补交通知.*20 条/su);
  assert.equal(f.notice.expiresAt, '2026-12-01T01:35:00.000Z');
});

test('confirmed dated suspension lets the next tradable day close a simulated position exactly once', async (t) => {
  const f = await monitorFixture(t);
  await f.make().tick();
  f.bars = { '2026-12-01': { date: '2026-12-01', close: 10, volume: 200 },
    '2026-12-02': { date: '2026-12-02', close: 10, volume: 0 },
    '2026-12-03': { date: '2026-12-03', close: 9.4, volume: 1200 } };
  f.set('2026-12-04T15:05:00');
  const m = f.make(), open = (await m.tick()).observations[0];
  assert.equal(open.suspensionGap, '2026-12-02'); assert.equal(open.status, 'open');
  assert.deepEqual(open.gapRisk, { date: '2026-12-03', price: 9.4, basis: 'close', status: 'awaiting-gap-review' });
  assert.throws(() => m.confirmSuspension(open.id, '2026-12-03', '停牌公告样例'), /状态/);
  m.confirmSuspension(open.id, '2026-12-02', '隔离样例：已查看证券当日停牌公告');
  const out = await f.make().tick(), obs = out.observations[0];
  assert.equal(obs.exitDate, '2026-12-03'); assert.equal(obs.exitPrice, 9.4);
  assert.equal(obs.suspensionEvidence.length, 1); assert.equal(obs.suspensionGap, null);
  assert.equal(out.events[0].delivery, 'recorded'); assert.equal((await f.make().tick()).events.length, 2);
});
