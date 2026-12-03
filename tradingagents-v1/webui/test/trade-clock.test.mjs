import test from 'node:test';
import assert from 'node:assert/strict';
import { freshTrade, tradeClockTracker } from '../lib/quotes.mjs';

test('two fresh snapshots can establish a conservative trade interval when vendor time is absent', () => {
  const check = tradeClockTracker();
  const base = new Date('2026-12-01T09:30:01+08:00');
  const item = { date: '2026-12-01', code: '002948', source: 'cloud-snapshot', prevClose: 6, valid: true,
    tradeTime: null, volume: 200, amount: 1200 };
  const sample = (seconds, row, recorded = seconds) => {
    const now = new Date(+base + seconds * 1000);
    const result = check([row], +base + recorded * 1000, now, 30000)[0];
    return freshTrade(result, now, 30000);
  };
  assert.equal(sample(0, item), false);
  assert.equal(sample(4, item), false);
  const changed = { ...item, volume: 201, amount: 1206 };
  assert.equal(sample(6, changed), true);
  assert.equal(sample(8, changed, 6), true);
  assert.equal(sample(37, changed), false);
  assert.equal(sample(40, { ...changed, volume: 202 }), false);
  assert.equal(sample(42, { ...changed, volume: 203, amount: 1300, vendorDate: '2026-11-30' }), false);
  assert.equal(sample(45, { ...changed, volume: 100, amount: 600 }), false);
});
