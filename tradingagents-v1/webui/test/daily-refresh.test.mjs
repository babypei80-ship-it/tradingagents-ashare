import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createDailyRefresh } from '../lib/daily-refresh.mjs';
import { checkDailyReadiness, dailyWaitingMessage } from '../lib/daily-readiness.mjs';
import { tradeBackgroundEnabled } from '../server.mjs';

const day = '2026-12-01';
const indexFiles = ['sh/lday/sh000001.day', 'sz/lday/sz399001.day'];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ta-daily-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { root, vipdoc: join(root, 'vipdoc'), tdxPython: '样例解释器',
    screenerDir: join(root, 'output'), dailyReadinessFile: join(root, 'daily-readiness.json') };
  const put = async (file, date, extra = 0) => {
    const path = join(config.vipdoc, file);
    await mkdir(dirname(path), { recursive: true });
    const record = Buffer.alloc(32 + extra);
    record.writeUInt32LE(Number(date.replaceAll('-', '')));
    await writeFile(path, record);
  };
  const settings = () => writeFile(config.dailyReadinessFile, JSON.stringify({ shMin: 1, szMin: 1, bjMin: 1, indexFiles }));
  const market = async () => {
    for (const file of [...indexFiles, 'bj/lday/bj899050.day']) await put(file, day);
  };
  return { config, put, settings, market };
}

test('日线就绪使用真实末条日期和三个市场文件数，配置异常回退', async t => {
  const { config, settings, put, market } = await fixture(t);
  for (const contents of [null, '{坏掉', '{"shMin":0}']) {
    if (contents !== null) await writeFile(config.dailyReadinessFile, contents);
    const result = await checkDailyReadiness(config, day);
    assert.match(result.configNote, /使用默认值/);
    assert.deepEqual(result.counts.map(row => row.min), [4000, 4000, 200]);
  }
  await settings();
  await put(indexFiles[0], '2026-11-30');
  await put(indexFiles[1], day, 1);
  const waiting = await checkDailyReadiness(config, day);
  assert.deepEqual(waiting.indices.map(row => row.lastDate), ['2026-11-30', null]);
  assert.deepEqual(waiting.counts.map(row => row.count), [1, 1, null]);
  assert.equal(waiting.issues.length, 3);
  await market();
  assert.equal((await checkDailyReadiness(config, day)).ready, true);
  // 前条日期较新也不能代替物理末条日期。
  const pair = Buffer.alloc(64);
  pair.writeUInt32LE(20261201, 0);
  pair.writeUInt32LE(20261130, 32);
  await writeFile(join(config.vipdoc, indexFiles[0]), pair);
  assert.equal((await checkDailyReadiness(config, day)).indices[0].lastDate, '2026-11-30');
});

test('日线未齐时每分钟复核且不启动会出榜和封存的选股进程，失败后间隔十分钟并脱敏', async t => {
  const { config, settings, market } = await fixture(t);
  await settings();
  let stamp = new Date(day + 'T20:00:00+08:00');
  let calls = 0;
  const fakeToken = '示例令牌值';
  const refresh = createDailyRefresh({ ...config, token: fakeToken }, {
    now: () => stamp, run: async (python, args, options) => {
      calls++;
      assert.equal(python, config.tdxPython);
      assert.deepEqual(args, ['-B', join(config.root, 'screener', 'screener.py'), '--force', '--refresh', '--price-source',
        'tdx', '--expected-price-date', day, '--output', config.screenerDir]);
      assert.equal(options.env.TA_TDX_VIPDOC, config.vipdoc);
      if (calls === 1) throw new Error(`选股失败 token=${fakeToken} ${'细'.repeat(400)}`);
      const data = { dataDate: day, generatedAt: stamp.toISOString(), status: 'success' };
      const path = `${day}/runs/${'a'.repeat(32)}/top20.json`;
      await mkdir(dirname(join(config.screenerDir, path)), { recursive: true });
      await writeFile(join(config.screenerDir, path), JSON.stringify({ ...data, disclaimer: '仅供研究', rows: [],
        weights: { trend: 0.25, momentum: 0.25, quality: 0.25, value: 0.25, flow: 0 },
        priceSource: 'tdx-local', sourceDates: { price: day, valuation: null, financial: null, flow: null } }));
      await writeFile(join(config.screenerDir, 'latest.json'), JSON.stringify({ ...data, path }));
    },
  });
  await refresh.tick();
  assert.equal(refresh.read().status, 'waiting');
  assert.equal(refresh.read().message, dailyWaitingMessage);
  assert.equal(calls, 0);
  await market();
  stamp = new Date(+stamp + 60_000);
  await refresh.tick();
  assert.equal(calls, 1);
  assert.equal(refresh.read().detail.length, 300);
  assert.match(refresh.read().detail, /\[已打码\]/);
  assert.ok(!refresh.read().detail.includes(fakeToken));
  stamp = new Date(+stamp + 9 * 60_000);
  await refresh.tick();
  assert.equal(calls, 1);
  stamp = new Date(+stamp + 60_000);
  await refresh.tick();
  assert.equal(calls, 2);
  assert.equal(refresh.read().status, 'ready');
});

test('后台仅在 Windows 8787 默认开启，显式开关优先', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const port of [8787, 8080]) {
      assert.equal(tradeBackgroundEnabled(platform, port, undefined), platform === 'win32' && port === 8787);
      assert.equal(tradeBackgroundEnabled(platform, port, '1'), true);
      assert.equal(tradeBackgroundEnabled(platform, port, '0'), false);
    }
  }
});
