import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpError } from './security.mjs';

export function createLookup(root) {
  const fromDist = (file) => import(pathToFileURL(resolve(root, 'repo/dist', file)).href);
  let instrument;
  let capabilities;
  const names = new Map();

  function data() {
    return capabilities ??= Promise.all([fromDist('engine/factory.js'), fromDist('data/router.js')])
      .then(([{ dataProviders }, { route }]) => route(dataProviders({})).capabilities);
  }

  async function normalize(symbol) {
    instrument ??= fromDist('data/instrument-key.js');
    const { parseInstrument, isInstrumentKey, instrumentKey } = await instrument;
    if (!isInstrumentKey(symbol)) throw new HttpError(400, '请输入有效的证券或市场代码。');
    const parsed = parseInstrument(symbol);
    return parsed.kind === 'security' ? parsed.id : instrumentKey(parsed);
  }

  async function search(query) {
    try {
      const { data: instruments, source, notes } = await (await data()).instruments.search(query, undefined);
      const matches = instruments.map(({ key, name, type, serves }) => {
        if (name) {
          names.set(key, name);
          if (names.size > 1000) names.delete(names.keys().next().value);
        }
        return { key, name: name ?? null, type: type ?? null, serves };
      });
      return { query, matches, source, note: notes.join('；') || (matches.length ? null : '没有找到匹配的代码。') };
    } catch (error) {
      if (error.kind === 'not_configured') {
        return {
          query, matches: [{ key: query, name: null, type: null, serves: [] }], source: null,
          note: '当前数据源未配置该市场的代码查询，已按输入原样返回。',
        };
      }
      throw new HttpError(502, `代码查询失败：${error.message}`);
    }
  }

  return { search, normalize, data, nameFor: (key) => names.get(key) ?? null };
}
