import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeIndicators, defaultParams, ema, sma } from '../lib/indicators.mjs';

const approx = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
const fixture = (closes) => closes.map((close, index) => ({ close, high: close, low: close, volume: (index + 1) * 10 }));

test('TDX SMA and EMA seed from first valid input and apply the correct weights', () => {
  const values = [null, 3, 6, 9];
  const smoothed = sma(values, 3, 1);
  assert.deepEqual(smoothed.slice(0, 3), [null, 3, 4]);
  approx(smoothed[3], 17 / 3);
  assert.deepEqual(ema(values, 3), [null, 3, 4.5, 6.75]);
  assert.deepEqual(ema(values, 3), sma(values, 4, 2));
});

test('MA, BOLL and MAVOL use complete windows; BOLL supports sample and population deviations', () => {
  const bars = fixture([1, 2, 3, 4, 5, 6]);
  const options = { params: { ...defaultParams, boll: [3, 2] } };
  const result = computeIndicators(bars, options);
  assert.deepEqual(result.ma[5], [null, null, null, null, 3, 4]);
  assert.deepEqual(result.vol.mavol5, [null, null, null, null, 30, 40]);
  assert.ok(result.vol.mavol10.every((value) => value === null));
  assert.deepEqual(result.boll.mid, [null, null, 2, 3, 4, 5]);
  assert.deepEqual(result.boll.ub, [null, null, 4, 5, 6, 7]);
  assert.deepEqual(result.boll.lb, [null, null, 0, 1, 2, 3]);
  const population = computeIndicators(bars, { ...options, names: ['boll'], stdMode: 'population' }).boll;
  approx(population.ub[5], 5 + 2 * Math.sqrt(2 / 3));
});

test('KDJ seeds at the first full window and uses RSV zero for a flat range', () => {
  const bars = fixture([10, 10, 10, 11, 12, 9, 9, 9]);
  const { k, d, j } = computeIndicators(bars, { names: ['kdj'], params: { kdj: [3, 3, 3] } }).kdj;
  assert.deepEqual(k.slice(0, 3), [null, null, 0]);
  approx(k[3], 100 / 3);
  approx(d[3], 100 / 9);
  approx(j[3], 700 / 9);
  approx(k[4], 500 / 9);
  approx(k[5], 1000 / 27);
  approx(k[7], 4000 / 243);
});

test('RSI handles zero movement, uses the first price change, and MACD doubles the histogram', () => {
  const { rsi, macd } = computeIndicators(fixture([10, 10, 10, 12, 11]), {
    names: ['macd', 'rsi'], params: { macd: [2, 3, 3], rsi: [6, 12, 24] },
  });
  for (const series of Object.values(rsi)) assert.deepEqual(series.slice(0, 4), [null, 0, 0, 100]);
  approx(rsi[6][4], 62.5);
  approx(macd.dif[3], 1 / 3);
  approx(macd.dea[3], 1 / 6);
  approx(macd.macd[3], 1 / 3);
});

test('all indicators on 7200 daily bars have a 20-run median below 50 ms', () => {
  const bars = fixture(Array.from({ length: 7200 }, (_, i) => 100 + i / 100 + 10 * Math.sin(i)));
  const options = { params: { ...defaultParams, ma: [5, 10, 20, 60, 200] } };
  for (let i = 0; i < 5; i++) computeIndicators(bars, options);
  const times = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    computeIndicators(bars, options);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const median = (times[9] + times[10]) / 2;
  console.log('indicator-bench median ms', median.toFixed(3));
  assert.ok(median < 50, `indicator median ${median} ms`);
});
