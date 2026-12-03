import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapWorkflow } from '../public/js/mapping.mjs';

const start = '2026-11-29T10:00:00.000Z';
const end = '2026-11-29T10:00:05.000Z';
const main = { id: 't1.main', parentId: null, name: '主智能体' };
const child = (name, i = 1) => ({ id: `t1.${name}.${i}`, parentId: main.id, name: `报告：${name}` });
const event = (type, agent, data, ts = start) => ({ type, agent, data, ts });
const enter = (agent, name) => event('agent.started', agent, { agent: name });
const finish = (agent, type, data = {}) => event(type, agent, data, end);
const call = (agent, id, name, kind, args = {}) =>
  event('tool.called', agent, { call: id, kind, name, label: `标签 ${name}`, args });
const done = (agent, call, summary = '成功') =>
  event('tool.completed', agent, { call, summary, source: '示例来源', asOf: '2026-11-27' }, end);

test('工具按真实种类和运行 ID 归位，技能加载不触发辩论', () => {
  const macro = child('macro');
  const inputs = [
    enter(main, 'main'), enter(macro, 'macro'),
    call(main, 'a', 'quote', 'data'), done(main, 'a'),
    call(macro, 'a', 'statements', 'data'),
    call(main, 'b', 'indicators', 'compute'), done(main, 'b'),
    call(main, 'c', 'technicals', 'data'), done(main, 'c'),
    call(main, 'd', 'comps', 'data'), done(main, 'd'),
    call(main, 'e', 'news', 'data'), done(main, 'e'),
    call(macro, 'f', 'macro_series', 'data'), done(macro, 'f'),
    call(main, 'g', 'use_skill', 'control', { name: 'other' }), done(main, 'g'),
  ];
  const { nodes } = mapWorkflow({ events: inputs });
  assert.equal(nodes.market.status, 'completed');
  assert.equal(nodes.market.calls[0].summary, '成功');
  assert.equal(nodes.market.calls[0].asOf, '2026-11-27');
  assert.equal(nodes.financial.status, 'running');
  assert.equal(nodes.factors.toolCount, 1);
  assert.equal(nodes.macro.toolCount, 3);
  assert.equal(nodes.debate.status, 'waiting');
  assert.equal(nodes.sentiment.status, 'waiting');

  const review = call(main, 'h', 'use_skill', 'control', { name: 'thesis-review' });
  assert.equal(mapWorkflow({ events: [...inputs, review, done(main, 'h')] }).nodes.debate.status, 'waiting');
});

test('并行或重复运行、工具失败、未调用状态可重放', () => {
  const quant = child('quant', 1);
  const secondQuant = child('quant', 2);
  const equity = child('equity', 3);
  const unknown = child('custom', 4);
  const events = [
    enter(main, 'main'), enter(quant, 'quant'), enter(secondQuant, 'quant'), enter(equity, 'equity'),
    enter(unknown, 'custom'), finish(unknown, 'agent.completed', { report: '完整自定义报告' }),
    finish(quant, 'agent.capped', { cap: 'steps', report: '阶段性报告' }),
    call(equity, 'a', 'filings', 'data'),
    finish(equity, 'tool.failed', { call: 'a', error: { message: '资料不可用' } }),
  ];
  assert.equal(mapWorkflow({ events }).nodes.quant.status, 'running');
  const endedEvents = [
    ...events, finish(secondQuant, 'agent.completed', { report: '完整报告' }),
    finish(equity, 'agent.completed', { report: '基本面报告' }),
    finish(main, 'agent.capped', { cap: 'tokens' }),
    finish(null, 'turn.completed', { answer: '部分结论', usage: { inputTokens: 20, outputTokens: 4 } }),
  ];
  const { nodes, result, otherAgents } = mapWorkflow({ events: endedEvents, meta: { status: 'completed', endedAt: end } });
  assert.equal(nodes.quant.status, 'failed');
  assert.equal(nodes.quant.runs[0].report, '阶段性报告');
  assert.equal(nodes.quant.runs[1].report, '完整报告');
  assert.equal(nodes.equity.status, 'completed');
  assert.equal(nodes.financial.status, 'failed');
  assert.equal(nodes.financial.calls[0].error, '资料不可用');
  assert.equal(nodes.financial.endedAt, end);
  assert.equal(nodes.trader.status, 'failed');
  assert.equal(result, '部分结论');
  assert.equal(nodes.risk.status, 'unused');
  assert.equal(nodes.sentiment.status, 'unused');
  assert.equal(nodes.debate.status, 'unused');
  assert.deepEqual(otherAgents.map(({ id, report }) => [id, report]), [[unknown.id, '完整自定义报告']]);
});

test('用量快照覆盖前序增量，终态优先，图快照可补全详情', () => {
  const events = [
    enter(main, 'main'),
    event('model.step.completed', main, { usage: { inputTokens: 4, outputTokens: 2 }, setAside: { inputTokens: 1 } }),
    event('usage.updated', null, { usage: { inputTokens: 5, outputTokens: 2 } }),
    event('model.step.completed', main, { usage: { inputTokens: 2, cacheReadTokens: 1 } }),
  ];
  assert.deepEqual(mapWorkflow({ events: events.slice(0, 2) }).usage, { inputTokens: 5, outputTokens: 2 });
  assert.deepEqual(mapWorkflow({ events }).usage, { inputTokens: 7, outputTokens: 2, cacheReadTokens: 1 });
  const graph = { nodes: [{ id: main.id, status: 'completed', startedAt: start, endedAt: end, report: '图中的报告', toolCalls: 3 }] };
  const ended = mapWorkflow({ events: [...events, finish(null, 'turn.completed',
    { answer: '最终答复', usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } })], graph });
  assert.equal(ended.nodes.trader.status, 'completed');
  assert.equal(ended.nodes.trader.toolCount, 3);
  assert.equal(ended.nodes.trader.runs[0].report, '图中的报告');
  assert.equal(ended.result, '最终答复');
  assert.equal(ended.usage.totalTokens, 13);
  assert.equal(mapWorkflow({ events, graph, meta: { status: 'completed' } }).result, '图中的报告');
});

test('情绪工具映射及多空报告按轮次显示，失败重跑留在当前轮', () => {
  const sentiment = child('sentiment');
  const bull = child('bull', 2);
  const failedBear = child('bear', 3);
  const bear = child('bear', 4);
  const secondBull = child('bull', 5);
  const secondBear = child('bear', 6);
  const sentimentCall = call(sentiment, 's1', 'sentiment', 'data');
  assert.equal(mapWorkflow({ events: [sentimentCall] }).nodes.sentiment.status, 'running');
  const events = [
    enter(sentiment, 'sentiment'), sentimentCall, done(sentiment, 's1'),
    finish(sentiment, 'agent.completed', { report: '情绪报告' }),
    enter(bull, 'bull'), finish(bull, 'agent.completed', { report: '首轮多方' }),
    enter(failedBear, 'bear'), finish(failedBear, 'agent.failed', { error: { message: '失败' } }),
    enter(bear, 'bear'), finish(bear, 'agent.completed', { report: '首轮空方' }),
    enter(secondBull, 'bull'), finish(secondBull, 'agent.completed', { report: '次轮多方' }),
    enter(secondBear, 'bear'),
  ];
  assert.equal(mapWorkflow({ events }).nodes.debate.status, 'running');
  const { nodes } = mapWorkflow({
    events: [...events, finish(secondBear, 'agent.completed', { report: '次轮空方' })],
    meta: { status: 'completed' },
  });
  assert.equal(nodes.sentiment.status, 'completed');
  assert.equal(nodes.sentiment.toolCount, 1);
  assert.equal(nodes.sentiment.runs[0].report, '情绪报告');
  assert.equal(nodes.debate.status, 'failed');
  assert.deepEqual(nodes.debate.runs.map(({ round, side, report }) => [round, side, report]), [
    [1, '看多', '首轮多方'], [1, '看空', undefined], [1, '看空', '首轮空方'],
    [2, '看多', '次轮多方'], [2, '看空', '次轮空方'],
  ]);
});

test('个股诊断和风控卫士按运行归集同名数据调用，风控单独显示', () => {
  const diagnosis = child('diagnosis', 5);
  const riskguard = child('riskguard', 8);
  const risk = child('risk', 9);
  const events = [
    enter(diagnosis, 'diagnosis'), call(diagnosis, 'a', 'tdx_diagnostics', 'data'),
    done(diagnosis, 'a', '已找到通达信报告'),
    finish(diagnosis, 'agent.completed', { report: '诊断报告' }),
    call(riskguard, 'a', 'tdx_diagnostics', 'data'),
  ];
  const live = mapWorkflow({ events }).nodes;
  assert.equal(live.diagnosis.status, 'completed');
  assert.equal(live.diagnosis.toolCount, 1);
  assert.equal(live.riskguard.status, 'running');
  assert.equal(live.risk.status, 'waiting');

  events.push(
    enter(riskguard, 'riskguard'),
    finish(riskguard, 'tool.failed', { call: 'a', error: { message: '行情文件缺失' } }),
    finish(riskguard, 'agent.completed', { report: '数据不足' }),
    enter(risk, 'risk'), finish(risk, 'agent.completed', { report: '综合风控报告' }),
  );
  const { nodes } = mapWorkflow({ events, meta: { status: 'completed' } });
  assert.equal(nodes.riskguard.status, 'failed');
  assert.equal(nodes.riskguard.calls[0].error, '行情文件缺失');
  assert.equal(nodes.diagnosis.calls[0].summary, '已找到通达信报告');
  assert.equal(nodes.risk.status, 'completed');
  assert.equal(nodes.risk.toolCount, 0);
  const unused = mapWorkflow({
    events: [call(main, 'b', 'tdx_diagnostics', 'data')], meta: { status: 'completed' },
  }).nodes;
  assert.equal(unused.diagnosis.status, 'unused');
  assert.equal(unused.riskguard.status, 'unused');
});
