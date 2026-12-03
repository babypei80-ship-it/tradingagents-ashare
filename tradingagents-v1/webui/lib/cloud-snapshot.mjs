import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const maxBytes = 1024 * 1024;
const maxAgeMs = 600000;
export const defaultCloudStaleMs = 30000;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function timestamp(value) {
  if (typeof value !== 'string') return null;
  const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const match = iso.exec(value);
  if (!match || match[0] !== value || !Number.isFinite(Date.parse(value))) return null;
  const day = new Date(match[1]);
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === match[1] ? value : null;
}

const symlink = { exists: true, parseResult: 'symlink', reason: '云端快照不能是符号链接。' };

async function readSnapshot(path, noFollowFlag) {
  let exists = null;
  try {
    if (!noFollowFlag && (await lstat(path)).isSymbolicLink()) return symlink;
    // Inspect and read the same open file even if the producer replaces its path.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag);
    exists = true;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxBytes) {
        return { exists, parseResult: 'structure', reason: '云端快照须为不超过 1 MB 的普通文件。' };
      }
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > maxBytes) return { exists, parseResult: 'structure', reason: '云端快照超过 1 MB。' };
      let payload;
      try {
        payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
      } catch {
        return { exists, parseResult: 'corrupt', reason: '云端快照 JSON 无法解析。' };
      }
      const fetchedAt = timestamp(payload?.fetched_at);
      if (!isObject(payload) || !isObject(payload.data) || !fetchedAt) {
        return { exists, parseResult: 'structure', reason: '云端快照缺少有效的 data 或带时区的 fetched_at。' };
      }
      const validAge = Number.isSafeInteger(payload.age_ms) && payload.age_ms >= 0;
      const ageMsAbnormal = validAge && payload.age_ms > maxAgeMs;
      const ageMs = validAge && !ageMsAbnormal ? payload.age_ms : null;
      return { exists, parseResult: 'ok',
        snapshot: { data: payload.data, fetchedAt, pulledAt: timestamp(payload.pulled_at), ageMs, ageMsAbnormal } };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (noFollowFlag && error.code === 'ELOOP') return symlink;
    return error.code === 'ENOENT' || error.code === 'ENOTDIR'
      ? { exists: false, parseResult: 'missing', reason: '云端快照文件不存在。' }
      : { exists, parseResult: 'structure', reason: '云端快照文件无法读取。' };
  }
}

export function createCloudSnapshot(path, staleMs = defaultCloudStaleMs,
    { retryWait = wait, noFollowFlag = constants.O_NOFOLLOW ?? 0 } = {}) {
  let previous;
  let pending;
  async function load() {
    let result = await readSnapshot(path, noFollowFlag);
    // Only a corrupt first read starts recovery. Any failed retry can reuse the last good snapshot.
    const retry = result.parseResult === 'corrupt';
    if (retry) {
      await retryWait(50);
      result = await readSnapshot(path, noFollowFlag);
    }
    if (result.snapshot) previous = result.snapshot;
    if (retry && !result.snapshot && previous) {
      return { ...result, snapshot: previous, usedCache: true };
    }
    return result;
  }
  return {
    file: basename(path),
    read() {
      pending ??= load().finally(() => { pending = undefined; });
      return pending;
    },
    status(result, now, inSession) {
      const { fetchedAt = null, pulledAt = null, ageMs = null, ageMsAbnormal = false } = result?.snapshot ?? {};
      const ageMsInvalid = fetchedAt !== null && ageMs === null && !ageMsAbnormal;
      const fetchedDelay = fetchedAt === null ? null : Math.max(0, +now - Date.parse(fetchedAt));
      // pulled_at uses the local cloud desktop clock. fetched_at and age_ms come from the server.
      const localDelay = pulledAt === null ? null : +now - Date.parse(pulledAt) + (ageMs ?? 0);
      const delayMs = fetchedDelay === null ? null : Math.max(fetchedDelay, localDelay ?? 0);
      // An over-limit age forces stale=true, which disables cloudLive and excludes the price from alerts.
      const stale = delayMs === null ? null : ageMsAbnormal || (inSession && (ageMsInvalid || delayMs > staleMs));
      const usedCache = result?.usedCache ?? false;
      const detail = [
        usedCache ? `${result.reason.replace(/。$/, '')}，使用上次有效快照` : null,
        ageMsAbnormal ? '云端快照 age_ms 异常' : null,
        ageMsInvalid ? `云端快照 age_ms 缺失或无效${inSession ? '，按过期处理' : ''}` : null,
      ].filter(Boolean).join('，');
      let reason = result?.reason ?? (result ? null : '当前行情适配器未启用云端快照。');
      if (detail) {
        reason = stale ? `行情延迟 · ${detail}（延迟 ${Math.ceil(delayMs / 1000)} 秒）` : `${detail}。`;
      } else if (stale) {
        reason = '云端快照已过期。';
      }
      return { available: fetchedAt !== null, fetchedAt, pulledAt, delayMs, stale, usedCache,
        ageMsAbnormal, ageMsInvalid, reason };
    },
  };
}
