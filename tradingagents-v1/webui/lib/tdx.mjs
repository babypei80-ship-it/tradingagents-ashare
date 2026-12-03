import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from './security.mjs';

const executeFile = promisify(execFile);
const maxItems = 500;
const loginHint = '请先打开并登录通达信客户端（量化模拟），再重试。';
const bridgeEnv = new Set([
  'path', 'systemroot', 'windir', 'temp', 'tmp', 'tmpdir', 'userprofile', 'home',
  'appdata', 'localappdata', 'programdata', 'tradingagents_home',
  'systemdrive', 'computername', 'username', 'userdomain', 'pathext',
  'programfiles', 'programfiles(x86)', 'programw6432', 'commonprogramfiles',
  'commonprogramfiles(x86)', 'commonprogramw6432', 'processor_architecture',
  'processor_architew6432', 'number_of_processors', 'os', 'comspec',
  'allusersprofile', 'public', 'homedrive', 'homepath',
  'ta_tdx_dir', 'ta_tdx_dll', 'ta_tdx_tqcenter', 'ta_tdx_cache_dir',
]);

function parse(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

export async function readTdxWatchlist(config, redact, execute = executeFile) {
  const bridge = config.tdxBridge ?? resolve(config.root, 'tdx', 'tdx_bridge.py');
  let data;
  try {
    const { stdout } = await execute(config.tdxPython, ['-B', bridge, 'tq-user-sector'], {
      cwd: config.root, env: tdxEnvironment(), timeout: 20_000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    data = parse(stdout);
  } catch (error) {
    if (error.killed) throw new HttpError(504, `读取通达信自选股超时。${loginHint}`);
    if (error.code === 'ENOENT') throw new HttpError(502, '无法启动通达信桥，请检查 TA_TDX_PYTHON。');
    const detail = parse(error.stdout)?.error;
    if (typeof detail === 'string' && detail.trim()) {
      throw new HttpError(502, redact(detail).trim().slice(0, 300));
    }
    throw new HttpError(502, `无法读取通达信自选股。${loginHint}`);
  }
  if (!Array.isArray(data?.items) || !data.items.every((item) => item && typeof item === 'object' && !Array.isArray(item))) {
    throw new HttpError(502, '通达信桥返回的自选股格式无效。');
  }
  if (data.items.length > maxItems) throw new HttpError(400, '单次最多导入 500 只通达信自选股。');
  return data.items;
}

export function tdxEnvironment() {
  const env = Object.fromEntries(Object.keys(process.env)
    .filter((key) => bridgeEnv.has(key.toLowerCase())).map((key) => [key, process.env[key]]));
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  return env;
}
