import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { isDate } from './lday.mjs';
import { safePath } from './safe-path.mjs';
import { HttpError } from './security.mjs';

const missing = (error) => ['ENOENT', 'ENOTDIR'].includes(error.code);
const names = /^[A-Za-z0-9_-]{1,100}$/;
const limit = 24 * 1024 * 1024;
const resultsDir = join('strategy', 'results');
const ledgerDir = join('paper', 'indicator_etf');

export async function readHoldings(invest) {
  return csv(await localText(invest, join('watchlist', 'holdings.csv')));
}

export function csv(text, { strict = false, headers } = {}) {
  if (!text) return [];
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  text = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"' && (quoted || (!cell && !closed))) {
      if (quoted && text[index + 1] === '"') {
        cell += '"';
        index++;
      } else {
        quoted = !quoted;
        closed = !quoted;
      }
    } else if (!quoted && (char === ',' || char === '\n' || char === '\r')) {
      row.push(cell);
      cell = '';
      closed = false;
      if (char !== ',') {
        if (char === '\r' && text[index + 1] === '\n') index++;
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else {
      if (strict && !quoted && (closed || char === '"')) throw new Error('CSV 引号位置无效。');
      cell += char;
    }
  }
  if (quoted) throw new Error('CSV 引号未闭合。');
  if (cell || row.length || closed) rows.push([...row, cell]);
  const header = rows.shift();
  if (strict && (!header || header.some((key) => !key.trim()) || new Set(header).size !== header.length ||
      (headers && !headers(header)))) throw new Error('CSV 表头无效。');
  if (strict && rows.some((values) => values.length !== header.length)) throw new Error('CSV 列数与表头不一致。');
  return rows.map((values) => Object.fromEntries(header.map((key, index) => [key, values[index] ?? ''])));
}

export const numeric = (value) => value != null && String(value).trim() && Number.isFinite(Number(value)) ? Number(value) : null;
export const latestDate = (dates) => dates.filter(isDate).sort().at(-1) ?? null;

async function localPath(root, path) {
  try {
    return root ? await safePath(root, path) : null;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

export async function localText(root, path, strict = false) {
  const file = await localPath(root, path);
  if (!file) return null;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > limit) return null;
    if (!strict) return await readFile(file, 'utf8');
    return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function children(root, path = '.') {
  const directory = await localPath(root, path);
  if (!directory) return [];
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

export function curve(rows, getValue) {
  const entries = new Map();
  for (const row of rows) {
    const time = row.date ?? row['日期'];
    const value = numeric(getValue(row));
    if (isDate(time) && value !== null) entries.set(time, value);
  }
  return [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([time, value]) => ({ time, value }));
}

async function backtestFile(root, path, filename, parse, empty) {
  try {
    const text = await localText(root, join(path, filename), true);
    return { value: text === null ? empty : parse(text) };
  } catch (error) {
    const detail = error.code ? '无法读取文件。' : error.message;
    return { value: empty, error: `${filename} 损坏：${detail}` };
  }
}

function parseMetrics(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('不是有效的 JSON。');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('顶层必须为对象。');
  return data;
}

const equityHeaders = (keys) => keys.some((key) => ['date', '日期'].includes(key)) &&
  keys.some((key) => ['equity', '总权益', 'nav'].includes(key));

export function researchFiles(invest) {
  async function listBacktests(results) {
    const entries = [];
    async function visit(parts) {
      const files = await children(results, join(...parts) || '.');
      const listed = new Set(files.filter((file) => file.isFile()).map(({ name }) => name));
      const equity = listed.has('equity.csv');
      const summary = listed.has('summary.csv');
      if (parts.length && (equity || summary || listed.has('metrics.json'))) {
        entries.push({ id: parts.join('~'), name: parts.join(' / '), equity, summary });
      }
      if (parts.length < 4) {
        await Promise.all(files.filter((file) => file.isDirectory() && names.test(file.name))
          .map(({ name }) => visit([...parts, name])));
      }
    }
    await visit([]);
    return entries.sort((a, b) => a.id.localeCompare(b.id));
  }

  async function catalog() {
    return listBacktests(await localPath(invest, resultsDir));
  }

  async function backtest(id) {
    const parts = id.split('~');
    if (parts.length > 4 || !parts.every((part) => names.test(part))) throw new HttpError(404, '无此回测。');
    const results = await localPath(invest, resultsDir);
    const item = (await listBacktests(results)).find((candidate) => candidate.id === id);
    if (!item) throw new HttpError(404, '无此回测。');
    const path = join(...parts);
    const fields = [
      ['summary', 'summary.csv', (text) => csv(text, { strict: true }), []],
      ['metrics', 'metrics.json', parseMetrics, null],
      ['equity', 'equity.csv', (text) => curve(csv(text, { strict: true, headers: equityHeaders }),
        (row) => row.equity ?? row['总权益'] ?? row.nav), []],
      ['trades', 'trades.csv', (text) => csv(text, { strict: true }), []],
    ];
    const details = await Promise.all(fields.map(async ([field, filename, parse, empty]) => {
      const { value, error } = await backtestFile(results, path, filename, parse, empty);
      return error ? { [field]: value, [`${field}Error`]: error } : { [field]: value };
    }));
    return Object.assign({}, item, ...details);
  }

  async function paper() {
    const ledger = await localPath(invest, ledgerDir);
    const [nav, positions, trades, reports] = await Promise.all([
      ...['nav.csv', 'positions.csv', 'trades.csv'].map((name) => localText(ledger, name)),
      children(ledger, 'reports'),
    ]);
    const reportNames = reports.filter((file) => file.isFile() && file.name.endsWith(".md"))
      .map(({ name }) => name).sort().reverse();
    let report = null;
    for (const name of reportNames) {
      const path = join('reports', name);
      const markdown = await localText(ledger, path);
      if (markdown !== null) {
        const date = markdown.match(/数据日期[：:\s*]*(\d{4}-\d{2}-\d{2})/)?.[1] ?? name.slice(0, 10);
        report = { file: path.replaceAll(sep, '/'), date: isDate(date) ? date : null, markdown };
        break;
      }
    }
    const navRows = csv(nav);
    return { date: latestDate(navRows.map(({ date }) => date)), nav: navRows,
      equity: curve(navRows, (row) => row.equity ?? row.nav), positions: csv(positions),
      trades: csv(trades), tradesAvailable: trades !== null, positionsAvailable: positions !== null, report };
  }

  async function markers(code, after) {
    const [results, ledger] = await Promise.all([
      localPath(invest, resultsDir), localPath(invest, ledgerDir),
    ]);
    const items = await listBacktests(results);
    const files = items.filter(({ equity }) => equity).map(({ id, name }) => ({
      id, name, root: results, file: join(...id.split('~'), 'trades.csv'),
    }));
    files.unshift({ id: 'paper', name: '模拟盘', root: ledger, file: 'trades.csv' });
    return (await Promise.all(files.map(async ({ id, name, root, file }) => {
      const { value: trades } = await backtestFile(root, '.', file, (text) => csv(text, { strict: true }), []);
      const events = trades.flatMap((row) => {
        if ((row.symbol ?? row['代码']) !== code) return [];
        if (row.date) return [{ date: row.date, side: row.side }];
        return [{ date: row['买入日'], side: '买入' }, { date: row['卖出日'], side: '卖出' }];
      }).filter(({ date, side }) => isDate(date) && date >= after && ['买入', '卖出', 'BUY', 'SELL'].includes(side));
      return { id, name, events };
    }))).filter(({ events }) => events.length);
  }

  return { catalog, backtest, paper, markers };
}
