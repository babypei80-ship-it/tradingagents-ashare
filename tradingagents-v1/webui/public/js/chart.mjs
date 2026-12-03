import { svgElement } from './workflow.mjs';

const number = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const price = (value) => Number.isFinite(value) ? number.format(value) : '—';
const signed = (value) => `${value > 0 ? '+' : ''}${price(value)}`;
export const changeText = ({ change, changePct }) => !Number.isFinite(change) ? '—'
  : `${signed(change)}${Number.isFinite(changePct) ? `  ${signed(changePct)}%` : ''}`;
export const marketColor = (value) => value > 0 ? 'up' : value < 0 ? 'down' : 'flat';

export function drawChart(svg, bars) {
  svg.replaceChildren();
  const candles = bars.filter((bar) => [bar.open, bar.high, bar.low, bar.close].every(Number.isFinite));
  if (!candles.length) return false;
  const min = Math.min(...candles.map(({ low }) => low));
  const range = Math.max(...candles.map(({ high }) => high)) - min;
  const y = (value) => range ? 5 + (1 - (value - min) / range) * 59 : 34;
  for (const lineY of [5, 25, 45, 64]) {
    svg.append(svgElement('line', { x1: 0, x2: 300, y1: lineY, y2: lineY, class: 'gridline' }));
  }
  const step = 300 / bars.length;
  const width = Math.min(9, step * .7);
  for (const [index, bar] of bars.entries()) {
    const { open, high, low, close, date, volume } = bar;
    if (![open, high, low, close].every(Number.isFinite)) continue;
    const x = (index + .5) * step;
    const group = svgElement('g', { class: `candle ${marketColor(close - open)}` });
    const title = svgElement('title');
    title.textContent = `${date} 开 ${price(open)} 高 ${price(high)} 低 ${price(low)} 收 ${price(close)} 量 ${volume ?? '—'}`;
    group.append(title, svgElement('line', { x1: x, x2: x, y1: y(high), y2: y(low) }),
      svgElement('rect', { x: x - width / 2, y: Math.min(y(close), y(open)),
        width, height: Math.max(1, Math.abs(y(close) - y(open))), 'stroke-width': 0 }));
    svg.append(group);
  }
  const dates = bars.length === 1 ? [bars[0].date] : [bars[0].date, bars.at(-1).date];
  for (const [i, date] of dates.entries()) {
    const label = svgElement('text', { x: i ? 299 : 1, y: 81, 'text-anchor': i ? 'end' : 'start', class: 'chart-label' });
    label.textContent = date;
    svg.append(label);
  }
  return true;
}
