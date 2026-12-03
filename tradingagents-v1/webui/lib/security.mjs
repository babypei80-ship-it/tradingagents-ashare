import { timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function shortText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Array.from(value.trim()).length > max) {
    throw new HttpError(400, `${label}须为 1 至 ${max} 字符的文本。`);
  }
  return value.trim();
}

export function setHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
}

export function checkRequest(req, port, token) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host)) throw new HttpError(403, 'Host 不受信任。');
  if (req.method === 'OPTIONS') throw new HttpError(403, '禁止跨源预检。');
  if (req.method === 'GET') return;
  if (!hosts.some((host) => `http://${host}` === req.headers.origin)) {
    throw new HttpError(403, 'Origin 缺失或不受信任。');
  }
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, '请求须使用 application/json。');
  }
  const actual = Buffer.from(req.headers['x-ta-token'] ?? '');
  const expected = Buffer.from(token);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new HttpError(403, 'X-TA-Token 缺失或无效。');
  }
}

export function checkFetchSite(req) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, '该接口仅允许同源读取。');
  }
}

export async function readJson(req) {
  const maxBytes = 32768;
  const chunks = [];
  let size = 0;
  // Keep the socket open long enough to send a JSON 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw new HttpError(413, '请求体太大。');
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Invalid JSON and non-object bodies share the same response.
  }
  throw new HttpError(400, '请求体须为 JSON 对象。');
}
