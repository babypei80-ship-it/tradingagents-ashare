import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { performance } from 'node:perf_hooks';
import { HttpError } from './security.mjs';
import { tdxEnvironment } from './tdx.mjs';

const marker = '@@TA-JSON@@ ';
const maxBuffer = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const gbk = new TextDecoder('gbk');
const children = new Set();
const errors = {
  timeout: '通达信桥读取行情超时。',
  buffer: '通达信桥输出超过缓冲区上限。',
  launch: '无法启动通达信桥，请检查 Python 和桥接脚本配置。',
  exit: '通达信桥异常退出。',
  format: '通达信桥返回的行情格式无效，未找到协议 JSON 行。',
  query: '通达信未返回有效行情，请确认量化模拟客户端已启动并登录。',
  legacy: '通达信桥版本不支持 tq-serve。',
  closed: '通达信桥已关闭。',
};

export async function withinQuoteBudget(run, deadline) {
  let timer;
  try {
    return await Promise.race([run, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(502, errors.timeout)), deadline - performance.now());
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function killChildren() {
  for (const child of children) child.kill('SIGKILL');
}

function trackedSpawn(file, args, options) {
  const child = spawn(file, args, options);
  if (!children.size) process.once('exit', killChildren);
  children.add(child);
  child.once('close', () => {
    children.delete(child);
    if (!children.size) process.removeListener('exit', killChildren);
  });
  return child;
}

function decode(value) {
  if (!value || typeof value === 'string') return value ?? '';
  try {
    return utf8.decode(value);
  } catch {
    return gbk.decode(value);
  }
}

function protocol(line) {
  try {
    const data = JSON.parse(line.startsWith(marker) ? line.slice(marker.length) : line);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function summary(line, redact) {
  if (line.length > 4096) return '[长行已省略]';
  const clean = line.replace(/(?:[a-z]:[\\/]|\\\\|(?<!\w)\/)[^\r\n"'<>|]*/gi, '[路径]');
  return redact(clean)
    .replace(/(\b[\w.-]*(?:key|token|password|secret|authorization|credential)[\w.-]*["']?\s*[:=]).*/gi, '$1[已打码]')
    .replace(/(\b[\w.-]+["']?\s*[:=]\s*)(?:\[已打码\]|"[^"]*"|'[^']*'|(?:Bearer\s+)?[^\s,;}\]]+)/gi, '$1[已打码]')
    .replace(/\bBearer\s+\S+|\bsk-[\w-]+/gi, '[已打码]')
    .replace(/(?:[a-z]:[\\/]|\\\\|(?<!\w)\/)[^\r\n"'<>|]*/gi, '[路径]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120);
}

function diagnostics(redact) {
  const value = { unparsedLineCount: 0, unparsedLines: [] };
  return { value, add(line) {
    if (!line.trim()) return;
    value.unparsedLineCount++;
    if (value.unparsedLines.length < 5) value.unparsedLines.push(summary(line, redact));
  } };
}

function readOneshot(stdout, stderr, diag) {
  const lines = decode(stdout).split(/\r?\n/);
  let marked;
  let plain;
  for (const line of lines) {
    const payload = protocol(line);
    if (payload?.source === 'tdx-tq' || payload && Object.hasOwn(payload, 'error')) {
      if (line.startsWith(marker)) marked ??= payload;
      else plain ??= payload;
    } else diag.add(line);
  }
  for (const line of decode(stderr).split(/\r?\n/)) diag.add(line);
  return marked ?? plain;
}

function executeBridge(file, args, options, onChild) {
  return new Promise((resolve, reject) => {
    const child = trackedSpawn(file, args, { cwd: options.cwd, env: options.env, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] });
    onChild(child);
    const chunks = [[], []];
    const lengths = [0, 0];
    let failure;
    function abort(code) {
      if (failure) return;
      failure = { code };
      child.kill('SIGKILL');
    }
    const timer = setTimeout(() => abort('ETIMEDOUT'), options.timeout);
    for (const [index, stream] of [child.stdout, child.stderr].entries()) {
      stream.on('data', (chunk) => {
        if (failure) return;
        lengths[index] += chunk.length;
        if (lengths[index] > maxBuffer) abort('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        else chunks[index].push(chunk);
      });
    }
    child.once('error', (error) => { failure ??= { code: error.code }; });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      const [stdout, stderr] = chunks.map((parts) => Buffer.concat(parts));
      const result = { stdout, stderr, exitCode, signal };
      if (failure || exitCode !== 0) reject({ ...result, ...failure });
      else resolve(result);
    });
  });
}

// A line may span chunks, including a split UTF-8 character. Retain only one bounded partial line.
function readLines(stream, receive, overflow) {
  let parts = [];
  let length = 0;
  function flush() {
    if (length) receive(decode(Buffer.concat(parts, length)).replace(/\r$/, ''));
    parts = [];
    length = 0;
  }
  stream.on('data', (chunk) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      length += part.length;
      if (length > maxBuffer) {
        parts = [];
        length = 0;
        overflow();
        return;
      }
      parts.push(part);
      if (end < 0) return;
      flush();
      start = end + 1;
    }
  });
  stream.on('end', flush);
}

function payloadError(payload) {
  return typeof payload?.error === 'string' && payload.error.includes('超时') || payload?.errorCode === 'timeout'
    ? 'timeout' : 'query';
}

function errorDetail(payload) {
  const detail = payload?.error;
  const login = '请先打开并登录通达信客户端（量化模拟），再重试。';
  return typeof detail === 'string' && (
    detail === login || detail === '通达信插件调用失败。' + login ||
    detail === '通达信插件调用超时。' + login ||
    /^未找到通达信插件 (?:tqcenter\.py|TPythClient\.dll)，请检查安装目录或 TA_TDX_(?:TQCENTER|DLL)。$/.test(detail) ||
    /^通达信插件 DLL 是 (?:32|64) 位，当前 Python 是 (?:32|64) 位，请安装 (?:32|64) 位 Python 或使用 (?:32|64) 位版本的通达信。$/.test(detail)
  ) ? ' ' + detail : '';
}

export function createTqBridge(config, bridge, {
  execute, redact = (line) => line, platform = process.platform, clock = Date.now, idleMs = 60000,
} = {}) {
  const timeout = config.quotes.timeoutMs;
  const startupTimeout = Math.max(timeout, 15000);
  const inner = (ms) => String(Math.max(ms - 1500, 1) / 1000);
  const persistent = platform === 'win32' && config.quotes.bridgeMode !== 'oneshot';
  const options = { cwd: config.root, env: { ...tdxEnvironment(), TA_BRIDGE_MARKER: '1' },
    timeout, encoding: 'buffer', killSignal: 'SIGKILL', windowsHide: true, maxBuffer };

  // Remove actual values of the allowed child environment from log summaries as well.
  const envValues = [...new Set(Object.values(options.env).filter((value) => value.length > 1))]
    .sort((a, b) => b.length - a.length);
  const scrub = (line) => envValues.reduce(
    (value, secret) => value.replaceAll(secret, '[已打码]'), redact(line),
  );

  let last = { mode: persistent ? 'persistent' : 'oneshot', elapsedMs: null, exitCode: null, signal: null,
    timedOut: false, unparsedLineCount: 0, unparsedLines: [], lastError: null };
  let lastDiag;
  let current;
  let oneshotChild;
  let closed = false;
  let legacy = false;
  let starts = 0;
  let failures = 0;
  let retryAt = 0;
  let fallbackReason;
  let nextId = 0;
  let tail = Promise.resolve();

  function record(mode, started, diag, outcome = {}, reason, detail = '') {
    lastDiag = diag.value;
    last = { mode, elapsedMs: Math.round(performance.now() - started),
      exitCode: Number.isInteger(outcome.exitCode) ? outcome.exitCode : null,
      signal: typeof outcome.signal === 'string' && /^SIG[A-Z0-9]+$/.test(outcome.signal) ? outcome.signal : null,
      timedOut: reason === 'timeout', ...diag.value, lastError: reason ? errors[reason] + detail : null };
  }

  async function oneshot(symbols, deadline) {
    const started = performance.now();
    const limit = Math.min(timeout, Math.floor(deadline - started));
    if (limit <= 0) throw new HttpError(502, errors.timeout);
    const diag = diagnostics(scrub);
    let outcome;
    let reason;
    try {
      const args = ['-B', bridge, 'tq-snapshot', ...symbols, '--timeout', inner(limit)];
      const attempt = { ...options, timeout: limit };
      outcome = execute ? await withinQuoteBudget(execute(config.tdxPython, args, attempt), started + limit) :
        await executeBridge(config.tdxPython, args, attempt, (child) => { oneshotChild = child; });
    } catch (error) {
      outcome = error;
      if (error instanceof HttpError && error.message === errors.timeout) reason = 'timeout';
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reason = 'buffer';
      else if (error.code === 'ETIMEDOUT' || error.killed) reason = 'timeout';
      else if (typeof error.code === 'string') reason = 'launch';
      else if (Number.isInteger(error.code) || Number.isInteger(error.exitCode) || error.signal) reason = 'exit';
    } finally {
      oneshotChild = undefined;
    }
    const payload = readOneshot(outcome?.stdout, outcome?.stderr, diag);
    if (!reason) {
      if (payload && Object.hasOwn(payload, 'error')) reason = payloadError(payload);
      else if (!payload) reason = 'format';
      else if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) reason = 'query';
    } else if (reason === 'exit' && payload && Object.hasOwn(payload, 'error') && payloadError(payload) === 'timeout') {
      reason = 'timeout';
    }
    const detail = errorDetail(payload) ||
      (reason === 'exit' && payload && Object.hasOwn(payload, 'error') ? ' ' + errors.query : '');
    record('oneshot', started, diag, { ...outcome, exitCode: outcome?.exitCode ??
      (Number.isInteger(outcome?.code) ? outcome.code : null) }, reason, detail);
    if (reason) {
      throw new HttpError(502, last.lastError);
    }
    return payload;
  }

  function retire(state = current, failed = false) {
    if (!state) return;
    if (!state.retirement) {
      state.retirement = failed ? 'failure' : 'idle';
      clearTimeout(state.idleTimer);
      state.child.stdin.end('{"op":"exit"}\n');
      state.exitTimer = setTimeout(() => state.stop('closed'), 500);
    }
    return state.done;
  }

  function start(inSession) {
    const child = trackedSpawn(config.tdxPython,
      ['-B', bridge, 'tq-serve', '--timeout', inner(timeout), '--startup-timeout', inner(startupTimeout)],
      { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const state = { child, inSession, ready: false, unknown: false, diag: diagnostics(scrub) };
    starts++;
    current = state;

    function fail(reason) {
      state.reason ??= reason;
      if (state.child.exitCode === null && state.child.signalCode === null) state.child.kill('SIGKILL');
    }
    state.stop = fail;
    function ignore(line) {
      if (/invalid choice.*tq-serve|(?:unknown|unrecognized) (?:sub)?command|未知子命令/i.test(line)) state.unknown = true;
      state.diag.add(line);
    }
    readLines(child.stdout, (line) => {
      const request = state.request;
      const payload = line.startsWith(marker) && protocol(line);
      if (!request || !payload || payload.id !== request.id ||
          !(payload.source === 'tdx-tq' || Object.hasOwn(payload, 'error'))) {
        ignore(line);
        return;
      }
      if (state.reason || state.retirement) return;
      if (payloadError(payload) === 'timeout') {
        // The bridge exits itself after reporting a timeout. Keep the outer deadline as a kill fallback.
        request.reason = 'timeout';
        request.detail = errorDetail(payload);
        return;
      }
      state.request = undefined;
      clearTimeout(request.timer);
      const reason = Object.hasOwn(payload, 'error') || !payload.data ||
        typeof payload.data !== 'object' || Array.isArray(payload.data) ? 'query' : undefined;
      record('persistent', request.started, state.diag, {}, reason, errorDetail(payload));
      if (reason) {
        failures++;
        retryAt = clock() + Math.min(1000 * 2 ** (failures - 1), 30000);
        retire(state, true);
        request.reject(new HttpError(502, last.lastError));
      } else {
        state.ready = true;
        failures = 0;
        state.idleTimer = setTimeout(() => retire(state), idleMs);
        state.idleTimer.unref();
        request.resolve(payload);
      }
    }, () => fail('buffer'));
    readLines(child.stderr, ignore, () => fail('buffer'));

    // A legacy bridge can close stdin before its argparse error reaches stdout.
    child.stdin.on('error', () => {});
    child.once('error', () => { state.reason = 'launch'; });
    child.once('exit', () => { state.exiting = true; });
    state.done = new Promise((resolve) => child.once('close', (exitCode, signal) => {
      const request = state.request;
      clearTimeout(request?.timer);
      clearTimeout(state.idleTimer);
      clearTimeout(state.exitTimer);
      if (current === state) current = undefined;
      const expected = closed || state.retirement;
      const reason = request?.reason ?? state.reason ?? (state.unknown ? 'legacy' : 'exit');
      if (!expected) {
        if (reason === 'legacy') legacy = true;
        failures++;
        retryAt = clock() + Math.min(1000 * 2 ** (failures - 1), 30000);
        record('persistent', request?.started ?? state.started, state.diag, { exitCode, signal }, reason, request?.detail);
      }
      request?.reject(new HttpError(502, expected ? errors.closed : last.lastError));
      resolve();
    }));
    return state;
  }

  async function fallback(symbols, deadline) {
    try {
      return await oneshot(symbols, deadline);
    } finally {
      if (fallbackReason) last = { ...last, fallbackReason };
    }
  }

  async function requestSnapshot(symbols, inSession, deadline) {
    function checkBudget() {
      if (closed || !inSession()) throw new HttpError(502, errors.closed);
      if (performance.now() >= deadline) throw new HttpError(502, errors.timeout);
    }
    checkBudget();
    if (current && !current.inSession()) retire(current);
    if (current?.exiting || current?.reason || current?.retirement) {
      await withinQuoteBudget(current.done, deadline);
      checkBudget();
    }
    if (!persistent || legacy || (failures >= 3 && clock() < retryAt)) return fallback(symbols, deadline);
    if (!current && clock() < retryAt) throw new HttpError(502, last.lastError ?? errors.exit);
    const state = current ?? start(inSession);
    clearTimeout(state.idleTimer);
    state.started = performance.now();
    state.diag = diagnostics(scrub);
    try {
      const payload = await new Promise((resolve, reject) => {
        const id = ++nextId;
        const limit = Math.min(state.ready ? timeout : startupTimeout, deadline - state.started);
        const timer = setTimeout(() => state.stop('timeout'), limit);
        state.request = { id, resolve, reject, timer, started: state.started };
        state.child.stdin.write(JSON.stringify({ id, op: 'snapshot', codes: symbols }) + '\n');
      });
      fallbackReason = undefined;
      return payload;
    } catch (error) {
      if (!(legacy || failures >= 3)) throw error;
      checkBudget();
      fallbackReason = error.message;
      if (state.retirement) await withinQuoteBudget(state.done, deadline);
      checkBudget();
      return fallback(symbols, deadline);
    }
  }

  return {
    budgetMs: startupTimeout + timeout,
    snapshot(symbols, inSession = () => true, deadline = performance.now() + startupTimeout + timeout) {
      const run = tail.then(() => requestSnapshot(symbols, inSession, deadline));
      tail = run.catch(() => {});
      return withinQuoteBudget(run, deadline);
    },
    retire,
    debug() {
      return { ...last, ...lastDiag, unparsedLines: [...(lastDiag?.unparsedLines ?? [])],
        python: summary(win32.basename(config.tdxPython), scrub),
        restarts: Math.max(0, starts - 1) };
    },
    async close() {
      closed = true;
      oneshotChild?.kill('SIGKILL');
      await retire();
      await tail;
    },
  };
}
