const mask = '[已打码]';
const sensitive = /^(api[_-]?key|token|secret|password|authorization|x-ta-token)$/i;
const envSecret = /(KEY|TOKEN|SECRET|PASSWORD)/i;
const assignment = /((?:"(?:api[_-]?key|token|secret|password|authorization|x-ta-token)"|'(?:api[_-]?key|token|secret|password|authorization|x-ta-token)'|\b(?:api[_-]?key|token|secret|password|authorization|x-ta-token))\s*[:=]\s*)(\[已打码\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer[ \t]+)?[^\s,;}&\]]+)/gi;

export function makeRedactor(token, env = process.env) {
  const secrets = new Set(token ? [token] : []);
  for (const [name, value] of Object.entries(env)) {
    if (envSecret.test(name) && typeof value === 'string' && value.length >= 8) secrets.add(value);
  }
  const literals = [...secrets].sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const patterns = [
    assignment,
    /\bBearer[ \t]+(\[已打码\]|[^\s"',;}&\]]+)/gi,
    /sk-[a-z\d_-]{16,}/gi,
    ...(literals.length ? [new RegExp(literals.join('|'), 'g')] : []),
  ];

  const carryLimit = Math.max(512, ...[...secrets].map((value) => value.length + 8));

  function ranges(text, streaming) {
    const matches = [];
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (match.at(-1) === mask) continue;
        const prefix = pattern === assignment ? match[1].length
          : match[1] ? match[0].length - match[1].length : 0;
        matches.push([match.index + prefix, match.index + match[0].length]);
      }
    }
    if (streaming) {
      // Hide a credential value in progress before publishing the next time slice.
      const shortKey = /\bsk-[a-z\d_-]{1,15}$/i.exec(text);
      if (shortKey) matches.push([shortKey.index, text.length]);
      const openQuote = /(?:api[_-]?key|token|secret|password|authorization|x-ta-token)["']?\s*[:=]\s*((["'])(?:(?!\2)[^\r\n])+)$/i.exec(text);
      if (openQuote) matches.push([text.length - openQuote[1].length, text.length]);
      for (const value of secrets) {
        for (let length = Math.min(value.length - 1, text.length); length >= 8; length--) {
          if (!text.endsWith(value.slice(0, length))) continue;
          matches.push([text.length - length, text.length]);
          break;
        }
      }
    }
    matches.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const range of matches) {
      const last = merged.at(-1);
      if (last && range[0] < last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push(range);
    }
    return merged;
  }

  function redactPieces(pieces, streaming = false) {
    const matches = ranges(pieces.join(''), streaming);
    const boundary = streaming ? pieces[0].length : -1;
    let offset = 0;
    let index = 0;
    return pieces.map((piece) => {
      if (!piece) return '';
      const end = offset + piece.length;
      let cursor = offset;
      let output = '';
      while (index < matches.length && matches[index][0] < end) {
        const [start, stop] = matches[index];
        if (start >= offset) output += piece.slice(cursor - offset, start - offset) + mask;
        else if (offset === boundary) output += mask;
        cursor = stop;
        if (stop > end) break;
        index++;
      }
      if (cursor < end) output += piece.slice(cursor - offset);
      offset = end;
      return output;
    });
  }

  function redact(value) {
    if (typeof value === 'string') return redactPieces([value])[0];
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        redact(key), sensitive.test(key) ? mask : redact(child),
      ]));
    }
    return value;
  }

  function stream() {
    let previous = '';
    return (pieces) => {
      const start = previous;
      previous = (start + pieces.join('')).slice(-carryLimit);
      return redactPieces([start, ...pieces], true).slice(1);
    };
  }

  return Object.assign(redact, { pieces: redactPieces, stream });
}
