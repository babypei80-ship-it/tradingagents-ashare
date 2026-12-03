import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { marketMoment, tradingCalendar } from './calendar.mjs';
import { checkDailyReadiness, dailyWaitingMessage } from './daily-readiness.mjs';
import { makeRedactor } from './redact.mjs';
import { latestScreener } from './screener.mjs';

const runFile = promisify(execFile);

export function createDailyRefresh(config, { now = () => new Date(), run = runFile, redact = makeRedactor(config.token) } = {}) {
  const calendar = config.calendar ?? tradingCalendar;
  let state = { status: 'idle', message: '等待盘后更新。' };
  let lastAttempt, pending, timer, controller;
  const read = () => ({ ...state });
  const waiting = readiness => ({ status: 'waiting', date: readiness.date, message: dailyWaitingMessage, readiness });

  async function report(stamp = now()) {
    const { date, time } = marketMoment(stamp, calendar);
    if (!calendar.isTradingDay(date) || time < '15:10:00') return { status: 'idle', message: '等待盘后更新。' };
    const readiness = await checkDailyReadiness(config, date);
    if (!readiness.ready) return waiting(readiness);
    return state.date === date && state.message !== dailyWaitingMessage ? { ...state, readiness } :
      { status: 'idle', date, message: '当日日线已就绪。', readiness };
  }

  async function refresh() {
    const stamp = now();
    const { date, time } = marketMoment(stamp, calendar);
    if (!calendar.isTradingDay(date) || time < '15:10:00') return;
    const readiness = await checkDailyReadiness(config, date);
    if (!readiness.ready) { state = waiting(readiness); return; }
    const scan = () => latestScreener(config.screenerDir).catch(() => null);
    const current = result => result?.status === 'success' && result.dataDate === date && result.sourceDates?.price === date;
    if (current(await scan())) {
      state = { status: 'ready', date, readiness, message: date + ' 收盘日线及选股榜已更新。' };
      return;
    }
    if (lastAttempt?.date === date && +stamp - lastAttempt.time < 10 * 60_000) {
      if (lastAttempt.failure) state = { ...lastAttempt.failure, readiness };
      return;
    }
    lastAttempt = { date, time: +stamp };
    controller = new AbortController();
    const options = { windowsHide: true, timeout: 12 * 60_000, signal: controller.signal, maxBuffer: 1024 * 1024 };
    try {
      state = { status: 'scanning', date, readiness, message: '当日日线已就绪，正在运行全市场选股。' };
      const env = { ...process.env, TA_TDX_VIPDOC: config.vipdoc, PYTHONDONTWRITEBYTECODE: '1',
        PYTHONIOENCODING: 'utf-8', TRADINGAGENTS_HOME: join(config.root, 'config') };
      await run(config.tdxPython, ['-B', join(config.root, 'screener', 'screener.py'), '--force', '--refresh', '--price-source', 'tdx',
        '--expected-price-date', date, '--output', config.screenerDir], { ...options, env, cwd: config.root });
      if (!current(await scan())) throw new Error('榜单仍缺少当日完整数据');
      state = { status: 'ready', date, readiness, message: date + ' 收盘日线及选股榜已更新。' };
    } catch (error) {
      if (controller.signal.aborted) return;
      const summary = error.code === 3 ? '选股器返回降级结果，本轮不生成新买点，10 分钟后重试。' :
        '选股数据源或 Python 运行环境待核对，10 分钟后重试。';
      state = { status: 'waiting', date, readiness, message: summary,
        detail: redact(String(error.message ?? error)).trim().slice(0, 300) };
      lastAttempt.failure = state;
    }
  }
  function tick() {
    if (!pending) pending = refresh().finally(() => { pending = null; });
    return pending;
  }
  return { read, report, tick, start() {
    if (timer) return;
    void tick();
    timer = setInterval(tick, 60_000);
    timer.unref();
  }, async stop() { clearInterval(timer); timer = null; controller?.abort(); await pending; } };
}
