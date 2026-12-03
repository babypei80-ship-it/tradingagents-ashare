import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../lib/config.mjs';
import { createCloudSnapshot } from '../lib/cloud-snapshot.mjs';
import { evaluateAlert } from '../lib/dashboard.mjs';
import { countQuoteSources, createQuotes, indexValidQuotes, parseShanghaiTime, readQuotesSettings,
  tdxTqAdapter, tradingSession } from '../lib/quotes.mjs';
import { createTqBridge } from '../lib/tq-bridge.mjs';
import { syntheticLday } from './research.test.mjs';

const now = () => new Date('2026-11-30T02:00:00Z');
const first = { code: '600000', name: '样例', symbol: '600000.SH' };
const second = { code: '000001', name: '样例二', symbol: '000001.SZ' };
const tick = { ErrorId: '0', Now: '9.5', LastClose: '10', Volume: '1250', Amount: '1174500', RefreshNum: '100001' };
const bridgeReply = (data) => ({ stdout: JSON.stringify({ source: 'tdx-tq', data }) });
const writeEmptyCloud = (config) => writeFile(config.quotes.cloudSnapshot,
  JSON.stringify({ fetched_at: now().toISOString(), age_ms: 0, data: {} }));

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ta-quotes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = readConfig([], { TA_INVEST_ROOT: directory, TA_TDX_BRIDGE: join(directory, 'bridge.py'),
    TA_TDX_PYTHON: process.env.TA_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), TA_QUOTES_ADAPTER: 'tq' });
  config.quotes.etfs = [];
  config.quotes.bridgeMode = 'oneshot';
  const daily = join(config.vipdoc, 'sh', 'lday');
  await mkdir(daily, { recursive: true });
  await mkdir(join(directory, 'watchlist'));
  await writeFile(join(directory, 'watchlist', 'holdings.csv'), '代码,名称,成本,股数\n600000,样例,10,100\n');
  await writeFile(join(daily, 'sh600000.day'), syntheticLday([[20261126, 1000], [20261127, 1100]]));
  return config;
}

test('Shanghai quotes follow exchange sessions through the closing auction', () => {
  for (const [clock, open] of Object.entries({
    '09:29': false, '09:30': true, '11:30': true, '11:31': false, '12:59': false,
    '13:00': true, '14:57': true, '14:59': true, '15:00': false, '15:01': false,
  })) {
    const result = tradingSession(new Date(`2026-11-30T${clock}:00+08:00`));
    assert.equal(result.open, open, clock);
    assert.equal(result.reason, open ? '交易时段' : '非交易时段');
  }
  assert.equal(tradingSession(new Date('2026-11-27T18:00:00-08:00')).open, false, '上海已是周六');
  assert.equal(tradingSession(new Date('2026-11-29T18:00:00-08:00')).open, true, '上海已是周一');
});

test('quote configuration defaults, validates the timeout range and selects the Windows venv', async (t) => {
  const config = await fixture(t);
  const directory = config.investRoot;
  await mkdir(join(directory, 'config'));
  const file = join(directory, 'config', 'quotes.json');
  const settings = { adapter: 'auto', etfs: [], refreshSeconds: 5 };
  await writeFile(file, JSON.stringify(settings));
  const defaults = readQuotesSettings(directory, {});
  assert.equal(defaults.timeoutMs, 10000);
  assert.equal(defaults.bridgeMode, 'persistent');
  assert.equal(defaults.cloudStaleMs, 30000);
  assert.equal(config.quotes.cloudSnapshot, join(directory, 'tdx-data', 'snapshot-latest.json'));
  const override = join(directory, 'custom.json');
  assert.equal(readConfig([], { TA_QUOTES_ADAPTER: 'cloud-snapshot', TA_QUOTES_CLOUD_SNAPSHOT: override })
    .quotes.cloudSnapshot, override);
  for (const cloudStaleMs of [9999, 300001, 10000.5]) {
    await writeFile(file, JSON.stringify({ ...settings, cloudStaleMs }));
    assert.throws(() => readQuotesSettings(directory, {}), /行情配置无效/);
  }
  for (const cloudStaleMs of [10000, 300000]) {
    await writeFile(file, JSON.stringify({ ...settings, cloudStaleMs }));
    assert.equal(readQuotesSettings(directory, {}).cloudStaleMs, cloudStaleMs);
  }
  for (const timeoutMs of [0, 30001]) {
    await writeFile(file, JSON.stringify({ ...settings, timeoutMs }));
    assert.throws(() => readQuotesSettings(directory, {}), /行情配置无效/);
  }
  await writeFile(file, JSON.stringify({ ...settings, timeoutMs: 3000 }));
  config.quotes = readQuotesSettings(directory, { TA_QUOTES_ADAPTER: 'tq' });
  assert.equal(config.quotes.timeoutMs, 8000);
  assert.equal(config.quotes.bridgeMode, 'persistent');
  let actualTimeout;
  const quotes = createQuotes(config, { now, platform: 'linux', execute: async (_file, args, options) => {
    actualTimeout = options.timeout;
    assert.deepEqual(args.slice(-2), ['--timeout', '6.5']);
    return bridgeReply(tick);
  } });
  t.after(() => quotes.close());
  assert.equal((await quotes()).realtime, true);
  assert.equal(actualTimeout, 8000);
  await writeFile(file, JSON.stringify({ ...settings, timeoutMs: 30000, bridgeMode: 'oneshot' }));
  assert.equal(readQuotesSettings(directory, {}).timeoutMs, 30000);
  assert.equal(readQuotesSettings(directory, {}).bridgeMode, 'oneshot');
  const venv = join(directory, '.venv', 'Scripts');
  await mkdir(venv, { recursive: true });
  await writeFile(join(venv, 'python.exe'), '');
  const env = { TA_INVEST_ROOT: directory };
  assert.equal(readConfig([], env, 'win32').tdxPython, join(venv, 'python.exe'));
  assert.equal(readConfig([], { ...env, TA_AKSHARE_PYTHON: 'ak.exe', TA_TDX_PYTHON: ' ' }, 'win32').tdxPython, 'ak.exe');
});

test('vendor names strip control characters and keep at most 100 Unicode characters', async (t) => {
  const config = await fixture(t);
  const value = ' \x00\x1b平\u0085安\u202e' + '𠮷'.repeat(105);
  const quotes = createQuotes(config, { now, platform: 'linux', execute: async () =>
    bridgeReply({ [first.symbol]: tick, [second.symbol]: { ...tick, Name: value } }) });
  t.after(() => quotes.close());
  const result = await quotes([{ key: 'XSHE:000001' }]);
  assert.equal(result.items[1].name, '平安' + '𠮷'.repeat(98));
});

test('TQ normalizes single snapshots and calls the bridge with read-only arguments and a restricted environment', async (t) => {
  const config = await fixture(t);
  const tq = tdxTqAdapter(config, { now, execute: async (file, args, options) => {
    assert.equal(file, config.tdxPython);
    assert.deepEqual(args, ['-B', config.tdxBridge, 'tq-snapshot', first.symbol, '--timeout', '8.5']);
    assert.equal(options.timeout, 10000);
    assert.equal(options.killSignal, 'SIGKILL');
    assert.equal(options.maxBuffer, 4 * 1024 * 1024);
    assert.equal(options.env.PYTHONIOENCODING, 'utf-8');
    assert.equal(Object.hasOwn(options.env, 'TA_ALLOW_MODEL'), false);
    return bridgeReply(tick);
  } });
  assert.deepEqual(await tq.snapshot([first]), {
    time: 100001, items: [{ code: first.code, name: '样例', price: 9.5, prevClose: 10, change: -0.5, changePct: -0.05,
      volume: 1250, volumeUnit: '手', amount: 1174500, time: 100001, date: '2026-11-30', source: 'tdx-tq', valid: true, open: null, tradeTime: 100001, vendorDate: null }],
  });
});

test('TQ batch preserves invalid rows, reads RefreshTime, and excludes missing timestamps', async (t) => {
  const config = await fixture(t);
  await writeEmptyCloud(config);
  const watchlist = [{ key: 'XSHE:000001', name: second.name }];
  for (const row of [{ ...tick, ErrorId: '5' }, { ...tick, Now: '0' }, { ...tick, Volume: '' }, { ...tick, Amount: undefined }]) {
    const quotes = createQuotes(config, { now, execute: async (_file, args) => {
      assert.deepEqual(args.slice(3, -2), [first.symbol, second.symbol]);
      return bridgeReply({ [first.symbol]: { ...tick, RefreshNum: undefined, RefreshTime: '10:00:02' }, [second.symbol]: row });
    } });
    const result = await quotes(watchlist);
    assert.equal(result.mode, 'mixed');
    assert.equal(result.items[0].time, 100002);
    assert.equal(result.items[1].valid, false);
    assert.equal(result.items[1].price, null);
    assert.equal(result.items[1].basis, 'close');
    assert.equal(result.items[1].closeDate, null);
    assert.match(result.items[1].fallbackReason, /未取得有效 TQ 现价/);
    assert.match(result.notice, /部分标的/);
  }
  const result = await createQuotes(config, { now, execute: async () =>
    bridgeReply({ [first.symbol]: { ...tick, RefreshNum: undefined }, [second.symbol]: tick }) })(watchlist);
  assert.equal(result.items[0].valid, true);
  assert.equal(result.items[0].time, null);
  assert.equal(result.items[0].source, 'local');
  assert.equal(result.items[0].price, 11);
  assert.notEqual(result.items[0].triggerEligible, true);
  assert.equal(result.items[1].triggerEligible, true);
});

test('mixed batch returns actual prior close for just the unavailable tickers', async (t) => {
  const config = await fixture(t);
  const daily = join(config.vipdoc, 'sz', 'lday');
  await mkdir(daily, { recursive: true });
  await writeFile(join(daily, 'sz000001.day'), syntheticLday([[20261126, 800]]));
  const quotes = createQuotes(config, { now, execute: async () => bridgeReply({ [first.symbol]: tick }) });
  const watchlist = [{ key: 'XSHE:000001', name: second.name }, { key: 'XSHE:000002', name: '无日线' }];
  const result = await quotes(watchlist);
  assert.equal(result.basis, 'intraday');
  assert.equal(result.closeDate, '2026-11-26');
  assert.deepEqual(result.items.map(({ basis, closeDate, price, source }) => [basis, closeDate, price, source]), [
    ['intraday', null, 9.5, 'tdx-tq'], ['close', '2026-11-26', 8, 'local'], ['close', null, null, 'local'],
  ]);
  assert.deepEqual(await quotes(watchlist, { forAlerts: true }), result);
  assert.match(result.items[1].fallbackReason, /未取得有效 TQ 现价/);
  assert.equal(result.items[1].valid, true);
  assert.match(result.items[2].fallbackReason, /本地收盘价不可用/);
});

test('TQ errors and unusable snapshots fall back with safe notices and local day fields', async (t) => {
  const config = await fixture(t);
  await writeEmptyCloud(config);
  const error = (properties) => async () => { throw Object.assign(new Error('test-private-path'), properties); };
  for (const [execute, reason] of [
    [error({ killed: true }), /超时/],
    [error({ code: 'ENOENT' }), /无法启动/],
    [error({ stdout: '{"error":"test-private-path"}' }), /启动并登录/],
    [async () => bridgeReply(false), /有效行情/],
    [async () => bridgeReply({}), /有效行情/],
    [async () => bridgeReply({ ...tick, ErrorId: '1' }), /有效行情/],
    [async () => bridgeReply({ ...tick, Now: '0' }), /有效行情/],
    [async () => ({ stdout: 'not JSON' }), /格式无效/],
  ]) {
    const result = await createQuotes(config, { now, execute })([]);
    assert.equal(result.mode, 'local');
    assert.equal(result.adapter, 'local');
    assert.equal(result.realtime, false);
    assert.match(result.notice, reason);
    assert.doesNotMatch(result.notice, /test-private-path/);
    assert.equal(result.dataDate, '2026-11-27');
    assert.equal(result.basis, 'close');
    assert.equal(result.closeDate, '2026-11-27');
    assert.deepEqual(result.items[0], { code: first.code, name: first.name, price: 11, prevClose: 10, change: 1, changePct: 0.1,
      volume: 123, volumeUnit: '股', amount: 1200.25, time: null, date: '2026-11-27', source: 'local', valid: true,
      basis: 'close', closeDate: '2026-11-27', fallbackReason: `${result.notice} 该标的未取得有效云端快照。`,
      dataTime: '2026-11-27T15:00:00+08:00', realtime: false });
  }
});

test('fake fixture works during the session without reporting realtime or calling TQ', async (t) => {
  const config = await fixture(t);
  config.quotes = { ...config.quotes, adapter: 'fake', fixture: join(config.investRoot, 'fixture.json') };
  await writeFile(config.quotes.fixture, JSON.stringify({ [first.symbol]: tick }));
  const quotes = createQuotes(config, { now, execute: async () => assert.fail('TQ called') });
  const result = await quotes([]);
  assert.equal(result.mode, 'fake');
  assert.equal(result.realtime, false);
  assert.equal(result.session.open, true);
  assert.equal(result.items[0].source, 'fake');
  assert.equal(result.items[0].price, 9.5);
  assert.match(result.notice, /模拟数据/);
  assert.equal((await quotes([], { forAlerts: true })).items[0].price, 11);
});

test('TQ is gated by the session and auto requires Windows with a bridge file', async (t) => {
  const config = await fixture(t);
  await writeEmptyCloud(config);
  let unexpected = 0;
  const forbidden = async () => { unexpected++; return bridgeReply(tick); };
  const closed = await createQuotes(config, { now: () => new Date('2026-11-30T04:00:00Z'), execute: forbidden })([]);
  assert.equal(closed.mode, 'local');
  assert.equal(closed.session.open, false);
  assert.match(closed.notice, /非交易时段/);
  config.quotes.adapter = 'auto';
  for (const [platform, reason] of [['linux', /非 Windows/], ['win32', /未找到通达信行情桥/]]) {
    const result = await createQuotes(config, { now, platform, execute: forbidden })([]);
    assert.equal(result.mode, 'local');
    assert.match(result.items[0].fallbackReason, reason);
  }
  await writeFile(config.tdxBridge, '');
  config.quotes.bridgeMode = 'oneshot';
  assert.equal((await createQuotes(config, { now, platform: 'linux', execute: forbidden })([])).mode, 'local');
  assert.equal((await createQuotes(config, { now, platform: 'win32', execute: async () => bridgeReply(tick) })([])).mode, 'realtime');
  assert.equal(unexpected, 0);
});

test('universe deduplicates, preserves holdings and ETF coverage, and caps requests at 50', async (t) => {
  const config = await fixture(t);
  config.quotes.etfs = ['510300', '510500', '159915'];
  const watchlist = [
    { key: 'XSHG:600000', name: '重复' }, { key: 'XSHG:510300', name: '重复 ETF' },
    { key: 'XSHE:600001', name: '市场不匹配' },
    ...Array.from({ length: 60 }, (_, index) => ({ key: `XSHE:${String(index + 1).padStart(6, '0')}` })),
  ];
  let sent;
  const result = await createQuotes(config, { now, execute: async (_file, args) => {
    sent = args.slice(3, -2);
    return bridgeReply({ [first.symbol]: tick });
  } })(watchlist);
  assert.equal(sent.length, 50);
  assert.equal(new Set(sent).size, 50);
  assert.equal(result.items.length, 50);
  assert.equal(new Set(result.items.map(({ code }) => code)).size, 50);
  assert.deepEqual(result.sources, { 'tdx-tq': 1, 'cloud-snapshot': 0, local: 49, fake: 0 });
  assert.deepEqual(sent.slice(0, 5), ['600000.SH', '510300.SH', '510500.SH', '159915.SZ', '000001.SZ']);
  assert.equal(result.items[0].name, first.name);
});

test('TQ cache lasts three seconds and serializes both equal and different symbol sets', async (t) => {
  const config = await fixture(t);
  let nowMs = +now();
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const quotes = createQuotes(config, { now: () => new Date(nowMs), execute: async () => {
    calls++;
    maxActive = Math.max(maxActive, ++active);
    await new Promise(setImmediate);
    active--;
    return bridgeReply({ [first.symbol]: tick });
  } });
  const watchlist = [{ key: 'XSHE:000001', name: second.name }];
  const [earliest, , duplicate] = await Promise.all([quotes([]), quotes(watchlist), quotes([])]);
  assert.equal(calls, 2);
  assert.equal(maxActive, 1);
  assert.deepEqual(duplicate, earliest);
  nowMs += 2999;
  assert.equal((await quotes([])).asOf, earliest.asOf);
  assert.equal(calls, 2);
  nowMs += 1;
  assert.notEqual((await quotes([])).asOf, earliest.asOf);
  assert.equal(calls, 3);
});

test('a TQ request completed after the session closes returns the local day', async (t) => {
  const config = await fixture(t);
  let time = new Date('2026-11-30T03:30:59Z');
  const quotes = createQuotes(config, { now: () => time, execute: async () => {
    time = new Date('2026-11-30T03:31:00Z');
    return bridgeReply(tick);
  } });
  const result = await quotes([]);
  assert.equal(result.session.open, false);
  assert.equal(result.mode, 'local');
  assert.equal(result.items[0].price, 11);
});

test('stop alerts use valid intraday prices and retain closing rules for other checks', () => {
  const stop = { type: 'stop_below', price: 10 };
  const bars = [{ close: 11, date: '2026-11-27' }];
  const live = { price: 9.5, valid: true, basis: 'intraday', source: 'tdx-tq', triggerEligible: true };
  assert.deepEqual(evaluateAlert(stop, bars, live), { triggered: true, basis: 'intraday', basisDate: null, basisTime: null });
  assert.equal(evaluateAlert(stop, bars, { ...live, price: 10 }).triggered, false);
  for (const invalid of [{ triggerEligible: false }, { triggerEligible: undefined }, { valid: false }, { valid: 'true' }, { source: 'fake' }, { basis: 'close' }, { basis: undefined }, { price: 0 }]) {
    const checked = evaluateAlert(stop, bars, { ...live, ...invalid });
    assert.equal(checked.triggered, false);
    assert.equal(checked.basis, 'close');
    assert.equal(checked.basisDate, '2026-11-27');
    assert.match(checked.fallbackReason, invalid.source === 'fake' ? /模拟行情/ : /未取得有效盘中行情/);
  }
  assert.deepEqual(evaluateAlert(stop, bars), { triggered: false, basis: 'close', basisDate: '2026-11-27',
    fallbackReason: '该标的未取得有效盘中行情。' });
  assert.deepEqual(evaluateAlert(stop, bars, null, null), { triggered: false, basis: 'close', basisDate: '2026-11-27' });
  assert.equal(evaluateAlert(stop, bars, null, '非交易时段').fallbackReason, '非交易时段');
  assert.equal(evaluateAlert(stop, [], live).triggered, true);
  assert.equal(evaluateAlert(stop, []).triggered, null);
  assert.equal(evaluateAlert({ type: 'add_above', price: 10 }, bars, live).triggered, true);
});

const sampleCloud = new URL('./fixtures/cloud-snapshot.json', import.meta.url);

test('Shanghai snapshot time pads each part and rejects invalid clock components', () => {
  assert.deepEqual(parseShanghaiTime('9', '3', '7'), { label: '09:03:07', value: 90307 });
  assert.deepEqual(parseShanghaiTime('0', '00', '0'), { label: '00:00:00', value: 0 });
  for (const parts of [['24', '00', '00'], ['09', '60', '07'], ['09', '03', '60'],
    ['09', '', '07'], ['9\n', '03', '07'], ['09', null, '07']]) {
    assert.equal(parseShanghaiTime(...parts), null);
  }
});

test('TQ rows keep the first valid row per code and final source counts ignore unknown sources', async (t) => {
  const config = await fixture(t);
  const duplicate = [first, { ...first, symbol: '600001.SH' }, { ...first, symbol: '600002.SH' }];
  const tq = tdxTqAdapter(config, { now, execute: async () => bridgeReply({
    [first.symbol]: { ...tick, ErrorId: '1' },
    '600001.SH': { ...tick, Now: '9' },
    '600002.SH': { ...tick, Now: '8' },
  }) });
  t.after(() => tq.close());
  const { items } = await tq.snapshot(duplicate);
  const rows = [...indexValidQuotes(items).values()];
  assert.deepEqual(rows.map(({ code, price }) => [code, price]), [[first.code, 9]]);
  assert.deepEqual(countQuoteSources([...rows, { source: 'other-provider' }, { source: '__proto__' },
    { source: 'constructor' }, {}]), { 'tdx-tq': 1, 'cloud-snapshot': 0, local: 0, fake: 0 });
});

async function cloudFixture(t) {
  const config = await fixture(t);
  config.quotes.adapter = 'cloud-snapshot';
  let time = now();
  const sample = JSON.parse(await readFile(sampleCloud, 'utf8'));
  const file = config.quotes.cloudSnapshot;
  const save = (overrides = {}) => writeFile(file, JSON.stringify({ ...sample, ...overrides }));
  const create = (options) => {
    const quotes = createQuotes(config, { now: () => time, ...options });
    t.after(() => quotes.close());
    return quotes;
  };
  return { config, sample, file, save, create, at: (iso) => { time = new Date(iso); } };
}

test('asOf uses the oldest data time when cloud quotes are included', async (t) => {
  const { config, save, sample, create } = await cloudFixture(t);
  const fetched = '2026-11-30T10:00:03.354+08:00';
  await save({ fetched_at: fetched });
  const quotes = create();
  const pure = await quotes();
  assert.equal(pure.items[0].source, 'cloud-snapshot');
  assert.equal(pure.asOf, '2026-11-30T02:00:03.354Z');

  const watch = [{ key: 'XSHE:000001' }];
  await save({ fetched_at: fetched, data: { [second.symbol]: sample.data[second.symbol] } });
  const withLocal = await quotes(watch);
  assert.deepEqual(withLocal.items.map(({ source }) => source), ['local', 'cloud-snapshot']);
  assert.equal(withLocal.asOf, '2026-11-27T07:00:00.000Z');

  config.quotes.adapter = 'tq';
  for (const [time, expected] of [
    ['100001', '2026-11-30T02:00:01.000Z'],
    ['100005', '2026-11-30T02:00:03.354Z'],
    [undefined, '2026-11-27T07:00:00.000Z'],
  ]) {
    const withTq = await create({ execute: async () => bridgeReply({ [first.symbol]: { ...tick, RefreshNum: time } }) })(watch);
    assert.deepEqual(withTq.items.map(({ source }) => source), [time ? 'tdx-tq' : 'local', 'cloud-snapshot']);
    assert.equal(withTq.asOf, expected);
  }

  config.quotes.adapter = 'cloud-snapshot';
  await save({ fetched_at: '2026-02-30T10:00:00+08:00' });
  const invalid = await quotes(watch, { debug: true });
  assert.equal(invalid.debug.cloudSnapshot.parseResult, 'structure');
  assert.equal(invalid.sources['cloud-snapshot'], 0);
  assert.equal(invalid.asOf, now().toISOString());
});

test('notice uses fixed source priorities and resolves per-code fallbacks in code order', async (t) => {
  const { config, save, file, create, at } = await cloudFixture(t);
  config.quotes.adapter = 'tq';
  const codes = ['000001', '000002'];
  const quotes = create({ execute: async () => { throw Object.assign(new Error(), { killed: true }); } });
  const watch = () => codes.map((code) => ({ key: `XSHE:${code}` }));
  const checkOrders = async (options, message) => {
    const first = await quotes(watch(), options);
    const second = await quotes(watch().reverse(), options);
    assert.deepEqual(first.items.slice(1).map(({ code }) => code), codes);
    assert.deepEqual(second.items.slice(1).map(({ code }) => code), codes.toReversed());
    assert.match(first.notice, message);
    assert.equal(second.notice, first.notice);
  };
  await checkOrders({}, /云端快照文件不存在/);
  await writeFile(file, '{}');
  await checkOrders({}, /云端快照缺少有效/);
  await save({ fetched_at: '2026-11-30T09:59:00+08:00' });
  await checkOrders({ forAlerts: true }, /^行情延迟/);
  await save();
  await checkOrders({}, /通达信桥读取行情超时/);

  config.quotes.adapter = 'cloud-snapshot';
  at('2026-11-30T16:00:00+08:00');
  await save({ data: {} });
  const daily = join(config.vipdoc, 'sz', 'lday');
  await mkdir(daily, { recursive: true });
  await writeFile(join(daily, 'sz000002.day'), syntheticLday([[20261127, 800]]));
  await checkOrders({}, /本地收盘价不可用/);
});

test('cloud quantity diagnostics describe invalid and negative values without exposing raw values', async (t) => {
  const { save, sample, create } = await cloudFixture(t);
  const data = {
    [first.symbol]: { ...sample.data[first.symbol], Volume: -1, Amount: '1e400' },
    [second.symbol]: { ...sample.data[second.symbol], Volume: 'private-value', Amount: '-2' },
    '000002.SZ': { ...sample.data[second.symbol], Volume: '  ', Amount: undefined },
  };
  await save({ data });
  const quotes = create();
  const watch = [{ key: 'XSHE:000001' }, { key: 'XSHE:000002' }];
  const result = await quotes(watch, { debug: true });
  assert.deepEqual(result.items.map(({ valid, volume, amount }) => [valid, volume, amount]),
    [[true, null, null], [true, null, null], [true, null, null]]);
  assert.deepEqual(result.debug.cloudSnapshot.anomalies, [
    { code: first.code, field: 'volume', reason: 'negative' },
    { code: first.code, field: 'amount', reason: 'invalid-number' },
    { code: second.code, field: 'volume', reason: 'invalid-number' },
    { code: second.code, field: 'amount', reason: 'negative' },
  ]);
  assert.equal(Object.hasOwn(await quotes(watch), 'debug'), false);
});

test('cloud adapter reads nested string quotes for eight symbols, including ETF yuan prices', async (t) => {
  const { config, save, create, sample } = await cloudFixture(t);
  await save();
  config.quotes.etfs = ['510300', '510500', '159915'];
  const watchlist = [
    { key: 'XSHE:000601' }, { key: 'XSHE:000001' }, { key: 'XSHG:600519' }, { key: 'XSHG:601398' },
  ];
  let bridgeCalls = 0;
  const quotes = create({ platform: 'win32', execute: async () => { bridgeCalls++; } });
  const result = await quotes(watchlist, { debug: true });
  assert.equal(bridgeCalls, 0);
  assert.equal(result.mode, 'realtime');
  assert.equal(result.adapter, 'cloud-snapshot');
  assert.deepEqual(result.sources, { 'tdx-tq': 0, 'cloud-snapshot': 8, local: 0, fake: 0 });
  assert.deepEqual(result.cloud, { available: true, fetchedAt: sample.fetched_at, pulledAt: sample.pulled_at,
    delayMs: 3380, stale: false, usedCache: false, ageMsAbnormal: false, ageMsInvalid: false, reason: null });
  assert.ok(result.items.every((item) => item.valid && item.realtime && item.basis === 'intraday' &&
    item.time === 100003 && item.dataTime === sample.fetched_at && item.date === '2026-11-30'));
  const { price, prevClose, volume, amount, volumeUnit } = result.items.find(({ code }) => code === '510300');
  assert.deepEqual({ price, prevClose, volume, amount, volumeUnit },
    { price: 4.156, prevClose: 4.183, volume: 1234, amount: 5130.5, volumeUnit: '手' });
  assert.equal(result.debug.cloudSnapshot.file, 'snapshot-latest.json');
  assert.equal(result.debug.cloudSnapshot.exists, true);
  assert.equal(result.debug.cloudSnapshot.parseResult, 'ok');
  assert.equal(result.debug.cloudSnapshot.usedCache, false);
  assert.equal(result.debug.cloudSnapshot.ageMs, 0);
  assert.equal(result.debug.cloudSnapshot.ageMsAbnormal, false);
  assert.deepEqual(result.debug.cloudSnapshot.items[0],
    { code: first.code, source: 'cloud-snapshot', dataTime: sample.fetched_at });
  assert.ok(!JSON.stringify(result.debug).includes(config.investRoot));
});

test('cloud delay clamps future fetched_at, accounts for pulled_at and age_ms, and uses a strict stale threshold', async (t) => {
  const { config, save, create } = await cloudFixture(t);
  config.quotes.adapter = 'auto';
  let bridgeCalls = 0;
  const quotes = create({ platform: 'linux', execute: async () => { bridgeCalls++; } });
  const fetched_at = '2026-11-30T10:00:04.000+08:00';
  for (const [pulled_at, age_ms, delayMs, stale] of [
    [undefined, 50, 0, false],
    ['2026-11-30T10:00:03+08:00', 1000, 0, false],
    ['2026-11-30T09:59:35+08:00', 5000, 30000, false],
    ['2026-11-30T09:59:35+08:00', 5001, 30001, true],
  ]) {
    await save({ fetched_at, pulled_at, age_ms, cache_hit: age_ms > 0 });
    const result = await quotes();
    assert.deepEqual([result.cloud.delayMs, result.cloud.stale], [delayMs, stale]);
    assert.deepEqual([result.items[0].price, result.items[0].delayMs, result.realtime], [9.5, delayMs, !stale]);
  }
  assert.equal(bridgeCalls, 0);
  await save({ fetched_at: '2026-11-30T09:58:00+08:00', pulled_at: undefined });
  const result = await quotes();
  assert.equal(result.mode, 'cloud-snapshot');
  assert.equal(result.items[0].basis, 'snapshot');
  assert.equal(result.items[0].closeDate, '2026-11-27');
  assert.equal(result.items[0].localCloseDate, '2026-11-27');
  assert.equal(result.notice, '行情延迟 · 云端快照 09:58:00（延迟 120 秒）');
  const alerts = await quotes([], { forAlerts: true });
  assert.equal(alerts.items[0].price, 11);
  assert.equal(alerts.items[0].source, 'local');
  assert.match(alerts.items[0].fallbackReason, /行情延迟/);
});

test('closed session compares Shanghai snapshot date with each local day', async (t) => {
  const { config, save, create, at } = await cloudFixture(t);
  at('2026-11-30T08:00:00Z');
  const daily = join(config.vipdoc, 'sz', 'lday');
  await mkdir(daily, { recursive: true });
  await writeFile(join(daily, 'sz000001.day'), syntheticLday([[20261130, 1300]]));
  const watchlist = [{ key: 'XSHE:000001' }, { key: 'XSHE:000601' }];
  const quotes = create();
  await save({ fetched_at: '2026-11-26T16:00:00.123Z', pulled_at: undefined });
  const result = await quotes(watchlist);
  assert.equal(result.realtime, false);
  assert.equal(result.cloud.stale, false);
  assert.equal(result.notice, '非交易时段 · 云端快照数据时间 2026-11-27 00:00:00');
  assert.deepEqual(result.items.map(({ source, price, time, basis }) => [source, price, time, basis]), [
    ['local', 11, null, 'close'], ['local', 13, null, 'close'], ['cloud-snapshot', 5.27, 0, 'snapshot'],
  ]);
  assert.match(result.items[1].fallbackReason, /同日或更新的本地收盘/);
  assert.equal(result.items[1].closeDate, '2026-11-30');
  assert.equal(result.items[1].dataTime, '2026-11-30T15:00:00+08:00');
  assert.equal(result.items[0].closeDate, '2026-11-27');
  assert.equal(result.items[0].dataTime, '2026-11-27T15:00:00+08:00');
  await save();
  const sameDay = await quotes(watchlist);
  assert.equal(sameDay.items[1].price, 13);
  assert.equal(sameDay.items[1].source, 'local');
  assert.equal(sameDay.items[1].closeDate, '2026-11-30');
  assert.equal(sameDay.items[1].basis, 'close');
  assert.match(sameDay.items[1].fallbackReason, /非交易时段/);
  const newer = sameDay.items[0];
  assert.equal(newer.closeDate, '2026-11-27');
  assert.equal(newer.basis, 'snapshot');
  assert.equal(newer.localCloseDate, '2026-11-27');
  assert.equal(newer.dataTime, '2026-11-30T10:00:03.354+08:00');
  assert.match(newer.fallbackReason, /云端快照 2026-11-30 10:00:03（本地日线截至 2026-11-27）/);
  const alerts = await quotes(watchlist, { forAlerts: true });
  assert.deepEqual(alerts.items.slice(0, 2).map(({ source, price, closeDate }) => [source, price, closeDate]), [
    ['local', 11, '2026-11-27'], ['local', 13, '2026-11-30'],
  ]);
  assert.match(alerts.items[0].fallbackReason, /非交易时段/);
});

test('missing, oversize and invalid cloud structures are unavailable even after a successful read', async (t) => {
  const { save, file, create } = await cloudFixture(t);
  const quotes = create();
  assert.equal((await quotes([], { debug: true })).debug.cloudSnapshot.parseResult, 'missing');
  await save();
  assert.equal((await quotes()).cloud.available, true);
  for (const invalid of [
    { data: null }, { data: [] }, { data: '123' }, { fetched_at: '2026-11-30T10:00:00' },
    { fetched_at: '2026-02-30T10:00:00+08:00' },
  ]) {
    await save(invalid);
    const result = await quotes([], { debug: true });
    assert.equal(result.cloud.available, false);
    assert.equal(result.debug.cloudSnapshot.parseResult, 'structure');
    assert.equal(result.debug.cloudSnapshot.usedCache, false);
    assert.equal(result.items[0].price, 11);
  }
  await writeFile(file, ' '.repeat(1024 * 1024 + 1));
  assert.match((await quotes()).cloud.reason, /1 MB/);
  await rm(file);
  const missing = await quotes([], { debug: true });
  assert.equal(missing.debug.cloudSnapshot.exists, false);
  assert.equal(missing.cloud.available, false);
});

test('cloud snapshot rejects symlinks with O_NOFOLLOW and with the lstat fallback',
    { skip: process.platform !== 'linux' }, async (t) => {
  const { file, sample, save, create } = await cloudFixture(t);
  const target = `${file}.target`;
  await writeFile(target, JSON.stringify(sample));
  await symlink(target, file);
  assert.ok(constants.O_NOFOLLOW);
  const result = await create()([], { debug: true });
  assert.equal(result.debug.cloudSnapshot.parseResult, 'symlink');
  assert.equal(result.items[0].source, 'local');
  assert.match(result.notice, /符号链接/);

  for (const noFollowFlag of [constants.O_NOFOLLOW, 0]) {
    const cloud = createCloudSnapshot(file, undefined, { noFollowFlag });
    const read = await cloud.read();
    assert.equal(read.exists, true);
    assert.equal(read.parseResult, 'symlink');
    assert.equal(read.snapshot, undefined);
  }

  await rm(file);
  await save();
  const cloud = createCloudSnapshot(file, undefined, { retryWait: async () => {
    await rm(file);
    await symlink(target, file);
  } });
  assert.equal((await cloud.read()).parseResult, 'ok');
  await writeFile(file, '{');
  const cached = await cloud.read();
  assert.equal(cached.parseResult, 'symlink');
  assert.equal(cached.usedCache, true);
});

test('partial JSON and empty file retry, then use the last good cloud data on its original clock', async (t) => {
  const { save, file, create, at } = await cloudFixture(t);
  const quotes = create();
  await writeFile(file, '{"data":');
  const started = performance.now();
  const firstRead = await quotes([], { debug: true });
  assert.ok(performance.now() - started >= 45);
  assert.equal(firstRead.debug.cloudSnapshot.parseResult, 'corrupt');
  assert.equal(firstRead.cloud.available, false);
  assert.equal(firstRead.items[0].source, 'local');
  await save();
  await quotes();
  for (const corrupt of ['', '{"data":']) {
    await writeFile(file, corrupt);
    const result = await quotes([], { debug: true });
    assert.equal(result.debug.cloudSnapshot.usedCache, true);
    assert.equal(result.debug.cloudSnapshot.parseResult, 'corrupt');
    assert.equal(result.items[0].price, 9.5);
  }
  at('2026-11-30T10:01:00+08:00');
  const stale = await quotes();
  assert.equal(stale.cloud.stale, true);
  assert.equal(stale.cloud.delayMs, 63380);
  assert.equal(stale.realtime, false);
  assert.match(stale.cloud.reason, /行情延迟.*使用上次有效快照.*64 秒/);
  assert.equal(stale.notice, stale.cloud.reason);
  assert.ok(stale.items[0].fallbackReason.startsWith(stale.notice));
  const cold = await create()([], { debug: true });
  assert.equal(cold.cloud.available, false);
  assert.equal(cold.debug.cloudSnapshot.usedCache, false);
  await writeFile(file, '');
  assert.equal((await create()()).cloud.available, false);
});

test('corrupt first reads use the last good snapshot after a missing or invalid retry', async (t) => {
  const { file, save } = await cloudFixture(t);
  for (const [parseResult, replace, reason] of [
    ['missing', () => rm(file), /文件不存在/],
    ['structure', () => save({ data: null }), /缺少有效的 data/],
  ]) {
    for (const warm of [false, true]) {
      const cloud = createCloudSnapshot(file, undefined, { retryWait: async (ms) => {
        assert.equal(ms, 50);
        await replace();
      } });
      if (warm) {
        await save();
        assert.equal((await cloud.read()).parseResult, 'ok');
      }
      await writeFile(file, '{"data":');
      const read = await cloud.read();
      assert.equal(read.parseResult, parseResult);
      const status = cloud.status(read, new Date('2026-11-30T10:01:00+08:00'), true);
      assert.equal(status.available, warm);
      assert.equal(status.usedCache, warm);
      assert.match(status.reason, reason);
      if (warm) {
        assert.equal(status.stale, true);
        assert.equal(status.delayMs, 63380);
        assert.match(status.reason, /行情延迟.*使用上次有效快照/);
      }
      const initialFailure = cloud.status(await cloud.read(), now(), true);
      assert.equal(initialFailure.available, false);
      assert.equal(initialFailure.usedCache, false);
    }
  }
});

test('a valid cloud fixture exactly 1048576 bytes is accepted and 1048577 bytes is rejected', async (t) => {
  const { file, sample, create } = await cloudFixture(t);
  const quotes = create();
  const json = JSON.stringify(sample);
  const exact = json + ' '.repeat(1048576 - Buffer.byteLength(json));
  await writeFile(file, exact);
  const ok = await quotes([], { debug: true });
  assert.equal(ok.debug.cloudSnapshot.parseResult, 'ok');
  assert.equal(ok.items[0].source, 'cloud-snapshot');
  await writeFile(file, exact + ' ');
  const rejected = await quotes([], { debug: true });
  assert.equal(rejected.debug.cloudSnapshot.parseResult, 'structure');
  assert.equal(rejected.cloud.available, false);
  assert.equal(rejected.cloud.usedCache, false);
});

test('missing and invalid ages block fresh cloud quotes from intraday stops but allow closed-session display', async (t) => {
  const { save, create, at } = await cloudFixture(t);
  const quotes = create();
  for (const age_ms of [undefined, null, -1, '0', 'invalid', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    at('2026-11-30T10:00:00+08:00');
    await save({ age_ms });
    const market = await quotes();
    assert.equal(market.cloud.ageMsInvalid, true);
    assert.equal(market.cloud.delayMs, 3380);
    assert.equal(market.cloud.stale, true);
    assert.match(market.cloud.reason, /云端快照 age_ms 缺失或无效，按过期处理/);
    assert.equal(market.items[0].basis, 'snapshot');
    const alerts = await quotes([], { forAlerts: true });
    assert.deepEqual([alerts.items[0].source, alerts.items[0].price], ['local', 11]);
    at('2026-11-30T15:30:00+08:00');
    const closed = await quotes();
    assert.equal(closed.cloud.stale, false);
    assert.match(closed.cloud.reason, /age_ms 缺失或无效/);
    assert.equal(closed.items[0].price, 9.5);
  }
});

test('cloud cache age has an inclusive 600000 ms limit and abnormal ages force stale status', async (t) => {
  const { save, create, at } = await cloudFixture(t);
  const quotes = create();
  await save({ age_ms: 600000 });
  const capped = await quotes([], { debug: true });
  assert.equal(capped.cloud.delayMs, 603380);
  assert.equal(capped.debug.cloudSnapshot.ageMsAbnormal, false);
  assert.equal(capped.debug.cloudSnapshot.ageMs, 600000);

  await save({ fetched_at: '2026-11-30T09:59:59+08:00', age_ms: 600001 });
  const abnormal = await quotes([], { debug: true });
  assert.equal(abnormal.cloud.delayMs, 3380);
  assert.equal(abnormal.cloud.stale, true);
  assert.equal(abnormal.debug.cloudSnapshot.ageMsAbnormal, true);
  assert.equal(abnormal.debug.cloudSnapshot.ageMs, null);
  assert.match(abnormal.cloud.reason, /云端快照 age_ms 异常/);
  assert.match(abnormal.notice, /行情延迟.*age_ms 异常/);
  assert.deepEqual([abnormal.items[0].price, abnormal.items[0].realtime], [9.5, false]);
  assert.equal(abnormal.items[0].basis, 'snapshot');
  assert.equal(abnormal.live.cloud, 0);
  const alerts = await quotes([], { forAlerts: true });
  const [row] = alerts.items;
  assert.deepEqual([row.source, row.basis, row.price], ['local', 'close', 11]);
  assert.equal(evaluateAlert({ type: 'stop_below', price: 10 }, [{ close: 11, date: '2026-11-27' }], row).triggered, false);

  at('2026-11-30T12:00:00+08:00');
  const closed = await quotes([], { debug: true });
  assert.equal(closed.cloud.stale, true);
  assert.match(closed.cloud.reason, /云端快照 age_ms 异常/);
  assert.match(closed.notice, /^行情延迟.*age_ms 异常/);
  assert.deepEqual([closed.items[0].price, closed.items[0].realtime], [9.5, false]);
});

test('stop alerts reject unavailable, expired cached and abnormal-age cloud rows', async (t) => {
  const { save, create, file, at } = await cloudFixture(t);
  const quotes = create();
  const stop = { type: 'stop_below', price: 10 };
  const bars = [{ close: 11, date: '2026-11-27' }];
  for (const [scenario, stale, usedCache, message] of [
    ['invalid', null, false, /fetched_at/],
    ['expired-cache', true, true, /行情延迟.*使用上次有效快照/],
    ['abnormal-age', true, false, /age_ms 异常/],
  ]) {
    at('2026-11-30T10:00:00+08:00');
    if (scenario === 'invalid') await save({ fetched_at: null });
    if (scenario === 'expired-cache') {
      await save();
      assert.equal((await quotes()).realtime, true);
      at('2026-11-30T10:01:00+08:00');
      await writeFile(file, '{"data":');
    }
    if (scenario === 'abnormal-age') await save({ age_ms: 600001 });
    const result = await quotes([], { forAlerts: true, debug: true });
    assert.equal(result.cloud.stale, stale, scenario);
    assert.equal(result.debug.cloudSnapshot.usedCache, usedCache, scenario);
    assert.equal(result.sources['cloud-snapshot'], 0, scenario);
    const [row] = result.items;
    assert.deepEqual([row.source, row.price, row.basis], ['local', 11, 'close'], scenario);
    assert.match(row.fallbackReason, message, scenario);
    assert.deepEqual(evaluateAlert(stop, bars, row), {
      triggered: false, basis: 'close', basisDate: '2026-11-27', fallbackReason: row.fallbackReason,
    });
  }
});

test('cloud rows independently fall back when missing or given invalid price strings', async (t) => {
  const { save, sample, create } = await cloudFixture(t);
  const quotes = create();
  for (const row of [undefined, { Now: '' }, { Now: null }, { Now: '0' }, { Now: 'n/a' },
    { Now: '9', LastClose: '0' }, { Now: '9', LastClose: '' }, { Now: '9', LastClose: null }]) {
    await save({ data: { ...sample.data, [first.symbol]: row } });
    const result = await quotes([{ key: 'XSHE:000001' }]);
    assert.deepEqual(result.items.map(({ source, price }) => [source, price]), [['local', 11], ['cloud-snapshot', 12.45]]);
    assert.match(result.items[0].fallbackReason, /未取得有效云端快照/);
    assert.equal(Object.hasOwn(result.items[0], 'delayMs'), false);
  }
});

test('auto prioritizes valid TQ rows and falls through cloud to local independently', async (t) => {
  const { config, save, file, create } = await cloudFixture(t);
  config.quotes.adapter = 'auto';
  config.quotes.bridgeMode = 'oneshot';
  await writeFile(config.tdxBridge, '');
  const watchlist = [{ key: 'XSHE:000001' }, { key: 'XSHE:000002' }];
  const options = { platform: 'win32', execute: async () => bridgeReply({
    [first.symbol]: { ...tick, Now: '10.50' }, [second.symbol]: { ...tick, ErrorId: '1' },
  }) };
  await save();
  const mixed = create(options);
  const result = await mixed(watchlist);
  assert.equal(result.adapter, 'tdx-tq');
  assert.equal(result.mode, 'mixed');
  assert.deepEqual(result.live, { tq: 1, cloud: 1 });
  assert.deepEqual(result.items.map(({ source, price }) => [source, price]),
    [['tdx-tq', 10.5], ['cloud-snapshot', 12.45], ['local', null]]);
  assert.equal(result.items[0].dataTime, '2026-11-30T10:00:01+08:00');
  await save({ pulled_at: '2026-11-30T09:59:00+08:00' });
  const delayed = await mixed(watchlist);
  assert.equal(delayed.realtime, true);
  assert.equal(delayed.mode, 'mixed');
  assert.deepEqual(delayed.live, { tq: 1, cloud: 0 });
  assert.equal(delayed.items[1].realtime, false);
  assert.equal(delayed.items[1].price, 12.45);
  assert.equal((await mixed(watchlist, { forAlerts: true })).items[1].source, 'local');
  await save();
  for (const adapter of ['auto', 'tq']) {
    config.quotes.adapter = adapter;
    const quotes = create({ ...options, execute: async () => bridgeReply({}) });
    assert.equal((await quotes()).items[0].source, 'cloud-snapshot');
    await save({ fetched_at: '2026-11-30T09:59:00+08:00' });
    assert.equal((await quotes([], { forAlerts: true })).items[0].source, 'local');
    await rm(file);
    assert.equal((await quotes()).items[0].source, 'local');
    await save();
  }
  config.quotes.adapter = 'local';
  const local = await create(options)([], { debug: true });
  assert.equal(local.items[0].source, 'local');
  assert.equal(local.debug.cloudSnapshot.parseResult, null);
});

test('WebUI and bridge sources keep the quote execution path read-only', async () => {
  const webui = fileURLToPath(new URL('../', import.meta.url));
  const bridge = fileURLToPath(new URL('../../tdx/tdx_bridge.py', import.meta.url));
  async function sources(directory) {
    const paths = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !['vendor', 'node_modules'].includes(entry.name)) paths.push(...await sources(path));
      if (entry.isFile() && /\.(?:[cm]?js|tsx?|py|css|html|sh|ps1)$/.test(entry.name) && entry.name !== 'env.sh') paths.push(path);
    }
    return paths;
  }
  const actions = ['send', 'cancel', 'place', 'modify', 'submit', 'replace', 'withdraw'];
  const names = ['Get' + 'OrderStr', 'Set' + 'MsgToMain', ...actions.map((name) => name + '_?order')];
  const forbidden = new RegExp(`\\b(?:${names.join('|')})\\b|\\.\\s*(?:order|buy|sell|trade)\\s*\\(`, 'i');
  const files = [...await sources(webui), bridge];
  for (const file of files) {
    const code = await readFile(file, 'utf8');
    for (const [index, line] of code.split('\n').entries()) {
      if (file === bridge && /^FORBIDDEN_NAMES = /.test(line)) continue;
      assert.doesNotMatch(line, forbidden, `${file}:${index + 1}`);
    }
  }
  const code = await readFile(join(webui, 'lib', 'tq-bridge.mjs'), 'utf8');
  assert.deepEqual([...code.matchAll(/['"](tq-[\w-]+)['"]/g)].map((match) => match[1]), ['tq-snapshot', 'tq-serve']);
  assert.match(code, /'tq-snapshot', \.\.\.symbols, '--timeout'/);
  assert.match(code, /JSON\.stringify\(\{ id, op: 'snapshot', codes: symbols \}\)/);
});

async function fakeProcess(t, scenario = {}) {
  const config = await fixture(t);
  config.quotes.bridgeMode = 'persistent';
  config.quotes.timeoutMs = 8000;
  const ledger = join(config.investRoot, 'processes.jsonl');
  await writeFile(config.tdxBridge, await readFile(new URL('./fixtures/fake-tq-bridge.py', import.meta.url)));
  await writeFile(join(config.investRoot, 'scenario.json'), JSON.stringify(scenario));
  async function records() {
    return (await readFile(ledger, 'utf8')).trim().split('\n').map((row) => JSON.parse(row));
  }
  function client(platform = 'linux', options = {}) {
    const bridge = createTqBridge(config, config.tdxBridge, { platform, ...options });
    t.after(() => bridge.close());
    return bridge;
  }
  return { config, client, records };
}

test('one-shot reads GBK and prefers the marked protocol row, with redacted diagnostic lines', async (t) => {
  for (const encoding of ['utf-8', 'gbk']) {
    const { config } = await fakeProcess(t, { noise: true, encoding });
    const tq = tdxTqAdapter(config, { now, platform: 'linux' });
    t.after(() => tq.close());
    const result = await tq.snapshot([{ ...first, name: null }]);
    assert.equal(result.items[0].name, '平安银行');
    const debug = tq.debug();
    assert.equal(debug.unparsedLineCount, 2);
    assert.ok(debug.unparsedLines.includes('TQ数据连接已关闭'));
    assert.doesNotMatch(JSON.stringify(debug), /keep private|also-private/);
    assert.equal(debug.python, config.tdxPython.split(/[\\/]/).at(-1));
  }
});

test('TQ sends all five holdings and three ETFs in one snapshot', async (t) => {
  const { config, records } = await fakeProcess(t);
  config.quotes.etfs = ['510300', '510500', '159915'];
  const stocks = ['600000', '000601', '000001', '600519', '601398'];
  await writeFile(join(config.investRoot, 'watchlist', 'holdings.csv'),
    '代码,名称,成本,股数\n' + stocks.map((code) => code + ',样例,10,100').join('\n') + '\n');
  const quotes = createQuotes(config, { now, platform: 'linux' });
  t.after(() => quotes.close());
  const result = await quotes([]);
  assert.equal(result.mode, 'realtime');
  assert.equal(result.items.length, 8);
  assert.ok(result.items.every(({ valid }) => valid));
  assert.deepEqual((await records())[0][2].slice(0, -2),
    ['600000.SH', '000601.SZ', '000001.SZ', '600519.SH', '601398.SH', '510300.SH', '510500.SH', '159915.SZ']);
});

test('one-shot accepts real 2s and 6s delays with an 8s limit and kills a stalled child', async (t) => {
  await Promise.all([2, 6, 30].map(async (delay) => {
    const { client, records } = await fakeProcess(t, { delay });
    const bridge = client();
    const run = bridge.snapshot([first.symbol]);
    if (delay > 8) {
      await assert.rejects(run, /通达信桥读取行情超时/);
      assert.equal(bridge.debug().timedOut, true);
      assert.equal(bridge.debug().signal, 'SIGKILL');
      const [[, pid]] = await records();
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } else {
      assert.equal((await run).source, 'tdx-tq');
      assert.ok(bridge.debug().elapsedMs >= delay * 1000);
      assert.equal(bridge.debug().timedOut, false);
    }
  }));
});

test('one-shot distinguishes buffer overflow, process exit, and bridge-reported timeout', async (t) => {
  for (const [scenario, message, code] of [
    [{ buffer: true }, /缓冲区上限/, null],
    [{ exit: true }, /异常退出/, 7],
    [{ innerTimeout: true }, /插件调用超时/, 1],
  ]) {
    const { client } = await fakeProcess(t, scenario);
    const bridge = client();
    await assert.rejects(bridge.snapshot([first.symbol]), message);
    assert.equal(bridge.debug().exitCode, code);
    assert.equal(bridge.debug().timedOut, !!scenario.innerTimeout);
  }
});

test('persistent bridge reuses a process and restarts after a crash and request deadline', async (t) => {
  const { config, client, records } = await fakeProcess(t);
  config.quotes.timeoutMs = 1700;
  let time = Date.now();
  const bridge = client('win32', { clock: () => time });
  await Promise.all([bridge.snapshot([first.symbol]), bridge.snapshot([second.symbol])]);
  assert.equal((await records()).filter(([type]) => type === 'tq-serve').length, 1);
  await assert.rejects(bridge.snapshot(['000008.SZ']), /异常退出/);
  assert.equal((await records()).filter(([type]) => type === 'tq-serve').length, 1);
  await assert.rejects(bridge.snapshot([first.symbol]), /异常退出/);
  assert.equal((await records()).filter(([type]) => type === 'tq-serve').length, 1);
  time += 1000;
  assert.equal((await bridge.snapshot([first.symbol])).source, 'tdx-tq');
  assert.equal(bridge.debug().restarts, 1);
  await assert.rejects(bridge.snapshot(['000009.SZ']), /读取行情超时/);
  assert.equal(bridge.debug().timedOut, true);
  assert.equal((await records()).filter(([type]) => type === 'tq-serve').length, 2);
  time += 1000;
  assert.equal((await bridge.snapshot([second.symbol])).source, 'tdx-tq');
  assert.equal(bridge.debug().restarts, 2);
  const active = (await records()).filter(([type]) => type === 'tq-serve');
  assert.throws(() => process.kill(active[1][1], 0), { code: 'ESRCH' });
  await bridge.close();
  const events = await records();
  assert.deepEqual(events.at(-2), ['exit']);
  assert.deepEqual(events.at(-1), ['eof']);
  for (const [type, pid] of events) {
    if (type === 'tq-serve') assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('persistent bridge falls back on three crashes or immediately on an old parser', async (t) => {
  for (const scenario of [{ crashes: 3 }, { legacy: true }]) {
    const { client, records } = await fakeProcess(t, scenario);
    let time = Date.now();
    const bridge = client('win32', { clock: () => time });
    if (scenario.crashes) {
      await assert.rejects(bridge.snapshot([first.symbol]), /异常退出/);
      time += 1000;
      await assert.rejects(bridge.snapshot([first.symbol]), /异常退出/);
      time += 2000;
    }
    assert.equal((await bridge.snapshot([first.symbol])).source, 'tdx-tq');
    assert.equal(bridge.debug().mode, 'oneshot');
    assert.match(bridge.debug().fallbackReason, scenario.legacy ? /不支持/ : /异常退出/);
    assert.equal((await bridge.snapshot([first.symbol])).source, 'tdx-tq');
    assert.equal((await records()).filter(([type]) => type === 'tq-serve').length, scenario.crashes ?? 1);
    if (scenario.crashes) {
      time += 4000;
      assert.equal((await bridge.snapshot([first.symbol])).source, 'tdx-tq');
      assert.equal(bridge.debug().mode, 'persistent');
    }
  }
});

test('quote budget includes queue time and bounds the only fallback after a persistent attempt', async (t) => {
  const { client, records } = await fakeProcess(t, { legacy: true, delay: 30 });
  const bridge = client('win32');
  assert.equal(bridge.budgetMs, 23000);
  const started = performance.now();
  const slow = bridge.snapshot([first.symbol], undefined, started + 600);
  const queued = bridge.snapshot([second.symbol], undefined, started + 200);
  await assert.rejects(queued, /读取行情超时/);
  assert.ok(performance.now() - started < 450);
  await assert.rejects(slow, /读取行情超时/);
  assert.ok(performance.now() - started < 900);
  await bridge.close();
  const events = await records();
  assert.deepEqual(events.map(([name]) => name), ['tq-serve', 'tq-snapshot']);
  assert.throws(() => process.kill(events[1][1], 0), { code: 'ESRCH' });
});

test('createQuotes uses its injected execute for the fallback from a legacy bridge', async (t) => {
  const { config, records } = await fakeProcess(t, { legacy: true });
  let calls = 0;
  const quotes = createQuotes(config, { now, platform: 'win32', execute: async (_file, args) => {
    calls++;
    assert.equal(args[2], 'tq-snapshot');
    return bridgeReply(tick);
  } });
  t.after(() => quotes.close());
  assert.equal((await quotes()).realtime, true);
  assert.equal(calls, 1);
  assert.deepEqual((await records()).map(([name]) => name), ['tq-serve']);
});

async function waitForExit(pid) {
  for (let attempts = 0; attempts < 60; attempts++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await wait(25);
  }
  assert.fail('fake bridge still running');
}

test('idle persistent bridge sends exit and kills a child that ignores it', async (t) => {
  const { client, records } = await fakeProcess(t, { stallExit: true });
  const bridge = client('win32', { idleMs: 25 });
  await bridge.snapshot([first.symbol]);
  const [[, pid]] = await records();
  await waitForExit(pid);
  assert.deepEqual((await records()).at(-1), ['exit']);
  await bridge.snapshot([first.symbol]);
  assert.equal(bridge.debug().restarts, 1);
});

test('quotes retires a persistent bridge in the midday break and starts a fresh session after it', async (t) => {
  const { config, records } = await fakeProcess(t);
  let time = now();
  const quotes = createQuotes(config, { now: () => time, platform: 'win32' });
  t.after(() => quotes.close());
  assert.equal((await quotes()).realtime, true);
  const [[, pid]] = await records();
  time = new Date('2026-11-30T04:00:00Z');
  assert.equal((await quotes()).realtime, false);
  await waitForExit(pid);
  assert.deepEqual((await records()).slice(-2), [['exit'], ['eof']]);
  time = new Date('2026-11-30T05:00:00Z');
  await writeFile(join(config.investRoot, 'scenario.json'), JSON.stringify({ time: '130000' }));
  assert.equal((await quotes()).realtime, true);
  assert.equal(quotes.debug().restarts, 1);
});
