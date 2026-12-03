import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDate } from './lday.mjs';

const defaultDir = new URL('../config/', import.meta.url);
const missingNote = '回测说明配置缺失';
const unknownIndustry = '行业未知';
const fallbackNote = '阈值用于控制相关性和集中风险，是待验证假设，未经历史回测证实。';
const defaultLimits = {
  maxDailyEntries: { value: 3, status: '待验证', note: '同一有效交易日按开盘核对通过的先后统计实际新建的观察，同轮按榜位从高到低。' + fallbackNote },
  maxPerIndustry: { value: 2, status: '待验证', note: '同行业未平仓与当日已新建合计，同一仓只计一次。行业未知统一计入同一组。' + fallbackNote },
  maxOpenPositions: { value: 5, status: '待验证', note: '统计全部未平仓观察，包括待退出和待复核仓位。' + fallbackNote },
  positionWeight: { value: 0.2, status: '待验证', note: '用于单股模拟收益加权。' + fallbackNote },
};

const nonempty = (text) => typeof text === 'string' && text.trim().length > 0;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const number = (value) => Number.isFinite(value);
const signed = (value) => (value < 0 ? '−' : value > 0 ? '+' : '') + Math.abs(value).toFixed(2);

function readConfig(dir, name) {
  try {
    return JSON.parse(readFileSync(dir ? join(dir, name) : new URL(name, defaultDir), 'utf8'));
  } catch { return null; }
}

export function readStrategyNotes(dir) {
  const config = readConfig(dir, 'strategy-notes.json');
  if (!nonempty(config?.source) || !nonempty(config.universe) || !isDate(config.period?.start) ||
      !isDate(config.period?.end) || config.period.start > config.period.end ||
      !nonempty(config.benchmark?.name) || !number(config.benchmark.cumulativeReturn) || !object(config.strategies)) return {};
  const { source, period, universe, benchmark, strategies } = config;
  return Object.fromEntries(Object.entries(strategies).flatMap(([strategy, note]) => {
    if (!nonempty(note?.label) || !number(note.cumulativeReturn) || !number(note.maxDrawdown) ||
        !((strategy !== '趋势回踩' && note.sharpe === null) || number(note.sharpe)) || !Number.isSafeInteger(note.trades) || note.trades < 0 ||
        note.negative !== (note.cumulativeReturn < 0)) return [];
    const label = note.negative ? '历史回测负收益' : note.label;
    const metrics = [`累计 ${signed(note.cumulativeReturn * 100)}%`, `最大回撤 ${signed(note.maxDrawdown * 100)}%`,
      note.sharpe === null ? null : `夏普 ${signed(note.sharpe)}`, `${note.trades} 笔`].filter(Boolean).join('，');
    const text = `${label}｜${period.start} 至 ${period.end}，${universe}，${metrics}。同期${benchmark.name} ${signed(benchmark.cumulativeReturn * 100)}%。`;
    return [[strategy, { ...note, label, source, period, universe, benchmark, text }]];
  }));
}

export function strategyNoteText(strategy, note) {
  return note?.text ?? (strategy === '趋势回踩' ? '历史回测负收益｜' + missingNote : missingNote);
}

export function readTradeLimits(dir) {
  const config = readConfig(dir, 'trade-limits.json');
  const valid = Object.keys(defaultLimits).every((key) => {
    const field = config?.[key], value = field?.value;
    return field?.status === '待验证' && nonempty(field.note) &&
      (key === 'positionWeight' ? number(value) && value > 0 && value <= 1 :
        Number.isSafeInteger(value) && value > 0 && (key !== 'maxOpenPositions' || value <= 250));
  });
  const limits = valid ? Object.fromEntries(Object.keys(defaultLimits).map((key) => [key, config[key]])) : structuredClone(defaultLimits);
  return { ...limits, fallback: !valid, message: valid ? null : '上限配置缺失或损坏，已使用默认值。' };
}

export function readIndustryConfig(dir) {
  const config = readConfig(dir, 'industry-map.json');
  const map = object(config?.map) ? config.map : {};
  return { map, industrySource: { file: 'industry-map.json', classification: '申万一级（2021版）',
    source: nonempty(config?.source) ? config.source : null,
    asOf: isDate(config?.asOf) ? config.asOf : null, count: Object.keys(map).length } };
}

export function readIndustryMap(dir) {
  return readIndustryConfig(dir).map;
}

export function industryFor(map, code) {
  const name = map[code]?.industry;
  return nonempty(name) ? name.trim() : unknownIndustry;
}

export const legacyPositionWeight = defaultLimits.positionWeight.value;
