const deltaTypes = new Set(['model.text.delta', 'model.reasoning.delta']);
const stages = new Set(['session', 'turn', 'agent', 'model', 'tool', 'plan', 'question', 'notice', 'usage']);
const agentEndings = new Set(['agent.completed', 'agent.failed', 'agent.capped']);

function envelopeOf(line) {
  try {
    const env = JSON.parse(line);
    const id = (value) => typeof value === 'string' && value.length > 0;
    if (env?.v === 1 && Number.isSafeInteger(env.seq) && env.seq >= 0 &&
        id(env.ts) && Number.isFinite(Date.parse(env.ts)) && id(env.session) &&
        ['turn', 'run', 'parent'].every((key) => env[key] === undefined || id(env[key])) &&
        env.event && id(env.event.type) &&
        (!deltaTypes.has(env.event.type) || typeof env.event.text === 'string')) return env;
  } catch {
    // Ordinary lines are kept as output events.
  }
}

export function preview(text, max = 300) {
  return text === null ? null : Array.from(text).slice(0, max).join('');
}

function stageOf(type) {
  const prefix = type.split('.', 1)[0];
  if (stages.has(prefix)) return prefix;
  if (prefix === 'compaction' || prefix === 'memory') return 'session';
  return 'output';
}

function sameDelta(first, next) {
  return deltaTypes.has(first.type) && first.type === next.type && first.agent?.id === next.agent?.id;
}

export function mergedDelta(events) {
  const last = events.at(-1);
  if (events.length === 1) return last;
  return { ...last, data: { ...last.data, text: events.map((event) => event.data.text).join('') } };
}

export class JobEvents {
  constructor(job, redact, { ta, graph, changed }) {
    this.job = job;
    this.redact = redact;
    this.ta = ta;
    this.graph = graph;
    this.changed = changed;
    this.nodes = new Map();
    this.pending = [];
    this.deltaRedactors = new Map();
    this.lastGraph = 0;
    this.hasTurnAnswer = false;
  }

  line(kind, text) {
    const env = kind === 'stdout' ? envelopeOf(text) : undefined;
    if (!env) {
      this.flush();
      this.record(this.event(kind, kind, new Date().toISOString(), null,
        kind === 'error' ? 'error' : 'output', { text: this.redact(text) }));
      return;
    }
    const { event: { type, ...payload }, ...fields } = env;
    const { run, parent, ts, ...other } = this.redact(fields);
    const isDelta = deltaTypes.has(type);
    const safeType = this.redact(type);
    const { text: delta, ...rest } = isDelta ? payload : {};
    const data = {
      ...this.redact(isDelta ? rest : payload),
      envelope: { v: other.v, seq: other.seq, session: other.session, turn: other.turn ?? null },
    };
    if (this.pending.length && (!isDelta || this.pending[0].type !== safeType ||
        this.pending[0].agent?.id !== run || this.pending.length >= 200)) this.flush();
    const agent = this.updateGraph(run, parent, ts, safeType, data);
    const event = this.event('event', safeType, ts, agent, stageOf(safeType), data);
    if (isDelta) {
      event.data.text = delta;
      this.pending.push(event);
      this.deltaTimer ??= setTimeout(() => this.flush(), 200);
    } else {
      if (type === 'turn.completed' && typeof data.answer === 'string') {
        this.job.result = data.answer;
        this.hasTurnAnswer = true;
      }
      if (!this.hasTurnAnswer && type === 'agent.completed' && run && !parent && typeof data.report === 'string') {
        this.job.result = data.report;
      }
      this.record(event);
    }
  }

  event(kind, type, ts, agent, stage, data) {
    const jobId = this.job.meta.id;
    const seq = this.job.events.length + this.pending.length + 1;
    return { id: `${jobId}:${seq}`, jobId, seq, ts, kind, type, agent, stage, data };
  }

  record(event) {
    this.job.events.push(event);
    this.changed();
    this.ta(event);
  }

  flush() {
    clearTimeout(this.deltaTimer);
    this.deltaTimer = undefined;
    if (!this.pending.length) return;
    const events = this.pending;
    this.pending = [];
    const { type, agent } = events[0];
    const key = JSON.stringify([type, agent?.id]);
    if (!this.deltaRedactors.has(key)) this.deltaRedactors.set(key, this.redact.stream());
    const safe = this.deltaRedactors.get(key)(events.map(({ data }) => data.text));
    for (const [index, event] of events.entries()) event.data.text = safe[index];
    this.job.events.push(...events);
    this.changed();
    this.ta(mergedDelta(events));
  }

  updateGraph(run, parent, ts, type, data) {
    if (!run) return null;
    let node = this.nodes.get(run);
    let dirty = false;
    if (!node) {
      node = {
        id: run, name: run, role: null, parentId: parent ?? null, status: 'running',
        startedAt: ts, endedAt: null, report: null, toolCalls: 0,
      };
      this.nodes.set(run, node);
      this.job.graph.nodes.push(node);
      if (parent) this.job.graph.edges.push({ source: parent, target: run });
      dirty = true;
    }
    if (type === 'agent.started') {
      node.name = data.label || data.agent || run;
      node.role = data.tier ?? null;
      node.startedAt = ts;
      dirty = true;
    } else if (agentEndings.has(type)) {
      node.status = type.split('.')[1];
      node.endedAt = ts;
      if (typeof data.report === 'string') node.report = preview(data.report);
      dirty = true;
    } else if (type === 'tool.called') {
      node.toolCalls++;
      dirty = true;
    }
    if (dirty) this.graphChanged();
    const { id, parentId, name, role } = node;
    return { id, parentId, name, role };
  }

  graphChanged() {
    this.graphDirty = true;
    if (this.graphTimer) return;
    const wait = 500 - (Date.now() - this.lastGraph);
    if (wait <= 0) this.flushGraph();
    else this.graphTimer = setTimeout(() => this.flushGraph(), wait);
  }

  flushGraph() {
    clearTimeout(this.graphTimer);
    this.graphTimer = undefined;
    if (!this.graphDirty) return;
    this.graphDirty = false;
    this.lastGraph = Date.now();
    this.graph(this.job.graph);
  }

  finish() {
    this.flush();
    if (endNodes(this.job, this.job.meta.endedAt)) this.graphDirty = true;
    this.flushGraph();
  }
}

export function endNodes(job, endedAt) {
  let changed = false;
  for (const node of job.graph.nodes) {
    if (node.status !== 'running') continue;
    node.status = 'failed';
    node.endedAt = endedAt;
    changed = true;
  }
  return changed;
}

export function* replayEvents(events, after) {
  let pending = [];
  for (let index = after; index < events.length; index++) {
    const event = events[index];
    if (pending.length && (!sameDelta(pending[0], event) || pending.length >= 200 ||
        Date.parse(event.ts) - Date.parse(pending[0].ts) >= 200)) {
      yield mergedDelta(pending);
      pending = [];
    }
    if (deltaTypes.has(event.type)) pending.push(event);
    else yield event;
  }
  if (pending.length) yield mergedDelta(pending);
}
