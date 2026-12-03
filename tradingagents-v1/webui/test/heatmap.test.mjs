import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../lib/config.mjs';
import { buildHeatmap } from '../lib/heatmap.mjs';
import { readLatestQuote } from '../lib/lday.mjs';
import {
  decodeGbk, formatYyyymmdd, loadHqCache, parseBaseDbf, parseInfoharborBlocks,
  parseInfoharborNames, parseTdxhy, parseTdxzs,
} from '../lib/tdx-hq-cache.mjs';
import { changeColor, squarify } from '../public/js/heatmap.mjs';
import { createWebUI } from '../server.mjs';
import { syntheticLday } from './research.test.mjs';

const defaultCache = process.env.TA_TDX_HQ_CACHE || 'tdx-hq-cache';

function encodeDbf(rows, fields) {
  const recordLength = 1 + fields.reduce((sum, field) => sum + field.length, 0);
  const headerLength = 32 + fields.length * 32 + 1;
  const buffer = Buffer.alloc(headerLength + rows.length * recordLength + 1);
  buffer[0] = 0x03;
  buffer[1] = 26;
  buffer[2] = 12;
  buffer[3] = 2;
  buffer.writeUInt32LE(rows.length, 4);
  buffer.writeUInt16LE(headerLength, 8);
  buffer.writeUInt16LE(recordLength, 10);
  fields.forEach((field, index) => {
    const offset = 32 + index * 32;
    buffer.write(field.name, offset, 'ascii');
    buffer[offset + 11] = field.type.charCodeAt(0);
    buffer[offset + 16] = field.length;
    buffer[offset + 17] = field.decimal ?? 0;
  });
  buffer[headerLength - 1] = 0x0D;
  rows.forEach((row, index) => {
    const start = headerLength + index * recordLength;
    buffer[start] = 0x20;
    let pos = start + 1;
    for (const field of fields) {
      let text = row[field.name] == null ? '' : String(row[field.name]);
      if (field.type === 'N') text = text.padStart(field.length, ' ');
      else text = text.padEnd(field.length, ' ');
      buffer.write(text.slice(0, field.length), pos, 'latin1');
      pos += field.length;
    }
  });
  buffer[headerLength + rows.length * recordLength] = 0x1A;
  return buffer;
}

const baseFields = [
  { name: 'SC', type: 'C', length: 1 },
  { name: 'GPDM', type: 'C', length: 6 },
  { name: 'GXRQ', type: 'N', length: 8, decimal: 0 },
  { name: 'ZGB', type: 'N', length: 14, decimal: 2 },
  { name: 'LTAG', type: 'N', length: 14, decimal: 2 },
  { name: 'DY', type: 'C', length: 3 },
];

function toGbk(text) {
  return execFileSync('/usr/bin/iconv', ['-f', 'UTF-8', '-t', 'GBK'], { input: text });
}

async function seedCache(dir, { hy, zs, blocks, names, rows }) {
  await writeFile(join(dir, 'tdxhy.cfg'), toGbk(hy));
  await writeFile(join(dir, 'tdxzs.cfg'), toGbk(zs));
  await writeFile(join(dir, 'infoharbor_block.dat'), toGbk(blocks));
  await writeFile(join(dir, 'infoharbor_ex.code'), toGbk(names));
  await writeFile(join(dir, 'base.dbf'), encodeDbf(rows, baseFields));
}

function call(port, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port, path, method,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(body); } catch { data = body; }
        resolve({ status: res.statusCode, headers: res.headers, data });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('decodeGbk and formatYyyymmdd handle official encodings and dates', () => {
  assert.equal(decodeGbk(Buffer.from([0xC6, 0xBD, 0xB0, 0xB2, 0xD2, 0xF8, 0xD0, 0xD0])), '平安银行');
  assert.equal(formatYyyymmdd(20261024), '2026-10-24');
  assert.equal(formatYyyymmdd('20261031'), '2026-10-31');
  assert.equal(formatYyyymmdd(0), null);
  assert.equal(formatYyyymmdd(70), null);
  assert.equal(formatYyyymmdd('20261301'), null);
});

test('text parsers read industry, concept, region and names from fixtures', () => {
  const hy = parseTdxhy('0|000001|T1001|||X500102\r\n1|600000|T1001|||X500102\r\n0|002710||||\r\n');
  assert.deepEqual(hy.map((row) => [row.code, row.tCode, row.market]), [
    ['000001', 'T1001', 'sz'], ['600000', 'T1001', 'sh'], ['002710', '', 'sz'],
  ]);
  const { industries, regions } = parseTdxzs('银行|880471|2|1|1|T1001\r\n深圳板块|880218|3|1|0|18\r\nTOPCon电池|880638|4|2|0|TOPCon\r\n');
  assert.deepEqual(industries.get('T1001'), { name: '银行', indexCode: '880471', tCode: 'T1001', type: '2' });
  assert.deepEqual(regions.get('18'), { name: '深圳板块', indexCode: '880218', dy: '18' });
  assert.equal(industries.has('TOPCon'), false);
  const blocks = parseInfoharborBlocks('#GN_锂电池,3,880534,20050610,20261201,,\n0#000008,0#000009,0#000017\n#FG_样例,0,880000,20200101,20200101,,\n');
  const battery = blocks.find((block) => block.key === 'GN_锂电池');
  assert.equal(battery.declared, 3);
  assert.equal(battery.kind, 'concept');
  assert.deepEqual(battery.members.map((row) => row.code), ['000008', '000009', '000017']);
  const names = parseInfoharborNames('000001|平安银行|关键词\r\n600519|贵州茅台|茅台酒\r\n');
  assert.equal(names.get('000001'), '平安银行');
  assert.equal(names.get('600519'), '贵州茅台');
});

test('parseBaseDbf reads LTAG, GXRQ and DY without treating ZGB as float circulation', () => {
  const buffer = encodeDbf([
    { GPDM: '000001', GXRQ: '20261024', ZGB: '1940591.87', LTAG: '1940568.50', DY: '18' },
    { GPDM: '600519', GXRQ: '20261031', ZGB: '125008.15', LTAG: '125008.15', DY: '29' },
  ], baseFields);
  const { records } = parseBaseDbf(buffer);
  assert.equal(records.get('000001').LTAG, 1940568.50);
  assert.equal(records.get('000001').GXRQ, 20261024);
  assert.equal(records.get('000001').DY, '18');
  assert.equal(records.get('600519').LTAG, 125008.15);
  assert.equal(records.get('600519').GXRQ, 20261031);
  assert.equal(records.get('600519').DY, '29');
  assert.notEqual(records.get('000001').LTAG, records.get('000001').ZGB);
});

test('official hq cache matches the 2026-12-02 sample assertions', async (t) => {
  try {
    await loadHqCache(defaultCache);
  } catch (error) {
    t.skip(`通达信行情缓存不可用：${error.message}`);
    return;
  }
  const cache = await loadHqCache(defaultCache);
  const bank = cache.hy.filter((row) => row.tCode === 'T1001');
  const meta = cache.zs.industries.get('T1001');
  assert.equal(meta?.name, '银行');
  assert.equal(meta?.indexCode, '880471');
  assert.equal(bank.length, 42);
  const codes = new Set(bank.map((row) => row.code));
  assert.equal(codes.has('000001') && cache.names.get('000001'), '平安银行');
  assert.ok(codes.has('600000') && cache.names.get('600000') === '浦发银行');
  assert.ok(codes.has('601398') && cache.names.get('601398') === '工商银行');
  assert.ok(codes.has('601988') && cache.names.get('601988') === '中国银行');

  const battery = cache.blocks.find((block) => block.key === 'GN_锂电池');
  assert.ok(battery);
  assert.equal(battery.declared, 620);
  assert.equal(battery.members.length, 620);
  assert.deepEqual(battery.members.slice(0, 10).map((row) => row.code),
    ['000008', '000009', '000017', '000030', '000036', '000049', '000063', '000066', '000068', '000333']);

  const pingAn = cache.base.records.get('000001');
  assert.equal(cache.names.get('000001'), '平安银行');
  assert.equal(pingAn.LTAG, 1940568.50);
  assert.equal(pingAn.GXRQ, 20261024);
  assert.equal(String(Number(pingAn.DY)), '18');

  const moutai = cache.base.records.get('600519');
  assert.equal(cache.names.get('600519'), '贵州茅台');
  assert.equal(moutai.LTAG, 125008.15);
  assert.equal(moutai.GXRQ, 20261031);
  assert.equal(String(Number(moutai.DY)), '29');
});

test('readLatestQuote only needs the last two bars and returns null when missing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ta-lday-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'sz', 'lday'), { recursive: true });
  await writeFile(join(root, 'sz', 'lday', 'sz000001.day'),
    syntheticLday([[20261126, 1000], [20261127, 1100], [20261130, 1210]]));
  const quote = await readLatestQuote(root, '000001', 'sz');
  assert.equal(quote.date, '2026-11-30');
  assert.equal(quote.close, 12.1);
  assert.equal(quote.changePct, (12.1 - 11) / 11);
  assert.equal(await readLatestQuote(root, '000002', 'sz'), null);
});

test('buildHeatmap sizes cells by LTAG * 10000 * close and lists incomplete names', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ta-heat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheDir = join(root, 'hq');
  const vipdoc = join(root, 'vipdoc');
  await mkdir(cacheDir);
  await mkdir(join(vipdoc, 'sz', 'lday'), { recursive: true });
  await seedCache(cacheDir, {
    hy: '0|000001|T1001|||X500102\n0|000002|T1001|||X500102\n0|002710||||\n',
    zs: '银行|880471|2|1|1|T1001\n深圳板块|880218|3|1|0|18\n',
    blocks: '#GN_锂电池,1,880534,20050610,20261201,,\n0#000001\n',
    names: '000001|平安银行|\n000002|万  科Ａ|\n002710|缺分类|\n',
    rows: [
      { GPDM: '000001', GXRQ: '20261024', ZGB: '2000.00', LTAG: '1000.00', DY: '18' },
      { GPDM: '000002', GXRQ: '20261024', ZGB: '2000.00', LTAG: '500.00', DY: '18' },
    ],
  });
  await writeFile(join(vipdoc, 'sz', 'lday', 'sz000001.day'),
    syntheticLday([[20261126, 1000], [20261127, 1100]]));
  const result = await buildHeatmap({ hqCacheDir: cacheDir, vipdoc, view: 'industry' });
  assert.equal(result.disclaimer, '仅供研究，不保证收益');
  assert.equal(result.view, 'industry');
  assert.equal(result.quoteDate, '2026-11-27');
  assert.equal(result.sectors.length, 1);
  assert.equal(result.sectors[0].id, 'T1001');
  assert.equal(result.sectors[0].name, '银行');
  assert.equal(result.sectors[0].indexCode, '880471');
  assert.equal(result.sectors[0].stocks.length, 1);
  assert.equal(result.sectors[0].stocks[0].code, '000001');
  assert.equal(result.sectors[0].stocks[0].marketCap, 1000 * 10000 * 11);
  assert.equal(result.sectors[0].stocks[0].changePct, 0.1);
  const reasons = Object.fromEntries(result.incomplete.map((row) => [row.code, row.reason]));
  assert.equal(reasons['000002'], '无本地日线');
  assert.equal(reasons['002710'], '无行业分类');

  const concept = await buildHeatmap({ hqCacheDir: cacheDir, vipdoc, view: 'concept' });
  assert.equal(concept.sectors[0].id, 'GN_锂电池');
  assert.equal(concept.sectors[0].stocks[0].code, '000001');

  const region = await buildHeatmap({ hqCacheDir: cacheDir, vipdoc, view: 'region' });
  assert.equal(region.sectors[0].id, '18');
  assert.equal(region.sectors[0].name, '深圳板块');
});

test('GET /api/heatmap is read-only and uses the configured cache', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ta-heat-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheDir = join(root, 'hq');
  const vipdoc = join(root, 'vipdoc');
  const data = join(root, 'data');
  await mkdir(cacheDir);
  await mkdir(data);
  await mkdir(join(vipdoc, 'sz', 'lday'), { recursive: true });
  await seedCache(cacheDir, {
    hy: '0|000001|T1001|||X500102\n',
    zs: '银行|880471|2|1|1|T1001\n',
    blocks: '#GN_锂电池,1,880534,20050610,20261201,,\n0#000001\n',
    names: '000001|平安银行|\n',
    rows: [{ GPDM: '000001', GXRQ: '20261024', ZGB: '2000.00', LTAG: '1000.00', DY: '18' }],
  });
  await writeFile(join(vipdoc, 'sz', 'lday', 'sz000001.day'),
    syntheticLday([[20261126, 1000], [20261127, 1100]]));
  const config = {
    ...readConfig([], {
      TA_INVEST_ROOT: root, TA_WEBUI_DATA: data, TA_TDX_VIPDOC: vipdoc, TA_TDX_HQ_CACHE: cacheDir,
    }),
    port: 0,
  };
  const ui = createWebUI(config, { logger: { error() {} }, background: false });
  const { port } = await ui.listen();
  t.after(() => ui.close());
  const ok = await call(port, '/api/heatmap');
  assert.equal(ok.status, 200);
  assert.equal(ok.data.view, 'industry');
  assert.equal(ok.data.sectors[0].stocks[0].code, '000001');
  const bad = await call(port, '/api/heatmap?view=sw');
  assert.equal(bad.status, 400);
  const post = await call(port, '/api/heatmap', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-TA-Token': config.token },
  });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET');
  const blocked = await call(port, '/api/heatmap', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(blocked.status, 403);
});

test('squarify fills the box and deeper moves stay red or green', () => {
  const boxes = squarify([{ value: 3 }, { value: 1 }, { value: 1 }], 0, 0, 100, 50);
  const area = boxes.reduce((sum, box) => sum + box.width * box.height, 0);
  assert.ok(Math.abs(area - 5000) < 1e-6);
  assert.equal(boxes.length, 3);
  assert.match(changeColor(0.1), /^rgb\(255, 85, 92\)$/);
  assert.match(changeColor(-0.1), /^rgb\(53, 212, 154\)$/);
  assert.match(changeColor(0), /^rgb\(18, 24, 38\)$/);
});

function encodeDayRecord({ date, open, high, low, close, amount = 1200.25, volume = 123 }) {
  const scale = 100;
  const buf = Buffer.alloc(32);
  buf.writeUInt32LE(date, 0);
  buf.writeUInt32LE(Math.round(open * scale), 4);
  buf.writeUInt32LE(Math.round(high * scale), 8);
  buf.writeUInt32LE(Math.round(low * scale), 12);
  buf.writeUInt32LE(Math.round(close * scale), 16);
  buf.writeFloatLE(amount, 20);
  buf.writeUInt32LE(volume >>> 0, 24);
  buf.writeUInt32LE(0, 28);
  return buf;
}

async function writeDayFile(root, market, code, records) {
  const dir = join(root, market, 'lday');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${market}${code}.day`);
  await writeFile(file, Buffer.concat(records.map(encodeDayRecord)));
  return file;
}

test('readLatestQuote: inverted or equal dates should return null', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'hm-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await writeDayFile(tmp, 'sh', '600000', [
    { date: 20261127, open: 11, high: 12, low: 10.5, close: 11.0, amount: 1000.5, volume: 100 },
    { date: 20261126, open: 11, high: 12, low: 10.5, close: 10.9, amount: 1000.5, volume: 0 },
  ]);
  assert.equal(await readLatestQuote(tmp, '600000', 'sh'), null);

  await writeDayFile(tmp, 'sh', '600001', [
    { date: 20261126, open: 10, high: 12, low: 9.8, close: 10.5, amount: 500.0, volume: 10 },
    { date: 20261126, open: 10.5, high: 12.3, low: 10.0, close: 10.7, amount: 600.0, volume: 20 },
  ]);
  assert.equal(await readLatestQuote(tmp, '600001', 'sh'), null);
});

test('readLatestQuote: invalid amount (NaN/negative) -> null; volume 0 but otherwise valid -> returns quote', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'hm-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  await writeDayFile(tmp, 'sh', '600002', [
    { date: 20261126, open: 10, high: 12, low: 9.8, close: 10.2, amount: Number.NaN, volume: 100 },
  ]);
  assert.equal(await readLatestQuote(tmp, '600002', 'sh'), null);

  await writeDayFile(tmp, 'sh', '600003', [
    { date: 20261126, open: 10, high: 12, low: 9.8, close: 10.2, amount: -1.0, volume: 100 },
  ]);
  assert.equal(await readLatestQuote(tmp, '600003', 'sh'), null);

  await writeDayFile(tmp, 'sh', '600004', [
    { date: 20261126, open: 10.0, high: 11.5, low: 9.9, close: 11.0, amount: 888.0, volume: 0 },
    { date: 20261127, open: 11.0, high: 12.0, low: 10.5, close: 11.2, amount: 999.0, volume: 0 },
  ]);
  const qOk = await readLatestQuote(tmp, '600004', 'sh');
  assert.ok(qOk);
  assert.equal(qOk.date, '2026-11-27');
});

test('squarify: handles empty/zero/degenerate inputs and filters invalid rectangles', () => {
  assert.deepEqual(squarify([], 0, 0, 100, 100), []);
  assert.deepEqual(squarify([{ value: 0 }, { value: 0 }], 0, 0, 100, 100), []);
  assert.deepEqual(squarify([{ value: 1 }], 0, 0, 0, 100), []);
  assert.deepEqual(squarify([{ value: 1 }], 0, 0, 100, 0), []);

  const res = squarify([{ value: 1 }, { value: Number.MAX_VALUE }], 0, 0, Infinity, 1);
  for (const n of res) {
    assert.ok(Number.isFinite(n.x));
    assert.ok(Number.isFinite(n.y));
    assert.ok(Number.isFinite(n.width));
    assert.ok(Number.isFinite(n.height));
    assert.ok(n.width > 0 && n.height > 0);
  }

  const res2 = squarify([{ value: 1e-300 }, { value: 1e300 }, { value: 5 }], 0, 0, 1e150, 1e-150);
  for (const n of res2) {
    assert.ok(Number.isFinite(n.x));
    assert.ok(Number.isFinite(n.y));
    assert.ok(Number.isFinite(n.width));
    assert.ok(Number.isFinite(n.height));
    assert.ok(n.width > 0 && n.height > 0);
  }
});

test('squarify: guard after building row when sum is non-finite should stop without emitting invalid boxes', () => {
  const items = [{ value: 3 }, { value: 1 }, { value: 1 }];
  const result = squarify(items, 0, 0, Infinity, 100);
  assert.ok(Array.isArray(result));
  for (const n of result) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), 'x/y must be finite');
    assert.ok(Number.isFinite(n.width) && Number.isFinite(n.height), 'width/height must be finite');
    assert.ok(n.width > 0 && n.height > 0, 'width/height must be positive');
  }
  assert.equal(result.length, 0);
});

test('squarify: guard when computed row size is non-finite should stop and not skew cursor or emit invalid boxes', () => {
  const items = [{ value: 2 }, { value: 1 }, { value: 1 }];
  const result = squarify(items, 10, 20, Infinity, Infinity);
  assert.ok(Array.isArray(result));
  for (const n of result) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), 'x/y must be finite');
    assert.ok(Number.isFinite(n.width) && Number.isFinite(n.height), 'width/height must be finite');
    assert.ok(n.width > 0 && n.height > 0, 'width/height must be positive');
  }
  assert.equal(result.length, 0);
});

/* 第二处独立用例未做：原因。公开 squarify 的归一化使行宽/高的非有限/非正在进入第二处前会被前一处 sum 有限性或行维度正性拦住，无法构造仅打到第二处的有限输入。 */

test('squarify: per-cell guard skips zero-sized cell and does not advance cursor for subsequent siblings', () => {
  const items = [
    { id: 'zero', value: Number.MIN_VALUE },
    { id: 'big', value: 1 },
    { id: 'mid', value: 1e-10 },
  ];
  const x = 0, y = 0;
  const width = 1;
  const height = 1e-300;

  const nodes = squarify(items, x, y, width, height);

  for (const n of nodes) {
    assert.ok(Number.isFinite(n.x));
    assert.ok(Number.isFinite(n.y));
    assert.ok(Number.isFinite(n.width));
    assert.ok(Number.isFinite(n.height));
    assert.ok(n.width > 0);
    assert.ok(n.height > 0);
  }

  const zeroNode = nodes.find((n) => n.id === 'zero');
  assert.equal(zeroNode, undefined);

  const bigNode = nodes.find((n) => n.id === 'big');
  const midNode = nodes.find((n) => n.id === 'mid');
  assert.ok(bigNode);
  assert.ok(midNode);

  assert.ok(Math.abs(bigNode.x - 0) < 5e-16);
  assert.ok(Math.abs(bigNode.y - 0) < 5e-16);

  assert.ok(midNode.y + 1e-320 >= bigNode.y + bigNode.height);
});
