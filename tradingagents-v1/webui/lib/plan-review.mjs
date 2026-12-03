import { marketMoment, tradingDayOffset } from './calendar.mjs';
import { readLday } from './lday.mjs';
import { observationExit } from './plan-ledger.mjs';

// 复盘统一使用可重复计算的情景成本。
const costs = { entryFeeBps: 3, exitFeeBps: 8, slippageBpsPerSide: 10 };
const valid = price => Number.isFinite(price) && price > 0;
const net = (entry, exit) => exit * (1 - costs.slippageBpsPerSide / 10000) * (1 - costs.exitFeeBps / 10000)
  / (entry * (1 + costs.slippageBpsPerSide / 10000) * (1 + costs.entryFeeBps / 10000)) - 1;
const active = bar => bar && valid(bar.close) && valid(bar.volume) && valid(bar.amount);
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const periods = [1, 5, 10];
const groups = ['official', 'five', 'extended', 'incremental'];

export async function reviewPlanLedger(config, ledger, monitor, now = new Date(), readBars = readLday) {
  const { date: today, expectedCloseDate: asOf } = marketMoment(now);
  const review = { asOf, costs, groups: [], items: [], method: '入场日后第 1、5、10 个交易日收盘估值；相对收益按入场日收盘至到期收盘，与沪深300同区间比较。使用未复权日线。费用及滑点为研究假设。' };
  if (!ledger?.available || !ledger.date) return review;
  const observed = new Map((monitor?.observations ?? []).map(p => [p.id, p]));
  const targets = Array.from({ length: 11 }, (_, index) => tradingDayOffset(ledger.date, index));
  const paths = new Map();
  const history = async (code, market) => {
    const key = (market ?? '') + code;
    if (!paths.has(key)) paths.set(key, readBars(config.vipdoc, code, market).then(({ bars }) =>
      new Map(bars.map(bar => [bar.date, bar]))).catch(() => new Map()));
    return paths.get(key);
  };
  for (const item of ledger.items ?? []) {
    const event = item.officialEvent;
    const early = item.firstOfficial ?? event;
    const entries = [['official', event], ['five', early], ['extended', early ?? item.firstShadow],
      ['incremental', !early && item.firstShadow]];
    for (const [group, entry] of entries) {
      if (!valid(entry?.price) || (entry.at && !(Date.parse(entry.at) <= +now))) continue;
      const obs = group === 'official' && (observed.get(event.id) ?? item.observationExit);
      const knownExit = obs?.exitAt ? Date.parse(obs.exitAt) <= +now : obs?.exitDate && asOf && obs.exitDate <= asOf;
      const closed = obs?.status === 'closed' && knownExit;
      const pending = obs?.pendingExit ?? obs?.exitSignal;
      const exit = closed ? observationExit(obs) : obs ? {
        status: 'open',
        pendingExit: asOf && pending?.signalDate <= asOf ? pending : null,
        exitBlocked: obs.exitBlocked?.date <= today ? obs.exitBlocked : null,
        suspensionGap: obs.suspensionGap <= asOf ? obs.suspensionGap : null,
      } : null;
      const result = { code: item.code, name: item.name, group, strategy: item.strategy, entry: entry.price,
        observationExit: exit, realizedNet: closed && valid(obs.exitPrice) ? net(entry.price, obs.exitPrice) : null, horizons: [] };
      for (const days of periods) {
        const date = targets[days];
        const point = { days, date, status: date && asOf && date > asOf ? 'pending' : 'missing' };
        result.horizons.push(point);
        if (!date || !asOf || date > asOf) continue;
        const bars = await history(item.code), index = await history('000300', 'sh');
        const sample = targets.slice(0, days + 1).map(day => bars.get(day));
        const start = sample[0], end = sample.at(-1);
        if (!sample.every(active)) continue;
        const limit = /^(300|301)/.test(item.code) ? 0.20 : 0.10;
        if (sample.some((bar, i) => i && Math.abs(bar.close - sample[i - 1].close) > sample[i - 1].close * limit + 0.011)) {
          point.status = 'review'; continue;
        }
        let peak = entry.price, drawdown = 0;
        for (const bar of sample) {
          peak = Math.max(peak, bar.close);
          drawdown = Math.min(drawdown, bar.close / peak - 1);
        }
        const base = index.get(ledger.date), benchmark = index.get(date);
        Object.assign(point, { status: 'observed', gross: end.close / entry.price - 1, net: net(entry.price, end.close), drawdown,
          relative: valid(base?.close) && valid(benchmark?.close) ? end.close / start.close - benchmark.close / base.close : null });
      }
      review.items.push(result);
    }
  }
  for (const group of groups) {
    for (const days of periods) {
      const members = review.items.filter(row => row.group === group);
      const points = members.map(item => item.horizons.find(point => point.days === days));
      const seen = points.filter(point => point.status === 'observed');
      const relative = seen.map(point => point.relative).filter(Number.isFinite);
      review.groups.push({ group, days, sample: members.length, measured: seen.length,
        pending: points.filter(p => p.status === 'pending').length, missing: points.filter(p => p.status === 'missing' || p.status === 'review').length,
        relativeCount: relative.length, averageNet: mean(seen.map(point => point.net)), averageRelative: mean(relative),
        worstDrawdown: seen.length ? Math.min(...seen.map(point => point.drawdown)) : null });
    }
  }
  return review;
}
