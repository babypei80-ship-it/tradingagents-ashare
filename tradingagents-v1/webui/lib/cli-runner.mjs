import { spawn } from 'node:child_process';
import { extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const windows = process.platform === 'win32';

function command({ cli, root }) {
  if (cli) {
    return extname(cli).toLowerCase() === '.mjs' ? [process.execPath, resolve(cli)] : [cli];
  }
  return windows
    ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'run.ps1')]
    : [join(root, 'run.sh')];
}

function runTaskkill(pid, report) {
  return new Promise((resolve) => {
    const killer = spawn('taskkill.exe', ['/T', '/F', '/PID', String(pid)], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.on('error', (error) => report(`无法运行 taskkill：${error.message}`));
    killer.on('close', resolve);
  });
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

export function runCli(config, { question, model, reasoning, confirmCost }, { line, error, done }, launch = spawn) {
  const [file, ...args] = command(config);
  args.push('-p', question, '--json', '--model', model);
  if (reasoning) args.push('--reasoning', reasoning);
  const env = { ...process.env };
  // Windows treats environment names case-insensitively.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'TA_ALLOW_MODEL') delete env[key];
  }
  if (confirmCost === true) env.TA_ALLOW_MODEL = '1';

  const child = launch(file, args, {
    env, shell: false, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stopStatus;
  let stopping;
  let spawnFailed = false;
  let closed = false;
  const timer = setTimeout(() => stop('timed_out'), config.timeout);

  function stop(status = 'cancelled') {
    if (closed || stopStatus) return;
    stopStatus = status;
    if (!child.pid) return;
    if (windows) {
      stopping = runTaskkill(child.pid, error).then((code) => {
        if (code && child.exitCode === null && child.signalCode === null) {
          error(`taskkill 结束子进程树失败（退出码 ${code}）。`);
          child.kill();
        }
      });
      return;
    }
    try {
      if (killGroup(child.pid, 'SIGTERM')) {
        stopping = new Promise((resolve) => setTimeout(resolve, 1000))
          .then(() => killGroup(child.pid, 'SIGKILL'))
          .catch((failure) => error(failure.message));
      }
    } catch (failure) {
      error(failure.message);
      child.kill('SIGKILL');
    }
  }

  for (const kind of ['stdout', 'stderr']) {
    const stream = child[kind];
    stream.on('error', (failure) => error(`读取 ${kind} 失败：${failure.message}`));
    createInterface({ input: stream, crlfDelay: Infinity }).on('line', (value) => line(kind, value));
  }
  child.on('error', (failure) => {
    spawnFailed = true;
    error(`无法执行分析 CLI：${failure.message}`);
  });
  const finished = new Promise((resolve) => {
    child.on('close', async (exitCode) => {
      closed = true;
      clearTimeout(timer);
      await stopping;
      if (exitCode === 3) error('被费用保护拒绝。请确认启动包装和本次费用授权。');
      if (stopStatus === 'timed_out') error('分析超时，已终止 CLI。');
      done(stopStatus ?? (exitCode === 0 && !spawnFailed ? 'completed' : 'failed'), exitCode, spawnFailed);
      resolve();
    });
  });
  return { stop, finished };
}
