import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../lib/config.mjs';
import { createDashboard, triggered } from '../lib/dashboard.mjs';
import { parseLday } from '../lib/lday.mjs';
import { isInside, resolveInside } from '../lib/safe-path.mjs';
import { metricRows, metricValue, tradeValue } from '../public/js/backtest-format.mjs';

export function syntheticLday(rows) {
  const payload = Buffer.alloc(rows.length * 32);
  rows.forEach(([date, close], index) => {
    const offset = index * 32;
    for (const [field, value] of [date, close, close + 10, close - 10, close].entries()) {
      payload.writeUInt32LE(value, offset + 4 * field);
    }
    payload.writeFloatLE(1200.25, offset + 20);
    payload.writeUInt32LE(123, offset + 24);
    payload.writeUInt32LE(99, offset + 28);
  });
  return payload;
}

test('safe paths support Windows drives, Chinese directories and both separators', () => {
  const drive = 'D:\\';
  const root = win32.join(drive, '研究资料', '量化投资', 'invest');
  const file = win32.join(root, '日线', '行情.day');
  assert.equal(isInside(drive, root, win32), true);
  assert.equal(isInside(root, root, win32), true);
  assert.equal(isInside(root, file, win32), true);
  assert.equal(resolveInside(root, '日线\\行情.day', win32), file);
  assert.equal(resolveInside(root, '日线/行情.day', win32), file);
  assert.equal(resolveInside(root, '..foo', win32), win32.join(root, '..foo'));
  assert.equal(isInside(root, win32.dirname(root), win32), false);
  assert.equal(isInside(root, win32.join(win32.dirname(root), 'other', '行情.day'), win32), false);
  assert.equal(isInside(root, 'E:\\行情.day', win32), false);
  assert.equal(resolveInside(root, 'E:\\行情.day', win32), null);
  assert.equal(resolveInside(root, file, win32), null);
  assert.equal(resolveInside(root, '..\\行情.day', win32), null);
  assert.equal(resolveInside(root, '日线/..\\行情.day', win32), null);
  assert.equal(resolveInside('/invest', '日线\\..\\行情.day', posix), null);
});

test('lday reads the little-endian fields, sorts dates and rejects broken records', () => {
  assert.deepEqual(parseLday(Buffer.alloc(0)), []);
  const payload = syntheticLday([[20261130, 1002], [20261127, 900]]);
  const bars = parseLday(payload);
  assert.equal(bars[0].date, '2026-11-27');
  assert.deepEqual(bars[1], { date: '2026-11-30', open: 10.02, high: 10.12, low: 9.92, close: 10.02, amount: 1200.25, volume: 123 });
  assert.throws(() => parseLday(payload.subarray(2)), /长度/);
  assert.throws(() => parseLday(syntheticLday([[20260230, 900]])), /日期/);
  assert.throws(() => parseLday(syntheticLday([[20261130, 1002], [20261130, 900]])), /日期/);
});

test('Node alert rules match the Python closing-price boundary cases', () => {
  const stop = { type: 'stop_below', price: 9 };
  const zone = { type: 'take_profit_zone', low: 12, high: 13 };
  const above = { type: 'add_above', price: 11.25, consecutiveCloses: 3 };
  for (const [rule, values, expected] of [
    [stop, [9], false], [stop, [8.99], true], [zone, [12], true], [zone, [13], true],
    [zone, [13.01], false], [above, [12, 12], false], [above, [12, 11.25, 12], false], [above, [12, 11.26, 12], true],
  ]) {
    assert.equal(triggered(rule, values.map((close) => ({ close }))), expected);
  }
});

test('Python CLI and Node report identical alerts for the same local files', async (t) => {
  const invest = fileURLToPath(new URL('../../../', import.meta.url));
  const windows = process.platform === 'win32';
  const venv = join(invest, '.venv', ...(windows ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const python = process.env.TA_TEST_PYTHON || (existsSync(venv) ? venv : windows ? 'python' : 'python3');
  try {
    await access(join(invest, 'strategy', 'holdings_alert.py'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('此安装缺少独立 Python 策略模块 strategy/holdings_alert.py，无法做双实现对照。');
    return;
  }
  const temporary = await mkdtemp(join(tmpdir(), 'ta-alert-parity-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const vipdoc = join(temporary, 'bars');
  const configPath = join(temporary, 'alerts.json');
  await mkdir(join(temporary, 'watchlist'), { recursive: true });
  await writeFile(join(temporary, 'watchlist', 'holdings.csv'), '代码,股数\n000001,100\n000002,100\n');
  const fixture = {
    version: 1,
    items: [
      { code: '000001', name: '合成价格', rules: [
        { type: 'stop_below', price: 9 }, { type: 'take_profit_zone', low: 9, high: 12 },
        { type: 'add_above', price: 10, consecutiveCloses: 3.0 }, { type: 'add_above', price: 12 },
      ] },
      { code: '000002', name: '缺少日线', rules: [{ type: 'stop_below', price: 9 }] },
    ],
  };
  await mkdir(join(vipdoc, 'sz/lday'), { recursive: true });
  await writeFile(join(vipdoc, 'sz/lday/sz000001.day'), syntheticLday([
    [20261118, 800], [20261119, 800], [20261120, 899], [20261123, 900], [20261124, 950],
    [20261125, 950], [20261126, 1100], [20261127, 1200], [20261130, 1300],
  ]));
  await writeFile(configPath, JSON.stringify(fixture).replace('"consecutiveCloses":3', '"consecutiveCloses":3.0'));
  const env = { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1',
    TA_INVEST_ROOT: temporary, TA_TDX_VIPDOC: vipdoc, TA_ALERT_CONFIG: configPath };
  const node = createDashboard(readConfig([], env), {}, undefined, () => new Date('2026-11-30T16:00:00+08:00'))();
  for (const [day, expected] of [
    ['2026-11-20', [true, false, false, false]], ['2026-11-23', [false, true, false, false]],
    ['2026-11-27', [false, true, false, false]], ['2026-11-29', [null, null, null, null]],
    [null, [false, false, true, true]],
  ]) {
    const output = join(temporary, 'stdout.json');
    const errors = join(temporary, 'stderr.log');
    const stdout = openSync(output, 'w');
    const stderr = openSync(errors, 'w');
    try {
      const args = ['-m', 'strategy.holdings_alert', 'check', '--json'];
      if (day) args.push('--date', day, '--config', configPath);
      // Use files for child output in the same restricted runner as the CLI lifecycle tests.
      const result = spawnSync(python, args, { cwd: invest, env, stdio: ['ignore', stdout, stderr], timeout: 10000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0, await readFile(errors, 'utf8'));
    } finally {
      closeSync(stdout);
      closeSync(stderr);
    }
    const pythonResult = JSON.parse(await readFile(output, 'utf8'));
    const nodeResult = await node.alerts(day);
    assert.ok(nodeResult.items.every(({ rules }) => rules.every(({ basis }) => basis === 'close')));
    assert.deepEqual({
      date: nodeResult.date,
      count: nodeResult.count,
      items: nodeResult.items.map(({ file, rules, ...item }) => ({
        ...item, rules: rules.map(({ basis, basisDate, ...rule }) => rule),
      })),
    }, pythonResult, day ?? '最近收盘');
    assert.deepEqual(nodeResult.items[0].rules.map(({ triggered }) => triggered), expected);
  }
});

test('dashboard resolves the same alert default as readConfig when the field is omitted', async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'ta-alert-default-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const { alertConfig, ...config } = readConfig([], {
    TA_WEBUI_ROOT: join(temporary, 'custom-tradingagents'),
    TA_INVEST_ROOT: temporary,
  });
  const directory = join(temporary, 'tradingagents-v1/webui/config');
  assert.equal(alertConfig, join(directory, 'alerts.json'));
  await mkdir(directory, { recursive: true });
  await writeFile(alertConfig, JSON.stringify({ version: 1, items: [] }));
  assert.equal((await createDashboard(config, {})().alerts()).available, true);
});

test('backtest formats metric ratios, periods and trade money in their source units', () => {
  assert.deepEqual(metricRows({
    区间: ['2025-01-02', '2025-12-31'],
    最大回撤: { 值: -0.02568, 起日: '2025-02-21', 止日: '2025-07-01' },
    buy_hold: { total_return: 0.125, sharpe: 1.0638 },
  }), [
    ['区间', { text: '2025-01-02 至 2025-12-31', color: '' }],
    ['最大回撤', { text: '-2.57% · 2025-02-21 至 2025-07-01', color: 'down' }],
    ['buy_hold / total_return', { text: '12.50%', color: 'up' }],
    ['buy_hold / sharpe', { text: '1.064', color: '' }],
  ]);
  assert.equal(metricValue('win_rate', '0.125').text, '12.50%');
  assert.equal(metricValue('年化换手率', 23.927888).text, '2392.79%');
  assert.equal(metricValue('profit_loss_ratio', 5.4496).text, '5.450');
  assert.equal(metricValue('symbol', '000001').text, '000001');
  assert.equal(tradeValue('买入价', '3.3233199999999994').text, '3.323');
  assert.equal(tradeValue('fee', '5').text, '5.00');
  assert.deepEqual(tradeValue('pnl', '-32.531'), { text: '-32.53', color: 'down' });
  assert.deepEqual(tradeValue('盈亏百分比', '2.4024'), { text: '2.40%', color: 'up' });
});

test('research sources contain no client order functions or trade controls', async () => {
  const files = [
    '../API.md', '../README.md', '../config/alerts.json', '../server.mjs', '../lib/config.mjs',
    '../lib/dashboard.mjs', '../lib/lday.mjs', '../lib/research-files.mjs', '../lib/safe-path.mjs', '../lib/screener.mjs',
    '../lib/security.mjs', '../public/index.html', '../public/debug.html', '../public/app.js',
    '../public/spider.css', '../public/js/spider.mjs', '../public/js/spider-charts.mjs', '../public/js/backtest-format.mjs',
    '../lib/trade-plans.mjs', '../lib/trade-monitor.mjs', './research.test.mjs', './run-tests.mjs',
  ];
  const forbidden = [['Get', 'OrderStr'], ['Set', 'MsgToMain'], ['order', '_stock']].map((parts) => parts.join(''));
  await Promise.all(files.map(async (file) => {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    for (const word of forbidden) assert.equal(source.includes(word), false, file);
    if (file.endsWith('.html')) {
      const controls = source.match(/<button\b[^>]*>[\s\S]*?<\/button>|<input\b[^>]+>|<form\b[^>]*>/gi) ?? [];
      for (const control of controls) assert.doesNotMatch(control, /买入|卖出|下单|交易|order(?:-|_)?(?:submit|form)|(?:buy|sell)(?:-|_)?(?:button|form)/i);
    }
  }));
});

test('independent Python alert sources contain no order functions when installed', async (t) => {
  const scripts = ['../../../strategy/holdings_alert.py', '../../../strategy/tests/test_holdings_alert.py'];
  const forbidden = [['Get', 'OrderStr'], ['Set', 'MsgToMain'], ['order', '_stock']].map((parts) => parts.join(''));
  let missing = 0;
  for (const script of scripts) {
    try {
      const source = await readFile(new URL(script, import.meta.url), 'utf8');
      for (const word of forbidden) assert.equal(source.includes(word), false, script);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing++;
    }
  }
  if (missing === scripts.length) t.skip('此安装未包含独立 Python 持仓策略及其测试。');
  else assert.equal(missing, 0, 'Python 策略及静态检查所需的测试应同时存在');
});
