import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './history.mjs';
import { HttpError, shortText } from './security.mjs';

const maxItems = 200;
const isoTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;

function validateItem({ key, name, addedAt }) {
  if (typeof addedAt !== 'string' || !isoTime.test(addedAt) || !Number.isFinite(Date.parse(addedAt))) {
    throw new HttpError(400, '自选股添加时间无效。');
  }
  const day = addedAt.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(+midnight) || midnight.toISOString().slice(0, 10) !== day || addedAt.slice(11, 13) === '24') {
    throw new HttpError(400, '自选股添加时间无效。');
  }
  return { key: shortText(key, '代码', 32), name: name === null ? null : shortText(name, '名称', 100), addedAt };
}

function newItem(key, name, redact, addedAt = new Date().toISOString()) {
  const item = validateItem({ key, name, addedAt });
  return validateItem({ ...item, name: redact(item.name) });
}

export class Watchlist {
  constructor(directory, lookup, redact, log) {
    this.file = join(directory, 'watchlist.json');
    this.items = [];
    this.lookup = lookup;
    this.redact = redact;
    this.log = log;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  async load() {
    let content;
    try {
      content = readFileSync(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let items;
    try {
      const parsed = JSON.parse(content);
      items = parsed?.items;
      if (parsed?.version !== 1 || !Array.isArray(items) || items.length > maxItems) {
        throw new HttpError(400, '自选股格式无效');
      }
      const keys = new Set();
      const normalized = [];
      for (const item of items) {
        const valid = validateItem(item ?? {});
        const canonical = await this.lookup.normalize(valid.key);
        if (keys.has(canonical)) continue;
        keys.add(canonical);
        normalized.push(validateItem({ ...valid, key: canonical, name: this.redact(valid.name) }));
      }
      this.items = normalized;
    } catch (error) {
      if (!(error instanceof HttpError || error instanceof SyntaxError)) throw error;
      const backup = `${this.file}.bad-${new Date().toISOString().replace(/:/g, '-')}`;
      this.items = [];
      try {
        renameSync(this.file, backup);
        this.log(`自选股文件损坏，已备份到 ${backup}。已从空列表开始。`);
      } catch (backupError) {
        this.backupFailed = true;
        this.log(`自选股文件损坏，备份失败：${backupError.message}。已从空列表开始，保留原文件。`);
      }
      return;
    }
    if (JSON.stringify(this.items) !== JSON.stringify(items)) this.save(this.items);
  }

  save(items) {
    if (this.backupFailed) throw new HttpError(503, '自选股备份失败，暂时无法保存。');
    writeAtomic(this.file, { version: 1, items });
    this.items = items;
    return { items };
  }

  add(key, name) {
    if (this.items.some((item) => item.key === key)) throw new HttpError(409, '该标的已在自选股中。');
    if (this.items.length >= maxItems) throw new HttpError(400, '自选股最多保存 200 只。');
    return this.save([...this.items, newItem(key, name, this.redact)]);
  }

  merge(items) {
    const merged = [...this.items];
    const keys = new Set(merged.map(({ key }) => key));
    const addedAt = new Date().toISOString();
    let skipped = 0;
    for (const { key, name } of items) {
      const valid = newItem(key, name, this.redact, addedAt);
      if (keys.has(key) || merged.length >= maxItems) {
        skipped += 1;
        continue;
      }
      keys.add(key);
      merged.push(valid);
    }
    const added = merged.length - this.items.length;
    return { ...(added ? this.save(merged) : { items: this.items }), added, skipped };
  }

  remove(key) {
    const items = this.items.filter((item) => item.key !== key);
    if (items.length === this.items.length) throw new HttpError(404, '该标的不在自选股中。');
    return this.save(items);
  }

  reorder(keys) {
    const items = new Map(this.items.map((item) => [item.key, item]));
    if (keys.length !== items.size || new Set(keys).size !== keys.length || keys.some((key) => !items.has(key))) {
      throw new HttpError(400, '排序须包含全部自选股，每只恰好一次。');
    }
    return this.save(keys.map((key) => items.get(key)));
  }
}

export async function watchlistQuotes(items, kline) {
  const quotes = [];
  for (const { key, name } of items) {
    try {
      const daily = await kline(key, 2);
      quotes.push({ key, name: name ?? daily.name, ...daily.last, source: daily.source, error: null });
    } catch (error) {
      quotes.push({ key, name, close: null, change: null, changePct: null, date: null, source: null, error: error.message });
    }
  }
  return { items: quotes };
}
