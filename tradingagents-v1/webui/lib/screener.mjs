import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HttpError } from './security.mjs';

const dateName = /^\d{4}-\d{2}-\d{2}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const runName = /^[a-f0-9]{32}$/;
const resultPath = /^(\d{4}-\d{2}-\d{2})\/runs\/[a-f0-9]{32}\/top([1-9]\d{0,4})\.json$/;
const noResult = '尚无选股结果，请先运行 run-screener';
const factors = ['trend', 'momentum', 'value', 'quality', 'flow'];
const runStatuses = ['success', 'degraded', 'rate_limited', 'failed', 'skipped'];
const dropReasons = ['zero_weight', 'zero_coverage', 'disabled', 'unavailable', '资金流未启用（默认 off）'];
const flowSources = ['em', 'ths', 'off'];
const flowBases = ['em-main-flow-ratio', 'ths-ratio', 'ths-ratio-with-net-fallback', 'ths-net-percentile'];
const marketFields = ['close', 'changePct', 'turnoverCny', 'pe', 'pb', 'marketCap'];
const valuationFields = ['pe', 'pb'];
const indicators = [
  'return60d', 'returnYtd', 'changePct', ...valuationFields, 'roe',
  'grossMargin', 'profitYoy', 'revenueYoy', 'mainFlow5d',
];
const maxRows = 10000;
const maxDays = 30;
const maxAttempts = 20;
const priceSources = ['tdx-local', 'akshare'];
const metaSources = ['tq', 'exchange-list'];
const marketCapBases = new Map([
  ['tq', 'total-shares×close'],
  ['exchange-list', 'a-share-shares×close'],
  ['tq-stock-info', 'total-shares×close'],
  ['tq-gb-info', 'total-shares×close'],
  ['a-share-shares×close', 'a-share-shares×close'],
  ['eastmoney-spot', 'reported'],
  ['missing', 'missing'],
]);
const eastmoneyModes = ['on', 'off'];
const sourceDateFields = ['price', 'valuation', 'financial', 'flow'];

async function localPath(root, path) {
  const target = resolve(root, path);
  const offset = relative(root, target);
  if (isAbsolute(offset) || offset === '..' || offset.startsWith(`..${sep}`)) {
    throw new Error('Path is outside the screener directory');
  }
  if (await realpath(target) !== target) throw new Error('Unexpected file link');
  return target;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function localJson(root, path, maxBytes) {
  const target = await localPath(root, path);
  const info = await stat(target);
  if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid JSON file');
  const content = await readFile(target);
  if (content.length > maxBytes) throw new Error('JSON file exceeds size limit');
  const value = JSON.parse(content.toString('utf8'));
  if (!object(value)) throw new Error('Expected JSON object');
  return value;
}

function isDate(value) {
  if (typeof value !== 'string' || !dateName.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === value;
}

function isTimestamp(value) {
  return typeof value === 'string' && value.length <= 40 && timestamp.test(value) &&
    isDate(value.slice(0, 10)) && value.slice(11, 13) !== '24' && Number.isFinite(Date.parse(value));
}

function textWithin(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 &&
    Array.from(value).length <= limit && !value.includes('\0');
}

function within(value, max) {
  return Number.isFinite(value) && value >= 0 && value <= max;
}

function factorValues(value, max, keys = factors) {
  if (!object(value) || !keys.every((key) => within(value[key], max))) throw new Error('Invalid factor values');
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

function indicatorList(value, allowed) {
  if (!Array.isArray(value) || value.length > allowed.length ||
      !value.every((key) => allowed.includes(key)) || new Set(value).size !== value.length) {
    throw new Error('Invalid indicators');
  }
  return value;
}

function resultRow(row, used, incomplete = false) {
  if (!object(row)) throw new Error('Invalid row');
  const { rank, key, code, name, listDate, total } = row;
  if (!Number.isSafeInteger(rank) || rank < 1 || rank > maxRows * (incomplete ? 3 : 1) ||
      typeof code !== 'string' || !/^[0-9]{6}$/.test(code) ||
      typeof key !== 'string' || !/^(XSHG|XSHE|XBSE):[0-9]{6}$/.test(key) || key.slice(5) !== code ||
      !textWithin(name, 100) || !isDate(listDate) || !within(total, 100) ||
      !marketFields.every((field) => row[field] === null || Number.isFinite(row[field]))) {
    throw new Error('Invalid row fields');
  }
  const numbers = Object.fromEntries(marketFields.map((field) => [field, row[field]]));
  const missing = indicatorList(row.missing, indicators);
  const invalid = valuationFields.filter((field) => numbers[field] !== null && numbers[field] <= 0);
  // Before the invalid field was introduced, non-positive valuations were listed as missing.
  if (row.invalid !== undefined) {
    const declared = indicatorList(row.invalid, valuationFields);
    if (declared.length !== invalid.length || !invalid.every((field) => declared.includes(field)) ||
        invalid.some((field) => missing.includes(field))) {
      throw new Error('Inconsistent valuation indicators');
    }
  }
  const { marketCapSource, marketCapBasis } = row;
  const hasMarketCapMetadata = marketCapSource !== undefined || marketCapBasis !== undefined;
  if (hasMarketCapMetadata && (!marketCapBases.has(marketCapSource) ||
      marketCapBases.get(marketCapSource) !== marketCapBasis ||
      (marketCapSource === 'missing') !== (numbers.marketCap === null))) {
    throw new Error('Invalid market cap metadata');
  }
  const metadata = {};
  let scored = factors;
  if (used !== undefined) {
    const absent = indicatorList(row.missingFactors, used);
    if ((!incomplete && (absent.length || used.length === 0)) ||
        (incomplete && used.length && absent.length === 0)) throw new Error('Invalid missing factors');
    metadata.missingFactors = absent;
    scored = used.filter((factor) => !absent.includes(factor));
    if (!object(row.scores) || Object.keys(row.scores).length !== scored.length) throw new Error('Invalid scores');
  }
  for (const field of ['flowRatio', 'flowNetCny']) {
    if (row[field] === undefined) continue;
    if (row[field] !== null && !Number.isFinite(row[field])) throw new Error('Invalid flow value');
    metadata[field] = row[field];
  }
  return {
    rank, key, code, name, ...numbers, listDate, scores: factorValues(row.scores, 100, scored), total, ...metadata,
    missing: missing.filter((field) => !invalid.includes(field)), invalid,
    ...(hasMarketCapMetadata ? { marketCapSource, marketCapBasis } : {}),
  };
}

function sourceMetadata({ priceSource, sourceDates, metaSource, metaSourceReason, eastmoney }, isRun = false) {
  const metadata = {};
  if (priceSource !== undefined || sourceDates !== undefined) {
    if (!priceSources.includes(priceSource) || !object(sourceDates) ||
        Object.keys(sourceDates).length !== sourceDateFields.length ||
        !sourceDateFields.every((field) => sourceDates[field] === null || isDate(sourceDates[field]))) {
      throw new Error('Invalid price metadata');
    }
    metadata.priceSource = priceSource;
    metadata.sourceDates = Object.fromEntries(sourceDateFields.map((field) => [field, sourceDates[field]]));
  }
  if (metaSource !== undefined) {
    if (priceSource !== 'tdx-local' || !metaSources.includes(metaSource)) throw new Error('Invalid name source');
    metadata.metaSource = metaSource;
  }
  if (isRun && metaSourceReason !== undefined) {
    if (metaSource === undefined || !textWithin(metaSourceReason, 200)) throw new Error('Invalid name source reason');
    metadata.metaSourceReason = metaSourceReason;
  }
  if (isRun && eastmoney !== undefined) {
    if (!eastmoneyModes.includes(eastmoney)) throw new Error('Invalid Eastmoney mode');
    metadata.eastmoney = eastmoney;
  }
  return metadata;
}

function rankingMetadata(data) {
  const metadata = {};
  if (data.status !== undefined) {
    if (!runStatuses.includes(data.status)) throw new Error('Invalid status');
    metadata.status = data.status;
  }
  if (data.fundflowSource !== undefined) {
    if (!flowSources.includes(data.fundflowSource)) throw new Error('Invalid flow source');
    metadata.fundflowSource = data.fundflowSource;
  }
  if (data.flowBasis !== undefined) {
    if (data.flowBasis !== null && !flowBases.includes(data.flowBasis)) throw new Error('Invalid flow basis');
    metadata.flowBasis = data.flowBasis;
  }
  if (data.degradedInterfaces !== undefined) {
    if (!Array.isArray(data.degradedInterfaces) || data.degradedInterfaces.length > 8) {
      throw new Error('Invalid degraded interfaces');
    }
    metadata.degradedInterfaces = data.degradedInterfaces.map((entry) => {
      if (!object(entry) || !textWithin(entry.name, 80) ||
          !['rate_limited', 'unavailable'].includes(entry.reason)) throw new Error('Invalid interface status');
      return { name: entry.name, reason: entry.reason };
    });
  }
  if (['factorsUsed', 'weightsUsed', 'factorsDropped', 'coverage'].some((key) => data[key] !== undefined)) {
    const used = indicatorList(data.factorsUsed, factors);
    const weights = factorValues(data.weightsUsed, 1, used);
    const dropped = factors.filter((key) => !used.includes(key));
    if (Object.keys(data.weightsUsed).length !== used.length || used.some((key) => weights[key] <= 0) ||
        (used.length && Math.abs(Object.values(weights).reduce((sum, value) => sum + value, 0) - 1) > 1e-8) ||
        !object(data.factorsDropped) || Object.keys(data.factorsDropped).length !== dropped.length ||
        !dropped.every((key) => dropReasons.includes(data.factorsDropped[key])) ||
        !object(data.coverage) || Object.keys(data.coverage).length !== factors.length) {
      throw new Error('Invalid factor metadata');
    }
    const coverage = Object.fromEntries(factors.map((key) => {
      const entry = data.coverage[key];
      if (!object(entry) || !Number.isSafeInteger(entry.valid) || !Number.isSafeInteger(entry.candidates) ||
          entry.valid < 0 || entry.valid > entry.candidates || entry.candidates > maxRows ||
          (used.includes(key) && entry.valid === 0)) throw new Error('Invalid factor coverage');
      return [key, { valid: entry.valid, candidates: entry.candidates }];
    }));
    Object.assign(metadata, {
      factorsUsed: used, weightsUsed: weights, coverage,
      factorsDropped: Object.fromEntries(dropped.map((key) => [key, data.factorsDropped[key]])),
    });
  }
  return metadata;
}

function incompleteRows(rows, limit, parse) {
  if (!Array.isArray(rows) || rows.length > limit) throw new Error('Invalid incomplete list');
  return rows.map(parse);
}

function incompleteSummary(row, used) {
  if (!object(row) || typeof row.code !== 'string' || !/^[0-9]{6}$/.test(row.code) || !within(row.total, 100)) {
    throw new Error('Invalid incomplete summary');
  }
  return { code: row.code, total: row.total, missingFactors: indicatorList(row.missingFactors, used),
    missing: indicatorList(row.missing, indicators) };
}

export async function latestScreener(directory, includeFile = false) {
  let root;
  let latest;
  try {
    root = await realpath(directory);
    latest = await localJson(root, 'latest.json', 4096);
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(404, noResult);
    throw new HttpError(500, '无法读取选股结果。');
  }
  try {
    const match = typeof latest.path === 'string' && resultPath.exec(latest.path);
    if (!match || !isDate(latest.dataDate) || match[1] !== latest.dataDate ||
        Number(match[2]) > maxRows || !isTimestamp(latest.generatedAt)) {
      throw new Error('Invalid result pointer');
    }
    const result = await localJson(root, latest.path, 48 * 1024 * 1024);
    const { dataDate, generatedAt, disclaimer, weights, rows } = result;
    if (dataDate !== latest.dataDate || generatedAt !== latest.generatedAt || !textWithin(disclaimer, 200) ||
        !Array.isArray(rows) || rows.length > Number(match[2]) ||
        (result.status !== undefined && !['success', 'degraded'].includes(result.status)) ||
        result.status !== latest.status) {
      throw new Error('Invalid result');
    }
    const metadata = rankingMetadata(result);
    // An optional research comparison must never invalidate a usable official list.
    let shadow = result.shadowRanking;
    if (!shadow && includeFile) {
      const researchFile = latest.path.replace(/top\d+\.json$/, 'shadow-ranking.json');
      try {
        const supplement = await localJson(root, researchFile, 2 * 1024 * 1024);
        if (supplement.generatedAt === generatedAt && supplement.dataDate === dataDate) shadow = supplement.shadowRanking;
      } catch { /* Earlier runs may have no comparison. */ }
    }
    const validCode = code => typeof code === 'string' && /^\d{6}$/.test(code);
    if (shadow?.method === 'momentum-daily-only-v1' && Number.isSafeInteger(shadow.universe) && shadow.universe >= 0 &&
        Number.isSafeInteger(shadow.overlap) && shadow.overlap >= 0 && shadow.overlap <= rows.length &&
        Array.isArray(shadow.leaders) && shadow.leaders.length <= Number(match[2]) && shadow.leaders.every(
          row => validCode(row?.code) && textWithin(row.name, 100) && within(row.score, 100)) &&
        object(shadow.officialRanks) && Object.entries(shadow.officialRanks).every(
          ([code, rank]) => validCode(code) && Number.isSafeInteger(rank) && rank > 0 && rank <= shadow.universe)) {
      metadata.shadowRanking = { method: shadow.method, universe: shadow.universe, overlap: shadow.overlap,
        leaders: shadow.leaders.map(({ code, name, score }) => ({ code, name, score })), officialRanks: shadow.officialRanks };
    }
    const used = metadata.factorsUsed;
    if (used !== undefined) {
      metadata.incomplete = incompleteRows(result.incomplete, Number(match[2]) * 3, (row) => resultRow(row, used, true));
    } else if (result.incomplete !== undefined) {
      throw new Error('Missing factor metadata');
    }
    return { dataDate, generatedAt, disclaimer, weights: factorValues(weights, 1),
      rows: rows.map((row) => resultRow(row, used)), ...sourceMetadata(result), ...metadata,
      ...(includeFile ? { file: latest.path } : {}) };
  } catch {
    throw new HttpError(500, '选股结果文件缺失或格式无效。');
  }
}

async function directories(root, path, validName, limit) {
  let target;
  try {
    target = await localPath(root, path);
  } catch {
    return [];
  }
  try {
    return (await readdir(target, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && validName(entry.name))
      .map(({ name }) => name).sort().reverse().slice(0, limit);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

export async function screenerRuns(directory, includeFile = false) {
  let root;
  try {
    root = await realpath(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return { runs: [] };
    throw error;
  }
  const runs = [];
  const days = await directories(root, '.', isDate, maxDays);
  for (const day of days) {
    const attempts = await directories(root, join(day, 'runs'), (name) => runName.test(name), maxAttempts);
    const paths = attempts.length ? attempts.map((id) => join(day, 'runs', id, 'run.json')) : [join(day, 'run.json')];
    const daily = await Promise.all(paths.map(async (path) => {
      try {
        const run = await localJson(root, path, 16 * 1024 * 1024);
        if (run.dataDate === day && typeof run.success === 'boolean' &&
            Number.isSafeInteger(run.count) && run.count >= 0 && run.count <= maxRows && isTimestamp(run.startedAt)) {
          const { startedAt, count, success } = run;
          const metadata = rankingMetadata(run);
          if (run.incomplete !== undefined) {
            if (metadata.factorsUsed === undefined) throw new Error('Missing factor metadata');
            metadata.incomplete = incompleteRows(run.incomplete, maxRows * 3,
              (row) => incompleteSummary(row, metadata.factorsUsed));
          }
          return { dataDate: day, startedAt, count, success, ...sourceMetadata(run, true), ...metadata,
            ...(includeFile ? { file: path } : {}) };
        }
      } catch {
        // A run can still be writing its summary, or a local file can be damaged.
      }
      return null;
    }));
    runs.push(...daily.filter(Boolean).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)));
    if (runs.length >= 10) break;
  }
  return { runs: runs.slice(0, 10) };
}
