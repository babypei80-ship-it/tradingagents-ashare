import { createSpider } from './js/spider.mjs';
import { mapWorkflow, STATUS_LABELS } from './js/mapping.mjs';
import { createScreener } from './js/screener.mjs';
import { createHeatmap } from './js/heatmap.mjs';
import { legacySymbol } from './js/market.mjs';
import { createWorkflow } from './js/workflow.mjs';
import { drawChart, price, changeText, marketColor } from './js/chart.mjs';

const el = (id) => document.getElementById(id);
const make = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
};
const jobLabels = {
  running: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消',
  timed_out: '超时', interrupted: '已中断',
};
const batchLabels = { ...jobLabels, queued: '排队中' };
const batchPending = ({ status }) => status === 'queued' || status === 'running';
const usd = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const usageLabels = {
  inputTokens: '输入', outputTokens: '输出', totalTokens: '合计', reasoningTokens: '推理',
  cacheReadTokens: '缓存读取', cacheWriteTokens: '缓存写入', input: '输入', output: '输出', total: '合计',
};
const dates = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const counts = new Intl.NumberFormat('zh-CN');
const timeText = (time) => Number.isFinite(Date.parse(time)) ? dates.format(new Date(time)) : '—';
const elapsed = (start, end) => {
  const seconds = Math.floor((end - Date.parse(start)) / 1000);
  if (!Number.isFinite(seconds)) return '—';
  const safe = Math.max(0, seconds);
  return safe < 60 ? `${safe} 秒` : `${Math.floor(safe / 60)} 分 ${safe % 60} 秒`;
};

let session;
let selection;
let quoteRequest;
let lookupRequest;
let historyRequest = 0;
let viewRequest = 0;
let view;
let source;
let jobs = [];
let selectedNode = 'risk';
let selectedAgent;
let pendingCost;
let submitting = false;
let frame;
let projection = mapWorkflow();
let watchlist = [];
let watchlistBusy = false;
let quotes = new Map();
let quoteRevision = 0;
let refreshingQuotes = false;
const checkedKeys = new Set();
let batch;
let batchJobId;
let pollingBatch = false;
let cancellingBatch = false;

const renderWorkflow = createWorkflow(el('workflow'), (id) => {
  selectedNode = id;
  selectedAgent = undefined;
  updateWorkflow();
});

async function request(path, body, signal, method = 'POST') {
  const options = body === undefined ? { signal } : {
    method, headers: { 'Content-Type': 'application/json', 'X-TA-Token': session.token },
    body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  if (!response.headers.get('Content-Type')?.includes('application/json')) throw new Error(`服务响应异常（${response.status}）。`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）。`);
  return data;
}

function feedback(text = '') {
  el('feedback').textContent = text;
}

const errorText = (error) => error?.message || '操作失败，请重试。';

function action(id, run) {
  el(id).addEventListener('click', () => Promise.resolve().then(run).catch((error) => feedback(errorText(error))));
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  el('theme').textContent = theme === 'cyber' ? '切换太空蓝金' : '切换赛博蜘蛛';
}
const themeKey = 'ta-webui-theme';
try {
  setTheme(localStorage.getItem(themeKey) === 'space' ? 'space' : 'cyber');
} catch {
  setTheme('cyber');
}
action('theme', () => {
  const next = document.documentElement.dataset.theme === 'cyber' ? 'space' : 'cyber';
  setTheme(next);
  try { localStorage.setItem(themeKey, next); } catch { /* 当前页面仍可切换。 */ }
});

const screener = createScreener({
  el, make, request, onSelection: syncButtons,
  addWatchlist: async ({ key, name }) => {
    await updateWatchlist(() => request('/api/watchlist', { symbol: key, name }), false, screener.message);
  },
});

const pages = ['dashboard', 'lday', 'backtests', 'paper', 'workflow', 'screener', 'heatmap'];
function showPage(page, section) {
  for (const name of pages) {
    el(`${name}-page`).hidden = page !== name;
    el(`show-${name}`).setAttribute('aria-pressed', String(page === name && !section));
  }
  for (const name of ['watchlist', 'batch']) {
    el(`show-${name}`).setAttribute('aria-pressed', String(section === name));
  }
}
const spider = createSpider({ request, showPage });

const heatmap = createHeatmap({
  el, make, request,
  openLday: (code, market) => {
    const symbol = market ? `${code}.${market.toUpperCase()}` : legacySymbol(code);
    if (symbol) el('spider-k-input').value = symbol;
    showPage('lday');
    spider.open('lday');
    el('spider-k-input').focus();
  },
});

async function openWorkflow(section) {
  showPage('workflow', section);
  if (section) {
    el('watchlist-panel').open = true;
    const focus = section === 'batch' && !el('batch-start').disabled ? el('batch-start') : el('watchlist-panel').querySelector('summary');
    focus?.focus();
  }
  await workflowReady;
  if (el('workflow-page').hidden) return;
  if (batch && batchPending(batch)) await pollBatch(batch.id);
  if (el('workflow-page').hidden) return;
  if (!view && viewRequest === 0 && jobs.length && !el('symbol').value.trim() && !submitting) {
    await loadHistoryJob(jobs[0].id);
  } else if (selection && !quoteRequest) {
    showQuote(selection);
  }
}

for (const page of ['dashboard', 'lday', 'backtests', 'paper']) {
  action(`show-${page}`, () => {
    showPage(page);
    return spider.open(page);
  });
}
action('show-workflow', () => openWorkflow());
action('show-watchlist', () => openWorkflow('watchlist'));
action('show-batch', () => openWorkflow('batch'));
action('show-screener', async () => {
  showPage('screener');
  await Promise.all([screener.load(), updateWatchlist(() => request('/api/watchlist'))]);
});
action('screener-refresh', screener.load);
action('show-heatmap', async () => {
  showPage('heatmap');
  await heatmap.load();
});

function syncButtons() {
  const batching = batch && batchPending(batch);
  el('start').disabled = !session || submitting || batching || view?.meta.status === 'running' ||
    jobs.some((job) => job.status === 'running');
  el('watchlist-add').disabled = !session || !selection || watchlistBusy;
  el('watchlist-import-tdx').disabled = !session || watchlistBusy || refreshingQuotes;
  el('watchlist-refresh').disabled = refreshingQuotes || watchlistBusy;
  el('batch-start').textContent = `批量分析所选（${checkedKeys.size} 只）`;
  el('batch-start').disabled = !session || submitting || batching || watchlistBusy ||
    !checkedKeys.size || checkedKeys.size > 20;
  el('batch-start').title = checkedKeys.size > 20 ? '每批最多分析 20 只' : '';
  el('batch-cancel').disabled = cancellingBatch;
  const screenerCount = screener.selectedRows().length;
  el('screener-start').textContent = `深入分析（${screenerCount} 只）`;
  el('screener-start').disabled = !session || submitting || batching || !screenerCount || screenerCount > 20;
  el('screener-start').title = screenerCount > 20 ? '每批最多分析 20 只' : '';
  screener.updateWatchlistButtons(Boolean(session) && !watchlistBusy, watchlist.map(({ key }) => key));
}

function watchlistFeedback(message = '') {
  el('watchlist-message').textContent = message;
}

function renderWatchlist() {
  el('watchlist-items').replaceChildren(...watchlist.map((item, index) => {
    const { key, name } = item;
    const row = make('li', null, 'watchlist-item');
    const quote = quotes.get(key) ?? {};
    const label = make('div', null, 'watchlist-label');
    const check = make('input');
    check.type = 'checkbox';
    check.checked = checkedKeys.has(key);
    check.setAttribute('aria-label', `批量分析选择 ${key}`);
    check.addEventListener('change', () => {
      if (check.checked) checkedKeys.add(key);
      else checkedKeys.delete(key);
      syncButtons();
    });
    const nameButton = make('button', [key, name ?? quote.name].filter(Boolean).join(' '), 'watchlist-name');
    nameButton.type = 'button';
    nameButton.addEventListener('click', () => fillSelection({ key, name: name ?? quote.name }));
    label.append(check, nameButton);

    const market = make('div', null, 'watchlist-quote');
    market.append(make('strong', price(quote.close)), make('span', changeText(quote), marketColor(quote.change)),
      make('time', quote.date ?? '—', 'watchlist-date'));
    if (quote.date) market.lastChild.dateTime = quote.date;
    if (quote.source) market.title = quote.source;

    const controls = make('div', null, 'watchlist-actions');
    for (const [caption, offset] of [['上移', -1], ['下移', 1], ['删除', 0]]) {
      const button = make('button', caption);
      button.type = 'button';
      button.setAttribute('aria-label', `${caption} ${key}`);
      button.disabled = !session || watchlistBusy || !watchlist[index + offset];
      button.addEventListener('click', () => {
        if (offset === 0) {
          updateWatchlist(() => request(`/api/watchlist/${encodeURIComponent(key)}`, {}, undefined, 'DELETE'));
          return;
        }
        const keys = watchlist.map(({ key }) => key);
        [keys[index], keys[index + offset]] = [keys[index + offset], keys[index]];
        updateWatchlist(() => request('/api/watchlist/order', { keys }, undefined, 'PUT'));
      });
      controls.append(button);
    }
    row.append(label, market);
    if (quote.error) row.append(make('small', quote.error, 'watchlist-error'));
    row.append(controls);
    return row;
  }));
  syncButtons();
}

function applyWatchlist({ items }) {
  watchlist = items;
  const keys = new Set(items.map(({ key }) => key));
  for (const key of checkedKeys) if (!keys.has(key)) checkedKeys.delete(key);
  for (const key of quotes.keys()) if (!keys.has(key)) quotes.delete(key);
  renderWatchlist();
}

async function updateWatchlist(run, refresh = false, report = watchlistFeedback, message) {
  if (watchlistBusy) return;
  watchlistBusy = true;
  renderWatchlist();
  try {
    const result = await run();
    applyWatchlist(result);
    report(message ? message(result) : (watchlist.length ? '' : '暂无自选股。'));
    if (refresh) refreshWatchlistQuotes();
  } catch (error) {
    report(errorText(error));
  } finally {
    watchlistBusy = false;
    renderWatchlist();
  }
}

async function refreshWatchlistQuotes() {
  const revision = ++quoteRevision;
  refreshingQuotes = true;
  syncButtons();
  watchlistFeedback(watchlist.length ? '正在刷新行情…' : '暂无自选股。');
  try {
    const { items } = await request('/api/watchlist/quotes');
    if (revision !== quoteRevision) return;
    quotes = new Map(items.map((item) => [item.key, item]));
    watchlistFeedback(watchlist.length ? '' : '暂无自选股。');
    renderWatchlist();
  } catch (error) {
    if (revision === quoteRevision) watchlistFeedback(errorText(error));
  } finally {
    if (revision === quoteRevision) {
      refreshingQuotes = false;
      syncButtons();
    }
  }
}

function renderBatch() {
  el('batch-panel').hidden = !batch;
  if (!batch) return;
  const { items, status } = batch;
  const index = items.findIndex(({ status }) => status === 'running');
  const finished = items.filter((item) => !batchPending(item)).length;
  el('batch-progress').textContent = index >= 0
    ? `第 ${index + 1}/${items.length} 只 · ${batchLabels[status]}`
    : `${finished}/${items.length} 只 · ${batchLabels[status]}`;
  el('batch-cancel').hidden = !batchPending(batch);
  el('batch-items').replaceChildren(...items.map(({ symbol, name, status }) =>
    make('li', [symbol, name, batchLabels[status]].filter(Boolean).join(' · '), status)));
  syncButtons();
}

async function pollBatch(id) {
  if (pollingBatch) return;
  pollingBatch = true;
  try {
    const current = await request(`/api/batches/${id}`);
    if (batch && batch.id !== id && batchPending(batch)) return;
    batch = current;
    renderBatch();
    const item = batch.items.find(({ status }) => status === 'running') ??
      batch.items.slice().reverse().find(({ jobId }) => jobId);
    if (!el('workflow-page').hidden && item?.jobId && item.jobId !== batchJobId) {
      await loadHistoryJob(item.jobId, { stream: true });
      batchJobId = item.jobId;
      await refreshHistory();
    }
  } catch (error) {
    feedback(errorText(error));
  } finally {
    pollingBatch = false;
  }
}

function renderHistory() {
  el('jobs').replaceChildren(...jobs.map((job) => {
    const item = make('li');
    const button = make('button', null, 'history-item');
    button.type = 'button';
    button.setAttribute('aria-current', String(job.id === view?.meta.id));
    const line = make('span', null, 'history-line');
    line.append(make('strong', [job.symbol, job.name].filter(Boolean).join(' ')),
      make('span', jobLabels[job.status] ?? '状态未知'));
    button.append(line, make('small', `${timeText(job.startedAt)} · ${job.model.split('/').at(-1)}`));
    button.addEventListener('click', () => loadHistoryJob(job.id).catch((error) => feedback(errorText(error))));
    item.append(button);
    return item;
  }));
  el('history-message').textContent = jobs.length ? '' : '暂无分析记录。';
  el('history-message').hidden = jobs.length > 0;
  syncButtons();
}

async function refreshHistory() {
  const revision = ++historyRequest;
  try {
    const list = await request('/api/jobs');
    if (historyRequest !== revision) return;
    jobs = list;
    renderHistory();
  } catch (error) {
    if (historyRequest !== revision) return;
    el('history-message').hidden = false;
    el('history-message').textContent = errorText(error);
  }
}

function block(container, title, text) {
  const section = make('section', null, 'ins-block');
  section.append(make('h3', title));
  if (text != null) section.append(make('p', text));
  container.append(section);
  return section;
}

function renderInspector() {
  let item = projection.nodes[selectedNode];
  const other = projection.otherAgents.find(({ id }) => id === selectedAgent);
  if (other) item = {
    ...other, title: other.name || other.id,
    source: `真实事件 · 其他智能体运行 ${other.id}。`,
    runs: [other], calls: other.calls.slice(-6).reverse(),
  };
  el('node-title').textContent = item.title;
  const status = el('node-state');
  status.className = `status-pill ${item.status}`;
  status.textContent = STATUS_LABELS[item.status];
  const detail = el('node-detail');
  detail.replaceChildren();
  const facts = make('dl', null, 'ins-facts');
  for (const [label, value] of [
    ['开始', timeText(item.startedAt)], ['结束', timeText(item.endedAt)], ['耗时', '—'], ['工具调用', counts.format(item.toolCount)],
  ]) {
    const valueEl = make('dd', value);
    if (label === '耗时') valueEl.id = 'node-elapsed';
    facts.append(make('dt', label), valueEl);
  }
  detail.append(facts);
  block(detail, '事件来源', item.source);
  if (item.error && !item.runs.some((run) => run.error === item.error)) block(detail, '错误', item.error);
  if (item.calls.length) {
    const section = block(detail, '最近工具调用');
    const list = make('ul', null, 'call-list');
    for (const call of item.calls) {
      const entry = make('li');
      entry.append(make('strong', call.label || call.name));
      entry.append(make('small', [STATUS_LABELS[call.status], call.source, call.asOf].filter(Boolean).join(' · ')));
      const summary = call.error || call.summary;
      if (summary) entry.append(make('p', summary));
      list.append(entry);
    }
    section.append(list);
  }
  for (const run of item.runs) {
    if (!run.report && !run.error && !run.cap) continue;
    const notes = [run.report, run.error, run.cap ? `达到运行限制（${run.cap}）。` : null].filter(Boolean);
    const heading = run.round ? `第 ${run.round} 轮 · ${run.side}` : run.name || run.id;
    block(detail, `${heading} · ${STATUS_LABELS[run.status]}`, notes.join('\n'));
  }
  if (item.id === 'trader' && projection.result && !item.runs.some((run) => run.report === projection.result)) {
    block(detail, '主智能体综合结论', projection.result);
  }

  el('other-section').hidden = !projection.otherAgents.length;
  el('other-agents').replaceChildren(...projection.otherAgents.map((run) => {
    const item = make('li');
    const button = make('button', `${run.name || run.id} · ${STATUS_LABELS[run.status]}`);
    button.type = 'button';
    button.title = run.id;
    button.setAttribute('aria-pressed', String(run.id === selectedAgent));
    button.addEventListener('click', () => {
      selectedAgent = run.id;
      updateWorkflow();
      el('other-agents').querySelector('[aria-pressed="true"]')?.focus();
    });
    item.append(button);
    return item;
  }));
  updateClocks();
}

function updateClocks() {
  const now = Date.now();
  const meta = view?.meta;
  el('elapsed').textContent = meta
    ? elapsed(meta.startedAt, meta.endedAt ? Date.parse(meta.endedAt) : meta.status === 'running' ? now : NaN) : '—';
  const item = projection.otherAgents.find(({ id }) => id === selectedAgent) ?? projection.nodes[selectedNode];
  if (el('node-elapsed')) el('node-elapsed').textContent = elapsed(item.startedAt,
    item.endedAt ? Date.parse(item.endedAt) : item.status === 'running' ? now : NaN);
}

function updateWorkflow() {
  projection = mapWorkflow(view);
  renderWorkflow(projection.nodes, selectedAgent ? undefined : selectedNode);
  renderInspector();
  const meta = view?.meta;
  el('flow-context').textContent = meta
    ? [meta.symbol, meta.name, jobLabels[meta.status]].filter(Boolean).join(' · ') : '等待发起分析';
  el('result').textContent = projection.result || (projection.lastError
    ?? (meta?.status === 'running' ? '分析进行中…' : meta ? '本次任务没有返回结论。' : '等待分析结果。'));
  const usage = Object.entries(projection.usage).map(([key, value]) =>
    make('li', `${usageLabels[key] ?? key} ${counts.format(value)}`));
  el('usage').replaceChildren(...(usage.length ? usage : [make('li', '—')]));
  syncButtons();
}

function scheduleRender() {
  frame ??= requestAnimationFrame(() => {
    frame = undefined;
    updateWorkflow();
  });
}

function watch(url) {
  source?.close();
  const job = view;
  const stream = new EventSource(url);
  source = stream;
  const current = () => source === stream && view === job;
  stream.onopen = () => {
    if (current()) feedback();
  };
  stream.onerror = () => {
    if (current()) feedback(stream.readyState === EventSource.CLOSED
      ? '实时连接已关闭，请从历史记录重新打开任务。' : '实时连接已断开，浏览器将自动重连。');
  };
  for (const type of ['ta', 'graph', 'status', 'done']) {
    stream.addEventListener(type, (message) => {
      if (!current()) return;
      const data = JSON.parse(message.data);
      if (type === 'ta' && data.seq > (job.events.at(-1)?.seq ?? 0)) job.events.push(data);
      if (type === 'graph') job.graph = data;
      if (type === 'status') Object.assign(job.meta, data);
      if (type === 'done') {
        stream.close();
        source = undefined;
        job.meta.status = data.status;
        job.result = data.result;
        feedback();
        refreshHistory();
      }
      scheduleRender();
    });
  }
}

function showView(job) {
  source?.close();
  source = undefined;
  view = job;
  selectedNode = 'risk';
  selectedAgent = undefined;
  updateWorkflow();
  renderHistory();
}

async function loadHistoryJob(id, { stream = false } = {}) {
  const revision = ++viewRequest;
  const job = await request(`/api/jobs/${id}`);
  if (revision !== viewRequest) return;
  if (dialog.open) dialog.close();
  showView(job);
  fillSelection({ key: job.meta.symbol, name: job.meta.name });
  if (session?.models.includes(job.meta.model)) el('model').value = job.meta.model;
  if (stream || job.meta.status === 'running') watch(`/api/jobs/${id}/stream`);
}

function clearQuote() {
  quoteRequest?.abort();
  for (const id of ['latest', 'change', 'quote-source']) el(id).textContent = '';
  el('quote-date').textContent = '—';
  el('quote-date').removeAttribute('datetime');
  el('chart').setAttribute('hidden', '');
  el('chart-price').hidden = true;
  el('quote-message').hidden = false;
}

async function showQuote({ key, name }) {
  clearQuote();
  const controller = new AbortController();
  quoteRequest = controller;
  el('ticker').textContent = [key, name].filter(Boolean).join(' ');
  el('quote-message').textContent = '正在获取日线行情…';
  try {
    const data = await request(`/api/kline?symbol=${encodeURIComponent(key)}&days=60`, undefined, controller.signal);
    if (quoteRequest !== controller || controller.signal.aborted) return;
    const { last, bars } = data;
    if (selection?.key === key) {
      selection = { ...selection, canonicalKey: data.symbol, name: data.name ?? name };
    }
    el('ticker').textContent = [data.symbol, data.name ?? name].filter(Boolean).join(' ');
    el('quote-date').textContent = last.date;
    el('quote-date').dateTime = last.date;
    el('quote-source').textContent = data.source ?? '';
    for (const id of ['latest', 'chart-close']) {
      el(id).textContent = price(last.close);
      el(id).className = marketColor(last.change);
    }
    for (const id of ['change', 'chart-change']) {
      el(id).textContent = changeText(last);
      el(id).className = `${id === 'change' ? 'change ' : ''}${marketColor(last.change)}`;
    }
    const drawn = drawChart(el('chart'), bars);
    el('chart').toggleAttribute('hidden', !drawn);
    el('chart-price').hidden = false;
    el('quote-message').hidden = drawn;
    el('quote-message').textContent = '日线缺少完整的开高低收数据。';
  } catch (error) {
    if (quoteRequest === controller && !controller.signal.aborted) el('quote-message').textContent = errorText(error);
  }
}

function fillSelection(candidate) {
  lookupRequest?.abort();
  el('matches').hidden = true;
  el('symbol').value = candidate.key;
  selection = candidate;
  syncButtons();
  if (!el('workflow-page').hidden) showQuote(candidate);
}

function selectedInstrument() {
  const value = el('symbol').value.trim();
  if (selection?.key === value) return selection;
  // The server validates and canonicalizes every code.
  if (/^[a-z0-9][a-z0-9.:/_-]*$/i.test(value)) return { key: value };
}

async function lookup() {
  const q = el('symbol').value.trim();
  if (!q) throw new Error('请输入证券代码或名称。');
  lookupRequest?.abort();
  const controller = new AbortController();
  lookupRequest = controller;
  const list = el('matches');
  list.hidden = true;
  feedback('正在查询标的…');
  try {
    const data = await request(`/api/lookup?q=${encodeURIComponent(q)}`, undefined, controller.signal);
    if (controller.signal.aborted) return;
    list.replaceChildren(...data.matches.map((candidate) => {
      const item = make('li');
      const button = make('button', [candidate.key, candidate.name].filter(Boolean).join(' '));
      button.type = 'button';
      button.addEventListener('click', () => {
        fillSelection(candidate);
        el('symbol').focus();
        feedback();
      });
      item.append(button);
      return item;
    }));
    list.hidden = !data.matches.length;
    feedback(data.note || (data.matches.length ? '请选择匹配的标的。' : '没有找到匹配的标的。'));
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
}
action('lookup', () => {
  const candidate = selectedInstrument();
  // Codes with an exchange or a leading digit can open the chart directly.
  if (candidate && (selection === candidate || /[:.]|^\d/.test(candidate.key))) {
    fillSelection(candidate);
    feedback();
    return;
  }
  return lookup();
});
el('symbol').addEventListener('input', () => {
  lookupRequest?.abort();
  selection = undefined;
  syncButtons();
  el('matches').hidden = true;
  feedback();
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('.lookup') && event.target !== el('lookup')) el('matches').hidden = true;
});
el('symbol').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') el('matches').hidden = true;
  if (event.key === 'ArrowDown' && !el('matches').hidden) {
    event.preventDefault();
    el('matches').querySelector('button')?.focus();
  }
});

const dialog = el('cost-dialog');

function showCost(data, context, pending) {
  pendingCost = pending;
  el('cost-selection').textContent = context;
  el('cost-notice').textContent = data.notice;
  el('cost-phrase').textContent = data.confirmPhrase;
  const estimate = el('cost-estimate');
  estimate.hidden = !data.estimate;
  if (data.estimate) {
    const { perRunUsd, totalUsd, basis } = data.estimate;
    estimate.textContent = `每只约 ${usd.format(perRunUsd)} 美元 · 总计约 ${usd.format(totalUsd)} 美元\n${basis}。`;
  }
  el('cost-check').checked = false;
  el('cost-submit').disabled = true;
  dialog.showModal();
}

async function openWatchlist() {
  if (!watchlistBusy) await updateWatchlist(() => request('/api/watchlist'), true);
}

el('watchlist-panel').addEventListener('toggle', () => {
  if (el('watchlist-panel').open) openWatchlist();
});
action('watchlist-refresh', openWatchlist);
action('watchlist-import-tdx', () => updateWatchlist(
  () => request('/api/watchlist/import-tdx', {}), false, watchlistFeedback,
  ({ added, skipped }) => `已从通达信导入 ${added} 只，跳过 ${skipped} 只。`,
));
action('watchlist-add', () => {
  if (!selection || !session) return;
  const { key, canonicalKey, name } = selection;
  return updateWatchlist(() => request('/api/watchlist', { symbol: canonicalKey ?? key, name }), true);
});
function watchlistSelection() {
  return watchlist.filter(({ key }) => checkedKeys.has(key));
}

async function confirmBatch(button, model, selectedRows, fromScreener = false) {
  if (button.disabled || dialog.open) return;
  const items = selectedRows();
  const symbols = items.map(({ key }) => key);
  const body = { symbols, model: model.value };
  submitting = true;
  syncButtons();
  try {
    const data = await request('/api/cost-check', body);
    if (el(fromScreener ? 'screener-page' : 'workflow-page').hidden) return;
    const current = selectedRows().map(({ key }) => key);
    if (symbols.join(',') !== current.join(',') || model.value !== body.model || (batch && batchPending(batch))) return;
    const names = new Map(items.map(({ key, name }) => [key, name]));
    showCost(data, `${data.count} 只 · ${data.model}`, { body, count: data.count, fromScreener, names });
  } catch (error) {
    (fromScreener ? screener.message : feedback)(errorText(error));
  } finally {
    submitting = false;
    syncButtons();
  }
}

action('batch-start', () => confirmBatch(el('batch-start'), el('model'), watchlistSelection));
action('screener-start', () => confirmBatch(el('screener-start'), el('screener-model'), screener.selectedRows, true));
action('batch-cancel', async () => {
  if (!batch || !batchPending(batch) || cancellingBatch) return;
  const { id } = batch;
  cancellingBatch = true;
  syncButtons();
  try {
    await request(`/api/batches/${id}/cancel`, {});
    await pollBatch(id);
  } finally {
    cancellingBatch = false;
    syncButtons();
  }
});

el('analysis-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (el('start').disabled || dialog.open) return;
  const candidate = selectedInstrument();
  if (!candidate) {
    try { await lookup(); } catch (error) { feedback(errorText(error)); }
    return;
  }
  const model = el('model').value;
  const body = { symbol: candidate.key, model };
  submitting = true;
  syncButtons();
  try {
    const data = await request('/api/cost-check', body);
    if (el('symbol').value.trim() !== body.symbol || el('model').value !== model) return;
    showCost(data, [body.symbol, candidate.name, model].filter(Boolean).join(' · '), { body, candidate });
  } catch (error) {
    feedback(errorText(error));
  } finally {
    submitting = false;
    syncButtons();
  }
});
el('cost-check').addEventListener('change', () => {
  el('cost-submit').disabled = !el('cost-check').checked;
});
dialog.addEventListener('close', () => {
  pendingCost = undefined;
  el('cost-check').checked = false;
  el('cost-submit').disabled = true;
});
action('cost-cancel', () => dialog.close());
action('cost-submit', async () => {
  if (!dialog.open || !pendingCost || !el('cost-check').checked || submitting) return;
  const { body, candidate, count, fromScreener, names } = pendingCost;
  submitting = true;
  ++viewRequest;
  dialog.close();
  syncButtons();
  feedback('正在启动分析…');
  try {
    if (count !== undefined) {
      const { batchId } = await request('/api/batch', { ...body, confirmCost: true, confirmCount: count });
      if (fromScreener) {
        showPage('workflow');
        el('show-workflow').focus();
      }
      batch = { id: batchId, status: 'queued',
        items: body.symbols.map((symbol) => ({ symbol, name: names.get(symbol), status: 'queued' })) };
      renderBatch();
      feedback();
      await pollBatch(batchId);
      return;
    }
    const { jobId, streamUrl } = await request('/api/analyze', { ...body, confirmCost: true });
    showView({ meta: { id: jobId, symbol: body.symbol, name: candidate.name, status: 'running' }, events: [] });
    fillSelection(candidate);
    watch(streamUrl);
    await refreshHistory();
  } catch (error) {
    (fromScreener ? screener.message : feedback)(errorText(error));
    if (fromScreener) feedback();
  } finally {
    submitting = false;
    syncButtons();
  }
});

updateWorkflow();
spider.open('dashboard');
setInterval(() => {
  if (view?.meta.status === 'running') updateClocks();
}, 1000);
setInterval(() => {
  if (!source && jobs.some(({ status }) => status === 'running')) refreshHistory();
}, 5000);
setInterval(() => {
  if (batch && batchPending(batch)) pollBatch(batch.id);
}, 2000);
const workflowReady = request('/api/session').then(async (data) => {
  session = data;
  for (const modelId of ['model', 'screener-model']) {
    const select = el(modelId);
    select.replaceChildren(...data.models.map((model) => new Option(model, model)));
    select.value = data.defaultModel;
    select.disabled = false;
  }
  renderWatchlist();
  syncButtons();
  const batches = await request('/api/batches');
  const current = batches.find(({ status }) => status === 'running') ?? batches.slice().reverse().find(batchPending);
  if (current) {
    batch = current;
    renderBatch();
    await pollBatch(current.id);
  }
}).catch((error) => feedback(errorText(error))).then(refreshHistory);
