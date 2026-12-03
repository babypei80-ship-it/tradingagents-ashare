import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { marketMoment, isTradingDay, tradingDayOffset } from './calendar.mjs';
import { writeAtomic } from './history.mjs';
import { readLday } from './lday.mjs';
import { adjustDailyWindow } from './adjust.mjs';
import { riskPrices } from './trade-plans.mjs';
import { assessPlanQuote, createPlanLedger, ledgerCandidate } from './plan-ledger.mjs';
import { HttpError } from './security.mjs';
import { industryFor, legacyPositionWeight, readIndustryMap, readTradeLimits, strategyNoteText } from './trade-config.mjs';

const run = promisify(execFile);
const notifier = fileURLToPath(new URL('../tools/notify-trade.ps1', import.meta.url));
const maxEvents = 250, maxDailyIds = 1000, maxObservations = 250;
const positive = (n) => Number.isFinite(n) && n > 0;
const money = (n) => n.toFixed(2);
const validDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const makeId = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 24);
const holdingDays = 20;
const exitLabels = { 'ma20-break': '趋势破位，次日开盘退出', expiry: `持满${holdingDays}个交易日到期，次日开盘退出` };
const observationWeight = (obs) => positive(obs.weight) ? obs.weight : legacyPositionWeight;
const closedContribution = (obs) => Number.isFinite(obs.changePct) ? observationWeight(obs) * obs.changePct : 0;
const limitLabels = { maxDailyEntries: '每日买点上限', maxPerIndustry: '同行业上限', maxOpenPositions: '同时在仓上限' };

function quoteEvidence(row) {
  return { timeBasis: row.timeBasis ?? 'trade-time', tradeTime: row.tradeTime ?? row.time,
    ...(row.timeBasis === 'volume-interval' && { observedFrom: row.observedFrom, observedTo: row.observedTo }) };
}

async function notifyWindows(notice) {
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const payload = Buffer.from(JSON.stringify({ title: notice.title, message: notice.message,
    batchId: notice.batchId, expiresAt: notice.expiresAt })).toString('base64');
  await run(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', notifier], {
    env: { ...process.env, TA_TRADE_NOTICE: payload }, windowsHide: true, timeout: 18000, maxBuffer: 8192,
  });
}

function loadStore(file) {
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (state?.version !== 1 || !Array.isArray(state.events) || !Array.isArray(state.ids) ||
        state.events.length > maxEvents || state.ids.length > maxDailyIds) throw new Error('Invalid alert history');
    state.observations ??= [];
    if (!Array.isArray(state.observations) || state.observations.length > maxObservations) throw new Error('Invalid paper history');
    return state;
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, date: '', ids: [], events: [], observations: [] };
    throw err;
  }
}

// 投递前原子写入判定和事件，目录锁协调共享同一数据目录的实例。
function withStore(directory, change) {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'trade-monitor.json'), lock = file + '.lock';
  let fd;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (Date.now() - statSync(lock).mtimeMs <= 120000) throw err;
    unlinkSync(lock); // 回收写入进程异常退出后留下的锁。
    fd = openSync(lock, 'wx', 0o600);
  }
  try {
    const state = loadStore(file);
    if (change(state)) writeAtomic(file, state);
    return state;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

function seconds(value) {
  const time = typeof value === 'number' && Number.isInteger(value) ? String(value).padStart(6, '0') :
    typeof value === 'string' ? value.replaceAll(':', '').padStart(6, '0') : '';
  if (!/^\d{6}$/.test(time)) return NaN;
  const h = Number(time.slice(0, 2)), m = Number(time.slice(2, 4)), s = Number(time.slice(4));
  return h < 24 && m < 60 && s < 60 ? h * 3600 + m * 60 + s : NaN;
}

function fresh(row, stamp, clock, maxAgeMs) {
  if (!row || !['tdx-tq', 'cloud-snapshot'].includes(row.source) || row.valid !== true || row.realtime !== true ||
      row.basis !== 'intraday' || row.date !== clock.date || !positive(row.price) || !positive(row.volume) ||
      row.suspended === true || row.triggerEligible === false) return false;
  const age = +stamp - Date.parse(row.dataTime);
  const tradeSec = seconds(row.tradeTime ?? (row.source === 'tdx-tq' ? row.time : null));
  const tradeAge = (seconds(clock.time) - tradeSec) * 1000;
  // 连续竞价需要该时段的成交证据。
  const inSession = (tradeSec >= 34200 && tradeSec <= 41400) || (tradeSec >= 46800 && tradeSec < 53820);
  return inSession && age >= 0 && age <= maxAgeMs && tradeAge >= 0 && tradeAge <= maxAgeMs &&
    (row.source !== 'cloud-snapshot' || (Number.isFinite(row.delayMs) && row.delayMs >= 0 && row.delayMs <= maxAgeMs));
}

function entryEvent(plan, row, day, stamp, plans, limits, industry) {
  const { check, inside } = assessPlanQuote(plan, row);
  if (!inside) return;
  const id = makeId(day, plan.code, 'entry'), risk = riskPrices(row.price, plan.atr14);
  const observation = { id, code: plan.code, name: plan.name, entryAt: stamp.toISOString(), entryDate: day,
    rank: plan.rank ?? null, score: plan.score ?? null, strategy: plan.strategy ?? null,
    dataDate: plans.dataDate, generatedAt: plans.generatedAt ?? null,
    ...(plan.adjustment && { entryAdjustment: plan.adjustment }),
    industry, weight: limits.positionWeight.value, marketOpen: check.open, referencePrice: row.price, ...risk, sellableFrom: tradingDayOffset(day, 1), status: 'open' };
  const strategy = plan.strategy ?? null;
  const strategyNote = strategy ? strategyNoteText(strategy, plan.note) : null;
  return {
    id, code: plan.code, name: plan.name, kind: 'entry', basis: 'open', observation,
    strategy, strategyNote,
    source: row.source, price: row.price, ...quoteEvidence(row), title: `买点观察 · ${plan.name} ${plan.code}`,
    message: `开盘 ${money(check.open)}，计划上限 ${money(plan.entryCap)}。以首次观察现价 ${money(row.price)} 建模拟观察，止损 ${money(risk.stop)}、目标 ${money(risk.target)}。无实际成交记录。`,
  };
}

function paperExit(obs, price, date, basis, stamp, source, quiet, pending = null, blocked = null) {
  if (!obs.sellableFrom || date < obs.sellableFrom || (!pending && price > obs.stop && price < obs.target)) return;
  const stop = price <= obs.stop;
  const kind = pending ? `paper-${pending.reason}` : stop ? 'paper-stop' : 'paper-target';
  const exitReason = pending ? exitLabels[pending.reason] : stop ? '止损' : '止盈';
  const changePct = price / obs.referencePrice - 1;
  const crossed = stop ? '开盘已触及止损，' : price >= obs.target ? '开盘已触及目标，' : '';
  const signal = pending && `${pending.signalDate} 收盘触发${pending.reason === 'ma20-break' ? '趋势破位' : '到期'}` +
    (pending.alsoExpired ? '（同日也到期）' : '') + `。${crossed}待退出信号优先，按开盘价退出。` +
    (blocked ? `${blocked.date} ${blocked.reason}，已顺延。` : '');
  return { id: makeId(obs.id, 'exit'), code: obs.code, name: obs.name, kind, basis, source, price,
    historical: quiet, closing: { id: obs.id, status: 'closed', exitAt: stamp.toISOString(), exitDate: date,
      exitPrice: price, exitBasis: basis, exitKind: kind, exitReason, exitSignal: pending, pendingExit: null,
      ...(pending && { exitBlocked: blocked }), changePct },
    exitReason, ...(pending && { exitSignal: pending, exitBlocked: blocked }),
    ...(pending?.adjustment && { adjustment: pending.adjustment }),
    title: `模拟观察${exitReason} · ${obs.name} ${obs.code}`,
    message: (pending ? `${signal}${date} 开盘 ${money(price)}。` :
      `${date} ${basis === 'close' ? '收盘' : '盘中'} ${money(price)}，触及${stop ? '止损' : '目标'} ${money(stop ? obs.stop : obs.target)}。`) +
      `相对观察价 ${money(obs.referencePrice)} 变动 ${(changePct * 100).toFixed(2)}%，未计交易成本，实际成交与可卖数量未知。` };
}

function checkEntryLimits(observation, observations, dailyEntries, limits, industries) {
  const industry = observation.industry;
  const counts = { maxDailyEntries: dailyEntries,
    maxPerIndustry: observations.filter((obs) => (obs.status === 'open' || obs.entryDate === observation.entryDate) &&
      industryFor(industries, obs.code) === industry).length,
    maxOpenPositions: observations.filter((obs) => obs.status === 'open').length };
  return Object.entries(counts).flatMap(([key, count]) => {
    const cap = limits[key].value;
    return count >= cap ? [{ key, count, cap, label: key === 'maxPerIndustry' ? `${industry}${limitLabels[key]}` : limitLabels[key] }] : [];
  });
}

function checkSaleMarket(obs, price, reference, quote = {}) {
  if (!positive(reference)) return 'missing';
  // 沪深主板和创业板优先采用行情所报的涨跌停价格。
  const rate = obs.code.startsWith('30') ? 0.2 : 0.1;
  const fen = (n) => Math.round((n + Number.EPSILON) * 100);
  const lower = positive(quote.lowerLimit) ? fen(quote.lowerLimit) : Math.round(fen(reference) * (1 - rate));
  const upper = positive(quote.upperLimit) ? fen(quote.upperLimit) : Math.round(fen(reference) * (1 + rate));
  if (lower >= fen(reference) || upper <= fen(reference) || fen(price) < lower || fen(price) > upper) return 'review';
  if (fen(price) === lower || fen(price) === upper || quote.suspended === true) return 'blocked';
  return 'ok';
}

function holdingEvent(item, rule, batch, row, clock, closeCheck, stamp, maxAge) {
  if (batch.holdingsVerified === false || rule.inactive || rule.triggered !== true || !validDate(batch.planDate) || batch.planDate > clock.date ||
      [batch, item, rule].some((s) => (s.validFrom && s.validFrom > clock.date) ||
        [s.validUntil, s.validThrough, s.expiresOn].some((end) => end && end < clock.date))) return;
  const intraday = !closeCheck;
  if (rule.basisDate !== clock.date || (intraday ? rule.basis !== 'intraday' || rule.type !== 'stop_below' ||
      !fresh(row, stamp, clock, maxAge) || row.price >= rule.price :
      rule.basis !== 'close' || item.date !== clock.date || !positive(item.close))) return;
  const kinds = { stop_below: ['close-stop', '收盘止损确认'], take_profit_zone: ['close-profit', '收盘减仓区间'],
    add_above: ['close-add', '收盘加仓观察'] };
  if (!Object.hasOwn(kinds, rule.type)) return;
  const [kind, label] = intraday ? ['intraday-stop', '盘中止损预警'] : kinds[rule.type];
  const level = rule.type === 'take_profit_zone' ? `${money(rule.low)}–${money(rule.high)} 区间` :
    rule.type === 'add_above' ? `连续 ${rule.consecutiveCloses ?? 1} 日收盘高于 ${money(rule.price)}` : `跌破 ${money(rule.price)}`;
  const price = intraday ? row.price : item.close;
  const details = [`${intraday ? '现价' : '收盘'} ${money(price)}，${level}。`,
    intraday && '需等收盘确认。', rule.manualConfirmation && `另需人工确认：${rule.manualConfirmation}。`,
    `请核对 ${batch.planDate} 方案仍有效。`, rule.type !== 'add_above' && '可卖数量以账户为准。'];
  return {
    id: makeId(clock.date, item.code, batch.planDate, kind, rule.price, rule.low, rule.high, rule.consecutiveCloses, rule.manualConfirmation),
    code: item.code, name: item.name, kind, basis: intraday ? 'intraday' : 'close',
    source: intraday ? row.source : 'local', ...(intraday && quoteEvidence(row)), price, title: `${label} · ${item.name} ${item.code}`,
    message: details.filter(Boolean).join(''),
    // 本次收盘才生成的方案只记录同日触发。
    historical: closeCheck && batch.planDate === clock.date,
  };
}

function deliveryDeadline(event) {
  if (event.kind === 'entry') return Date.parse(event.date + 'T09:35:00+08:00');
  const lastMinute = event.basis === 'close' ? '23:59:59' :
    marketMoment(new Date(event.at)).time < '12:00:00' ? '11:30:01' : '14:57:00';
  return Math.min(Date.parse(event.at) + (event.basis === 'close' ? 600000 : 90000),
    Date.parse(event.date + 'T' + lastMinute + '+08:00'));
}

export function createTradeMonitor({ config, loadPlans, loadAlerts, loadQuotes, now = () => new Date(), loadBar,
  notify = notifyWindows, platform = process.platform, intervalMs = 15000 }) {
  const file = join(config.data, 'trade-monitor.json');
  const intervalSeconds = Math.max(1, Math.round(intervalMs / 1000));
  const maxAge = Math.min(60000, config.quotes?.cloudStaleMs ?? 30000);
  const ledger = createPlanLedger(config.data, now);
  let cachedPlan, planReadAt = -Infinity, planMinute;
  let running = false, flight, timer, generation = 0, firstCycle = true, events = [], observations = [];
  let status = '尚未检查', notes = [], lastCheckedAt = null;
  let realizedWeightedReturn = 0;
  function updateSnapshot(store) {
    ({ events, observations } = store);
    realizedWeightedReturn = observations.reduce((sum, obs) => sum + (obs.status === 'closed' ? closedContribution(obs) : 0),
      store.retiredWeightedReturn ?? 0);
  }
  try { updateSnapshot(loadStore(file)); } catch { status = '提醒记录不可读，请检查数据目录'; }

  function read() {
    const { date, session } = marketMoment(now());
    const open = observations.filter((obs) => obs.status === 'open');
    const failed = events.filter((e) => e.date === date && ['failed', 'expired', 'uncertain'].includes(e.delivery));
    const deliveryHealth = failed.length ? 'degraded' : platform === 'win32' ? 'ready' : 'unavailable';
    return { running, intervalSeconds, session, date, lastCheckedAt, status: failed.length ? status + ' · 桌面通知需核查' : status,
      notes: [...notes, ...(failed.length ? [`${failed.length} 条桌面通知投递异常，请在提醒明细核对。`] : [])],
      deliveryHealth, failedDeliveries: failed.length,
      notification: platform === 'win32' ? 'windows' : 'unavailable', events: structuredClone(events),
      observations: structuredClone(observations.map((obs) => ({ ...obs, weight: observationWeight(obs) }))), portfolio: { openCount: open.length,
        openWeight: open.reduce((sum, obs) => sum + observationWeight(obs), 0), realizedWeightedReturn } };
  }

  async function record(list, marks, clock, stamp, quiet, revision, limits, industries) {
    if ((!list.length && !marks.length) || revision !== generation) return;
    const pending = [];
    let skipped = 0;
    const state = withStore(config.data, (store) => {
      if (store.date > clock.date) return false;
      if (store.date !== clock.date) { store.date = clock.date; store.ids = []; delete store.dailyEntries; }
      store.dailyEntries ??= store.observations.filter((obs) => obs.entryDate === clock.date).length;
      const ids = new Set(store.ids);
      let marked = false;
      for (const mark of marks) {
        const obs = store.observations.find((item) => item.id === mark.id && item.status === 'open');
        if (!obs || (mark.suspensionGap && mark.suspensionGap <= (obs.lastCloseDate ?? '')) ||
            (mark.exitRulesCheckedThrough && mark.exitRulesCheckedThrough < (obs.exitRulesCheckedThrough ?? ''))) continue;
        // 已锁定的待退出信号由最终退出清除，其他实例补核收盘时继续沿用。
        if (obs.pendingExit) delete mark.pendingExit;
        if ((mark.exitRulesCheckedThrough > (obs.exitRulesCheckedThrough ?? '')) ||
            (mark.exitBlocked && (mark.exitBlocked.date > (obs.exitBlocked?.date ?? '') ||
              (mark.exitBlocked.date === obs.exitBlocked?.date && mark.exitBlocked.reason !== obs.exitBlocked.reason))) ||
            (mark.suspensionGap && obs.suspensionGap !== mark.suspensionGap) ||
            (mark.gapRisk && obs.gapRisk?.date !== mark.gapRisk.date) ||
            (mark.reviewRequired && !obs.reviewRequired) ||
            (mark.lastCloseDate && (!obs.lastCloseDate || mark.lastCloseDate > obs.lastCloseDate))) {
          Object.assign(obs, mark); marked = true;
        }
      }
      for (const { historical, observation, closing, ...event } of list) {
        if (ids.has(event.id) || ids.size >= maxDailyIds) continue;
        if (observation) {
          if (store.observations.some((o) => o.status === 'open' && o.code === observation.code)) continue;
          const exceeded = checkEntryLimits(observation, store.observations, store.dailyEntries, limits, industries);
          if (exceeded.length) {
            ids.add(event.id);
            const skip = { ...event, kind: 'limit-skip',
              date: clock.date, at: stamp.toISOString(), delivery: 'recorded', title: '因上限未建观察',
              generatedAt: observation.generatedAt, industry: observation.industry, limits: exceeded,
              message: exceeded.map(({ label, count, cap }) =>
                `${label}（当前 ${count} 只，上限 ${cap} 只）`).join('；') + '。' };
            skipped++;
            store.events.unshift(skip);
            continue;
          }
          if (store.observations.length >= maxObservations) {
            const oldest = store.observations.findLastIndex((o) => o.status === 'closed');
            if (oldest < 0) continue;
            const [retired] = store.observations.splice(oldest, 1);
            store.retiredWeightedReturn = (store.retiredWeightedReturn ?? 0) + closedContribution(retired);
          }
          store.dailyEntries++;
          store.observations.unshift(observation);
        }
        if (closing) {
          const obs = store.observations.find((o) => o.id === closing.id && o.status === 'open');
          if (!obs) continue;
          Object.assign(obs, closing);
        }
        ids.add(event.id);
        const baseline = historical || (quiet && event.kind !== 'entry');
        const delivery = baseline ? 'recorded' : platform === 'win32' ? 'pending' : 'unsupported';
        const entry = { ...event, date: closing?.exitDate ?? clock.date, at: stamp.toISOString(), delivery };
        if (entry.timeBasis === 'volume-interval') entry.message += ' 行情新鲜度来自相邻快照的量额增长。';
        if (entry.strategyNote) entry.message += '\n' + entry.strategyNote;
        if (baseline) entry.deliveryNote = historical ? '按已知数据复核，仅记录' : '启动时已有的触发，仅记录';
        if (delivery === 'pending') pending.push(entry);
        store.events.unshift(entry);
      }
      const changed = ids.size !== store.ids.length;
      if (pending.length) {
        const batchId = makeId('notice', pending.map((e) => e.id).sort());
        for (const event of pending) Object.assign(event, { batchId, deliveryAttempts: 0,
          ...(event.kind === 'entry' && skipped && { batchLimitSkipped: skipped }) });
      }
      store.ids = [...ids];
      store.events.length = Math.min(maxEvents, store.events.length);
      return changed || marked;
    });
    updateSnapshot(state);
  }

  // 用创建事件的目录锁认领投递。系统调用中断后标记结果未知，避免重复弹窗。
  async function deliver(validEvents, revision) {
    if (platform !== 'win32' || revision !== generation ||
        !events.some((e) => ['pending', 'sending', 'failed'].includes(e.delivery))) return;
    const stamp = now(), clock = marketMoment(stamp), groups = new Map();
    const valid = new Set(validEvents.map((e) => e.id));
    const state = withStore(config.data, (store) => {
      let changed = false;
      for (const e of store.events) {
        if (!['pending', 'sending', 'failed'].includes(e.delivery)) continue;
        const last = Date.parse(e.deliveryTriedAt ?? e.at);
        if (e.delivery === 'sending' || (e.delivery === 'pending' && !e.batchId)) {
          if (e.delivery === 'sending' && +stamp - last < 30000) continue;
          Object.assign(e, { delivery: 'uncertain', deliveryNote: '上次提交结果未知，请核对本机通知中心。' });
          changed = true; continue;
        }
        const inWindow = e.date === clock.date && +stamp >= Date.parse(e.at) && +stamp < deliveryDeadline(e) &&
          (e.basis === 'close' || clock.session === 'continuous');
        if (!inWindow || (e.deliveryAttempts ?? 0) >= 3) {
          Object.assign(e, { delivery: 'expired', deliveryNote: '通知有效期或重试次数已到，仅保留历史提醒。' });
          changed = true; continue;
        }
        if ((!e.kind.startsWith('paper-') && !valid.has(e.id)) ||
            (e.delivery === 'failed' && +stamp - last < ((e.deliveryAttempts ?? 1) > 1 ? 45000 : 15000))) continue;
        if (!e.batchId) e.batchId = makeId('notice', e.id);
        e.deliveryAttempts = (e.deliveryAttempts ?? 0) + 1;
        Object.assign(e, { delivery: 'sending', deliveryTriedAt: stamp.toISOString() });
        if (!groups.has(e.batchId)) groups.set(e.batchId, []);
        groups.get(e.batchId).push(e); changed = true;
      }
      return changed;
    });
    events = state.events;
    for (const [batchId, group] of groups) {
      const attemptTime = stamp.toISOString(), ids = new Set(group.map((e) => e.id));
      const strategyLines = [...new Set(group.filter((e) => e.strategyNote)
        .sort((a, b) => Number(b.strategy === '趋势回踩') - Number(a.strategy === '趋势回踩'))
        .map((e) => `${e.strategy} · ${e.strategyNote}`))];
      const skipped = Math.max(0, ...group.map((e) => e.batchLimitSkipped ?? 0));
      const summary = group.length === 1 ? group[0].message.split('\n')[0] :
        `${group.slice(0, 3).map((e) => e.title).join('；')}。工作台可查全部 ${group.length} 条。`;
      const notice = { ...(group.length === 1 ? group[0] : { title: `TradingAgents · ${group.length} 条交易观察提醒` }),
        message: [...strategyLines, skipped && `另有 ${skipped} 只因上限未建观察。`, summary].filter(Boolean).join('\n') };
      const deadline = Math.min(...group.map(deliveryDeadline));
      Object.assign(notice, { batchId, expiresAt: new Date(deadline).toISOString() });
      if (group.some((e) => e.deliveryAttempts > 1)) {
        notice.message = '补交通知 · 原触发时间 ' + marketMoment(new Date(group[0].at)).time + '。' + notice.message;
      }
      let delivery = 'submitted', deliveryNote = '已提交 Windows 通知中心，用户阅读状态未知';
      try {
        if (+now() >= deadline || revision !== generation) {
          delivery = 'expired'; deliveryNote = '准备提交时窗口已结束或监控已停止，仅保留原记录。';
        } else await notify(notice);
      }
      catch (err) {
        const unknown = err?.killed || err?.signal || err?.code === 'ETIMEDOUT';
        const expired = err?.code === 3;
        delivery = expired ? 'expired' : unknown ? 'uncertain' : 'failed';
        deliveryNote = expired ? 'Windows 通道接收前已过期，仅保留原记录。' :
          unknown ? '系统调用中断，提交结果未知，请核对通知中心。' : '桌面通道返回失败，有效期内限次重试。';
      }
      events = withStore(config.data, (store) => {
        for (const e of store.events) if (e.batchId === batchId && ids.has(e.id) && e.deliveryTriedAt === attemptTime)
          Object.assign(e, { delivery, deliveryNote });
        return true;
      }).events;
    }
  }

  async function cycle(revision) {
    const stamp = now(), clock = marketMoment(stamp);
    updateSnapshot(loadStore(file));
    const active = isTradingDay(clock.date), live = active && clock.session === 'continuous';
    const closeCheck = active && clock.time >= '15:00:00' && clock.expectedCloseDate === clock.date;
    const openWindow = live && clock.time >= '09:30:00' && clock.time < '09:35:00';
    const shadowWindow = live && clock.time < '09:45:00';
    const quiet = firstCycle;
    firstCycle = false;
    lastCheckedAt = stamp.toISOString(); notes = [];
    // 时段切换、时钟回拨或缓存过期时重新读取方案。
    const period = clock.date + (shadowWindow ? (openWindow ? '/opening' : '/shadow') : '/other');
    const refreshPlans = period !== planMinute || +stamp < planReadAt || +stamp - planReadAt >= 60000;
    const [planResult, alertResult] = await Promise.allSettled([
      refreshPlans ? loadPlans() : cachedPlan, live || closeCheck ? loadAlerts(closeCheck ? clock.date : null) : null,
    ]);
    const plans = planResult.value, batch = alertResult.value;
    const limits = plans?.tradeLimits ?? (openWindow ? readTradeLimits(config.tradeConfigDir) : null);
    const industries = openWindow ? readIndustryMap(config.tradeConfigDir) : {};
    if (refreshPlans) { cachedPlan = plans; planReadAt = +stamp; planMinute = period; }
    const saveLedger = async (checked, stamp, rows) => {
      try { await ledger.observe({ plans, clock: checked, stamp, rows, intervalSeconds, events, observations,
        fresh: (row) => fresh(row, stamp, checked, maxAge) }); }
      catch { notes.push('候选研究台账写入失败，请核查数据目录。'); }
    };
    if (revision !== generation) return;
    if (!live && !closeCheck) {
      await deliver([], revision);
      await saveLedger(clock, stamp, new Map());
      status = '等待连续竞价或当日收盘数据'; return;
    }
    if (planResult.status === 'rejected') notes.push('候选计划读取失败');
    if (alertResult.status === 'rejected') notes.push('持仓规则读取失败');
    const datedPlans = plans?.validOn === clock.date && plans.dataDate === tradingDayOffset(clock.date, -1) ? plans.items : [];
    const planned = openWindow ? datedPlans.filter((item) => item.state === 'planned') : [];
    let shadow = [];
    if (shadowWindow) {
      shadow = datedPlans.filter(ledgerCandidate);
      if (!shadow.length) try { shadow = ledger.activity(clock.date); }
      catch { notes.push('候选研究台账读取失败'); }
    }
    const found = [], entries = [], marks = [];
    const open = observations.filter((obs) => obs.status === 'open');
    let rows = new Map();
    if (live) {
      try {
        const watched = new Map([...open, ...shadow, ...planned, ...(batch?.items ?? [])].map((item) => [item.code, item]));
        const quotes = await loadQuotes([...watched.values()]);
        rows = new Map(quotes.items.map((row) => [row.code, row]));
      }
      catch { notes.push('实时行情读取失败'); }
    }
    // 行情返回后复核时段，避免跨午休、收盘或开盘窗口使用迟到报价。
    const checkedAt = now(), checked = marketMoment(checkedAt);
    if (revision !== generation || checked.date !== clock.date || checked.session !== clock.session) return;
    if (openWindow && checked.time < '09:35:00') {
      let unverified = 0;
      for (const plan of planned.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity))) {
        const row = rows.get(plan.code);
        if (!fresh(row, checkedAt, checked, maxAge) || !positive(row.open)) { unverified++; continue; }
        const event = entryEvent(plan, row, clock.date, checkedAt, plans, limits, industryFor(industries, plan.code));
        if (event) entries.push(event);
      }
      if (unverified) notes.push(`${unverified} 只候选缺少新鲜逐股成交报价或真实开盘价`);
    }
    const items = batch?.items ?? [];
    if (batch?.holdingsVerified === false) notes.push('持仓台账待核实，持仓价位提醒暂停。');
    const excluded = batch?.suppressed?.length;
    if (excluded && batch.holdingsVerified) notes.push(`${excluded} 只股票已清仓或不在方案有效期内。`);
    if (!batch?.available) notes.push('暂无可读取的持仓价位方案');
    else if (!validDate(batch.planDate) || batch.planDate > clock.date) notes.push('持仓方案日期缺失或晚于检查日');
    if (closeCheck) {
      const missing = items.filter((item) => item.date !== clock.date || !positive(item.close)).length;
      if (missing) notes.push(`${missing} 只持仓缺少 ${clock.date} 的完整收盘日线`);
    } else {
      const missing = items.filter((item) => !fresh(rows.get(item.code), checkedAt, checked, maxAge)).length;
      if (missing) notes.push(`${missing} 只持仓缺少新鲜逐股成交行情`);
    }
    for (const item of items) for (const rule of item.rules) {
      const event = holdingEvent(item, rule, batch, rows.get(item.code), checked, closeCheck, checkedAt, maxAge);
      if (event) found.push(event);
    }
    const histories = new Map();
    async function daily(code, day) {
      if (loadBar) return loadBar(code, day);
      if (!histories.has(code)) histories.set(code, readLday(config.vipdoc, code).then(({ bars }) =>
        new Map(bars.map((bar) => [bar.date, bar]))));
      return (await histories.get(code)).get(day);
    }
    async function breaksMa20(obs, bar) {
      // 第 21 根有效日线只用于窗口首日恰逢除权时的前收参考。
      const window = [bar];
      let previousBar;
      for (let day = tradingDayOffset(bar.date, -1); day; day = tradingDayOffset(day, -1)) {
        if (obs.suspensionEvidence?.some((e) => e.date === day)) continue;
        let previous;
        try { previous = await daily(obs.code, day); } catch { break; }
        if (previous?.date !== day || !positive(previous.close) || !Number.isFinite(previous.volume)) break;
        if (previous.volume === 0) continue;
        if (!positive(previous.volume)) break;
        if (window.length === 20) { previousBar = previous; break; }
        window.push(previous);
      }
      if (window.length !== 20) return null;
      const { bars, adjustment } = await adjustDailyWindow(config.tdxCw, obs.code, window.reverse(), previousBar);
      const sum = bars.reduce((total, b) => total + b.close, 0);
      const reference = bar.close * bars.length;
      // 复权后保留小数精度，只消除浮点求和造成的等值误差。
      return { broken: sum - reference > Number.EPSILON * Math.max(sum, reference) * bars.length, adjustment };
    }
    async function closeSignal(obs, bar, expired, mark) {
      const result = await breaksMa20(obs, bar);
      const { broken, adjustment } = result ?? {};
      if (adjustment) mark.adjustment = adjustment;
      return broken || expired ? { reason: broken ? 'ma20-break' : 'expiry', signalDate: bar.date,
        ...(adjustment && { adjustment }),
        ...(broken && expired && { alsoExpired: true }) } : null;
    }
    let missingPaper = 0, blockedPaper = 0, reviews = 0;
    for (const obs of open) {
      if (obs.reviewRequired) { reviews++; continue; }
      const cursor = obs.lastCloseDate;
      const expiryDate = tradingDayOffset(obs.entryDate, holdingDays - 1);
      let next = cursor ? tradingDayOffset(cursor, 1) : obs.entryDate;
      let exit, unresolved = false, lastClose = obs.lastClose, latestCloseDate = cursor;
      let pending = obs.pendingExit ?? null, blocked = obs.exitBlocked ?? null;
      const mark = { id: obs.id };
      function flagReview(day) {
        Object.assign(mark, { reviewRequired: true, reviewDate: day, reviewReason: '价格或前收口径异常，需核实除权、交易状态与价格档位。' });
        reviews++; unresolved = true;
      }
      function flagBlocked(day, reason) {
        if (!blocked || day >= blocked.date) {
          blocked = { date: day, reason };
          mark.exitBlocked = blocked;
        }
        blockedPaper++;
      }
      function pendingOpen(day, price, reference, stamp, source, historical, quote) {
        const gate = checkSaleMarket(obs, price, reference, quote);
        if (gate === 'review') flagReview(day);
        if (gate === 'blocked') flagBlocked(day, '开盘处于涨跌停边界或无法确认可退出');
        if (gate === 'ok') return paperExit(obs, price, day, 'open', stamp, source, historical,
          pending, blocked?.date < day ? blocked : null);
      }
      if (cursor && obs.exitRulesCheckedThrough !== cursor && !pending) {
        // 旧记录的最后一个收盘曾检查止损和目标，补做新规则以衔接下一次开盘。
        let bar;
        try { bar = await daily(obs.code, cursor); } catch { /* 等待可用日线。 */ }
        if (bar?.date === cursor && positive(bar.volume) && positive(bar.close) && bar.close === lastClose) {
          pending = await closeSignal(obs, bar, expiryDate && cursor >= expiryDate, mark);
          Object.assign(mark, { exitRulesCheckedThrough: cursor, pendingExit: pending });
        }
      }
      // 按交易日补核。已有待退出信号时先查开盘，普通止损和目标仍只使用已知的盘中价或收盘价。
      while (next && next <= checked.expectedCloseDate) {
        let bar;
        try { bar = await daily(obs.code, next); } catch { /* 留待下轮补核。 */ }
        const gapKind = !bar ? 'missing-day' : bar.date === next && bar.volume === 0 ? 'zero-volume' : null;
        if (gapKind && next !== obs.entryDate) {
          const verified = obs.suspensionEvidence?.some((e) => e.date === next);
          if (pending) flagBlocked(next, verified ? '已核实全天停牌' :
            gapKind === 'zero-volume' ? '日线无成交，待停牌复核' : '缺少日线，待停牌复核');
          if (verified && positive(lastClose)) {
            if (!pending && expiryDate && next >= expiryDate) pending = { reason: 'expiry', signalDate: next };
            Object.assign(mark, { exitRulesCheckedThrough: next, pendingExit: pending });
            marks.push({ id: obs.id, lastCloseDate: next, lastClose, suspensionGap: null, suspensionGapKind: null, gapRisk: null });
            latestCloseDate = next; next = tradingDayOffset(next, 1); continue;
          }
          const gap = { id: obs.id, suspensionGap: next, suspensionGapKind: gapKind };
          // 缺口之后的收盘价只用于提示风险，补核后再判定退出。
          let checkDay = checked.expectedCloseDate;
          for (let historyDays = 0; checkDay > next && historyDays < 5; historyDays++) {
            let recent;
            try { recent = await daily(obs.code, checkDay); } catch { /* 留待下轮补核。 */ }
            if (recent?.date === checkDay && positive(recent.close) && positive(recent.volume)) {
              if (recent.close <= obs.stop || recent.close >= obs.target)
                gap.gapRisk = { date: checkDay, price: recent.close, basis: 'close', status: 'awaiting-gap-review' };
              break;
            }
            checkDay = tradingDayOffset(checkDay, -1);
          }
          marks.push(gap);
          const later = gap.gapRisk ?? obs.gapRisk;
          notes.push(`${obs.name} ${next} ${gapKind === 'missing-day' ? '缺少日线' : '日线成交量为零'}，待核实该日交易状态。` +
            (later ? ` ${later.date} 收盘 ${money(later.price)} 已达风险线或目标，等待复核后再记模拟退出。` : ''));
        }
        if (bar?.date !== next || !positive(bar.close) || !positive(bar.volume)) {
          missingPaper++; unresolved = next !== obs.entryDate && next < clock.date; break;
        }
        const gate = next === obs.entryDate ? 'ok' : checkSaleMarket(obs, bar.close, lastClose);
        if (gate === 'review') { flagReview(next); break; }
        if (pending && next > pending.signalDate) {
          if (!positive(bar.open) || !positive(lastClose)) { missingPaper++; unresolved = true; break; }
          exit = pendingOpen(next, bar.open, lastClose, checkedAt, 'local', true);
          if (exit || unresolved) break;
        }
        marks.push({ id: obs.id, lastCloseDate: next, lastTradedDate: next, lastClose: bar.close,
          suspensionGap: null, suspensionGapKind: null, gapRisk: null,
          changePct: bar.close / obs.referencePrice - 1 });
        lastClose = bar.close; latestCloseDate = next;
        if (!pending && gate === 'ok') exit = paperExit(obs, bar.close, next, 'close', checkedAt, 'local', next !== clock.date);
        else if (gate === 'blocked') blockedPaper++;
        if (exit) break;
        pending ??= await closeSignal(obs, bar, expiryDate && next >= expiryDate, mark);
        Object.assign(mark, { exitRulesCheckedThrough: next, pendingExit: pending });
        next = tradingDayOffset(next, 1);
      }
      if (!exit && live && !unresolved) {
        const row = rows.get(obs.code);
        const observed = now(), moment = marketMoment(observed);
        if (moment.date === checked.date && moment.session === 'continuous' && fresh(row, observed, moment, maxAge) &&
            obs.sellableFrom && clock.date >= obs.sellableFrom) {
          const prevDay = tradingDayOffset(clock.date, -1);
          if (latestCloseDate !== prevDay || !positive(row.prevClose) || !positive(lastClose)) missingPaper++;
          else if (money(lastClose) !== money(row.prevClose)) flagReview(clock.date);
          else if (pending) {
            if (clock.date > pending.signalDate) {
              if (!positive(row.open)) missingPaper++;
              else exit = pendingOpen(clock.date, row.open, row.prevClose, observed, row.source, false, row);
            }
            if (exit) Object.assign(exit, quoteEvidence(row));
          } else {
            const gate = checkSaleMarket(obs, row.price, row.prevClose, row);
            if (gate === 'review') flagReview(clock.date);
            if (gate === 'blocked') blockedPaper++;
            if (gate === 'ok') {
              exit = paperExit(obs, row.price, clock.date, 'intraday', observed, row.source, false);
              if (exit) Object.assign(exit, quoteEvidence(row));
            }
          }
        } else if (pending && clock.date > pending.signalDate && moment.date === clock.date &&
            moment.session === 'continuous' && row?.date === clock.date && row.suspended === true) {
          flagBlocked(clock.date, '盘中行情标记停牌，待复核');
        }
      }
      if (Object.keys(mark).length > 1) marks.push(mark);
      if (exit) found.push(exit);
    }
    if (missingPaper) notes.push(`${missingPaper} 条模拟观察待补完整收盘数据`);
    if (blockedPaper) notes.push(`${blockedPaper} 次遇到涨跌停边界或无成交，模拟观察继续，待退出信号顺延`);
    if (reviews) notes.push(`${reviews} 条模拟观察因行情口径变化暂停退出，需人工核查`);
    await record([...found, ...entries], marks, checked, checkedAt, quiet, revision, limits, industries);
    await deliver([...found, ...entries], revision);
    if (revision === generation) await saveLedger(checked, checkedAt, rows);
    status = notes.length ? '部分检查等待数据' : closeCheck ? '已检查当日收盘条件' : '盘中监控中';
  }

  function tick() {
    if (!flight) flight = cycle(generation).catch(() => {
      status = '本次检查失败，请检查数据和提醒记录目录';
    }).finally(() => { flight = undefined; }).then(read);
    return flight;
  }

  function start() {
    if (running) return;
    running = true;
    void tick();
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  }

  function stop() {
    running = false; generation++; clearInterval(timer);
    return flight ?? Promise.resolve();
  }
  function confirmSuspension(observationId, date, evidence) {
    if (!validDate(date) || typeof evidence !== 'string' || evidence.trim().length < 3 || evidence.length > 500)
      throw new HttpError(400, '须填写待核交易日及可核对的停牌依据（3–500 字）。');
    const state = withStore(config.data, (store) => {
      const obs = store.observations.find((o) => o.id === observationId && o.status === 'open');
      if (!obs || obs.suspensionGap !== date) throw new HttpError(409, '观察记录状态已变化，请刷新核对待确认日期。');
      obs.suspensionEvidence ??= [];
      if (obs.suspensionEvidence.some((e) => e.date === date)) return false;
      obs.suspensionEvidence.push({ date, evidence: evidence.trim(), source: 'user-confirmed', confirmedAt: now().toISOString() });
      return true;
    });
    observations = state.observations;
    return read();
  }
  return { start, stop, tick, read, confirmSuspension, readLedger: (date) => ledger.read(date) };
}
