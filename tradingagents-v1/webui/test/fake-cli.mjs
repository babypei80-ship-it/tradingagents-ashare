import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

if (process.env.TA_WEBUI_TEST_COUNT) appendFileSync(process.env.TA_WEBUI_TEST_COUNT, '1\n');
const args = process.argv.slice(2);
assert.ok(args.includes('--json') && args.includes('-p'));
const question = args[args.indexOf('-p') + 1];
const model = args[args.indexOf('--model') + 1];
assert.ok(question && model);
if (process.env.TA_ALLOW_MODEL !== '1' || question === 'FAKE_COST_GUARD') process.exit(3);

if (process.env.TA_WEBUI_TEST_REPLAY) {
  const fixture = readFileSync(process.env.TA_WEBUI_TEST_REPLAY, 'utf8');
  for (const [seq, line] of fixture.trim().split(/\r?\n/).entries()) {
    const envelope = JSON.parse(line);
    assert.equal(envelope.seq, seq);
    if (envelope.event.type === 'tool.called' && envelope.event.name === 'tdx_diagnostics') {
      assert.match(envelope.run, /\.(diagnosis|riskguard)\.\d+$/);
      assert.equal(envelope.event.kind, 'data');
    }
    if (envelope.event.model) envelope.event.model = model;
    if (envelope.event.type === 'turn.started') envelope.event.question = question;
    envelope.ts = new Date().toISOString();
    console.log(JSON.stringify(envelope));
    await delay(50);
  }
} else {
  await runLegacyFixture();
}

async function runLegacyFixture() {
  const main = 't1.main';
  const equity = 't1.equity.1';
  const markets = 't1.markets.2';
  const usage = { inputTokens: 12, outputTokens: 7, reasoningTokens: 3 };
  let seq = 0;
  function emit(event, run, parent) {
    console.log(JSON.stringify({
      v: 1, seq: seq++, ts: new Date().toISOString(), session: 'fake-session',
      ...(event.type === 'session.started' ? {} : { turn: 't1' }), run, parent, event,
    }));
  }

  emit({ type: 'session.started', model, version: '1.0.1' });
  emit({ type: 'turn.started', question, mode: 'auto' });
  emit({ type: 'agent.started', agent: 'main', tier: 'deep', model }, main);
  if (question === 'FAKE_WAIT' || question === 'FAKE_TREE') {
    if (question === 'FAKE_TREE') {
      const grandchild = spawn(process.execPath, ['-e', [
        "process.on('SIGTERM', () => {});",
        "console.log('子进程就绪');",
        'setInterval(() => {}, 1000);',
      ].join(' ')], { stdio: ['ignore', 'inherit', 'inherit'] });
      grandchild.on('error', (error) => { throw error; });
    }
    await new Promise((resolve) => setTimeout(resolve, 60000));
  }

  emit({ type: 'agent.started', agent: 'equity', label: '基本面', tier: 'quick', model, call: 'c1' }, equity, main);
  emit({ type: 'tool.called', call: 'c2', name: 'statements', label: '财务报表',
    kind: 'data', args: { symbol: 'XSHG:600519', apiKey: 'structured-fake-secret' } }, equity, main);
  emit({ type: 'tool.completed', call: 'c2', summary: '找到报表', chars: 42, source: 'Fake' }, equity, main);
  emit({ type: 'model.text.delta', text: '研究' }, equity, main);
  emit({ type: 'model.text.delta', text: '完成。' }, equity, main);
  emit({ type: 'model.reasoning.delta', text: 'sk-' }, equity, main);
  emit({ type: 'model.reasoning.delta', text: 'Z'.repeat(40) }, equity, main);
  emit({ type: 'model.step.completed', finish: 'stop', usage }, equity, main);
  emit({ type: 'usage.updated', usage });
  emit({ type: 'agent.completed', report: '基本面报告' }, equity, main);
  emit({ type: 'agent.started', agent: 'markets', tier: 'quick', model, call: 'c3' }, markets, main);
  emit({ type: 'agent.capped', cap: 'steps', report: '市场报告摘要' }, markets, main);
  console.log(`sk-${'a'.repeat(40)} Bearer fake-bearer-value api_key=fake-key-value`);
  console.log('普通输出');
  console.error(`诊断行 ${process.env.TA_WEBUI_TEST_SECRET} ${process.env.TA_WEBUI_TEST_TOKEN}`);
  emit({ type: 'agent.completed', report: '主智能体报告' }, main);
  emit({ type: 'turn.completed', answer: '最终结论：持有。', usage, durationMs: 100 });
}
