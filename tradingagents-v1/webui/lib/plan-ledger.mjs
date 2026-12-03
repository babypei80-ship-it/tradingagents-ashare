import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { marketMoment, tradingDayOffset } from './calendar.mjs';
import { writeAtomic } from './history.mjs';
import { evaluatePlanOpen } from './trade-plans.mjs';

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const archivePattern = /^(\d{4}-\d{2}-\d{2})\.(\d{13})\.json$/;
const positive = (n) => Number.isFinite(n) && n > 0;
const method = '全榜按信号批次留存。正式观察至09:34:59，影子观察09:35:00至09:44:59。采样以本机收到报价时刻分窗；影子观察仅作比较。覆盖格按15秒计，表示实际采样，无法重建离线时段或证明实际成交。';
const strategyVersion = 'tdx-open-atr-v1';
const openingDecision = event => event.kind === 'entry' || event.kind === 'limit-skip';

export function observationExit(observation) {
  const { status, pendingExit, exitBlocked, suspensionGap, exitKind, exitReason, exitSignal,
    exitAt, exitDate, exitBasis, exitPrice } = observation;
  return { status, pendingExit, exitBlocked, suspensionGap, exitKind, exitReason, exitSignal,
    exitAt, exitDate, exitBasis, exitPrice };
}

export function ledgerCandidate(plan) {
  return ['planned', 'expired', 'replay'].includes(plan?.state) && !!plan.strategy &&
    [plan.entryCap, plan.stop, plan.target, plan.atr14, plan.signalClose].every(positive);
}

export function assessPlanQuote(plan, row) {
  const check = evaluatePlanOpen(plan, row);
  const price = row?.price;
  const inside = check.status === 'eligible' && positive(check.stop) && positive(check.target) &&
    price > Math.max(plan.stop, check.stop) && price <= plan.entryCap && price < check.target &&
    !(positive(row.upperLimit) && price >= row.upperLimit) && !(positive(row.lowerLimit) && price <= row.lowerLimit);
  return { check, inside };
}

function accepted(plans, stamp) {
  if (!plans || !['ready', 'expired'].includes(plans.status) || !datePattern.test(plans.dataDate) ||
      !datePattern.test(plans.validOn) || plans.validOn !== tradingDayOffset(plans.dataDate, 1) ||
      !Array.isArray(plans.items) || plans.items.length > 20 ||
      plans.items.some((item) => !/^\d{6}$/.test(item?.code)) ||
      new Set(plans.items.map((item) => item.code)).size !== plans.items.length) return false;
  const release = Date.parse(plans.generatedAt);
  return release <= +stamp && release >= Date.parse(plans.dataDate + 'T15:00:00+08:00') &&
    release < Date.parse(plans.validOn + 'T09:30:00+08:00');
}

function archive(plans, stamp) {
  const batch = { id: plans.runId || plans.dataDate + '/' + plans.generatedAt,
    dataDate: plans.dataDate, validOn: plans.validOn, generatedAt: plans.generatedAt, archivedAt: stamp.toISOString() };
  const items = plans.items.map((plan) => {
    const setup = ledgerCandidate(plan) ? 'planned' : plan.state === 'watch' ? 'watch' : 'unavailable';
    return { code: plan.code, name: plan.name, rank: plan.rank ?? null, score: plan.score ?? null,
      strategy: plan.strategy ?? null, strategyVersion, setup, reason: plan.reason,
      signalClose: plan.signalClose, stop: plan.stop, target: plan.target, entryCap: plan.entryCap, atr14: plan.atr14,
      officialSlots: [], shadowSlots: [], firstOfficial: null, firstShadow: null, reentry: null, shadowReentry: null,
      officialCheck: null, shadowCheck: null, officialEvent: null, lastSample: null, lastOutside: null };
  });
  return { version: 1, batch, officialPolls: [], shadowPolls: [], items };
}

function windowSlot(clock) {
  if (clock.session !== 'continuous' || clock.time < '09:30:00' || clock.time >= '09:45:00') return null;
  const minutes = Number(clock.time.slice(3, 5)) - 30;
  const bucket = Math.floor((minutes * 60 + Number(clock.time.slice(6))) / 15);
  return bucket < 20 ? { name: 'official', bucket } : { name: 'shadow', bucket: bucket - 20 };
}

function markSlot(slots, bucket) {
  if (!slots.includes(bucket)) slots.push(bucket);
}

function point(row, stamp) {
  const tradeTime = row.tradeTime ?? row.time;
  return { at: stamp.toISOString(), price: row.price, source: row.source, dataTime: row.dataTime,
    tradeTime, timeBasis: row.timeBasis ?? 'trade-time',
    ...(row.timeBasis === 'volume-interval' && { observedFrom: row.observedFrom, observedTo: row.observedTo }) };
}

function trackSample(item, win, row, stamp) {
  const {check, inside} = assessPlanQuote(item, row);
  if (check.status === 'unverified') return;
  markSlot(item[win.name + 'Slots'], win.bucket);
  const checkKey = win.name + 'Check';
  item[checkKey] ??= { ...check, at: stamp.toISOString() };
  if (check.status !== 'eligible') return;
  const tick = point(row, stamp);
  const tradeClock = String(tick.tradeTime ?? '').replaceAll(':', '').padStart(6, '0');
  const endMs = tick.timeBasis === 'volume-interval' ? Date.parse(tick.observedTo) :
    Date.parse(row.date + 'T' + tradeClock.replace(/^(\d\d)(\d\d)(\d\d)$/, '$1:$2:$3') + '+08:00');
  const startMs = tick.timeBasis === 'volume-interval' ? Date.parse(tick.observedFrom) : endMs;
  if (!Number.isFinite(endMs) || !Number.isFinite(startMs) || startMs > endMs) return;
  const last = item.lastSample;
  if (last && (endMs < last.endMs || (endMs === last.endMs && (last.source !== row.source ||
      !Number.isFinite(row.volume) || row.volume <= last.volume)))) return;
  // Intervals that overlap do not establish the order of an exit and a re-entry.
  if (inside) {
    const key = win.name === 'official' ? 'firstOfficial' : 'firstShadow';
    item[key] ??= tick;
    if (item.lastOutside && item.lastOutside.endMs < startMs) {
      item.reentry ??= tick;
      if (win.name === 'shadow') item.shadowReentry ??= tick;
      item.lastOutside = null;
    }
  } else if (item.firstOfficial || item.firstShadow) {
    item.lastOutside = { endMs };
  }
  item.lastSample = { endMs, source: row.source, volume: row.volume, inside };
}

function displayItem(item, record, clock) {
  const date = record.batch.validOn;
  const earlyClosed = date < clock.date || (date === clock.date && clock.time >= '09:35:00');
  const lateClosed = date < clock.date || (date === clock.date && clock.time >= '09:45:00');
  const setupLabel = { planned: '等待开盘条件', watch: '仅观察', unavailable: '数据或条件不足' }[item.setup];
  let official = 'pending', officialLabel = '等待正式窗口', shadowLabel = '等待实验窗口';
  if (item.setup !== 'planned') {
    official = 'inapplicable'; officialLabel = setupLabel; shadowLabel = '无入场计划';
  } else {
    if (item.officialEvent) { official = 'triggered'; officialLabel = '已记录正式提醒'; }
    else if (item.limitSkip) { official = 'limit-skip'; officialLabel = '因上限未建观察 · ' + item.limitSkip.message; }
    else if (item.firstOfficial) { official = 'qualified'; officialLabel = '已观察到合格行情，未记录新提醒'; }
    else if (item.officialCheck?.status === 'skipped') { official = 'rejected'; officialLabel = item.officialCheck.reason; }
    else if (earlyClosed) {
      if (!record.officialPolls.length) { official = 'unobserved'; officialLabel = '无正式窗口轮询记录'; }
      else if (!item.officialSlots.length) { official = 'missing'; officialLabel = '缺少可核实的新鲜开盘报价'; }
      else if (item.officialSlots.length < 20) { official = 'partial'; officialLabel = '仅有部分时段可核实，已采样价格没有入带'; }
      else { official = 'outside'; officialLabel = '正式窗口采样价格均未入带'; }
    } else if (record.officialPolls.length) officialLabel = '正在采样正式窗口';
    if (item.firstShadow) {
      if (item.shadowReentry) shadowLabel = '原先入带后离开，延长窗口再次入带';
      else if (item.firstOfficial) shadowLabel = '正式与延长窗口都观察到合格行情';
      else {
        const min = String(item.firstShadow.tradeTime ?? '').replaceAll(':', '').padStart(6, '0');
        shadowLabel = min < '093500' ? '延长窗口收到合格报价，成交时刻或区间始于原窗口' : '首次在延长窗口观察到合格行情';
      }
    } else if (item.shadowCheck?.status === 'skipped') shadowLabel = item.shadowCheck.reason;
    else if (lateClosed) shadowLabel = !record.shadowPolls.length ? '无延长窗口轮询记录' :
      !item.shadowSlots.length ? '延长窗口缺可验证报价' : '延长窗口已采样行情没有入带';
    else if (record.shadowPolls.length) shadowLabel = '正在采样延长窗口';
  }
  const { officialSlots, shadowSlots, lastSample, lastOutside, ...visible } = item;
  return { ...visible, stateLabel: setupLabel, official, officialLabel, shadowLabel,
    officialSampleSlots: officialSlots.length, shadowSampleSlots: shadowSlots.length };
}

function render(record, dates, clock) {
  const items = record ? record.items.map((item) => displayItem(item, record, clock)) : [];
  const count = (predicate) => items.filter(predicate).length;
  return { version: 1, available: !!record, date: record?.batch.validOn ?? null, availableDates: dates,
    batch: record?.batch ?? null, method, items, summary: {
      candidates: items.length, planned: count(i => i.setup === 'planned'), watch: count(i => i.setup === 'watch'),
      unavailable: count(i => i.setup === 'unavailable'), officialTriggered: count(i => !!i.officialEvent),
      limitSkipped: count(i => i.official === 'limit-skip'),
      qualifiedSeen: count(i => !!i.firstOfficial), openRejected: count(i => i.official === 'rejected'),
      shadowOnly: count(i => !!i.firstShadow && !i.firstOfficial && !i.officialEvent),
      reentered: count(i => !!i.reentry), quoteMissing: count(i => i.official === 'missing'),
      unobserved: count(i => i.official === 'unobserved'), partial: count(i => i.official === 'partial'),
      submitted: count(i => i.officialEvent?.delivery === 'submitted'),
      officialPollSlots: record?.officialPolls.length ?? 0, shadowPollSlots: record?.shadowPolls.length ?? 0 } };
}

export function createPlanLedger(data, now = () => new Date()) {
  const root = join(data, 'plan-ledger');
  let synced = new Map();
  function files() {
    try { return readdirSync(root).filter(name => archivePattern.test(name)).sort().reverse(); }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  }
  function fetch(name) {
    if (!name) return null;
    const record = JSON.parse(readFileSync(join(root, name), 'utf8'));
    if (record.version !== 1 || record.batch.validOn !== name.slice(0, 10) || !Array.isArray(record.items)) {
      throw new Error('候选台账格式无效');
    }
    return record;
  }
  function read(date) {
    const names = files(), dates = [...new Set(names.map(n => n.slice(0, 10)))];
    const name = date == null ? names[0] : names.find(n => n.startsWith(date + '.'));
    return render(fetch(name), dates, marketMoment(now()));
  }
  function activity(date) {
    const record = fetch(files().find(name => name.startsWith(date + '.')));
    return (record?.items ?? []).filter(i => i.setup === 'planned').map(i => ({...i, state: 'planned'}));
  }
  function observe({plans, clock, stamp, rows = new Map(), fresh = () => false, events = [], observations = []}) {
    const win = windowSlot(clock);
    const publish = accepted(plans, stamp);
    const decisionsByDay = new Map(), observationsByDay = new Map();
    const observationsById = new Map(observations.map(obs => [obs.id, obs]));
    for (const e of events.filter(openingDecision)) {
      if (!decisionsByDay.has(e.date)) decisionsByDay.set(e.date, new Map());
      decisionsByDay.get(e.date).set(e.code, e);
    }
    for (const obs of observations) {
      if (!observationsByDay.has(obs.entryDate)) observationsByDay.set(obs.entryDate, new Map());
      observationsByDay.get(obs.entryDate).set(obs.id, obs);
    }
    if (!win && !publish && !decisionsByDay.size && !observationsByDay.size) return;
    mkdirSync(root, { recursive: true });
    const lock = join(root, 'writer.lock');
    let fd;
    try { fd = openSync(lock, 'wx', 0o600); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() - statSync(lock).mtimeMs <= 120000) throw new Error('候选台账正由另一实例写入');
      unlinkSync(lock);
      fd = openSync(lock, 'wx', 0o600);
    }
    try {
      const names = files();
      if (publish) {
        const name = plans.validOn + '.' + Date.parse(plans.generatedAt) + '.json';
        if (!names.includes(name)) {
          writeAtomic(join(root, name), archive(plans, stamp)); names.push(name); names.sort().reverse();
        }
      }
      const activeName = names.find(n => n.startsWith(clock.date + '.'));
      const latestByDay = new Map();
      for (const name of names) {
        const day = name.slice(0, 10);
        if (!latestByDay.has(day)) latestByDay.set(day, name);
      }
      const checked = new Map();
      for (const name of names) {
        const day = name.slice(0, 10), sample = name === activeName ? win : null;
        const decisions = decisionsByDay.get(day), positions = observationsByDay.get(day);
        if (!sample && !decisions && !positions) continue;
        const signature = JSON.stringify([[...(decisions?.values() ?? [])].map(e => [e, observationsById.get(e.id)?.generatedAt]),
          [...(positions?.values() ?? [])].map(obs => [obs.id, observationExit(obs)])]);
        checked.set(name, signature);
        if (!sample && signature === synced.get(name)) continue;
        const record = fetch(name);
        const before = JSON.stringify(record);
        if (sample) markSlot(record[sample.name + 'Polls'], sample.bucket);
        for (const item of record.items) {
          if (item.setup !== 'planned') continue;
          const row = rows.get(item.code);
          if (sample && row && fresh(row)) trackSample(item, sample, row, stamp);
          const event = decisions?.get(item.code);
          const position = observationsById.get(item.officialEvent?.id ?? event?.id);
          // 用已提交的判定恢复台账归因，保留独立的实际轮询覆盖。
          const generatedAt = event?.generatedAt ?? position?.generatedAt;
          const matches = event && (generatedAt ? generatedAt === record.batch.generatedAt :
            event.at >= record.batch.archivedAt && name === latestByDay.get(day));
          if (matches) {
            if (event.kind === 'entry') {
              item.officialEvent = { id: event.id, at: event.at, price: event.price, delivery: event.delivery,
                batchId: event.batchId ?? event.deliveryBatchId ?? null };
            } else {
              item.limitSkip = { id: event.id, at: event.at, industry: event.industry, limits: event.limits, message: event.message };
            }
            item.firstOfficial ??= { at: event.at, price: event.price, source: event.source, dataTime: null,
              tradeTime: event.tradeTime ?? null, timeBasis: event.timeBasis ?? 'trade-time', provenance: 'trade-event',
              ...(event.timeBasis === 'volume-interval' && { observedFrom: event.observedFrom, observedTo: event.observedTo }) };
          }
          if (position && position.id === item.officialEvent?.id &&
              (item.observationExit?.status !== 'closed' || position.status === 'closed')) {
            item.observationExit = observationExit(position);
          }
        }
        if (before !== JSON.stringify(record)) writeAtomic(join(root, name), record);
      }
      synced = checked;
    } finally { closeSync(fd); unlinkSync(lock); }
  }
  return { observe, read, activity };
}
