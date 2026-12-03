import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readLastLdayDate } from './lday.mjs';
import { marketMoment } from './calendar.mjs';
import { safePath } from './safe-path.mjs';

export const dailyWaitingMessage = '等待 Invest-TDX-Daily-Fetch 数据就绪（北京时间 20:00）';
const defaults = { shMin: 4000, szMin: 4000, bjMin: 200,
  indexFiles: ['sh/lday/sh000001.day', 'sz/lday/sz399001.day'] };
const markets = ['sh', 'sz', 'bj'];

async function settings(file) {
  try {
    const cfg = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (markets.some(market => !Number.isSafeInteger(cfg[market + 'Min']) || cfg[market + 'Min'] < 1) ||
        !Array.isArray(cfg.indexFiles) || cfg.indexFiles.length !== defaults.indexFiles.length ||
        !defaults.indexFiles.every(name => cfg.indexFiles.includes(name))) throw new Error('配置格式无效');
    return { cfg, configNote: null };
  } catch {
    return { cfg: defaults, configNote: '日线就绪配置缺失或损坏，已使用默认值。' };
  }
}

export async function checkDailyReadiness(config, date) {
  const { cfg, configNote } = await settings(config.dailyReadinessFile ?? new URL('../config/daily-readiness.json', import.meta.url));
  const [indices, counts] = await Promise.all([
    Promise.all(cfg.indexFiles.map(async file => {
      const [, market, code] = /^(sh|sz)\/lday\/\1(\d{6})\.day$/.exec(file);
      const lastDate = await readLastLdayDate(config.vipdoc, code, market).catch(() => null);
      return { file, lastDate, ready: lastDate === date };
    })),
    Promise.all(markets.map(async market => {
      const min = cfg[market + 'Min'];
      const directory = await safePath(config.vipdoc, join(market, 'lday')).catch(() => null);
      const entries = directory && await readdir(directory, { withFileTypes: true }).catch(() => null);
      const count = entries?.filter(entry => entry.isFile() && /\.day$/i.test(entry.name)).length ?? null;
      return { market, count, min, ready: count !== null && count >= min };
    })),
  ]);
  const issues = [
    ...indices.filter(row => !row.ready).map(row => `${row.file} 末条日期 ${row.lastDate ?? '不可读'}，要求 ${date}`),
    ...counts.filter(row => !row.ready).map(row => `${row.market} 文件数 ${row.count ?? '不可读'}/${row.min}`),
  ];
  return { date, ready: issues.length === 0, indices, counts, issues, configNote };
}

export async function dailyRankingBlock(config, stamp, { dataDate, sourceDates }) {
  if (!dataDate || dataDate !== marketMoment(stamp).date) return null;
  const readiness = await checkDailyReadiness(config, dataDate);
  if (!readiness.ready) return { error: dailyWaitingMessage, status: 'waiting', readiness };
  if (sourceDates?.price !== dataDate) return { status: 'waiting', readiness,
    error: `最新榜单的行情日期为 ${sourceDates?.price ?? '未知'}，等待 ${dataDate} 选股更新。` };
  return null;
}
