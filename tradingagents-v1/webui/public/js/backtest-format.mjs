const gains = /盈亏(?!比)|回报|收益|回撤|涨跌|年化$|^pnl$|(?:^|_)(?:return|drawdown)$/;
const proportions = /收益(?!.*(?:金额|口径))|回报(?!.*金额)|回撤|胜率|换手率|年化$|(?:^|_)(?:return|drawdown|win_rate|turnover_rate)$/;
const ratios = /夏普|盈亏比|sharpe|profit_loss_ratio/i;
const tradePrice = /(?:价|价格)$|(?:^|_)price$|^stop$/i;
const tradeMoney = /金额|手续费|佣金|税费|(?:^|_)(?:fee|amount|pnl|commission|tax)$/i;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

function asNumber(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value)) ?
    Number(value) : null;
}

function display(text, change) {
  return { text, color: change > 0 ? 'up' : change < 0 ? 'down' : '' };
}

export function metricValue(key, value) {
  if (Array.isArray(value)) {
    const text = value.length === 2 && value.every((part) => typeof part === 'string' && isoDate.test(part)) ?
      value.join(' 至 ') : value.join(' · ');
    return display(text);
  }
  const number = asNumber(value);
  if (number === null) return display(value);
  const change = gains.test(key) ? number : null;
  if (proportions.test(key)) return display((number * 100).toFixed(2) + '%', change);
  if (ratios.test(key)) return display(number.toFixed(3));
  return display(value, change);
}

export function metricRows(metrics, group = '') {
  return Object.entries(metrics).flatMap(([key, value]) => {
    const label = group + key;
    const isRecordList = Array.isArray(value) && value.some((entry) => entry && typeof entry === 'object');
    if (value && typeof value === 'object' && (!Array.isArray(value) || isRecordList)) {
      if (proportions.test(key) && Object.hasOwn(value, '值')) {
        const { 值: number, 起日: start, 止日: end } = value;
        const formatted = metricValue(key, number);
        const period = [start, end].filter(Boolean).join(' 至 ');
        return [[label, { ...formatted, text: [formatted.text, period].filter((part) => part != null && part !== '').join(' · ') }]];
      }
      return metricRows(value, label + ' / ');
    }
    return [[label, metricValue(key, value)]];
  });
}

export function tradeValue(key, value) {
  const number = asNumber(value);
  if (number === null) return display(value);
  if (tradePrice.test(key)) return display(number.toFixed(3));
  const change = gains.test(key) ? number : null;
  if (/盈亏百分比/.test(key)) return display(number.toFixed(2) + '%', change);
  if (tradeMoney.test(key)) return display(number.toFixed(2), change);
  return display(value, change);
}
