export function marketFor(code) {
  if (!/^\d{6}$/.test(code ?? '')) return null;
  if (/^(60|68|5|11|13)/.test(code)) return 'sh';
  if (/^(00|30|399|10|12|15|16|18)/.test(code)) return 'sz';
  if (/^[489]/.test(code)) return 'bj';
  return null;
}

export function legacySymbol(code) {
  const market = marketFor(code);
  return market ? `${code}.${market.toUpperCase()}` : null;
}
