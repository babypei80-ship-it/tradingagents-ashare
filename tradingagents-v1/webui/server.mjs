import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Batches, interrupt, pending } from './lib/batches.mjs';
import { createCandles, listIndices } from './lib/candles.mjs';
import { runCli } from './lib/cli-runner.mjs';
import { costNotice, defaultModel, readConfig, version } from './lib/config.mjs';
import { createDashboard } from './lib/dashboard.mjs';
import { createDailyRefresh } from './lib/daily-refresh.mjs';
import { dailyRankingBlock } from './lib/daily-readiness.mjs';
import { buildTradePlans } from './lib/trade-plans.mjs';
import { enrichTradePlans } from './lib/plan-context.mjs';
import { reviewPlanLedger } from './lib/plan-review.mjs';
import { createTradeMonitor } from './lib/trade-monitor.mjs';
import { createQuotes } from './lib/quotes.mjs';
import { isDate } from './lib/lday.mjs';
import { researchFiles } from './lib/research-files.mjs';
import { JobEvents, replayEvents } from './lib/events.mjs';
import { History } from './lib/history.mjs';
import { createKline } from './lib/kline.mjs';
import { createLookup } from './lib/lookup.mjs';
import { createEstimator } from './lib/pricing.mjs';
import { makeRedactor } from './lib/redact.mjs';
import { latestScreener, screenerRuns } from './lib/screener.mjs';
import { buildHeatmap } from './lib/heatmap.mjs';
import { checkFetchSite, checkRequest, HttpError, readJson, setHeaders, shortText } from './lib/security.mjs';
import { readTdxWatchlist } from './lib/tdx.mjs';
import { Watchlist, watchlistQuotes } from './lib/watchlist.mjs';

const loopback = '127.0.0.1';
const jobPath = /^\/api\/jobs\/([a-f0-9-]{36})(?:\/(stream|cancel))?$/;
const batchPath = /^\/api\/batches\/([a-f0-9-]{36})(?:\/(cancel))?$/;
const watchlistItemPath = /^\/api\/watchlist\/([^/]+)$/;
const researchRoute = /^\/api\/(dashboard|trade-plans|trade-monitor|plan-ledger|lday|candles|index-catalog|alerts|quotes|paper|backtests(?:\/[^/]+)?)$/;
const batchMax = 20;
const reasoningLevels = new Set(['provider-default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/debug.html', ['debug.html', 'text/html']],
  ['/favicon.png', ['favicon.png', 'image/png']],
  ['/favicon.ico', ['favicon.png', 'image/png']],
  ['/app.css', ['app.css', 'text/css']],
  ['/spider.css', ['spider.css', 'text/css']],
  ...Object.entries({
    'assets/spider-trader-logo.png': 'image/png',
    'assets/spider-office.png': 'image/png',
    'vendor/lightweight-charts/lightweight-charts.standalone.production.mjs': 'text/javascript',
    'vendor/lightweight-charts/LICENSE': 'text/plain',
    'vendor/fonts/press-start-2p/PressStart2P-Regular.ttf': 'font/ttf',
    'vendor/fonts/press-start-2p/OFL.txt': 'text/plain',
    'vendor/fonts/fusion-pixel/fusion-pixel-12px-proportional-zh_hans.otf.woff2': 'font/woff2',
    'vendor/fonts/fusion-pixel/OFL.txt': 'text/plain',
    'vendor/fonts/fusion-pixel/LICENSES/ark-pixel/OFL.txt': 'text/plain',
    'vendor/fonts/fusion-pixel/LICENSES/cubic-11/OFL.txt': 'text/plain',
    'vendor/fonts/fusion-pixel/LICENSES/galmuri/LICENSE.txt': 'text/plain',
  }).map(([file, type]) => [`/${file}`, [file, type]]),
  ...['app.js', 'js/chart.mjs', 'js/workflow.mjs', 'js/mapping.mjs', 'js/market.mjs', 'js/debug.js', 'js/screener.mjs', 'js/heatmap.mjs', 'js/spider.mjs', 'js/spider-charts.mjs', 'js/backtest-format.mjs']
    .map((file) => [`/${file}`, [file, 'text/javascript']]),
]);

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function intParam(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new HttpError(400, `${name} 参数无效。`);
  }
  return number;
}

function validateQuestion(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.includes('\0') || Array.from(value).length > 2000) {
    throw new HttpError(400, 'question 须为不超过 2000 字的文本。');
  }
  return value.trim();
}

function stateOf(job) {
  const { id, status, startedAt, endedAt, exitCode } = job.meta;
  return { jobId: id, status, startedAt, endedAt, exitCode };
}

function completionOf(job) {
  const { jobId, status, exitCode } = stateOf(job);
  return { jobId, status, exitCode, result: job.result };
}

function defaultQuestion(symbol, name) {
  return `请分析 ${symbol}${name ? `（${name}）` : ''}的基本面、估值、技术面和新闻，给出买入/持有/卖出建议、理由和主要风险。`;
}

function reasoningOf({ reasoning }) {
  if (reasoning !== undefined && !reasoningLevels.has(reasoning)) throw new HttpError(400, 'reasoning 等级无效。');
  return reasoning;
}

export function createWebUI(config, { logger = console, launch, newJobId = randomUUID, executeTdx, executeQuotes, now, platform, background = false } = {}) {
  const redact = makeRedactor(config.token);
  const log = (message) => logger.error(redact(message));
  let history;
  let batches;
  let ready;
  let watchlist;
  let estimateCost;
  const research = researchFiles(config.investRoot ?? resolve(config.root, '..'));
  const quotes = createQuotes(config, { execute: executeQuotes, redact, now, platform });
  const dashboard = createDashboard(config, research, (items) => quotes(items, { forAlerts: true }), now);
  const daily = createDailyRefresh(config, { now, redact });
  const loadPlans = () => buildTradePlans(config, now?.() ?? new Date());
  const monitor = createTradeMonitor({ config, loadPlans,
    loadAlerts: day => dashboard().alerts(day, watchlist.items),
    loadQuotes: entries => quotes([...entries.map(({ code, name }) => ({
      key: (code.startsWith('6') ? 'XSHG:' : 'XSHE:') + code, name })), ...watchlist.items], { forAlerts: true }),
    ...(now && { now }) });
  const candles = createCandles(config, research);
  const lookup = createLookup(config.root);
  const kline = createKline(lookup, config.klineFixture);
  const subscribers = new Map();
  const batchQueue = new Map();
  const quoteRequests = new Map();
  let quoteTail = Promise.resolve();
  let active;
  let shuttingDown = false;

  function send(res, event, data, seq) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 1024 * 1024) {
      res.destroy();
      return;
    }
    return res.write(`${seq === undefined ? '' : `id: ${seq}\n`}event: ${event}\ndata: ${JSON.stringify(redact(data))}\n\n`);
  }

  function broadcast(id, event, data, seq) {
    for (const res of subscribers.get(id) ?? []) send(res, event, data, seq);
  }

  async function stream(req, res, job) {
    let cursor = intParam(req.headers['last-event-id'] || '0', 'Last-Event-ID', 0);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders();
    const initialStatus = job.meta.status;
    send(res, 'status', stateOf(job));
    // Replay before subscribing. After a drain, also catch events added while waiting.
    do {
      for (const event of replayEvents(job.events, cursor)) {
        if (res.destroyed) return;
        cursor = event.seq;
        if (send(res, 'ta', event, event.seq) === false) {
          await new Promise((resolve) => {
            function resume() {
              res.off('drain', resume);
              res.off('close', resume);
              resolve();
            }
            res.once('drain', resume);
            res.once('close', resume);
          });
        }
      }
    } while (!res.destroyed && job.events.length > cursor);
    if (res.destroyed) return;
    send(res, 'graph', job.graph);
    if (job.meta.status !== 'running') {
      if (initialStatus === 'running') send(res, 'status', stateOf(job));
      send(res, 'done', completionOf(job));
      res.end();
      return;
    }
    const id = job.meta.id;
    if (!subscribers.has(id)) subscribers.set(id, new Set());
    const clients = subscribers.get(id);
    clients.add(res);
    const ping = setInterval(() => {
      if (res.writableNeedDrain) res.destroy();
      else res.write(': ping\n\n');
    }, 15000);
    res.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
      if (!clients.size) subscribers.delete(id);
    });
  }

  function startJob({ id = newJobId(), symbol, name, model, question, reasoning }, onDone, owner) {
    if (history.jobs.has(id)) throw new Error('任务编号冲突。');
    const job = {
      meta: { ...redact({ symbol, name, model }), id, status: 'running',
        startedAt: new Date().toISOString(), endedAt: null, exitCode: null },
      graph: { nodes: [], edges: [] }, result: null, events: [],
    };
    try {
      history.save(job);
    } catch (error) {
      if (owner && history.jobs.get(id) === job) {
        Object.assign(job.meta, { status: 'failed', endedAt: new Date().toISOString() });
        history.writeJob(job);
      }
      throw error;
    }
    let savedCount = 0;
    function persist() {
      try {
        history.save(job);
        savedCount = job.events.length;
      } catch (error) {
        log(`任务历史保存失败：${error.message}`);
      }
    }

    const events = new JobEvents(job, redact, {
      ta: (event) => broadcast(id, 'ta', event, event.seq),
      graph: (graph) => broadcast(id, 'graph', graph),
      changed: () => {
        if (job.events.length - savedCount >= 200) persist();
      },
    });
    const recordError = (message) => events.line('error', message);
    const saveTimer = setInterval(() => {
      if (job.events.length !== savedCount) persist();
    }, 2000);

    function done(status, exitCode, spawnFailed) {
      clearInterval(saveTimer);
      Object.assign(job.meta, { status, exitCode, endedAt: new Date().toISOString() });
      events.finish();
      persist();
      if (active?.id === id) active = undefined;
      log(`分析任务 ${id} 已结束，状态 ${status}，退出码 ${exitCode ?? '无'}。`);
      broadcast(id, 'status', stateOf(job));
      broadcast(id, 'done', completionOf(job));
      for (const response of subscribers.get(id) ?? []) response.end();
      onDone?.(status, spawnFailed);
      queueMicrotask(advanceBatches);
    }

    try {
      const cli = runCli(config, { question, model, reasoning, confirmCost: true }, {
        line: (kind, text) => events.line(kind, text), error: recordError, done,
      }, launch);
      active = { id, owner, ...cli };
      log(`分析任务 ${id} 已启动。`);
    } catch (error) {
      recordError(`无法执行分析 CLI：${error.message}`);
      done('failed', null, true);
    }
    return id;
  }

  function modelOf(body) {
    if (!config.models.includes(body.model)) throw new HttpError(400, '模型不在允许列表中。');
    return body.model;
  }

  async function normalizeSymbols(symbols) {
    if (!Array.isArray(symbols) || !symbols.length) throw new HttpError(400, '请选择至少一只标的。');
    const unique = new Set();
    for (const symbol of symbols) {
      unique.add(await lookup.normalize(shortText(symbol, '代码', 32)));
      if (unique.size > batchMax) throw new HttpError(400, '每批最多分析 20 只标的。');
    }
    return [...unique];
  }

  function saveBatch(batch) {
    try {
      batches.write(batch);
    } catch (error) {
      log(`批次 ${batch.id} 保存失败：${error.message}`);
    }
  }

  function finishBatch(batch) {
    if (batch.items.some(pending)) return;
    if (batch.items.some(({ status }) => status === 'cancelled')) batch.status = 'cancelled';
    else batch.status = batch.items.some(({ status }) => status === 'failed') ? 'failed' : 'completed';
    batchQueue.delete(batch.id);
  }

  function advanceBatches() {
    if (active || shuttingDown) return;
    const next = batchQueue.values().next().value;
    if (!next) return;
    const { batch, reasoning } = next;
    const item = batch.items.find(({ status }) => status === 'queued');
    const { symbol, name } = item;
    const id = newJobId();
    item.status = 'running';
    batch.status = 'running';
    function finish(status, spawnFailed = false) {
      if (!batchQueue.has(batch.id)) return;
      if (spawnFailed) item.jobId = null;
      item.status = status === 'timed_out' ? 'failed' : status;
      finishBatch(batch);
      saveBatch(batch);
    }
    try {
      batches.write(batch);
      startJob({ id, symbol, name, model: batch.model, question: defaultQuestion(symbol, name), reasoning },
        finish, { batchId: batch.id, item });
      if (active?.owner?.item === item) {
        item.jobId = id;
        saveBatch(batch);
      }
    } catch (error) {
      log(`无法创建批次子任务：${error.message}`);
      finish('failed', true);
      queueMicrotask(advanceBatches);
    }
  }

  function cancelBatch(batch) {
    if (!pending(batch)) throw new HttpError(409, '批次已结束。');
    const running = active?.owner?.batchId === batch.id ? active : undefined;
    for (const item of batch.items) {
      if (item === running?.owner.item) {
        Object.assign(item, { status: 'running', jobId: running.id });
      } else if (pending(item)) {
        Object.assign(item, { status: 'cancelled', jobId: null });
      }
    }
    if (running) running.stop();
    else finishBatch(batch);
    saveBatch(batch);
  }

  function checkSingleAvailable() {
    if (shuttingDown) throw new HttpError(503, '服务正在关闭。');
    if (batchQueue.size) throw new HttpError(409, '正在批量分析，请等待批次结束。');
    if (active) throw new HttpError(409, '已有分析任务正在运行。');
  }

  function listQuotes() {
    const { items } = watchlist;
    const key = JSON.stringify(items);
    if (quoteRequests.has(key)) return quoteRequests.get(key);
    const result = quoteTail.then(() => watchlistQuotes(items, kline));
    quoteTail = result.catch(() => {});
    quoteRequests.set(key, result);
    const clear = () => quoteRequests.delete(key);
    result.then(clear, clear);
    return result;
  }

  async function handle(req, res) {
    setHeaders(res);
    const { port } = server.address();
    checkRequest(req, port, config.token);
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, '请求路径无效。');
    const rawPath = req.url.split('?', 1)[0];
    if (/(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)|\\|%2f|%5c/i.test(rawPath)) {
      throw new HttpError(404, '未找到接口或资源。');
    }
    const url = new URL(req.url, `http://${loopback}:${port}`);
    const path = url.pathname;
    const get = req.method === 'GET';
    const post = req.method === 'POST';
    const batchRoute = batchPath.exec(path);
    const watchlistItem = watchlistItemPath.exec(path);
    const reply = (status, body) => json(res, status, redact(body));
    await ready;

    if (get && staticFiles.has(rawPath)) {
      const [file, type] = staticFiles.get(rawPath);
      const content = await readFile(new URL(`./public/${file}`, import.meta.url)).catch((error) => {
        if (error.code === 'ENOENT') throw new HttpError(404, '未找到资源。');
        throw error;
      });
      res.writeHead(200, { 'Content-Type': type.startsWith('text/') ? `${type}; charset=utf-8` : type });
      res.end(content);
    } else if (researchRoute.test(path)) {
      if (!get) {
        res.setHeader('Allow', 'GET');
        throw new HttpError(405, '该接口只读。');
      }
      checkFetchSite(req);
      if (path === '/api/dashboard') reply(200, await dashboard().dashboard(watchlist.items));
      else if (path === '/api/trade-plans') {
        const stamp = now?.() ?? new Date();
        const plans = await buildTradePlans(config, stamp);
        let result;
        try { result = await enrichTradePlans(config, plans); }
        catch { result = { ...plans, contextNote: '行业及估值资料暂不可用。' }; }
        reply(200, { ...result, refresh: await daily.report(stamp) });
      }
      else if (path === '/api/trade-monitor') reply(200, await monitor.read());
      else if (path === '/api/plan-ledger') {
        const date = url.searchParams.get('date');
        if (date !== null && !isDate(date)) throw new HttpError(400, 'date 须为有效的 YYYY-MM-DD。');
        const ledger = await monitor.readLedger(date ?? undefined);
        if (url.searchParams.get('review') === '1') {
          const review = await reviewPlanLedger(config, ledger, await monitor.read(), now?.() ?? new Date());
          reply(200, { ...ledger, review });
        } else reply(200, ledger);
      }
      else if (path === '/api/candles') reply(200, await candles(url.searchParams, watchlist.items));
      else if (path === '/api/index-catalog') reply(200, { items: await listIndices() });
      else if (path === '/api/quotes') {
        reply(200, await quotes(watchlist.items, { debug: url.searchParams.get('debug') === '1' }));
      }
      else if (path === '/api/lday') {
        const code = url.searchParams.get('code');
        const days = intParam(url.searchParams.get('days') ?? '250', 'days', 0, 1500);
        const date = url.searchParams.get('date');
        if (date !== null && !isDate(date)) throw new HttpError(400, 'date 须为有效的 YYYY-MM-DD。');
        reply(200, await dashboard().lday(code, days, date, watchlist.items));
      } else if (path === '/api/alerts') {
        const date = url.searchParams.get('date');
        if (date !== null && !isDate(date)) throw new HttpError(400, 'date 须为有效的 YYYY-MM-DD。');
        reply(200, await dashboard().alerts(date, watchlist.items));
      } else if (path === '/api/paper') reply(200, await research.paper());
      else if (path === '/api/backtests') reply(200, { items: await research.catalog() });
      else reply(200, await research.backtest(path.slice('/api/backtests/'.length)));
    } else if (post && path === '/api/trade-monitor/confirm-suspension') {
      const { observationId, date, evidence } = await readJson(req);
      if (!isDate(date)) throw new HttpError(400, '停牌日期无效。');
      const id = shortText(observationId, '观察编号', 200), source = shortText(evidence, '停牌核实依据', 500);
      reply(200, await monitor.confirmSuspension(id, date, source));
    } else if (get && path === '/api/health') {
      reply(200, { ok: true, version, port, features: ['spider-dashboard', 'trade-plans', 'trade-monitor'] });
    } else if (get && path === '/api/session') {
      checkFetchSite(req);
      json(res, 200, { ...redact({ models: config.models, defaultModel, costNotice }), token: config.token });
    } else if (get && path === '/api/lookup') {
      reply(200, await lookup.search(shortText(url.searchParams.get('q'), '查询词', 32)));
    } else if (get && path === '/api/kline') {
      checkFetchSite(req);
      const symbol = shortText(url.searchParams.get('symbol'), '代码', 32);
      const days = intParam(url.searchParams.get('days') ?? '60', 'days', 1, 250);
      reply(200, await kline(symbol, days));
    } else if (get && path === '/api/screener/latest') {
      checkFetchSite(req);
      const result = await latestScreener(config.screenerDir);
      const blocked = await dailyRankingBlock(config, now?.() ?? new Date(), result);
      if (blocked) reply(503, blocked);
      else reply(200, result);
    } else if (get && path === '/api/screener/runs') {
      checkFetchSite(req);
      reply(200, await screenerRuns(config.screenerDir));
    } else if (path === '/api/heatmap') {
      if (!get) {
        res.setHeader('Allow', 'GET');
        throw new HttpError(405, '该接口只读。');
      }
      checkFetchSite(req);
      const view = url.searchParams.get('view') ?? 'industry';
      reply(200, await buildHeatmap({
        hqCacheDir: config.hqCache ?? resolve(config.investRoot ?? resolve(config.root, '..'), 'tdx-hq-cache'),
        vipdoc: config.vipdoc,
        view,
      }));
    } else if (post && path === '/api/cost-check') {
      const body = await readJson(req);
      const model = modelOf(body);
      if (body.symbols === undefined) {
        await lookup.normalize(shortText(body.symbol, '代码', 32));
        reply(200, { needsConfirm: true, notice: costNotice, model, confirmPhrase: '我确认本次分析会产生模型费用' });
      } else {
        const { length: count } = await normalizeSymbols(body.symbols);
        const estimate = estimateCost(model, count);
        const notice = estimate ? costNotice : `${costNotice} 当前模型暂无可用报价，无法估算费用。`;
        reply(200, { needsConfirm: true, notice, model, count, estimate, confirmPhrase: '我确认本次批量分析会产生模型费用' });
      }
    } else if (post && path === '/api/analyze') {
      const body = await readJson(req);
      if (body.confirmCost !== true) throw new HttpError(428, '请先确认本次分析的模型费用。');
      const model = modelOf(body);
      const reasoning = reasoningOf(body);
      const inputQuestion = validateQuestion(body.question);
      checkSingleAvailable();
      const symbol = await lookup.normalize(shortText(body.symbol, '代码', 32));
      checkSingleAvailable();
      const name = lookup.nameFor(symbol);
      const question = inputQuestion || defaultQuestion(symbol, name);
      const jobId = startJob({ symbol, name, model, question, reasoning });
      reply(202, { jobId, streamUrl: `/api/jobs/${jobId}/stream` });
    } else if (get && path === '/api/watchlist') {
      checkFetchSite(req);
      reply(200, { items: watchlist.items });
    } else if (post && path === '/api/watchlist') {
      const body = await readJson(req);
      const key = await lookup.normalize(shortText(body.symbol, '代码', 32));
      const name = body.name ?? lookup.nameFor(key);
      reply(201, watchlist.add(key, name));
    } else if (post && path === '/api/watchlist/import-tdx') {
      await readJson(req);
      const imported = await readTdxWatchlist(config, redact, executeTdx);
      const items = [];
      for (const { key: symbol, name } of imported) {
        const key = await lookup.normalize(shortText(symbol, '代码', 32));
        items.push({ key, name: name ?? lookup.nameFor(key) });
      }
      reply(200, watchlist.merge(items));
    } else if (req.method === 'PUT' && path === '/api/watchlist/order') {
      const { keys } = await readJson(req);
      if (!Array.isArray(keys) || keys.length !== watchlist.items.length) {
        throw new HttpError(400, '排序须包含全部自选股，每只恰好一次。');
      }
      const canonical = [];
      for (const key of keys) canonical.push(await lookup.normalize(shortText(key, '代码', 32)));
      reply(200, watchlist.reorder(canonical));
    } else if (get && path === '/api/watchlist/quotes') {
      checkFetchSite(req);
      reply(200, await listQuotes());
    } else if (req.method === 'DELETE' && watchlistItem) {
      let key;
      try {
        key = decodeURIComponent(watchlistItem[1]);
      } catch {
        throw new HttpError(400, '代码的 URL 编码无效。');
      }
      reply(200, watchlist.remove(await lookup.normalize(shortText(key, '代码', 32))));
    } else if (post && path === '/api/batch') {
      const body = await readJson(req);
      if (body.confirmCost !== true) throw new HttpError(428, '请先确认本次批量分析的模型费用。');
      const model = modelOf(body);
      const reasoning = reasoningOf(body);
      checkSingleAvailable();
      const symbols = await normalizeSymbols(body.symbols);
      if (!Number.isInteger(body.confirmCount)) throw new HttpError(400, '确认只数须为整数。');
      if (body.confirmCount !== symbols.length) throw new HttpError(400, '确认只数须与去重后的标的数量一致。');
      checkSingleAvailable();
      const names = new Map(watchlist.items.map(({ key, name }) => [key, name]));
      const batch = {
        id: randomUUID(), model, createdAt: new Date().toISOString(), status: 'queued',
        items: symbols.map((symbol) => ({
          symbol, name: names.get(symbol) ?? lookup.nameFor(symbol), jobId: null, status: 'queued',
        })),
      };
      batches.add(batch);
      batchQueue.set(batch.id, { batch, reasoning });
      reply(202, { batchId: batch.id });
      queueMicrotask(advanceBatches);
    } else if (get && path === '/api/batches') {
      checkFetchSite(req);
      reply(200, batches.list());
    } else if (batchRoute && ((get && !batchRoute[2]) || (post && batchRoute[2]))) {
      if (get) checkFetchSite(req);
      const batch = batches.records.get(batchRoute[1]);
      if (!batch) throw new HttpError(404, '未找到批次。');
      if (post) cancelBatch(batch);
      reply(post ? 202 : 200, batch);
    } else if (get && path === '/api/jobs') {
      reply(200, history.list());
    } else {
      const [, id, action] = jobPath.exec(path) ?? [];
      if (get && action === 'stream') checkFetchSite(req);
      const job = history.jobs.get(id);
      if (!job) throw new HttpError(404, '未找到接口或任务。');
      if (get && action === 'stream') {
        await stream(req, res, job);
      } else if (get && !action) {
        const after = intParam(url.searchParams.get('after') ?? '0', 'after', 0);
        const limit = intParam(url.searchParams.get('limit') ?? String(Number.MAX_SAFE_INTEGER), 'limit', 1);
        reply(200, { ...job, events: job.events.slice(after, after + limit) });
      } else if (post && action === 'cancel') {
        if (active?.id !== id) throw new HttpError(409, '任务已结束。');
        active.stop();
        reply(202, { jobId: id, status: 'cancelling' });
      } else if (req.method === 'DELETE' && !action) {
        if (job.meta.status === 'running') throw new HttpError(409, '运行中的任务不能删除。');
        history.delete(id);
        reply(200, { ok: true });
      } else {
        throw new HttpError(404, '未找到接口或任务。');
      }
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) json(res, error.status, { error: redact(error.message) });
      else {
        log(`服务发生错误：${error.message}`);
        json(res, 500, { error: '服务发生错误，请查看控制台。' });
      }
    });
  });
  // Reject protocol upgrades and CONNECT with the same headers as ordinary forbidden requests.
  for (const method of ['upgrade', 'connect']) {
    server.on(method, (req, socket) => {
      const res = new ServerResponse(req);
      res.assignSocket(socket);
      setHeaders(res);
      res.setHeader('Connection', 'close');
      json(res, 403, { error: '禁止协议升级或代理连接。' });
      socket.end();
    });
  }

  async function close() {
    shuttingDown = true;
    for (const { batch } of batchQueue.values()) {
      Object.assign(batch, interrupt(batch));
      saveBatch(batch);
    }
    batchQueue.clear();
    const running = active;
    running?.stop();
    const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await Promise.all([running?.finished, monitor.stop(), daily.stop(), quotes.close(), closed]);
  }

  return {
    server, close,
    async listen() {
      server.listen(config.port, loopback);
      await once(server, 'listening');
      try {
        history = new History(config.data, config.historyMax, redact, log);
        batches = new Batches(config.data, redact, log);
        watchlist = new Watchlist(config.data, lookup, redact, log);
        estimateCost = createEstimator(config, log);
        ready = watchlist.load();
        await ready;
        if (background) { daily.start(); monitor.start(); }
      } catch (error) {
        await close();
        throw error;
      }
      return server.address();
    },
  };
}

export function tradeBackgroundEnabled(platform, port, override) {
  if (override === '0') return false;
  return override === '1' || (platform === 'win32' && port === 8787);
}

async function main() {
  let config;
  try {
    config = readConfig(process.argv.slice(2));
    const background = tradeBackgroundEnabled(process.platform, config.port, process.env.TA_TRADE_BACKGROUND);
    const { listen, close } = createWebUI(config, { background });
    const address = await listen();
    const redact = makeRedactor(config.token);
    console.log(redact(`TradingAgents 网页服务已启动：http://${loopback}:${address.port}/`));
    const stop = () => close().catch((error) => {
      console.error(redact(`关闭服务失败：${error.message}`));
      process.exitCode = 1;
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    const message = error.code === 'EADDRINUSE'
      ? `端口 ${config.port} 已被占用，请用 --port 指定其他端口。`
      : `网页服务启动失败：${error.message}`;
    console.error(makeRedactor(config?.token)(message));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
