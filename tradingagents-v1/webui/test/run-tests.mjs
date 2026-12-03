import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { closeSync, openSync, readSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Duplex, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { readLday } from '../lib/lday.mjs';
import { loadTradingCalendar, marketMoment } from '../lib/calendar.mjs';
import { createPlanLedger } from '../lib/plan-ledger.mjs';
import { createWebUI } from '../server.mjs';
import { defaultModel, readConfig } from '../lib/config.mjs';
import { makeRedactor } from '../lib/redact.mjs';
import { mapWorkflow } from '../public/js/mapping.mjs';
import { createScreener } from '../public/js/screener.mjs';
import './indicators.test.mjs';
import './mapping.test.mjs';
import './quotes.test.mjs';
import './calendar-alerts.test.mjs';
import './trade-clock.test.mjs';
import './trade-monitor.test.mjs';
import './trade-plans.test.mjs';
import './monitor-r3.test.mjs';
import './plan-context.test.mjs';
import './plan-ledger.test.mjs';
import './plan-review.test.mjs';
import './heatmap.test.mjs';
import './spider-quotes.test.mjs';
import { syntheticLday } from './research.test.mjs';

const fake = fileURLToPath(new URL('./fake-cli.mjs', import.meta.url));
function fixtureWriter() {
  let directories = Promise.resolve();
  return (file, content) => {
    // Concurrent recursive mkdir calls for overlapping paths can fail with EPERM on Windows.
    directories = directories.then(() => mkdir(dirname(file), { recursive: true }));
    return directories.then(() => writeFile(file, content));
  };
}

async function symlinkSkipReason(directory) {
  if (process.platform !== 'win32') return false;
  const link = join(directory, '.symlink-probe-' + randomUUID());
  try {
    await symlink(join(directory, 'symlink-probe-target'), link, 'file');
    await rm(link);
    return false;
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    return '当前 Windows 账户不能创建文件符号链接';
  }
}
const sampleKline = new URL('./kline-fixture.json', import.meta.url);
const sampleEvents = fileURLToPath(new URL('./example-events.jsonl', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const fakeSecrets = [
  `sk-${'a'.repeat(40)}`, `sk-${'Z'.repeat(40)}`, 'Z'.repeat(40), 'fake-bearer-value',
  'fake-key-value', 'structured-fake-secret', 'environment-sample-value', 'environment-sample-token',
];

test('redactor masks text, structured values, environment values, token and split deltas', () => {
  const redact = makeRedactor('server-token-sample', {
    TEST_SECRET: 'custom.*secret', PASSWORD: 'short', ORDINARY: 'nonsecret-value',
  });
  assert.deepEqual(redact({
    api_key: 'structured', nested: [{ passWORD: 'password' }, { token: 123 }],
    text: `Bearer xyz | apikey=abc | "secret": "two words" | authorization=Bearer 123 | sk-${'x'.repeat(40)} | custom.*secret | short | nonsecret-value | server-token-sample`,
  }), {
    api_key: '[已打码]', nested: [{ passWORD: '[已打码]' }, { token: '[已打码]' }],
    text: 'Bearer [已打码] | apikey=[已打码] | "secret": [已打码] | authorization=[已打码] | [已打码] | [已打码] | short | nonsecret-value | [已打码]',
  });
  assert.equal(redact('x-ta-token=[已打码] Bearer [已打码]'), 'x-ta-token=[已打码] Bearer [已打码]');
  assert.deepEqual(redact.pieces(['内容 sk-', 'Z'.repeat(40), ' 和 token=', 'abc']), [
    '内容 [已打码]', '', ' 和 token=', '[已打码]',
  ]);
  const stream = redact.stream();
  assert.deepEqual(stream(['研究 sk-AAAA']), ['研究 [已打码]']);
  assert.deepEqual(stream(['B'.repeat(36), ' 后续内容']), ['[已打码]', ' 后续内容']);
  const auth = redact.stream();
  assert.deepEqual(auth(['输出 Authorization="private words']), ['输出 Authorization=[已打码]']);
  assert.deepEqual(auth([' continue"。']), ['[已打码]。']);
});

test('fake CLI refuses unconfirmed use with exit code 3', async () => {
  const env = { ...process.env };
  delete env.TA_ALLOW_MODEL;
  delete env.TA_WEBUI_TEST_COUNT;
  const child = spawn(process.execPath, [fake, '-p', '未授权', '--json', '--model', defaultModel],
    { env, stdio: 'ignore' });
  assert.deepEqual(await once(child, 'exit'), [3, null]);
});

// Opt-in transport for runners that forbid all TCP binds, including loopback.
let inMemoryServer;
async function listen(ui) {
  if (process.env.TA_WEBUI_TEST_IN_MEMORY !== '1') return ui.listen();
  const { server } = ui;
  let address;
  server.listen = (port, host) => {
    assert.equal(port, 0);
    assert.equal(host, '127.0.0.1');
    address = { address: host, port: 49152, family: 'IPv4' };
    inMemoryServer = server;
    queueMicrotask(() => server.emit('listening'));
  };
  server.address = () => address;
  Object.defineProperty(server, 'listening', { get: () => !!address });
  server.close = (callback) => {
    address = undefined;
    inMemoryServer = undefined;
    queueMicrotask(callback);
  };
  return ui.listen();
}

function memoryConnection() {
  function socket() {
    const stream = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        setImmediate(() => {
          if (!this.peer.destroyed) this.peer.push(Buffer.from(chunk));
          callback();
        });
      },
      final(callback) {
        this.peer.push(null);
        callback();
      },
      destroy(error, callback) {
        if (!this.peer.destroyed) this.peer.push(null);
        callback(error);
      },
    });
    stream.setTimeout = () => stream;
    stream.setNoDelay = () => stream;
    stream.setKeepAlive = () => stream;
    return stream;
  }
  const client = socket();
  const peer = socket();
  client.peer = peer;
  peer.peer = client;
  inMemoryServer.emit('connection', peer);
  return client;
}

// In the same restricted runner, Node's spawn socket pairs discard child output.
function fileBackedLaunch(directory) {
  let counter = 0;
  return (file, args, options) => {
    const channels = ['stdout', 'stderr'].map((kind) => ({
      kind, fd: openSync(join(directory, `transport-${++counter}`), 'wx+', 0o600),
      stream: new PassThrough(), offset: 0,
    }));
    const native = spawn(file, args, { ...options, stdio: ['ignore', ...channels.map(({ fd }) => fd)] });
    const child = new EventEmitter();
    Object.defineProperties(child, {
      pid: { get: () => native.pid },
      exitCode: { get: () => native.exitCode },
      signalCode: { get: () => native.signalCode },
    });
    child.kill = (signal) => native.kill(signal);
    for (const { kind, stream } of channels) child[kind] = stream;

    function poll() {
      for (const channel of channels) {
        const buffer = Buffer.alloc(16384);
        let bytes;
        while ((bytes = readSync(channel.fd, buffer, 0, buffer.length, channel.offset)) > 0) {
          channel.offset += bytes;
          channel.stream.write(Buffer.from(buffer.subarray(0, bytes)));
        }
      }
    }
    const timer = setInterval(poll, 10);
    native.on('error', (error) => child.emit('error', error));
    native.on('close', async (...result) => {
      clearInterval(timer);
      poll();
      await Promise.all(channels.map(({ fd, stream }) => {
        closeSync(fd);
        const ended = once(stream, 'end');
        stream.end();
        return ended;
      }));
      child.emit('close', ...result);
    });
    return child;
  };
}

function call(port, path, { method = 'GET', headers = {}, body, timeout = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      hostname: '127.0.0.1', port, method, path,
      ...(inMemoryServer ? { createConnection: memoryConnection } : {}),
      headers: { ...(payload && { 'Content-Length': Buffer.byteLength(payload) }), ...headers },
    }, (res) => {
      const chunks = [];
      res.setEncoding('utf8');
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = chunks.join('');
        const type = res.headers['content-type'] ?? '';
        const data = type.includes('application/json') ? JSON.parse(text) : text;
        resolve({ status: res.statusCode, headers: res.headers, data });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('请求超时')));
    req.end(payload);
  });
}

function frames(text) {
  return text.trim().split('\n\n').map((block) => {
    const lines = block.split('\n');
    return {
      id: Number(lines.find((line) => line.startsWith('id: '))?.slice(4)),
      event: lines.find((line) => line.startsWith('event: '))?.slice(7),
      data: JSON.parse(lines.find((line) => line.startsWith('data: ')).slice(6)),
    };
  });
}

test('local API, SSE, persistence and CLI job lifecycle', { timeout: 25000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-webui-'));
  const count = join(data, 'fake-count');
  const fixture = join(data, 'kline.json');
  const sample = JSON.parse(await readFile(sampleKline, 'utf8'));
  await writeFile(fixture, JSON.stringify({ ...sample, private: '未使用字段', source: '本地模拟行情 Bearer private-fake-value' }));
  const initialEnv = {};
  function setEnv(key, value) {
    if (!Object.hasOwn(initialEnv, key)) initialEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const env = {
    TA_WEBUI_ROOT: root, TA_WEBUI_CLI: fake, TA_WEBUI_DATA: data,
    TA_WEBUI_MODELS: 'example/test-model', TA_WEBUI_HISTORY_MAX: '3', TA_WEBUI_KLINE_FIXTURE: fixture,
  };
  const config = { ...readConfig([], env), port: 0 };
  setEnv('TA_WEBUI_TEST_COUNT', count);
  setEnv('TA_WEBUI_TEST_REPLAY', undefined);
  const parentModelAllowance = process.env.TA_ALLOW_MODEL;
  setEnv('TA_WEBUI_TEST_SECRET', 'environment-sample-value');
  setEnv('TA_WEBUI_TEST_TOKEN', 'environment-sample-token');
  const logger = { error() {} };
  const launch = process.env.TA_WEBUI_TEST_IN_MEMORY === '1' ? fileBackedLaunch(data) : undefined;
  const ui = createWebUI(config, { logger, launch });
  let started = false;
  let restored;
  t.after(async () => {
    try {
      if (restored?.server.listening) await restored.close();
      if (started) await ui.close();
    } finally {
      for (const [key, value] of Object.entries(initialEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(data, { recursive: true, force: true });
    }
  });
  const { address, port } = await listen(ui);
  started = true;
  fakeSecrets.push(config.token);
  assert.equal(address, '127.0.0.1');
  assert.equal(ui.server.address().address, '127.0.0.1');

  const get = (path, headers) => call(port, path, { headers });
  const origin = `http://127.0.0.1:${port}`;
  const headers = { Origin: origin, 'X-TA-Token': config.token, 'Content-Type': 'application/json' };
  const mutate = (path, body, override = headers, method = 'POST') =>
    call(port, path, { method, headers: override, body });
  const analyze = (body) => mutate('/api/analyze', { symbol: '600519.SS', model: defaultModel, ...body });

  const health = await get('/api/health');
  assert.equal((await get('/api/plan-ledger?date=invalid')).status, 400);
  const ledger = await get('/api/plan-ledger?date=2026-12-01&review=1');
  assert.equal(ledger.status, 200);
  assert.equal(ledger.data.available, false);
  assert.deepEqual(ledger.data.review.items, []);
  const confirmBody = { observationId: 'nonexistent', date: '2026-12-01', evidence: '已核对停牌公告' };
  assert.equal((await mutate('/api/trade-monitor/confirm-suspension', confirmBody)).status, 409);
  assert.deepEqual(health.data, { ok: true, version: '1.0.1', port, features: ['spider-dashboard', 'trade-plans', 'trade-monitor'] });
  const plans = await get('/api/trade-plans');
  assert.equal(plans.status, 200);
  assert.equal(plans.data.tradeLimits.maxDailyEntries.status, '待验证');
  assert.equal(plans.data.tradeLimits.positionWeight.value, 0.2);
  assert.equal(plans.data.industrySource.file, 'industry-map.json');
  assert.equal(plans.data.industrySource.count, 5917);
  const monitor = await get('/api/trade-monitor');
  assert.equal(monitor.status, 200);
  assert.deepEqual(monitor.data.portfolio, { openCount: 0, openWeight: 0, realizedWeightedReturn: 0 });
  for (const [header, expected] of Object.entries({
    'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  })) assert.equal(health.headers[header], expected);
  assert.ok(health.headers['content-security-policy']);
  assert.equal(health.headers['access-control-allow-origin'], undefined);
  assert.equal((await get('/api/health', { Host: 'evil.example' })).status, 403);
  assert.equal((await get('/api/health', { Host: `localhost:${port}` })).status, 200);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.data, /量化工作流/);
  assert.match(page.data, /src="\/app.js"/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'; style-src 'self'/);
  assert.doesNotMatch(page.headers['content-security-policy'], /unsafe-inline|unsafe-eval/);
  assert.match((await get('/debug.html')).data, /\/js\/debug.js/);
  for (const [path, mime] of [
    ['/app.css', 'text/css'], ['/app.js', 'text/javascript'], ['/js/chart.mjs', 'text/javascript'],
    ['/js/workflow.mjs', 'text/javascript'], ['/js/mapping.mjs', 'text/javascript'], ['/js/debug.js', 'text/javascript'],
  ]) {
    const asset = await get(path);
    assert.equal(asset.status, 200, path);
    assert.equal(asset.headers['content-type'], `${mime}; charset=utf-8`);
  }
  for (const path of ['/server.mjs', '/test/kline-fixture.json', '/public/index.html', '/../app.js',
    '/other/%2e%2e/app.css', '/js/../debug.html', '/js/%2E.%2Fapp.js', '/js/%5C..%5Cserver.mjs']) {
    assert.equal((await get(path)).status, 404, path);
  }
  const klineUrl = '/api/kline?symbol=600519.SS';
  const full = await get(klineUrl);
  assert.equal(full.status, 200);
  assert.equal(full.data.symbol, 'XSHG:600519');
  assert.equal(full.data.key, sample.key);
  assert.equal(full.data.name, sample.name);
  assert.equal(full.data.source, '本地模拟行情 Bearer [已打码]');
  assert.equal(full.data.private, undefined);
  assert.equal(full.data.asOf, sample.asOf);
  assert.deepEqual(full.data.bars, sample.bars);
  const [previous, latest] = sample.bars.slice(-2);
  const change = latest.close - previous.close;
  assert.deepEqual(full.data.last, {
    close: latest.close, date: latest.date, change, changePct: change / previous.close * 100,
  });
  const one = await get(`${klineUrl}&days=1`);
  assert.deepEqual(one.data.bars, [latest]);
  assert.deepEqual(one.data.last, full.data.last);
  assert.equal((await get(klineUrl, { Host: 'evil.example' })).status, 403);
  assert.equal((await get(klineUrl, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await get(klineUrl, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await get(`${klineUrl}&days=251`)).status, 400);
  assert.equal((await get('/api/kline?symbol=bad%20code')).status, 400);
  assert.equal((await get('/api/kline?symbol=AAPL')).status, 502);
  await writeFile(fixture, JSON.stringify({ ...sample, bars: [] }));
  assert.deepEqual((await get('/api/kline?symbol=XSHG%3A600519&days=60')).data, full.data);
  assert.match((await get(`${klineUrl}&days=2`)).data.error, /获取日线行情失败/);
  assert.equal((await get('/api/session', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await get('/api/session', { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  const { data: session } = await get('/api/session', { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(session.token, config.token);
  assert.equal(session.defaultModel, defaultModel);
  assert.ok(session.models.includes('example/test-model'));
  assert.match(session.costNotice, /DeepSeek/);
  for (const [override, status] of [
    [{ ...headers, Origin: undefined }, 403],
    [{ ...headers, Origin: 'http://evil.example' }, 403],
    [{ ...headers, 'X-TA-Token': 'incorrect' }, 403],
    [{ ...headers, 'Content-Type': 'text/plain' }, 415],
  ]) {
    const filtered = Object.fromEntries(Object.entries(override).filter(([, value]) => value !== undefined));
    assert.equal((await mutate('/api/analyze', {}, filtered)).status, status);
  }
  assert.equal((await mutate('/api/analyze', undefined, headers, 'OPTIONS')).status, 403);
  assert.equal((await analyze({})).status, 428);
  assert.equal((await analyze({ confirmCost: 'true' })).status, 428);
  assert.equal((await analyze({ model: 'unknown/model', confirmCost: true })).status, 400);
  assert.equal((await analyze({ symbol: 'X'.repeat(33), confirmCost: true })).status, 400);
  assert.equal((await analyze({ question: '问'.repeat(2001), confirmCost: true })).status, 400);
  const cost = await mutate('/api/cost-check', { model: defaultModel, symbol: '0700.HK' });
  assert.equal(cost.status, 200);
  assert.equal(cost.data.needsConfirm, true);
  await assert.rejects(readFile(count), { code: 'ENOENT' });

  const first = await analyze({ confirmCost: true, reasoning: 'low' });
  assert.equal(first.status, 202);
  const { jobId, streamUrl } = first.data;
  assert.equal((await get(streamUrl, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const live = await get(streamUrl);
  const events = frames(live.data);
  const ta = events.filter(({ event }) => event === 'ta');
  assert.ok(ta.length > 0);
  assert.equal(ta.find(({ data }) => data.type === 'model.text.delta').data.data.text, '研究完成。');
  assert.equal(ta.find(({ data }) => data.type === 'model.reasoning.delta').data.data.text, '[已打码]');
  assert.ok(ta.some(({ data }) => data.kind === 'stdout' && data.data.text === '普通输出'));
  assert.ok(ta.some(({ data }) => data.kind === 'stderr'));
  assert.ok(events.some(({ event }) => event === 'status'));
  const { data: graph } = events.findLast(({ event }) => event === 'graph');
  assert.deepEqual(graph.edges, [
    { source: 't1.main', target: 't1.equity.1' },
    { source: 't1.main', target: 't1.markets.2' },
  ]);
  assert.equal(graph.nodes.find(({ id }) => id === 't1.equity.1').toolCalls, 1);
  assert.equal(graph.nodes.find(({ id }) => id === 't1.markets.2').status, 'capped');
  assert.deepEqual(events.at(-1), {
    id: NaN, event: 'done', data: { jobId, status: 'completed', exitCode: 0, result: '最终结论：持有。' },
  });
  const jobFile = join(data, 'jobs', `${jobId}.json`);
  const [stored, index] = await Promise.all([readFile(jobFile, 'utf8'), readFile(join(data, 'index.json'), 'utf8')]);
  for (const secret of fakeSecrets) {
    for (const text of [live.data, stored, index]) assert.ok(!text.includes(secret), '秘密进入了输出');
  }
  assert.equal(JSON.parse(index)[0].resultPreview, '最终结论：持有。');
  const detail = (await get(`/api/jobs/${jobId}`)).data;
  assert.equal(detail.events.filter(({ type }) => type === 'model.text.delta').length, 2);
  assert.deepEqual(detail.events.map(({ seq }) => seq), detail.events.map((_, index) => index + 1));
  assert.match(detail.events.find(({ type }) => type === 'turn.started').data.question, /请分析 XSHG:600519/);
  assert.equal((await get(`/api/jobs/${jobId}?after=2&limit=1`)).data.events[0].seq, 3);
  const resume = ta[5].id;
  const replay = frames((await get(streamUrl, { 'Last-Event-ID': String(resume) })).data);
  assert.ok(replay.filter(({ event }) => event === 'ta').every(({ id }) => id > resume));
  assert.equal(replay.at(-1).event, 'done');

  const second = await analyze({ confirmCost: true, question: process.platform === 'win32' ? 'FAKE_WAIT' : 'FAKE_TREE' });
  assert.equal(second.status, 202);
  const { jobId: liveId } = second.data;
  if (process.platform !== 'win32') {
    let ready = false;
    for (let attempt = 0; attempt < 100 && !ready; attempt++) {
      const current = (await get(`/api/jobs/${liveId}`)).data;
      ready = current.events.some(({ data }) => data.text === '子进程就绪');
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(ready);
  }
  assert.equal((await analyze({ confirmCost: true })).status, 409);
  assert.equal((await mutate(`/api/jobs/${liveId}`, {}, headers, 'DELETE')).status, 409);
  const cancelled = get(second.data.streamUrl);
  assert.equal((await mutate(`/api/jobs/${liveId}/cancel`, {})).status, 202);
  assert.equal(frames((await cancelled).data).at(-1).data.status, 'cancelled');

  const denied = await analyze({ confirmCost: true, question: 'FAKE_COST_GUARD' });
  const rejection = frames((await get(denied.data.streamUrl)).data);
  assert.equal(rejection.at(-1).data.exitCode, 3);
  assert.ok(rejection.some(({ data }) => data?.data?.text?.includes('被费用保护拒绝')));
  assert.equal(process.env.TA_ALLOW_MODEL, parentModelAllowance);
  assert.equal((await readFile(count, 'utf8')).trim().split('\n').length, 3);

  assert.equal((await mutate(`/api/jobs/${liveId}`, {}, headers, 'DELETE')).status, 200);
  await assert.rejects(readFile(join(data, 'jobs', `${liveId}.json`)), { code: 'ENOENT' });
  assert.equal((await get('/api/jobs')).data.length, 2);
  setEnv('TA_WEBUI_TEST_REPLAY', sampleEvents);
  const demo = await analyze({ confirmCost: true });
  assert.equal(demo.status, 202);
  const demoFrames = frames((await get(demo.data.streamUrl)).data);
  const demoHistory = (await get(`/api/jobs/${demo.data.jobId}`)).data;
  const projected = mapWorkflow(demoHistory);
  assert.equal(projected.nodes.market.status, 'completed');
  assert.equal(projected.nodes.financial.status, 'completed');
  assert.equal(projected.nodes.factors.toolCount, 2);
  assert.equal(projected.nodes.sentiment.calls[0].name, 'sentiment');
  assert.equal(projected.nodes.debate.status, 'completed');
  assert.deepEqual(projected.nodes.debate.runs.map(({ round, side }) => [round, side]), [[1, '看多'], [1, '看空']]);
  assert.ok(projected.nodes.debate.runs.every(({ report }) => report));
  for (const id of ['diagnosis', 'riskguard']) {
    assert.equal(projected.nodes[id].toolCount, 1);
    const [tdx] = projected.nodes[id].calls;
    assert.equal(tdx.name, 'tdx_diagnostics');
    assert.equal(tdx.source, 'tdx-official-package');
    assert.match(tdx.summary, /报告期.*行情日期/);
  }
  const workflow = new Set(['sentiment', 'diagnosis', 'bull', 'bear', 'riskguard', 'risk']);
  assert.deepEqual(demoHistory.events.filter(({ type, data }) =>
    type === 'agent.started' && workflow.has(data.agent)).map(({ data }) => data.agent), [...workflow]);
  for (const id of ['equity', 'quant', 'macro', 'sentiment', 'diagnosis', 'riskguard', 'risk', 'trader']) {
    assert.equal(projected.nodes[id].status, 'completed');
    assert.ok(projected.nodes[id].runs[0].report);
  }
  assert.match(projected.result, /离线示例结论/);
  assert.ok(projected.usage.cacheReadTokens > 0);
  assert.deepEqual(mapWorkflow({
    events: demoFrames.filter(({ event }) => event === 'ta').map(({ data }) => data),
    graph: demoFrames.findLast(({ event }) => event === 'graph').data,
    meta: demoFrames.findLast(({ event }) => event === 'status').data,
    result: demoFrames.at(-1).data.result,
  }), projected);
  if (initialEnv.TA_WEBUI_TEST_REPLAY === undefined) delete process.env.TA_WEBUI_TEST_REPLAY;
  else process.env.TA_WEBUI_TEST_REPLAY = initialEnv.TA_WEBUI_TEST_REPLAY;
  assert.equal((await mutate(`/api/jobs/${demo.data.jobId}`, {}, headers, 'DELETE')).status, 200);
  await ui.close();
  started = false;
  detail.meta.status = 'running';
  detail.meta.startedAt = new Date(Date.now() + 1000).toISOString();
  detail.graph.nodes[0].status = 'running';
  await writeFile(jobFile, JSON.stringify(detail));
  restored = createWebUI({ ...config, historyMax: 1, timeout: 500 }, { logger, launch });
  const restoredAddress = await listen(restored);
  const restoredJob = await call(restoredAddress.port, `/api/jobs/${jobId}`);
  assert.equal(restoredJob.status, 200);
  assert.equal(restoredJob.data.meta.status, 'interrupted');
  assert.equal(restoredJob.data.graph.nodes[0].status, 'failed');
  assert.equal((await call(restoredAddress.port, '/api/jobs')).data.length, 1);
  const restoredHeaders = { ...headers, Origin: `http://127.0.0.1:${restoredAddress.port}` };
  const timeout = await call(restoredAddress.port, '/api/analyze', {
    method: 'POST', headers: restoredHeaders,
    body: { symbol: 'aapl', model: defaultModel, confirmCost: true, question: 'FAKE_WAIT' },
  });
  const timed = frames((await call(restoredAddress.port, timeout.data.streamUrl)).data);
  assert.equal(timed.at(-1).data.status, 'timed_out');
});

test('watchlist and batch API use local fixtures and one CLI at a time', { timeout: 30000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-watchlist-'));
  const watchlistFile = join(data, 'watchlist.json');
  const config = {
    ...readConfig([], {
      TA_WEBUI_ROOT: root, TA_WEBUI_CLI: fake, TA_WEBUI_DATA: data, TA_WEBUI_MODELS: 'example/test-model',
      TA_WEBUI_KLINE_FIXTURE: fileURLToPath(sampleKline),
    }),
    port: 0,
  };
  const messages = [];
  const logger = { error(message) { messages.push(message); } };
  const childRuns = [];
  let nextJobId;
  let failLaunch = false;
  let waitForCancellation = false;
  const parentModelAllowance = process.env.TA_ALLOW_MODEL;
  const spawnChild = process.env.TA_WEBUI_TEST_IN_MEMORY === '1' ? fileBackedLaunch(data) : spawn;
  function launch(file, args, options) {
    assert.equal(options.env.TA_ALLOW_MODEL, '1');
    assert.equal(process.env.TA_ALLOW_MODEL, parentModelAllowance);
    if (failLaunch) throw new Error('故意模拟启动失败');
    const env = { ...options.env };
    if (waitForCancellation) args[args.indexOf('-p') + 1] = 'FAKE_WAIT';
    else env.TA_WEBUI_TEST_REPLAY = sampleEvents;
    const child = spawnChild(file, args, { ...options, env });
    const run = { start: performance.now(), args };
    childRuns.push(run);
    child.once('close', () => { run.end = performance.now(); });
    return child;
  }

  let ui;
  let port;
  const get = (path, headers) => call(port, path, { headers });
  const mutate = (path, body, method = 'POST') => call(port, path, {
    method, body, headers: {
      Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-TA-Token': config.token,
    },
  });
  async function start(config) {
    ui = createWebUI(config, { logger, launch, newJobId: () => nextJobId ?? randomUUID() });
    ({ port } = await listen(ui));
  }
  t.after(async () => {
    if (ui?.server.listening) await ui.close();
    await rm(data, { recursive: true, force: true });
  });
  await start(config);

  const watchlist = '/api/watchlist';
  const quotes = `${watchlist}/quotes`;
  const firstKey = 'XSHG:600519';
  const secondKey = 'XHKG:700';
  const symbol = '600519.SS';
  const second = '0700.HK';
  assert.match((await get('/')).data, /加入自选/);
  for (const path of [watchlist, quotes, '/api/batches']) {
    assert.equal((await get(path, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  }
  assert.equal((await call(port, watchlist, { method: 'POST', body: { symbol } })).status, 403);
  assert.deepEqual((await get(watchlist)).data, { items: [] });
  for (const name of [' ', '含\0空字符', '股'.repeat(101)]) {
    assert.equal((await mutate(watchlist, { symbol, name })).status, 400);
  }
  const add = await mutate(watchlist, { symbol, name: '贵州茅台' });
  assert.equal(add.status, 201);
  assert.deepEqual(add.data.items[0], { key: firstKey, name: '贵州茅台', addedAt: add.data.items[0].addedAt });
  assert.ok(Number.isFinite(Date.parse(add.data.items[0].addedAt)));
  const duplicate = await mutate(watchlist, { symbol: firstKey });
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.data.error, /已在自选股/);
  assert.equal((await mutate(watchlist, { symbol: second, name: '腾讯 token=sensitive-value' })).status, 201);
  const order = `${watchlist}/order`;
  for (const keys of [[firstKey], [firstKey, symbol], [firstKey, 'AAPL'], null]) {
    assert.equal((await mutate(order, { keys }, 'PUT')).status, 400);
  }
  const reordered = await mutate(order, { keys: [secondKey, firstKey] }, 'PUT');
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.data.items.map(({ key }) => key), [secondKey, firstKey]);
  assert.equal(reordered.data.items[0].name, '腾讯 token=[已打码]');
  const stored = JSON.parse(await readFile(watchlistFile, 'utf8'));
  assert.deepEqual(stored, { version: 1, items: reordered.data.items });
  await ui.close();
  await start(config);
  assert.deepEqual((await get(watchlist)).data.items, stored.items);

  const market = await get(quotes);
  assert.equal(market.status, 200);
  const [missing, available] = market.data.items;
  assert.deepEqual(missing, {
    key: secondKey, name: stored.items[0].name, close: null, change: null, changePct: null, date: null, source: null,
    error: '获取日线行情失败：本地行情样例没有该标的。',
  });
  const sample = JSON.parse(await readFile(sampleKline, 'utf8'));
  const [previous, latest] = sample.bars.slice(-2);
  const change = latest.close - previous.close;
  assert.deepEqual(available, {
    key: firstKey, name: '贵州茅台', close: latest.close, change, changePct: change / previous.close * 100,
    date: latest.date, source: sample.source, error: null,
  });

  const model = defaultModel;
  const symbols = [symbol, firstKey, second];
  const check = (model) => mutate('/api/cost-check', { symbols, model });
  const cost = await check(model);
  assert.equal(cost.status, 200);
  assert.deepEqual(cost.data, {
    needsConfirm: true, notice: cost.data.notice, model, count: 2,
    estimate: {
      perRunUsd: 0.114, totalUsd: 0.228, inputTokensPerRun: 300000, outputTokensPerRun: 20000,
      basis: '按官方高峰价粗估，实际以 DeepSeek 账单为准；缓存命中和非高峰会更低',
    },
    confirmPhrase: '我确认本次批量分析会产生模型费用',
  });
  const pro = await check('deepseek/deepseek-v4-pro');
  assert.equal(pro.data.estimate.perRunUsd, 0.4752);
  assert.equal(pro.data.estimate.totalUsd, 0.9504);
  const unknown = await check('example/test-model');
  assert.equal(unknown.data.estimate, null);
  assert.match(unknown.data.notice, /无法估算/);

  const batchRequest = (extra = {}) => mutate('/api/batch', { symbols, model, ...extra });
  assert.equal((await batchRequest()).status, 428);
  assert.equal((await batchRequest({ confirmCost: 'true' })).status, 428);
  assert.equal((await batchRequest({ confirmCost: true, confirmCount: 3 })).status, 400);
  for (const confirmCount of ['2', 2.5, true, null]) {
    const invalid = await batchRequest({ confirmCost: true, confirmCount });
    assert.equal(invalid.status, 400);
    assert.match(invalid.data.error, /须为整数/);
  }
  assert.equal((await batchRequest({ confirmCost: true, confirmCount: 2, reasoning: 'bad' })).status, 400);
  assert.equal((await batchRequest({
    confirmCost: true, confirmCount: 21, symbols: Array.from({ length: 21 }, (_, i) => `TEST${i}`),
  })).status, 400);
  assert.equal(childRuns.length, 0);
  const result = await batchRequest({ confirmCost: true, confirmCount: 2, reasoning: 'low' });
  assert.equal(result.status, 202);
  const { batchId } = result.data;
  const path = `/api/batches/${batchId}`;
  assert.equal((await get(path, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  for (const readPath of ['/api/batches', path]) {
    assert.equal((await get(readPath, { Host: 'outside.invalid' })).status, 403);
    assert.equal((await get(readPath, { 'Sec-Fetch-Site': 'none', Origin: 'https://outside.invalid',
      'X-TA-Token': 'wrong', 'Content-Type': 'text/plain' })).status, 200);
  }
  const running = (await get(path)).data;
  assert.equal(running.status, 'running');
  assert.deepEqual(running.items.map(({ symbol, status }) => [symbol, status]), [
    [firstKey, 'running'], [secondKey, 'queued'],
  ]);
  assert.equal(running.items[1].jobId, null);
  assert.equal(childRuns.length, 1);
  const blocked = await mutate('/api/analyze', { symbol, model, confirmCost: true });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /正在批量分析/);

  assert.equal((await batchRequest({ confirmCost: true, confirmCount: 2 })).status, 409);
  assert.equal(childRuns.length, 1);
  const firstJobStream = await get(`/api/jobs/${running.items[0].jobId}/stream`);
  assert.equal(frames(firstJobStream.data).at(-1).data.status, 'completed');

  async function settled(path) {
    for (let attempt = 0; attempt < 250; attempt++) {
      const response = await get(path);
      assert.equal(response.status, 200);
      if (['completed', 'failed', 'cancelled', 'interrupted'].includes(response.data.status)) return response.data;
      await delay(25);
    }
    assert.fail('批次未结束');
  }
  const completed = await settled(path);
  assert.equal(completed.status, 'completed');
  assert.equal(childRuns.length, 2);
  assert.ok(childRuns[0].end <= childRuns[1].start, 'CLI 子进程运行时间重叠');
  assert.ok(childRuns.every(({ args }) => args[args.indexOf('--reasoning') + 1] === 'low'));
  const history = (await get('/api/jobs')).data;
  assert.deepEqual(history.map(({ id, status }) => [id, status]), completed.items.toReversed().map(({ jobId }) => [jobId, 'completed']));
  assert.equal(history[1].name, '贵州茅台');
  assert.ok(Date.parse(history[1].endedAt) <= Date.parse(history[0].startedAt));
  const completedFile = join(data, 'batches', `${batchId}.json`);
  assert.deepEqual(JSON.parse(await readFile(completedFile, 'utf8')), completed);

  waitForCancellation = true;
  const toCancel = await batchRequest({ confirmCost: true, confirmCount: 2 });
  const cancelPath = `/api/batches/${toCancel.data.batchId}`;
  const liveJob = (await get(cancelPath)).data.items[0].jobId;
  const cancelFile = join(data, 'batches', `${toCancel.data.batchId}.json`);
  const tampered = JSON.parse(await readFile(cancelFile, 'utf8'));
  tampered.items[0].jobId = completed.items[0].jobId;
  await writeFile(cancelFile, JSON.stringify(tampered));
  const cancelled = await mutate(`${cancelPath}/cancel`, {});
  assert.equal(cancelled.status, 202);
  assert.equal(cancelled.data.items[1].status, 'cancelled');
  const cancelResult = await settled(cancelPath);
  assert.deepEqual(cancelResult.items.map(({ status, jobId }) => [status, Boolean(jobId)]), [
    ['cancelled', true], ['cancelled', false],
  ]);
  assert.equal(cancelResult.status, 'cancelled');
  assert.ok(childRuns[2].end !== undefined, '批次取消完成时 CLI 必须已退出');
  assert.equal(cancelResult.items[0].jobId, liveJob);
  assert.equal((await get(`/api/jobs/${liveJob}`)).data.meta.status, 'cancelled');
  assert.deepEqual(JSON.parse(await readFile(cancelFile, 'utf8')), cancelResult);
  assert.equal(childRuns.length, 3);
  assert.equal(process.env.TA_ALLOW_MODEL, parentModelAllowance);
  assert.equal((await mutate(`${cancelPath}/cancel`, {})).status, 409);
  assert.deepEqual((await get('/api/batches')).data.map(({ id }) => id), [
    toCancel.data.batchId, batchId,
  ]);

  const removed = await mutate(`${watchlist}/${encodeURIComponent(secondKey)}`, {}, 'DELETE');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.data.items.map(({ key }) => key), [firstKey]);
  assert.equal((await mutate(`${watchlist}/${encodeURIComponent(secondKey)}`, {}, 'DELETE')).status, 404);
  assert.deepEqual(JSON.parse(await readFile(watchlistFile, 'utf8')).items, removed.data.items);
  await ui.close();

  const corrupt = JSON.stringify({ version: 1, items: [{ ...stored.items[1], name: '股'.repeat(101) }] });
  await writeFile(watchlistFile, corrupt);
  const unfinished = { ...completed, status: 'running', items: [
    { ...completed.items[0], status: 'running', error: 'token=local-item-secret' },
    { ...completed.items[1], status: 'queued', jobId: null },
  ] };
  unfinished.error = 'Bearer local-batch-secret';
  await writeFile(completedFile, JSON.stringify(unfinished));
  await writeFile(join(data, 'pricing.json'), JSON.stringify({
    'example/test-model': { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
  }));
  const { inputTokensPerRun, outputTokensPerRun } = readConfig([], {
    TA_WEBUI_EST_INPUT_TOKENS: '100000', TA_WEBUI_EST_OUTPUT_TOKENS: '10000',
  });
  await start({ ...config, inputTokensPerRun, outputTokensPerRun });
  assert.deepEqual((await get(watchlist)).data, { items: [] });
  const backup = (await readdir(data)).find((name) => name.startsWith('watchlist.json.bad-'));
  assert.ok(backup);
  assert.equal(await readFile(join(data, backup), 'utf8'), corrupt);
  assert.ok(messages.some((message) => message.includes('自选股文件损坏')));
  const interrupted = (await get(path)).data;
  assert.equal(interrupted.status, 'interrupted');
  assert.deepEqual(interrupted.items.map(({ status }) => status), ['interrupted', 'interrupted']);
  assert.equal(interrupted.error, 'Bearer [已打码]');
  assert.equal(interrupted.items[0].error, 'token=[已打码]');
  assert.deepEqual((await get('/api/batches')).data.find(({ id }) => id === batchId), interrupted);
  assert.deepEqual(JSON.parse(await readFile(completedFile, 'utf8')), interrupted);
  assert.equal(childRuns.length, 3);
  const overridden = await check('example/test-model');
  assert.deepEqual(overridden.data.estimate, {
    perRunUsd: 0.24, totalUsd: 0.48, inputTokensPerRun: 100000, outputTokensPerRun: 10000,
    basis: cost.data.estimate.basis,
  });

  for (const collision of [true, false]) {
    nextJobId = collision ? completed.items[0].jobId : undefined;
    failLaunch = !collision;
    const failed = await batchRequest({ symbols: [symbol], confirmCost: true, confirmCount: 1 });
    assert.equal(failed.status, 202);
    const record = await settled(`/api/batches/${failed.data.batchId}`);
    assert.equal(record.status, 'failed');
    assert.deepEqual(record.items.map(({ status, jobId }) => [status, jobId]), [['failed', null]]);
    assert.equal(childRuns.length, 3);
  }
  assert.equal((await get(`/api/jobs/${completed.items[0].jobId}`)).data.meta.status, 'completed');
  failLaunch = false;
  const single = await mutate('/api/analyze', { symbol, model, confirmCost: true });
  assert.equal(single.status, 202);
  assert.equal((await batchRequest({ confirmCost: true, confirmCount: 2 })).status, 409);
  await mutate(`/api/jobs/${single.data.jobId}/cancel`, {});
});

test('watchlist imports from the TDX bridge with POST checks, validation and a deadline', { timeout: 30000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-tdx-import-'));
  const bridge = join(data, 'fake-tq-bridge.py');
  const fixture = join(data, 'reply.json');
  const watchlistFile = join(data, 'watchlist.json');
  await writeFile(bridge, `
import json
import sys
import time
from pathlib import Path

assert sys.argv[1:] == ["tq-user-sector"]
with Path(__file__).with_name("reply.json").open(encoding="utf-8") as source:
    reply = json.load(source)
if reply.get("wait"):
    time.sleep(45)
print(json.dumps(reply))
sys.exit(1 if "error" in reply else 0)
`);
  const config = {
    ...readConfig([], {
      TA_WEBUI_ROOT: root, TA_WEBUI_DATA: data, TA_TDX_BRIDGE: bridge,
      TA_TDX_PYTHON: process.env.TA_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
      TA_AKSHARE_PYTHON: 'must-not-run',
    }),
    port: 0,
  };
  const launchFile = fileBackedLaunch(data);
  const executeTdx = process.env.TA_WEBUI_TEST_IN_MEMORY === '1' ? (file, args, options) => {
    assert.equal(options.timeout, 20_000);
    return new Promise((resolve, reject) => {
      const child = launchFile(file, args, options);
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.resume();
      const timer = setTimeout(() => child.kill(options.killSignal), options.timeout);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve({ stdout });
        else reject(Object.assign(new Error('bridge failed'), { stdout, code, killed: Boolean(signal) }));
      });
    });
  } : undefined;
  const ui = createWebUI(config, { launch: () => assert.fail('import must never start the analysis CLI'), executeTdx });
  t.after(async () => {
    if (ui.server.listening) await ui.close();
    await rm(data, { recursive: true, force: true });
  });
  const { port } = await listen(ui);
  const path = '/api/watchlist/import-tdx';
  const headers = {
    Origin: `http://127.0.0.1:${port}`, 'X-TA-Token': config.token, 'Content-Type': 'application/json',
  };
  const mutate = (override = {}, route = path, body = {}) =>
    call(port, route, { method: 'POST', headers: { ...headers, ...override }, body, timeout: 25000 });
  assert.equal((await mutate({ Host: 'example.com' })).status, 403);
  assert.equal((await mutate({ Origin: 'http://example.com' })).status, 403);
  assert.equal((await mutate({ 'X-TA-Token': 'bad' })).status, 403);
  assert.equal((await mutate({ 'Content-Type': 'text/plain' })).status, 415);

  const first = { key: 'XSHG:600519', name: '贵州茅台' };
  const second = { key: 'XSHE:000001', name: '平安银行' };
  assert.equal((await mutate({}, '/api/watchlist', { symbol: first.key, name: '原始名称' })).status, 201);
  const setReply = (reply) => writeFile(fixture, JSON.stringify(reply));
  await setReply({ items: [first, second, second] });
  const imported = await mutate();
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.data.items.map(({ key, name }) => ({ key, name })), [
    { ...first, name: '原始名称' }, second,
  ]);
  assert.deepEqual([imported.data.added, imported.data.skipped], [1, 2]);
  assert.deepEqual((await mutate()).data, { items: imported.data.items, added: 0, skipped: 3 });
  const before = await readFile(watchlistFile, 'utf8');
  await setReply({ items: [{ key: 'XSHE:000002', name: '有效' }, { ...first, name: '字'.repeat(101) }] });
  assert.equal((await mutate()).status, 400);
  await setReply({ items: [{ ...first, key: 'code with spaces' }] });
  assert.equal((await mutate()).status, 400);
  await setReply({ items: Array(501).fill(first) });
  assert.equal((await mutate()).status, 400);
  await setReply({ error: '请先打开并登录通达信客户端 token=private-fixture' });
  const unavailable = await mutate();
  assert.equal(unavailable.status, 502);
  assert.match(unavailable.data.error, /请先打开并登录通达信客户端 token=\[已打码\]/);
  await setReply({ wait: true });
  const timeout = await mutate();
  assert.equal(timeout.status, 504);
  assert.match(timeout.data.error, /读取通达信自选股超时/);
  assert.equal(await readFile(watchlistFile, 'utf8'), before);
});

test('watchlist quotes reuse successful individual results through edits until five minutes', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-quotes-cache-'));
  const fixture = join(data, 'token=local-quote-file-secret');
  const sample = JSON.parse(await readFile(sampleKline, 'utf8'));
  const config = {
    ...readConfig([], { TA_WEBUI_ROOT: root, TA_WEBUI_DATA: data, TA_WEBUI_KLINE_FIXTURE: fixture }),
    port: 0,
  };
  const ui = createWebUI(config, { launch: () => assert.fail('quotes must never start CLI') });
  t.after(async () => {
    if (ui.server.listening) await ui.close();
    await rm(data, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-30T12:00:00Z') });
  const { port } = await listen(ui);
  const path = '/api/watchlist';
  const mutate = (suffix, body, method = 'POST') => call(port, path + suffix, { method, body, headers: {
    Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-TA-Token': config.token,
  } });
  async function quotes() {
    const { status, data } = await call(port, path + '/quotes');
    assert.equal(status, 200);
    return data.items;
  }
  await writeFile(fixture, JSON.stringify(sample));
  assert.equal((await mutate('', { symbol: '600519.SS' })).status, 201);
  const [first, parallel] = await Promise.all([quotes(), quotes()]);
  assert.deepEqual(first, parallel);
  assert.equal(first[0].close, sample.bars.at(-1).close);
  await rm(fixture);
  t.mock.timers.tick(299999);
  assert.deepEqual(await quotes(), first);
  assert.equal((await mutate('', { symbol: '0700.HK' })).status, 201);
  const [cached, missing] = await quotes();
  assert.deepEqual(cached, first[0]);
  assert.match(missing.error, /token=\[已打码\]/);
  assert.doesNotMatch(missing.error, /local-quote-file-secret/);
  const second = { ...sample, symbol: '0700.HK', key: 'XHKG:700' };
  await writeFile(fixture, JSON.stringify(second));
  assert.equal((await quotes())[1].close, sample.bars.at(-1).close, '失败行情下次刷新应立即重试');
  assert.equal((await mutate('/XHKG:700', {}, 'DELETE')).status, 200);
  assert.deepEqual(await quotes(), first);
  sample.bars.at(-1).close += 10;
  await writeFile(fixture, JSON.stringify(sample));
  t.mock.timers.tick(1);
  assert.equal((await quotes())[0].close, sample.bars.at(-1).close);
});

test('corrupt watchlist remains intact when the backup rename fails', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-watchlist-backup-'));
  const file = join(data, 'watchlist.json');
  const messages = [];
  const config = { ...readConfig([], { TA_WEBUI_ROOT: root, TA_WEBUI_DATA: data }), port: 0 };
  const ui = createWebUI(config, { logger: { error: (message) => messages.push(message) } });
  t.after(async () => {
    if (ui.server.listening) await ui.close();
    await rm(data, { recursive: true, force: true });
  });
  const stamp = '2026-11-30T12:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(stamp) });
  const contents = JSON.stringify({ version: 1, items: [
    { key: 'XSHG:600519', name: '贵州茅台', addedAt: '2026-02-30T12:00:00Z' },
  ] });
  await writeFile(file, contents);
  await mkdir(`${file}.bad-${stamp.replace(/:/g, '-')}`);
  const { port } = await listen(ui);
  const path = '/api/watchlist';
  assert.deepEqual((await call(port, path)).data, { items: [] });
  assert.ok(messages.some((message) => message.includes('备份失败')));
  const add = await call(port, path, { method: 'POST', body: { symbol: '600519.SS' }, headers: {
    Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-TA-Token': config.token,
  } });
  assert.equal(add.status, 503);
  assert.equal(await readFile(file, 'utf8'), contents);
});

test('当天盘后榜单、计划及研究台账受日线门槛约束，日历故障有明示', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ta-daily-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dailyReadinessFile = join(root, 'daily-readiness.json');
  const calendarFile = join(root, 'trading-calendar.json');
  const indexFiles = ['sh/lday/sh000001.day', 'sz/lday/sz399001.day'];
  await writeFile(dailyReadinessFile, JSON.stringify({ shMin: 1, szMin: 1, bjMin: 1, indexFiles }));
  const calendar = loadTradingCalendar(calendarFile);
  assert.equal(calendar.isTradingDay('2026-12-01'), false);
  await writeFile(calendarFile, '{损坏');
  const config = { ...readConfig([], {
    TA_INVEST_ROOT: root, TA_WEBUI_DATA: join(root, 'webui'), TA_TDX_VIPDOC: join(root, 'vipdoc'),
    TA_WEBUI_SCREENER_DIR: join(root, 'ranks'), TA_QUOTES_ADAPTER: 'local',
  }), port: 0, dailyReadinessFile, calendar: loadTradingCalendar(calendarFile) };
  assert.equal(config.calendar.isTradingDay('2026-12-01'), false);
  let stamp = new Date('2026-12-01T21:00:00+08:00');
  const now = () => stamp;
  let ui = createWebUI(config, { now });
  let { port } = await listen(ui);
  t.after(() => ui.close());
  const plansURL = '/api/trade-plans';
  assert.equal((await call(port, '/api/health')).status, 200);
  assert.match((await call(port, plansURL)).data.message, /交易日历文件损坏或缺失，已暂停生成计划/);
  assert.equal((await call(port, plansURL)).data.calendar.status, 'unavailable');
  await ui.close();
  await writeFile(calendarFile, '{"2026":[]}');
  ui = createWebUI({ ...config, calendar: loadTradingCalendar(calendarFile) }, { now });
  ({ port } = await listen(ui));
  const seedScan = async (day, price = day) => {
    const path = `${day}/runs/${'a'.repeat(32)}/top20.json`;
    const file = join(config.screenerDir, path);
    const meta = { dataDate: day, generatedAt: day + 'T20:00:00+08:00', status: 'success' };
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ ...meta, disclaimer: '研究', rows: [],
      weights: { trend: 0.25, momentum: 0.25, quality: 0.25, value: 0.25, flow: 0 },
      priceSource: 'tdx-local', sourceDates: { price, financial: null, valuation: null, flow: null } }));
    await writeFile(join(dirname(file), 'run.json'), JSON.stringify({ ...meta, success: true, fixture: false }));
    await writeFile(join(config.screenerDir, 'latest.json'), JSON.stringify({ ...meta, path }));
    return dirname(file);
  };
  const writeDay = async (name, date) => {
    const file = join(config.vipdoc, name);
    const bar = Buffer.alloc(32);
    bar.writeUInt32LE(date);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bar);
  };
  const attempt = await seedScan('2026-12-01');
  await writeDay(indexFiles[0], 20261130);
  await writeDay(indexFiles[1], 20261201);
  const ledger = createPlanLedger(config.data, now);
  const latestURL = '/api/screener/latest';
  const blocked = await call(port, latestURL);
  assert.equal(blocked.status, 503);
  assert.equal(blocked.data.rows, undefined);
  assert.equal((await call(port, '/api/dashboard')).data.scan, null);
  const waiting = (await call(port, plansURL)).data;
  assert.equal(waiting.status, 'waiting');
  assert.deepEqual(waiting.items, []);
  assert.equal(waiting.validOn, null);
  assert.equal(waiting.readiness.indices[0].lastDate, '2026-11-30');
  assert.equal(waiting.readiness.counts[2].count, null);
  ledger.observe({ plans: waiting, clock: marketMoment(stamp), stamp });
  assert.equal((await call(port, '/api/plan-ledger?date=2026-12-02&review=1')).data.available, false);
  assert.ok(!(await readdir(attempt)).includes('financial-context.json'));
  stamp = new Date('2026-12-02T08:00:00+08:00');
  assert.equal((await call(port, plansURL)).data.status, 'waiting');
  stamp = new Date('2026-12-02T09:36:00+08:00');
  assert.equal((await call(port, plansURL)).data.status, 'waiting');
  stamp = new Date('2026-12-01T21:00:00+08:00');
  await writeDay(indexFiles[0], 20261201);
  await writeDay('bj/lday/bj899050.day', 20261201);
  await seedScan('2026-12-01', '2026-11-30');
  assert.match((await call(port, latestURL)).data.error, /行情日期为 2026-11-30/);
  assert.equal((await call(port, '/api/dashboard')).data.scan, null);
  await seedScan('2026-12-01');
  assert.equal((await call(port, latestURL)).status, 200);
  assert.equal((await call(port, '/api/dashboard')).data.scan.date, '2026-12-01');
  const ready = (await call(port, plansURL)).data;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.validOn, '2026-12-02');
  ledger.observe({ plans: ready, clock: marketMoment(stamp), stamp });
  assert.equal((await call(port, '/api/plan-ledger?date=2026-12-02&review=1')).data.available, true);
  await seedScan('2026-12-31');
  stamp = new Date('2026-12-31T21:00:00+08:00');
  const yearEnd = (await call(port, plansURL)).data;
  assert.equal(yearEnd.calendar.year, 2027);
  assert.match(yearEnd.message, /需补 2027 年交易日历。2026-12-31 信号日.*未生成次日计划/);
  assert.equal(yearEnd.validOn, null);
  assert.deepEqual(yearEnd.items, []);
});

test('screener serves local results and the last ten runs with same-origin checks', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-screener-api-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const directory = join(data, 'screener');
  const ui = createWebUI({
    ...readConfig([], { TA_WEBUI_DATA: join(data, 'webui'), TA_WEBUI_SCREENER_DIR: directory }),
    port: 0,
  }, { logger: { error() {}, log() {} }, launch: () => assert.fail('screener must never start CLI') });
  const { port } = await listen(ui);
  t.after(() => ui.close());

  const latestPath = '/api/screener/latest';
  const runsPath = '/api/screener/runs';
  const pending = await call(port, latestPath);
  assert.equal(pending.status, 404);
  assert.deepEqual(pending.data, { error: '尚无选股结果，请先运行 run-screener' });
  assert.deepEqual((await call(port, runsPath)).data, { runs: [] });

  const latest = {
    dataDate: '2026-11-30', generatedAt: '2026-11-30T15:15:00+08:00', disclaimer: '仅供研究，不保证收益',
    weights: { trend: 0.25, momentum: 0.2, value: 0.2, quality: 0.25, flow: 0.1 },
    rows: [{
      rank: 1, key: 'XSHE:000001', code: '000001', name: '样例深主板', close: 10, changePct: -2,
      turnoverCny: 100000000, pe: -15, pb: 2, marketCap: 99900000000, listDate: '1991-04-03',
      scores: { trend: 60, momentum: 60, value: 25, quality: 70, flow: 40 }, total: 53.5,
      missing: [], invalid: ['pe'],
    }],
  };
  const file = join(directory, 'latest.json');
  await mkdir(directory);
  await writeFile(file, JSON.stringify(latest));
  assert.equal((await call(port, latestPath)).status, 500, 'latest.json must be a pointer');
  for (const path of [latestPath, runsPath]) {
    assert.equal((await call(port, path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await call(port, path, { headers: { Host: 'external.example' } })).status, 403);
  }
  assert.equal((await call(port, latestPath, { method: 'POST' })).status, 403);

  const id = 'a'.repeat(32);
  const attempt = join(directory, latest.dataDate, 'runs', id);
  await mkdir(attempt, { recursive: true });
  const resultFile = join(attempt, 'top20.json');
  await writeFile(resultFile, JSON.stringify(latest));
  const pointer = { dataDate: latest.dataDate, generatedAt: latest.generatedAt,
    path: `${latest.dataDate}/runs/${id}/top20.json` };
  await writeFile(file, JSON.stringify({ ...pointer, path: '../outside.json' }));
  assert.equal((await call(port, latestPath)).status, 500);
  await writeFile(file, JSON.stringify(pointer));
  const found = await call(port, latestPath, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(found.status, 200);
  assert.equal(found.headers['cache-control'], 'no-store');
  assert.deepEqual(found.data, latest);
  const dates = { price: '2026-11-27', valuation: '2026-11-27', financial: '2026-10-29', flow: '2026-11-30' };
  const dated = { ...latest, priceSource: 'tdx-local', sourceDates: dates, metaSource: 'exchange-list',
    rows: [{ ...latest.rows[0], marketCapSource: 'exchange-list', marketCapBasis: 'a-share-shares×close' }] };
  await writeFile(resultFile, JSON.stringify(dated));
  assert.deepEqual((await call(port, latestPath)).data, dated);

  const outsideDirectory = join(data, 'screener-outside');
  const outsidePointer = join(outsideDirectory, 'latest.json');
  const outsideResult = join(outsideDirectory, 'top20.json');
  await mkdir(outsideDirectory);
  await writeFile(outsidePointer, JSON.stringify(pointer));
  await writeFile(outsideResult, JSON.stringify(latest));
  await t.test('outside screener pointer and result symlinks', { skip: await symlinkSkipReason(data) }, async () => {
    await rm(file);
    await symlink(outsidePointer, file, 'file');
    assert.equal((await call(port, latestPath)).status, 500, 'outside latest.json symlink');
    await rm(file);
    await writeFile(file, JSON.stringify(pointer));
    await rm(resultFile);
    await symlink(outsideResult, resultFile, 'file');
    assert.equal((await call(port, latestPath)).status, 500, 'outside result symlink');
    await rm(resultFile);
  });

  const [row] = latest.rows;
  const oldRow = { ...row, missing: ['pe'], invalid: undefined, extra: 'internal row data',
    scores: { ...row.scores, extra: 'internal scores data' } };
  await writeFile(resultFile, JSON.stringify({
    ...latest, internal: 'internal result data', weights: { ...latest.weights, extra: 0 }, rows: [oldRow],
  }));
  assert.deepEqual((await call(port, latestPath)).data, latest, '旧估值标记迁移且仅返回白名单字段');
  for (const invalid of [
    JSON.stringify({ ...latest, disclaimer: '字'.repeat(201) }),
    JSON.stringify({ ...latest, rows: [{ ...row, name: '股'.repeat(101) }] }),
    JSON.stringify({ ...latest, rows: [{ ...row, close: '10' }] }),
    JSON.stringify({ ...latest, rows: [{ ...row, scores: { ...row.scores, trend: '60' } }] }),
    JSON.stringify(latest).replace('"trend":60', '"trend":1e999'),
    JSON.stringify({ ...latest, rows: Array(10001).fill(row) }),
    JSON.stringify({ ...dated, priceSource: 'tdx-local'.repeat(50) }),
    JSON.stringify({ ...dated, sourceDates: { ...dated.sourceDates, price: '2026-11-31' } }),
    JSON.stringify({ ...dated, sourceDates: { ...dated.sourceDates, extra: '2026-11-30' } }),
    JSON.stringify({ ...dated, sourceDates: { ...dated.sourceDates, flow: 20261130 } }),
    JSON.stringify({ ...dated, metaSource: ['tq'] }),
    JSON.stringify({ ...dated, metaSource: 'tq'.repeat(101) }),
    JSON.stringify({ ...dated, rows: [{ ...row, marketCapSource: 'tq', marketCapBasis: 'a-share-shares×close' }] }),
    JSON.stringify({ ...dated, rows: [{ ...row, marketCapSource: ['tq'], marketCapBasis: 'total-shares×close' }] }),
    JSON.stringify({ ...dated, rows: [{ ...row, marketCapSource: 'tq', marketCapBasis: '字'.repeat(201) }] }),
    JSON.stringify({ ...dated, rows: [{ ...row, marketCapSource: 'missing', marketCapBasis: 'missing' }] }),
  ]) {
    await writeFile(resultFile, invalid);
    assert.equal((await call(port, latestPath)).status, 500);
  }

  for (let number = 20; number <= 30; number += 1) {
    const day = `2026-11-${number}`;
    const path = join(directory, day);
    await mkdir(path, { recursive: true });
    await writeFile(join(number === 30 ? attempt : path, 'run.json'), JSON.stringify({
      dataDate: day, startedAt: `${day}T15:10:00+08:00`, count: 1, success: true,
    }));
  }
  const failed = join(directory, latest.dataDate, 'runs', 'b'.repeat(32));
  await mkdir(failed);
  const failedRun = {
    dataDate: latest.dataDate, startedAt: '2026-11-30T15:20:00+08:00', count: 0, success: false,
    priceSource: 'tdx-local', sourceDates: dates, metaSource: 'exchange-list',
    metaSourceReason: '通达信股票信息读取超时。', eastmoney: 'off',
  };
  await writeFile(join(failed, 'run.json'), JSON.stringify(failedRun));
  const history = await call(port, runsPath);
  assert.equal(history.status, 200);
  assert.equal(history.data.runs.length, 10);
  assert.deepEqual(history.data.runs[0], failedRun);
  assert.deepEqual(history.data.runs.slice(0, 2).map(({ dataDate, count, success }) => [dataDate, count, success]),
    [['2026-11-30', 0, false], ['2026-11-30', 1, true]]);
  assert.equal(history.data.runs[9].dataDate, '2026-11-22');
  for (const invalid of [{ metaSourceReason: '字'.repeat(201) }, { metaSourceReason: 42 }, { eastmoney: true }]) {
    await writeFile(join(failed, 'run.json'), JSON.stringify({ ...failedRun, ...invalid }));
    assert.equal((await call(port, runsPath)).data.runs[0].success, true);
  }

  const ranking = {
    status: 'degraded', fundflowSource: 'ths', flowBasis: null,
    factorsUsed: ['trend', 'momentum', 'value', 'quality'],
    weightsUsed: { trend: 0.25, momentum: 0.25, value: 0.25, quality: 0.25 },
    factorsDropped: { flow: 'unavailable' },
    coverage: Object.fromEntries(Object.keys(latest.weights).map((key) => [key,
      { valid: key === 'flow' ? 0 : key === 'quality' ? 1 : 2, candidates: 2 }])),
    degradedInterfaces: [{ name: 'stock_fund_flow_individual_ths', reason: 'rate_limited' }],
  };
  const { flow: _flow, ...scores } = row.scores;
  const { quality: _quality, ...partialScores } = scores;
  const full = { ...row, scores, missing: ['mainFlow5d'], missingFactors: [],
    marketCapSource: 'tq-stock-info', marketCapBasis: 'total-shares×close' };
  const partial = { ...full, key: 'XSHG:600519', code: '600519', scores: partialScores,
    missingFactors: ['quality'], missing: ['roe', 'grossMargin', 'profitYoy', 'mainFlow5d'] };
  const degraded = { ...latest, ...ranking, rows: [full], incomplete: [partial] };
  await writeFile(file, JSON.stringify({ ...pointer, status: 'degraded' }));
  await writeFile(resultFile, JSON.stringify({ ...degraded, degradedInterfaces: [
    { ...ranking.degradedInterfaces[0], detail: { private: 'internal only' } },
  ] }));
  assert.deepEqual((await call(port, latestPath)).data, degraded);
  for (const invalid of [
    { status: 'rate_limited' },
    { weightsUsed: { ...ranking.weightsUsed, flow: 0.1 } },
    { coverage: { ...ranking.coverage, trend: { valid: 3, candidates: 2 } } },
    { incomplete: Array(61).fill(partial) },
    { incomplete: [{ ...partial, missingFactors: ['unknown'] }] },
    { rows: [{ ...full, missingFactors: ['quality'] }] },
    { rows: [{ ...full, scores: partialScores }] },
    { degradedInterfaces: [{ name: 'x'.repeat(81), reason: 'rate_limited' }] },
  ]) {
    await writeFile(resultFile, JSON.stringify({ ...degraded, ...invalid }));
    assert.equal((await call(port, latestPath)).status, 500);
  }
  const summary = { code: partial.code, total: partial.total, missing: partial.missing,
    missingFactors: partial.missingFactors };
  const degradedRun = { ...failedRun, ...ranking, success: true, count: 1, incomplete: [summary] };
  await writeFile(join(failed, 'run.json'), JSON.stringify(degradedRun));
  assert.deepEqual((await call(port, runsPath)).data.runs[0], degradedRun);

  const flowOff = {
    status: 'success', fundflowSource: 'off', degradedInterfaces: [],
    factorsDropped: { flow: '资金流未启用（默认 off）' },
  };
  const success = { ...degraded, ...flowOff };
  await writeFile(file, JSON.stringify({ ...pointer, status: 'success' }));
  await writeFile(resultFile, JSON.stringify(success));
  assert.deepEqual((await call(port, latestPath)).data, success);
  const successRun = { ...degradedRun, ...flowOff };
  await writeFile(join(failed, 'run.json'), JSON.stringify(successRun));
  assert.deepEqual((await call(port, runsPath)).data.runs[0], successRun);

  await rm(directory, { recursive: true });
  const runFor = (day, count) => JSON.stringify({
    dataDate: day, startedAt: `${day}T15:10:00+08:00`, count, success: true,
  });
  for (let day = 1; day <= 31; day++) {
    await mkdir(join(directory, `2026-01-${String(day).padStart(2, '0')}`), { recursive: true });
  }
  await writeFile(join(directory, '2026-01-01', 'run.json'), runFor('2026-01-01', 1));
  await writeFile(join(directory, '2026-01-02', 'run.json'), runFor('2026-01-02', 2));
  for (let number = 1; number <= 21; number++) {
    const id = number.toString(16).padStart(32, '0');
    const path = join(directory, '2026-01-31', 'runs', id);
    await mkdir(path, { recursive: true });
    if (number <= 2 || number === 21) await writeFile(join(path, 'run.json'), runFor('2026-01-31', number));
  }
  const bounded = await call(port, runsPath);
  assert.equal(bounded.status, 200);
  assert.deepEqual(bounded.data.runs.map(({ dataDate, count }) => [dataDate, count]),
    [['2026-01-31', 21], ['2026-01-31', 2], ['2026-01-02', 2]]);
});

test('screener shows missing and invalid valuations, factor coverage and the incomplete list', async () => {
  const elements = new Map();
  function make(_tag, textContent) {
    return {
      textContent, children: [],
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute() {}, removeAttribute() {}, addEventListener() {},
    };
  }
  function el(id) {
    if (!elements.has(id)) elements.set(id, make());
    return elements.get(id);
  }
  const screener = createScreener({
    el, make, onSelection() {}, addWatchlist() {},
    request: async () => ({
      dataDate: '2026-11-30', generatedAt: '2026-11-30T15:15:00+08:00', weights: { trend: 0.25 },
      status: 'degraded', weightsUsed: { trend: 1 },
      coverage: { trend: { valid: 1, candidates: 2 }, flow: { valid: 0, candidates: 2 } },
      factorsDropped: { flow: 'unavailable' },
      incomplete: [{ code: '600519', name: '另一只', total: 0, missingFactors: ['trend'], missing: ['returnYtd'] }],
      rows: [{ rank: 1, code: '000001', key: 'XSHE:000001', name: '样例', scores: {},
        pe: null, pb: 0, missing: ['pe'], invalid: ['pb'] }],
    }),
  });
  await screener.load();
  const [row] = el('screener-rows').children;
  assert.deepEqual(row.children.slice(6, 8).map(({ textContent }) => textContent), ['缺失', '无效（0）']);
  assert.equal(el('screener-weights').textContent, '趋势 100%');
  assert.match(el('screener-coverage').textContent, /趋势 1\/2.*资金流 0\/2（接口数据缺失）/);
  assert.equal(el('screener-incomplete').hidden, false);
  assert.equal(el('screener-incomplete-title').textContent, '数据不全（1 只）');
  assert.deepEqual(el('screener-incomplete-rows').children[0].children.map((cell) => cell.textContent),
    ['600519 另一只', '0', '趋势', '年初至今涨幅']);
  assert.match(el('screener-message').textContent, /部分接口数据缺失/);
  assert.deepEqual(screener.selectedRows(), []);
});

test('research API values local holdings and exposes consistent alerts, charts and read-only ledgers', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-spider-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const vipdoc = join(data, 'bars');
  const configPath = join(data, 'levels.json');
  const results = join(data, 'strategy/results');
  const ledger = join(data, 'paper/indicator_etf');
  const risk = join(results, 'holdings_risk');
  const diagnosis = join(data, 'reports/holdings-diagnosis');
  const write = fixtureWriter();
  const records = [[20261126, 850], [20261127, 1000], [20261130, 1200]];
  const generated = [
    [join(data, 'watchlist/holdings.csv'), '\uFEFF代码,名称,市场,成本,股数,加入日期\r\n000001,样例,深市,10,300,2026-11-26\r\n'],
    [join(data, 'webui/watchlist.json'), JSON.stringify({ version: 1, items: [
      { key: 'XSHE:000001', name: '样例', addedAt: '2026-11-26T01:00:00Z' },
    ] })],
    [join(vipdoc, 'sz/lday/sz000001.day'), syntheticLday(records)],
    [configPath, JSON.stringify({ version: 1, dataDate: '2026-11-26', items: [{ code: '000001', name: '样例', rules: [
      { type: 'stop_below', price: 10 }, { type: 'take_profit_zone', low: 12, high: 13 },
    ] }] })],
    [join(diagnosis, '000001-riskguard.md'), '**风险等级：高。** 行情日期 2026-11-30'],
    [join(risk, 'volatility.csv'), '代码,估值日,GARCH预测日波动,近60日已实现日波动,状态\n000001,2026-11-30,0.06,0.02,波动放大\n'],
    [join(risk, 'weights.csv'), '代码,风险平价\n000001,0.5\n'],
    [join(risk, 'contributions.csv'), '代码,方差贡献占比\n000001,0.7\n'],
    [join(results, 'test/summary.csv'), 'symbol,sharpe\n000001,1\n'],
    [join(results, 'test/sub/metrics.json'), '{"sharpe":1}'],
    [join(results, 'test/sub/equity.csv'), '日期,总权益\n2026-11-30,10100\n'],
    [join(results, 'test/sub/trades.csv'), '代码,买入日,卖出日\n000001,2026-11-26,2026-11-30\n'],
    [join(ledger, 'nav.csv'), 'date,equity,nav\n2026-11-30,10000,1\n'],
    [join(ledger, 'trades.csv'), 'date,symbol,side\n2026-11-30,000001,买入\n'],
    [join(ledger, 'reports/2026-11-30.md'), '# 样例\n数据日期 2026-11-30\n## 今日信号\n- 样例观望\n\n## 持仓\n'],
    [join(data, 'private-fixture.txt'), 'path traversal marker'],
  ];
  await Promise.all(generated.map(([file, value]) => write(file, value)));

  const config = { ...readConfig([], { TA_INVEST_ROOT: data, TA_TDX_VIPDOC: vipdoc, TA_ALERT_CONFIG: configPath,
    TA_WEBUI_DATA: join(data, 'webui'), TA_WEBUI_SCREENER_DIR: join(data, 'screener'), TA_QUOTES_ADAPTER: 'local' }), port: 0 };
  const ui = createWebUI(config, { now: () => new Date('2026-11-30T16:00:00+08:00'),
    logger: { error() {}, log() {} }, launch: () => assert.fail('research launched a process') });
  const { port } = await listen(ui);
  t.after(() => ui.close());
  const get = (path) => call(port, path);
  await t.test('linked reports, ledgers and backtests are ignored', { skip: await symlinkSkipReason(data) }, async () => {
    await Promise.all([
      symlink(join(data, 'private-fixture.txt'), join(ledger, 'positions.csv')),
      symlink(join(data, 'private-fixture.txt'), join(ledger, 'reports/2026-12-01.md')),
      symlink(join(results, 'test/sub'), join(results, 'alias'), 'dir'),
      symlink(join(data, 'private-fixture.txt'), join(results, 'test/metrics.json')),
    ]);
    assert.equal((await get('/api/backtests/alias')).status, 404);
    assert.equal((await get('/api/backtests/test')).data.metrics, null);
    const paper = (await get('/api/paper')).data;
    assert.deepEqual(paper.positions, []);
    assert.equal(paper.report.file, 'reports/2026-11-30.md');
  });

  const dashboard = await get('/api/dashboard');
  assert.equal(dashboard.status, 200);
  const { portfolio, holdings, watchlist, alerts, paper } = dashboard.data;
  assert.deepEqual([portfolio.cost, portfolio.marketValue, portfolio.pnl, portfolio.pnlPct], [3000, 3600, 600, 0.2]);
  assert.deepEqual(portfolio.replay, [
    { time: '2026-11-26', value: 2550 }, { time: '2026-11-27', value: 3000 }, { time: '2026-11-30', value: 3600 },
  ]);
  assert.equal(holdings[0].risk.contribution, 0.7);
  assert.equal(holdings[0].risk.parity, 0.5);
  assert.equal(holdings[0].diagnosis.level, '高');
  assert.equal(watchlist[0].quote.changePct, 0.2);
  assert.equal(watchlist[0].quoteCode, '000001');
  assert.equal(alerts.count, 1);
  assert.deepEqual(paper.signals, ['样例观望']);
  assert.equal((await get('/api/alerts?date=2026-11-26')).data.count, 1);
  assert.equal((await get('/api/alerts?date=2026-11-27')).data.count, 0);
  assert.equal((await get('/api/alerts?date=2026-11-29')).data.items[0].rules[0].triggered, null);
  assert.equal((await get('/api/alerts?date=2026-11-31')).status, 400);
  const chart = await get('/api/lday?code=000001&days=1');
  assert.equal(chart.status, 200);
  assert.equal(chart.data.bars.length, 1);
  assert.equal(chart.data.last.change, 2);
  assert.deepEqual(chart.data.alerts.map(({ triggered }) => triggered), [false, true]);
  assert.deepEqual(chart.data.markers.map(({ id }) => id), ['paper', 'test~sub']);
  assert.equal((await get('/api/lday?code=../../sample')).status, 400);

  assert.deepEqual((await get('/api/backtests')).data.items.map(({ id }) => id), ['test', 'test~sub']);
  assert.deepEqual((await get('/api/backtests/test')).data.summary, [{ symbol: '000001', sharpe: '1' }]);
  assert.equal((await get('/api/backtests/test')).data.metrics, null);
  assert.deepEqual((await get('/api/backtests/test~sub')).data.equity, [{ time: '2026-11-30', value: 10100 }]);
  const paperPage = (await get('/api/paper')).data;
  assert.deepEqual(paperPage.positions, []);
  assert.equal(paperPage.report.file, 'reports/2026-11-30.md');
  assert.deepEqual(paperPage.equity, [{ time: '2026-11-30', value: 10000 }]);

  for (const path of ['/api/backtests/../test', '/api/backtests/%2E%2E', '/api/backtests/test%2fsub',
    '/api/backtests/test~..', '/api/backtests/alias', '/api/paper/reports/2026-11-30.md']) {
    assert.equal((await get(path)).status, 404, path);
  }
  const writeHeaders = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-TA-Token': config.token };
  for (const path of ['/api/dashboard', '/api/lday', '/api/alerts', '/api/backtests', '/api/backtests/test', '/api/paper']) {
    assert.equal((await call(port, path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403, path);
    const response = await call(port, path, { method: 'POST', headers: writeHeaders, body: {} });
    assert.equal(response.status, 405, path);
    assert.equal(response.headers.allow, 'GET', path);
  }
  for (const [file, value] of generated) assert.deepEqual(await readFile(file), Buffer.from(value), file);
  for (const [configText, expected] of [
    ['{"version":', /有效的 JSON/],
    ['null', /结构无效/],
    ['{"version":1,"items":[null]}', /结构无效/],
    ['{"version":1,"items":[{"code":"000001","name":"样例","rules":[{"type":"stop_below","price":"10"}]}]}', /结构无效/],
    [' '.repeat(1024 * 1024 + 1), /超过 1 MB/],
  ]) {
    await writeFile(configPath, configText);
    const result = await get('/api/alerts');
    assert.equal(result.status, 422);
    assert.match(result.data.error, expected);
  }
  await rm(configPath);
  assert.equal((await get('/api/alerts')).data.available, false);
  assert.match((await get('/vendor/lightweight-charts/LICENSE')).data, /Apache License/);
  assert.equal((await get('/vendor/fonts/fusion-pixel/OFL.txt')).status, 200);
  assert.equal((await get('/vendor/fonts/press-start-2p/OFL.txt')).status, 200);
  for (const [path, mime] of [
    ['/vendor/fonts/fusion-pixel/fusion-pixel-12px-proportional-zh_hans.otf.woff2', 'font/woff2'],
    ['/vendor/fonts/press-start-2p/PressStart2P-Regular.ttf', 'font/ttf'],
    ['/assets/spider-trader-logo.png', 'image/png'],
  ]) {
    const result = await get(path);
    if (result.status === 404 && mime === 'image/png') continue;
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], mime);
  }
  const page = (await get('/')).data;
  assert.match(page, /id="dashboard-page"/);
  assert.match(page, /仅研究与模拟盘，不下单，不接入券商/);
});

async function researchFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ta-research-regression-'));
  const invest = join(directory, 'invest');
  const writeFixture = fixtureWriter();
  const write = (name, contents) => writeFixture(join(invest, name), contents);
  const start = async (investRoot = invest, env = {}, options = {}) => {
    const ui = createWebUI({
      ...readConfig([], { TA_INVEST_ROOT: investRoot, TA_WEBUI_DATA: join(directory, 'webui'),
        TA_WEBUI_SCREENER_DIR: join(directory, 'screener'), TA_QUOTES_ADAPTER: 'local', ...env }),
      port: 0,
    }, { logger: { error() {}, log() {} }, launch: () => assert.fail('research launched a process'), ...options });
    const { port } = await listen(ui);
    t.after(() => ui.close());
    return (path, options) => call(port, path, options);
  };
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, invest, write, start };
}

test('GET quotes checks same origin and shares snapshots with dashboard and stop alerts', async (t) => {
  const { invest, write, start } = await researchFixture(t);
  await Promise.all([
    write('watchlist/holdings.csv', '代码,名称,成本,股数\n000001,样例,10,100\n'),
    write('tdx-data/current/vipdoc/sz/lday/sz000001.day', syntheticLday([[20261127, 1100]])),
    write('tradingagents-v1/webui/config/alerts.json', JSON.stringify({
      version: 1, items: [{ code: '000001', name: '样例', rules: [
        { type: 'stop_below', price: 10 }, { type: 'take_profit_zone', low: 11, high: 12 },
      ] }],
    })),
  ]);
  let time = new Date('2026-11-30T02:00:00Z');
  let calls = 0;
  const get = await start(invest, { TA_QUOTES_ADAPTER: 'tq' }, {
    platform: 'linux', now: () => time,
    executeQuotes: async () => {
      calls++;
      return { stderr: 'TQ log C:\\Users\\private\\plugin.dll\nkey=hidden-fixture-key\nCOMPUTERNAME=private-host',
        stdout: JSON.stringify({
        source: 'tdx-tq', data: { '000001.SZ': { ErrorId: '0', Now: '9', LastClose: '11', Volume: '20', Amount: '18000', RefreshNum: '100000' } },
      }) };
    },
  });
  for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { Host: 'example.invalid' }]) {
    for (const path of ['/api/quotes', '/api/dashboard']) {
      assert.equal((await get(path, { headers })).status, 403);
    }
  }
  assert.equal(calls, 0);
  const market = await get('/api/quotes', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(market.status, 200);
  assert.equal(Object.hasOwn(market.data, 'debug'), false);
  assert.equal((await get('/api/quotes?debug=1', { headers: { Host: 'example.invalid' } })).status, 403);
  const { data: { debug } } = await get('/api/quotes?debug=1');
  assert.equal(debug.mode, 'oneshot');
  assert.match(debug.python, /^[^\\/]+$/);
  assert.equal(debug.unparsedLineCount, 3);
  assert.doesNotMatch(JSON.stringify(debug), /private|hidden-fixture-key|plugin\.dll/);
  assert.equal(market.data.realtime, true);
  assert.equal(market.data.items[0].price, 9);
  const alerts = (await get('/api/alerts')).data;
  assert.equal(alerts.items[0].close, 11);
  assert.equal(alerts.items[0].intradayPrice, 9);
  assert.deepEqual(alerts.items[0].rules.map(({ basis, triggered }) => [basis, triggered]),
    [['intraday', true], ['close', true]]);
  assert.deepEqual(alerts.items[0].rules.map(({ basisDate }) => basisDate), ['2026-11-30', '2026-11-27']);
  assert.deepEqual(alerts.counts, { close: 1, intraday: 1 });
  assert.equal(alerts.count, 2);
  const dashboardResponse = await get('/api/dashboard', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(dashboardResponse.status, market.status);
  const dashboard = dashboardResponse.data;
  assert.deepEqual(dashboard.counts, alerts.counts);
  assert.deepEqual(dashboard.alerts.counts, alerts.counts);
  assert.equal(dashboard.holdings[0].rules[0].triggered, true);
  assert.equal(dashboard.holdings[0].marketValue, 1100);
  assert.equal(calls, 1);
  assert.equal((await get('/api/alerts?date=2026-11-27')).data.count, 1);
  time = new Date('2026-11-30T04:00:00Z');
  assert.equal((await get('/api/quotes')).data.mode, 'local');
  const closed = (await get('/api/alerts')).data;
  assert.equal(closed.items[0].rules[0].triggered, false);
  assert.equal(closed.items[0].rules[0].basis, 'close');
  assert.equal(closed.items[0].rules[0].basisDate, '2026-11-27');
  assert.match(closed.items[0].rules[0].fallbackReason, /非交易时段/);
  assert.equal(closed.items[0].rules[1].fallbackReason, undefined);
  assert.deepEqual(closed.counts, { close: 1, intraday: 0 });
  assert.equal(calls, 1);
});

test('createWebUI close waits for the persistent quote child to exit', async (t) => {
  const { directory, invest, write } = await researchFixture(t);
  await write('watchlist/holdings.csv', '代码,名称,成本,股数\n000001,样例,10,100\n');
  const bridge = join(invest, 'tdx-fake.py');
  await writeFile(bridge, await readFile(new URL('./fixtures/fake-tq-bridge.py', import.meta.url)));
  await writeFile(join(invest, 'scenario.json'), '{}');
  const config = readConfig([], { TA_INVEST_ROOT: invest, TA_WEBUI_DATA: join(directory, 'webui'),
    TA_TDX_BRIDGE: bridge, TA_TDX_PYTHON: process.env.TA_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), TA_QUOTES_ADAPTER: 'auto' });
  const ui = createWebUI({ ...config, port: 0 }, {
    platform: 'win32', now: () => new Date('2026-11-30T02:00:00Z'),
  });
  const { port } = await listen(ui);
  try {
    const { data } = await call(port, '/api/quotes?debug=1');
    assert.equal(data.realtime, true);
    assert.equal(data.debug.mode, 'persistent');
  } finally {
    await ui.close();
  }
  const ledger = (await readFile(join(invest, 'processes.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(ledger[0][0], 'tq-serve');
  assert.deepEqual(ledger.at(-2), ['exit']);
  assert.deepEqual(ledger.at(-1), ['eof']);
  assert.throws(() => process.kill(ledger[0][1], 0), { code: 'ESRCH' });
});

test('GET cloud quotes and alerts separate delayed display prices from closing stop checks', async (t) => {
  const { invest, write, start } = await researchFixture(t);
  const file = 'tdx-data/custom-cloud.json';
  await mkdir(join(invest, 'tdx-data'), { recursive: true });
  const sample = JSON.parse(await readFile(new URL('./fixtures/cloud-snapshot.json', import.meta.url), 'utf8'));
  sample.data['600000.SH'].RefreshTime = '10:00:00';
  await Promise.all([
    write(file, JSON.stringify(sample)),
    write('watchlist/holdings.csv', '代码,名称,成本,股数\n600000,样例,10,100\n'),
    write('tdx-data/current/vipdoc/sh/lday/sh600000.day', syntheticLday([[20261127, 1100]])),
    write('tradingagents-v1/webui/config/alerts.json', JSON.stringify({
      version: 1, items: [{ code: '600000', name: '样例', rules: [
        { type: 'stop_below', price: 10 }, { type: 'take_profit_zone', low: 11, high: 12 },
      ] }],
    })),
  ]);
  let now = new Date('2026-11-30T10:00:00+08:00');
  const get = await start(invest, { TA_QUOTES_ADAPTER: 'cloud-snapshot', TA_QUOTES_CLOUD_SNAPSHOT: join(invest, file) },
    { now: () => now });
  const fresh = (await get('/api/quotes?debug=1')).data;
  assert.equal(fresh.items[0].source, 'cloud-snapshot');
  assert.deepEqual(fresh.debug.cloudSnapshot.items[0], {
    code: '600000', source: 'cloud-snapshot', dataTime: '2026-11-30T10:00:03.354+08:00',
  });
  assert.equal(fresh.debug.cloudSnapshot.file, 'custom-cloud.json');
  assert.ok(!JSON.stringify(fresh).includes(invest));
  const live = (await get('/api/alerts')).data;
  assert.deepEqual(live.counts, { close: 1, intraday: 1 });
  assert.equal(live.items[0].intradayPrice, 9.5);

  now = new Date('2026-11-30T10:01:00+08:00');
  const delayed = (await get('/api/quotes')).data;
  assert.equal(Object.hasOwn(delayed, 'debug'), false);
  assert.deepEqual([delayed.realtime, delayed.items[0].price, delayed.items[0].basis], [false, 9.5, 'snapshot']);
  const closed = (await get('/api/alerts')).data;
  assert.deepEqual(closed.counts, { close: 1, intraday: 0 });
  const stop = closed.items[0].rules[0];
  assert.deepEqual([stop.triggered, stop.basis, stop.basisDate], [false, 'close', '2026-11-27']);
  assert.match(stop.fallbackReason, /行情延迟/);
  const dashboard = (await get('/api/dashboard')).data;
  assert.deepEqual(dashboard.counts, closed.counts);
  assert.equal(dashboard.holdings[0].marketValue, 1100);
  assert.deepEqual(dashboard.holdings[0].rules[0], stop);
  const chart = (await get('/api/lday?code=600000&days=1')).data;
  assert.deepEqual(chart.alerts[0], stop);
});

test('ETF and stock daily prices scale correctly in charts, averages, local quotes and holdings', async (t) => {
  const { write, start } = await researchFixture(t);
  const instruments = [
    { market: 'sh', code: '510300', raw: 4183, scale: 1000 },
    { market: 'sz', code: '159915', raw: 2345, scale: 1000 },
    { market: 'sz', code: '000601', raw: 1234, scale: 100 },
  ];
  const days = Array.from({ length: 20 }, (_, index) => 20261101 + index);
  await Promise.all([
    write('watchlist/holdings.csv', '代码,名称,成本,股数\n' +
      instruments.map(({ code }) => `${code},样例,2,100\n`).join('')),
    ...instruments.map(({ market, code, raw }) => write(
      `tdx-data/current/vipdoc/${market}/lday/${market}${code}.day`,
      syntheticLday(days.map((date, index) => [date, raw - 19 + index])),
    )),
  ]);
  const get = await start();
  const { data: local } = await get('/api/quotes');
  const { data: dashboard } = await get('/api/dashboard');
  assert.equal(local.mode, 'local');
  for (const { code, raw, scale } of instruments) {
    const { status, data: chart } = await get(`/api/lday?code=${code}&days=1`);
    assert.equal(status, 200);
    assert.equal(chart.priceScale, scale);
    assert.equal(chart.bars[0].close, raw / scale);
    assert.equal(chart.bars[0].high, (raw + 10) / scale);
    assert.ok(Math.abs(chart.averages[20][0].value - (raw - 9.5) / scale) < 1e-12);
    const quote = local.items.find((item) => item.code === code);
    assert.equal(quote.price, raw / scale);
    assert.equal(quote.prevClose, (raw - 1) / scale);
    const holding = dashboard.holdings.find((item) => item.code === code);
    assert.equal(holding.quote.close, raw / scale);
    assert.equal(holding.marketValue, (raw / scale) * 100);
  }
});

test('quotes and dashboard accept same-origin GET without Origin and reject cross-site Fetch Metadata', async (t) => {
  const { start } = await researchFixture(t);
  const get = await start();
  for (const path of ['/api/quotes', '/api/dashboard']) {
    assert.equal((await get(path, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
    assert.equal((await get(path)).status, 200);
    assert.equal((await get(path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  }
});

test('empty daily files and empty date or days windows return safe chart and dashboard data', async (t) => {
  const { write, start } = await researchFixture(t);
  const file = 'tdx-data/current/vipdoc/sz/lday/sz000001.day';
  await write('watchlist/holdings.csv', '代码,名称,成本,股数\n000001,样例,10,300\n');
  await write(file, Buffer.alloc(0));
  const get = await start();
  const chartPath = '/api/lday?code=000001';
  const assertEmpty = (result) => {
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.bars, []);
    assert.equal(result.data.last, null);
    assert.equal(result.data.empty, true);
    assert.equal(result.data.message, '无本地日线数据');
    assert.deepEqual(result.data.markers, []);
  };
  assertEmpty(await get(chartPath));
  const { status, data } = await get('/api/dashboard');
  assert.equal(status, 200);
  assert.equal(data.empty, true);
  assert.equal(data.message, '无本地日线数据');
  assert.equal(data.holdings[0].quote, null);
  assert.equal(data.portfolio.marketValue, null);
  assert.deepEqual(data.portfolio.replay, []);

  await write(file, syntheticLday([[20261126, 1100], [20261127, 1200], [20261130, 1300]]));
  assertEmpty(await get(chartPath + '&days=0'));
  assertEmpty(await get(chartPath + '&date=2026-11-25'));
  assertEmpty(await get(chartPath + '&date=2026-11-28'));
  const historical = await get(chartPath + '&days=1&date=2026-11-27');
  assert.equal(historical.status, 200);
  assert.equal(historical.data.empty, false);
  assert.equal(historical.data.last.change, 1);
  assert.deepEqual(historical.data.bars.map(({ date }) => date), ['2026-11-27']);
  assert.equal((await get(chartPath + '&date=2026-11-31')).status, 400);
});

test('damaged backtest metrics and CSV files report errors and keep valid sections', async (t) => {
  const { write, start } = await researchFixture(t);
  const path = 'strategy/results/example/';
  await Promise.all([
    write(path + 'summary.csv', 'symbol,sharpe\n000001,1\n'),
    write(path + 'equity.csv', '日期,总权益\n2026-11-30,10100\n'),
    write(path + 'trades.csv', '代码,买入日\n000001,2026-11-26\n'),
  ]);
  const get = await start();
  for (const metrics of ['{invalid', '[]', 'null', '"text"']) {
    await write(path + 'metrics.json', metrics);
    const result = await get('/api/backtests/example');
    assert.equal(result.status, 200);
    assert.equal(result.data.metrics, null);
    assert.match(result.data.metricsError, /^metrics\.json 损坏：.*(?:JSON|对象)/);
    assert.deepEqual(result.data.equity, [{ time: '2026-11-30', value: 10100 }]);
    assert.equal(result.data.trades[0]['代码'], '000001');
  }
  await Promise.all([
    write(path + 'metrics.json', '{"sharpe":1}'),
    write(path + 'summary.csv', 'symbol,sharpe\n"000001,1'),
    write(path + 'equity.csv', '日期,总权益\n2026-11-30,10100,extra\n'),
  ]);
  const partial = await get('/api/backtests/example');
  assert.equal(partial.status, 200);
  assert.deepEqual(partial.data.metrics, { sharpe: 1 });
  assert.deepEqual(partial.data.summary, []);
  assert.deepEqual(partial.data.equity, []);
  assert.match(partial.data.summaryError, /^summary\.csv 损坏：.*引号/);
  assert.match(partial.data.equityError, /^equity\.csv 损坏：.*列数/);
  assert.equal(partial.data.trades[0]['代码'], '000001');
});

test('a symlinked invest root permits local reads and blocks escapes', async (t) => {
  const { directory, invest, write, start } = await researchFixture(t);
  const skip = await symlinkSkipReason(directory);
  if (skip) { t.skip(skip); return; }
  const alerts = 'tradingagents-v1/webui/config/alerts.json';
  const bars = 'tdx-data/current/vipdoc/sz/lday/';
  const ledger = 'paper/indicator_etf/';
  const alias = join(directory, 'invest-alias');
  const outsideConfig = join(directory, 'external-alerts.json');
  const outsideBars = join(directory, 'external.day');
  const fixture = JSON.stringify({ version: 1, items: [
    { code: '000001', name: '样例', rules: [{ type: 'stop_below', price: 11 }] },
  ] });
  await Promise.all([
    write(alerts, fixture), write(bars + 'sz000001.day', syntheticLday([[20261130, 1000]])),
    write('watchlist/holdings.csv', '代码,股数\n000001,100\n'),
    write('strategy/results/example/equity.csv', 'date,equity\n2026-11-30,10000\n'),
    write(ledger + 'nav.csv', 'date,equity\n2026-11-30,10000\n'),
    writeFile(outsideConfig, fixture), writeFile(outsideBars, syntheticLday([[20261130, 9999]])),
  ]);
  await Promise.all([
    symlink(invest, alias, 'dir'),
    symlink(outsideBars, join(invest, bars, 'sz000002.day')),
    symlink(outsideConfig, join(invest, 'strategy/results/example/metrics.json')),
    symlink(outsideConfig, join(invest, ledger, 'positions.csv')),
  ]);
  const get = await start(alias, {}, { now: () => new Date('2026-11-30T16:00:00+08:00') });
  const checks = await get('/api/alerts');
  assert.equal(checks.status, 200);
  assert.equal(checks.data.available, true);
  assert.equal(checks.data.count, 1);
  assert.equal((await get('/api/lday?code=000001')).data.last.close, 10);
  assert.equal((await get('/api/lday?code=000002')).status, 404);
  assert.equal((await get('/api/backtests/example')).data.metrics, null);
  assert.equal((await get('/api/paper')).data.positionsAvailable, false);
  assert.equal((await get('/api/backtests/../example')).status, 404);
  assert.equal((await get('/api/backtests/example~..')).status, 404);
  const { safePath } = await import('../lib/safe-path.mjs');
  assert.equal(await safePath(alias, '../external-alerts.json'), null);
  await rm(join(invest, alerts));
  await symlink(outsideConfig, join(invest, alerts));
  const blocked = await get('/api/alerts');
  assert.equal(blocked.status, 422);
  assert.match(blocked.data.error, /超出允许目录/);
});

test('favicon is served as PNG for both icon routes and linked from both pages', async (t) => {
  const { start } = await researchFixture(t);
  const get = await start();
  for (const path of ['/favicon.ico', '/favicon.png']) {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'image/png');
  }
  for (const path of ['/', '/debug.html']) {
    assert.match((await get(path)).data, /<link rel="icon" type="image\/png" href="\/favicon\.png">/);
  }
});

test('candles distinguishes exchange suffixes, calculates on the valid suffix of history and validates inputs', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'ta-candles-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const vipdoc = join(data, 'vipdoc');
  const daily = Array.from({ length: 255 }, (_, i) => {
    const iso = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    return [Number(iso.replaceAll('-', '')), 50000 + 100 * i];
  });
  const index = syntheticLday(daily);
  index.writeUInt32LE(0, 12);
  index.writeUInt32LE(1, 4 * 32 + 8);
  const lateBadRecord = Buffer.from(index);
  lateBadRecord.writeUInt32LE(0, 5 * 32 + 12);
  const badStock = syntheticLday(daily);
  badStock.writeUInt32LE(0, 12);
  const writeFixture = fixtureWriter();
  const write = (name, payload) => writeFixture(join(vipdoc, name), payload);
  await Promise.all([
    write('sh/lday/sh000001.day', index),
    write('sh/lday/sh000002.day', lateBadRecord),
    write('sz/lday/sz000001.day', syntheticLday([[20250101, 1000], [20250102, 1200]])),
    write('sz/lday/sz000002.day', badStock),
    write('sh/lday/sh510300.day', syntheticLday([[20250101, 4183]])),
    write('sh/lday/sh510500.day', badStock),
  ]);
  const config = { ...readConfig([], { TA_INVEST_ROOT: data, TA_TDX_VIPDOC: vipdoc,
    TA_WEBUI_DATA: join(data, 'webui'), TA_QUOTES_ADAPTER: 'local' }), port: 0 };
  const ui = createWebUI(config, { launch: () => assert.fail('candles launched a process') });
  const { port } = await listen(ui);
  t.after(() => ui.close());
  const get = (query) => call(port, '/api/candles?' + query);
  const response = await get('symbol=000001.SH&days=251&adjust=front');
  assert.equal(response.status, 200);
  const { bars, indicators, source, symbol, name, kind, adjust, live } = response.data;
  assert.deepEqual([symbol, name, kind], ['000001.SH', '上证指数', 'index']);
  assert.deepEqual(adjust, { requested: 'front', applied: 'none', reason: '指数不复权' });
  assert.equal(live.included, false);
  assert.equal(live.reason, 'P1 未接入盘中拼接');
  assert.deepEqual(source, { file: 'sh/lday/sh000001.day', lastLocalDate: bars.at(-1).date,
    computedFrom: '2025-01-06', computedBars: 250, truncatedBefore: '2025-01-06', droppedBars: 5 });
  assert.equal(bars.length, 250);
  for (const group of Object.values(indicators)) {
    assert.equal(group.computedFrom, source.computedFrom);
    assert.equal(group.computedBars, source.computedBars);
    for (const points of Object.values(group).filter(Array.isArray)) {
      assert.deepEqual(points.map(({ time }) => time), bars.map(({ date }) => date));
    }
  }
  assert.equal(indicators.ma[5][3].value, null);
  assert.equal(indicators.ma[5][4].value, 507);
  assert.equal(indicators.macd.dif[0].value, 0);
  assert.equal(bars[0].changePct, null);
  const tail = (await get('symbol=000001.SH&tail=2&ma=5,10,20,60,200&stdMode=population')).data;
  assert.deepEqual(tail.bars, bars.slice(-2));
  assert.deepEqual(tail.indicators.ma[60], indicators.ma[60].slice(-2));
  assert.equal(tail.indicators.ma[200].length, 2);
  assert.equal(tail.indicators.boll.stdMode, 'population');

  const bank = (await get('symbol=000001.SZ&days=1')).data;
  assert.deepEqual([bank.kind, bank.symbol, bank.bars[0].close, bank.bars[0].changePct], ['stock', '000001.SZ', 12, 0.2]);
  assert.deepEqual((await get('symbol=000001&days=1')).data, bank);
  const etf = (await get('symbol=510300.SH&adjust=front&indicators=ma')).data;
  assert.deepEqual([etf.kind, etf.priceScale, etf.precision, etf.bars[0].close], ['etf', 1000, 3, 4.183]);
  assert.equal(etf.adjust.applied, 'none');
  assert.ok(etf.adjust.reason);
  assert.deepEqual(Object.keys(etf.indicators), ['ma']);
  for (const query of ['', 'symbol=000001.XSHE', 'symbol=399001', 'symbol=../000001.SH',
    ...['period=week', 'adjust=back', 'days=0', 'days=1501', 'tail=0', 'live=2', 'indicators=sma',
      'ma=251', 'ma=5,5', 'boll=1,2', 'boll=20,0', 'macd=26,12,9', 'kdj=9,3', 'rsi=0', 'stdMode=bad']
      .map((param) => 'symbol=000001.SH&' + param)]) {
    assert.equal((await get(query)).status, 400, query);
  }
  assert.equal((await get('symbol=399001.SZ')).status, 404);
  for (const symbol of ['000002.SH', '000002.SZ', '510500.SH']) {
    assert.equal((await get('symbol=' + symbol)).status, 422, symbol);
  }

  const before = await readLday(vipdoc, '000001', 'sz');
  assert.equal(await readLday(vipdoc, '000001', 'sz'), before);
  await write('sz/lday/sz000001.day', syntheticLday([[20250103, 1500]]));
  assert.equal((await get('symbol=000001.SZ')).data.bars[0].close, 15);

  const catalog = await call(port, '/api/index-catalog');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.data.items.length, 9);
  assert.deepEqual(catalog.data.items[0], { symbol: '000001.SH', name: '上证指数' });
  const headers = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-TA-Token': config.token };
  for (const path of ['/api/candles', '/api/index-catalog']) {
    assert.equal((await call(port, path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    const post = await call(port, path, { method: 'POST', headers, body: {} });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET');
  }
});
