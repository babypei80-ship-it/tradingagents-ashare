export const NODE_DEFINITIONS = {
  market: { title: '行情数据源', caption: '日线 · 报价',
    source: '真实事件 · data 工具 quote、price_history、markets、corporate_actions、find_instrument、screen。' },
  financial: { title: '财报数据源', caption: '财务 · 公司资料',
    source: '真实事件 · data 工具 statements、filings、filing_section、profile、estimates、ownership。' },
  factors: { title: '因子计算', caption: '计算工具 · 近似',
    source: '近似 · 1.0.1 无独立因子步骤，此处显示 kind=compute 的工具调用。' },
  quant: { title: '市场分析师', caption: '走势与量能', source: '真实事件 · quant 子智能体运行及其工具调用。' },
  equity: { title: '基本面分析师', caption: '估值与盈利', source: '真实事件 · equity 子智能体运行及其工具调用。' },
  macro: { title: '宏观/新闻分析师', caption: '宏观与报道',
    source: '真实事件 · macro 子智能体运行。详情也收录其他运行中的 news、article、macro_series 调用。' },
  sentiment: { title: '情绪分析师', caption: '情绪研究',
    source: '真实事件 · sentiment 子智能体运行和 sentiment 数据工具调用。' },
  diagnosis: { title: '个股诊断', caption: '基本面 · 估值 · 趋势',
    source: '真实事件 · diagnosis 子智能体运行及其 tdx_diagnostics 数据工具调用。' },
  debate: { title: '多空辩论', caption: '多空评估',
    source: '真实事件 · bull、bear 子智能体运行，按轮次展示报告。' },
  riskguard: { title: '风控卫士', caption: '个股风险初筛',
    source: '真实事件 · riskguard 子智能体运行及其 tdx_diagnostics 数据工具调用。' },
  risk: { title: '风控', caption: '风险评估', source: '真实事件 · risk 子智能体运行及其工具调用。' },
  trader: { title: '交易员', caption: '主智能体综合',
    source: '主智能体综合结论，非独立交易员，不下单。状态来自 main 运行及 turn.completed，结论来自 answer 或顶层 agent.completed 的 report。' },
};

export const STATUS_LABELS = {
  completed: '已完成', running: '进行中', waiting: '等待', unused: '本次未调用',
  failed: '失败', capped: '失败（达到限制）',
};

const toolGroups = {
  market: new Set(['quote', 'price_history', 'markets', 'corporate_actions', 'find_instrument', 'screen']),
  financial: new Set(['statements', 'filings', 'filing_section', 'profile', 'estimates', 'ownership']),
  macro: new Set(['news', 'article', 'macro_series']),
  sentiment: new Set(['sentiment']),
};
const agentNodes = new Set(['quant', 'equity', 'macro', 'sentiment', 'diagnosis', 'riskguard', 'risk']);
const diagnosticsNodes = new Set(['diagnosis', 'riskguard']);
const debateSides = { bull: '看多', bear: '看空' };
const endings = new Set(['agent.completed', 'agent.failed', 'agent.capped']);
const turnEndings = new Set(['turn.completed', 'turn.failed', 'turn.cancelled']);
const toolEndings = new Set(['tool.completed', 'tool.failed']);
const isFailed = ({ status }) => status === 'failed' || status === 'capped';
const errorText = (error) => typeof error === 'string' ? error : error?.message;

function addUsage(previous, next) {
  const result = { ...previous };
  for (const [name, count] of Object.entries(next ?? {})) {
    if (Number.isFinite(count)) result[name] = (result[name] ?? 0) + count;
  }
  return result;
}

function kindForTool({ kind, name }) {
  if (kind === 'compute') return 'factors';
  if (kind === 'data') return Object.keys(toolGroups).find((key) => toolGroups[key].has(name));
}

function summarize(items, terminal, fallbackEnd) {
  const times = (key) => items.map((item) => item[key]).filter(Boolean).sort();
  const inProgress = items.some(({ status }) => status === 'running');
  let status;
  if (inProgress && !terminal) status = 'running';
  else if (items.some(isFailed) || inProgress) status = 'failed';
  else if (items.length) status = 'completed';
  else status = terminal ? 'unused' : 'waiting';
  return {
    status, startedAt: times('startedAt')[0] ?? null,
    endedAt: status === 'running' || !items.length ? null
      : inProgress ? fallbackEnd ?? times('endedAt').at(-1) ?? null : times('endedAt').at(-1) ?? null,
  };
}

/** Project normalized events and the server graph onto the fixed workflow. Inputs are read-only. */
export function mapWorkflow({ events = [], graph = {}, meta = {}, result = null } = {}) {
  const runs = new Map();
  const calls = new Map();
  let turn;
  let turnStart;
  let usage = {};
  let finalUsage;
  let lastAnswer;
  let lastError;
  const ensureRun = (agent) => {
    if (!runs.has(agent.id)) {
      runs.set(agent.id, { ...agent, status: 'running', calls: [] });
    }
    return runs.get(agent.id);
  };
  for (const { type, ts, agent, data = {} } of events) {
    if (type === 'turn.started') turnStart = ts;
    if (type === 'agent.started' && agent?.id) {
      Object.assign(ensureRun(agent), { agent: data.agent, startedAt: ts });
    }
    if (endings.has(type) && agent?.id) {
      Object.assign(ensureRun(agent), { endedAt: ts, status: type.split('.')[1],
        report: data.report, error: errorText(data.error), cap: data.cap });
    }
    const callKey = JSON.stringify([agent?.id, data.call]);
    if (type === 'tool.called' && data.call != null && !calls.has(callKey)) {
      const call = { name: data.name, label: data.label, kind: data.kind,
        status: 'running', startedAt: ts };
      calls.set(callKey, call);
      if (agent?.id) {
        const run = ensureRun(agent);
        if (agent.parentId && data.kind === 'data' && data.name === 'tdx_diagnostics') {
          run.agent ??= /\.(diagnosis|riskguard)\.\d+$/.exec(run.id)?.[1];
        }
        run.calls.push(call);
      }
    }
    if (toolEndings.has(type) && calls.has(callKey)) {
      Object.assign(calls.get(callKey), { status: type.split('.')[1], endedAt: ts,
        summary: data.summary, source: data.source, asOf: data.asOf, error: errorText(data.error) });
    }
    if (type === 'model.step.completed') usage = addUsage(addUsage(usage, data.usage), data.setAside);
    if (type === 'usage.updated' && data.usage) usage = addUsage({}, data.usage);
    if (type === 'turn.completed') {
      lastAnswer = data.answer;
      if (data.usage) finalUsage = addUsage({}, data.usage);
    }
    if (turnEndings.has(type)) {
      turn = { status: type === 'turn.completed' ? 'completed' : 'failed', startedAt: turnStart,
        endedAt: ts, error: errorText(data.error) };
    }
    if (type === 'error') lastError = data.text;
  }

  const terminal = (!!meta.status && meta.status !== 'running') || !!turn;
  const endedAt = meta.endedAt ?? turn?.endedAt;
  const parents = new Map((graph.edges ?? []).map(({ source, target }) => [target, source]));
  for (const snapshot of graph.nodes ?? []) {
    const run = ensureRun(snapshot);
    run.parentId ??= snapshot.parentId ?? parents.get(run.id);
    run.startedAt ??= snapshot.startedAt;
    run.report ??= snapshot.report;
    run.name ??= snapshot.name;
    run.agent ??= /\.([a-z][a-z0-9_-]*)\.\d+$/.exec(run.id)?.[1];
    if (terminal && run.status === 'running' && snapshot.status !== 'running') {
      run.status = snapshot.status;
      run.endedAt = snapshot.endedAt;
    }
    run.toolCount = Math.max(snapshot.toolCalls ?? 0, run.calls.length);
  }
  for (const run of runs.values()) {
    if (terminal && run.status === 'running') Object.assign(run, { status: 'failed', endedAt });
  }
  for (const call of calls.values()) {
    if (terminal && call.status === 'running') Object.assign(call, { status: 'failed', endedAt });
  }

  const toolsByNode = {};
  for (const call of calls.values()) {
    const key = kindForTool(call);
    if (key) (toolsByNode[key] ??= []).push(call);
  }
  const runsByNode = {};
  const otherAgents = [];
  for (const run of runs.values()) {
    const main = !run.parentId && (run.agent === 'main' || /\.main$/.test(run.id));
    if (main) (runsByNode.trader ??= []).push(run);
    else if (run.parentId && Object.hasOwn(debateSides, run.agent)) (runsByNode.debate ??= []).push(run);
    else if (run.parentId && agentNodes.has(run.agent)) (runsByNode[run.agent] ??= []).push(run);
    else otherAgents.push({ ...run, toolCount: run.toolCount ?? run.calls.length });
  }

  let round = 1;
  for (const run of runsByNode.debate ?? []) {
    run.round = round;
    run.side = debateSides[run.agent];
    if (run.agent === 'bear' && ['completed', 'capped'].includes(run.status) && run.report) round++;
  }

  const nodes = {};
  const callOrder = new Map([...calls.values()].map((call, index) => [call, index]));
  for (const [id, definition] of Object.entries(NODE_DEFINITIONS)) {
    const agentRuns = runsByNode[id] ?? [];
    const toolCalls = toolsByNode[id] ?? [];
    const useRuns = id === 'sentiment' ? agentRuns.length > 0
      : agentNodes.has(id) || id === 'debate' || id === 'trader';
    const evidence = diagnosticsNodes.has(id)
      ? [...agentRuns, ...agentRuns.flatMap(({ calls }) =>
        calls.filter(({ kind, name }) => kind === 'data' && name === 'tdx_diagnostics'))]
      : useRuns ? agentRuns : toolCalls;
    const timing = summarize(id === 'trader' && turn ? [...evidence, turn] : evidence, terminal, endedAt);
    const details = [...new Set([...toolCalls, ...agentRuns.flatMap((run) => run.calls)])]
      .sort((a, b) => callOrder.get(b) - callOrder.get(a));
    const toolCount = details.length + agentRuns.reduce((count, run) =>
      count + (run.toolCount ?? run.calls.length) - run.calls.length, 0);
    nodes[id] = {
      ...definition, ...timing, id, calls: details.slice(0, 6), toolCount, runs: agentRuns,
      error: id === 'trader' ? turn?.error : undefined,
    };
  }
  return {
    nodes, otherAgents, usage: finalUsage ?? usage, lastError,
    result: result ?? lastAnswer ?? runsByNode.trader?.slice().reverse().find(({ report }) => report)?.report ?? null,
  };
}
