import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const CACHE_FILES = ['tdxhy.cfg', 'tdxzs.cfg', 'infoharbor_block.dat', 'infoharbor_ex.code', 'base.dbf'];
const marketByCode = { 0: 'sz', 1: 'sh', 2: 'bj' };
const loaded = new Map();

export function decodeGbk(buffer) {
  return new TextDecoder('gbk').decode(buffer);
}

export function formatYyyymmdd(value) {
  const text = String(value ?? '').trim();
  if (!/^(19|20)\d{6}$/.test(text)) return null;
  const date = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  return Number.isFinite(Date.parse(date)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date
    ? date : null;
}

function marketOf(flag) {
  return marketByCode[Number(flag)] ?? null;
}

export function parseTdxhy(text) {
  const rows = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length < 2 || !/^\d{6}$/.test(parts[1])) continue;
    const tCode = (parts[2] ?? '').trim();
    rows.push({
      marketCode: parts[0],
      code: parts[1],
      tCode: /^T\d/.test(tCode) ? tCode : '',
      xCode: (parts[5] ?? '').trim(),
      market: marketOf(parts[0]),
    });
  }
  return rows;
}

export function parseTdxzs(text) {
  const industries = new Map();
  const regions = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length < 6) continue;
    const [name, indexCode, type, , , last] = parts;
    if (type === '3' && /^\d+$/.test(last)) {
      regions.set(String(Number(last)), { name, indexCode, dy: String(Number(last)) });
    } else if (/^T\d/.test(last)) {
      industries.set(last, { name, indexCode, tCode: last, type });
    }
  }
  return { industries, regions };
}

export function parseInfoharborBlocks(text) {
  const blocks = [];
  for (const part of text.split(/(?=^#)/m)) {
    const chunk = part.trim();
    if (!chunk.startsWith('#')) continue;
    const breakAt = chunk.search(/\r?\n/);
    const header = breakAt === -1 ? chunk : chunk.slice(0, breakAt);
    const body = breakAt === -1 ? '' : chunk.slice(breakAt);
    const match = header.match(/^#([^,]*),(\d+),(\d+),(\d*),(\d*),,/);
    if (!match) continue;
    const key = match[1];
    const members = [];
    for (const token of body.split(',')) {
      const item = token.trim();
      const member = item.match(/^(\d)#(\d{6})$/);
      if (member) members.push({ marketCode: member[1], code: member[2], market: marketOf(member[1]) });
    }
    const kind = key.startsWith('GN_') ? 'concept' : key.startsWith('FG_') ? 'style' :
      key.startsWith('ZS_') ? 'index' : 'other';
    blocks.push({
      key, name: key.replace(/^(GN|FG|ZS)_/, ''), kind,
      declared: Number(match[2]), indexCode: match[3],
      startDate: formatYyyymmdd(match[4]), endDate: formatYyyymmdd(match[5]),
      members,
    });
  }
  return blocks;
}

export function parseInfoharborNames(text) {
  const names = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cut = line.indexOf('|');
    if (cut <= 0) continue;
    const code = line.slice(0, cut);
    const name = line.slice(cut + 1).split('|')[0];
    if (/^\d{6}$/.test(code) && name) names.set(code, name);
  }
  return names;
}

export function parseBaseDbf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32 || buffer[0] !== 0x03) {
    throw new Error('base.dbf 不是 dBase III 格式。');
  }
  const nrec = buffer.readUInt32LE(4);
  const hlen = buffer.readUInt16LE(8);
  const rlen = buffer.readUInt16LE(10);
  const fields = [];
  for (let offset = 32; offset < hlen && buffer[offset] !== 0x0D; offset += 32) {
    if (offset + 32 > buffer.length) break;
    fields.push({
      name: buffer.toString('ascii', offset, offset + 11).replace(/\0.*$/, '').trim(),
      type: String.fromCharCode(buffer[offset + 11]),
      length: buffer[offset + 16],
      decimal: buffer[offset + 17],
    });
  }
  const year = buffer[1];
  const headerDate = formatYyyymmdd(String(year < 80 ? 2000 + year : 1900 + year).padStart(4, '0')
    + String(buffer[2]).padStart(2, '0') + String(buffer[3]).padStart(2, '0'));
  const records = new Map();
  for (let i = 0; i < nrec; i++) {
    const start = hlen + i * rlen;
    if (start + rlen > buffer.length || buffer[start] === 0x2A) continue;
    let pos = start + 1;
    const rec = {};
    for (const field of fields) {
      const raw = buffer.toString('latin1', pos, pos + field.length).trim();
      pos += field.length;
      rec[field.name] = field.type === 'N' ? (raw === '' ? null : Number(raw)) : raw;
    }
    const code = rec.GPDM;
    if (/^\d{6}$/.test(code ?? '')) records.set(code, rec);
  }
  return { fields, records, nrec, headerLength: hlen, recordLength: rlen, headerDate };
}

async function fingerprint(dir) {
  const parts = [];
  for (const name of CACHE_FILES) {
    const info = await stat(join(dir, name));
    if (!info.isFile()) throw Object.assign(new Error(`${name} 不是普通文件。`), { code: 'ENOENT' });
    parts.push(name, info.mtimeMs, info.size);
  }
  return JSON.stringify(parts);
}

export async function loadHqCache(dir) {
  if (typeof dir !== 'string' || !dir) throw new Error('行情缓存目录无效。');
  const key = await fingerprint(dir);
  const previous = loaded.get(dir);
  if (previous?.key === key) return previous.cache;
  const buffers = Object.fromEntries(await Promise.all(
    CACHE_FILES.map(async (name) => [name, await readFile(join(dir, name))]),
  ));
  const cache = {
    dir,
    hy: parseTdxhy(decodeGbk(buffers['tdxhy.cfg'])),
    zs: parseTdxzs(decodeGbk(buffers['tdxzs.cfg'])),
    blocks: parseInfoharborBlocks(decodeGbk(buffers['infoharbor_block.dat'])),
    names: parseInfoharborNames(decodeGbk(buffers['infoharbor_ex.code'])),
    base: parseBaseDbf(buffers['base.dbf']),
  };
  loaded.set(dir, { key, cache });
  return cache;
}

export function clearHqCache() {
  loaded.clear();
}
