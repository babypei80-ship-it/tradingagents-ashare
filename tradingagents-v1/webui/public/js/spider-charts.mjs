import * as LightweightCharts from '/vendor/lightweight-charts/lightweight-charts.standalone.production.mjs';

const { AreaSeries, CandlestickSeries, HistogramSeries, LineSeries, createChart, createSeriesMarkers } = LightweightCharts;
const numericPriceAxesSupported = typeof LightweightCharts.version === 'function' && LightweightCharts.version() === '5.3.0';

const up = '#FF3333';
const down = '#39FF14';
const numberFont = 'Consolas, "Cascadia Mono", monospace';
const averages = { 5: '#FFD166', 10: '#F783AC', 20: '#B781FF', 60: '#00FFFF', 200: '#FF91CC' };
const chartOptions = {
  autoSize: true,
  layout: {
    attributionLogo: false,
    background: { color: '#0A0A0F' },
    textColor: '#AAAAAA',
    fontFamily: '"Microsoft YaHei UI", "PingFang SC", sans-serif',
    panes: { separatorColor: '#46233F', separatorHoverColor: '#FF007F' },
  },
  grid: { vertLines: { color: '#20202C' }, horzLines: { color: '#20202C' } },
  rightPriceScale: { borderColor: '#46233F' },
  timeScale: { borderColor: '#46233F', minBarSpacing: 0.3 },
};

const charts = new WeakMap();
const candleSeries = new WeakMap();
const numericAxes = new WeakSet();

function useNumericPriceAxes(chart) {
  if (!numericPriceAxesSupported) return;
  // This Lightweight Charts version shares one font across time and price axes.
  // The outer table cells of each pane hold its two price-axis canvases.
  for (const pane of chart.panes()) {
    const row = pane.getHTMLElement();
    if (!row) continue;
    for (const canvas of row.querySelectorAll(':scope > :is(td:first-child, td:last-child) canvas')) {
      const context = canvas.getContext('2d');
      if (!context || numericAxes.has(context)) continue;
      numericAxes.add(context);
      for (const method of ['measureText', 'fillText']) {
        const render = context[method].bind(context);
        context[method] = (text, ...args) => {
          if (!/\d/.test(text)) return render(text, ...args);
          const previous = context.font;
          context.font = previous.replace(/(\d+(?:\.\d+)?px\s+).+$/, `$1${numberFont}`);
          try {
            return render(text, ...args);
          } finally {
            context.font = previous;
          }
        };
      }
    }
  }
}

export function clearChart(container) {
  charts.get(container)?.remove();
  charts.delete(container);
  candleSeries.delete(container);
}

export function updatePriceLines(container, rules) {
  const series = candleSeries.get(container);
  if (!series) return;
  for (const line of series.priceLines()) series.removePriceLine(line);
  const levels = new Map();
  for (const rule of rules) {
    const prices = [rule.price ?? rule.low, rule.high].filter(Number.isFinite);
    for (const price of prices) {
      if (levels.get(price)?.triggered && !rule.triggered) continue;
      levels.set(price, rule);
    }
  }
  for (const [price, rule] of levels) {
    series.createPriceLine({ price, color: rule.triggered ? up : rule.type === 'stop_below' ? '#FF9900' : '#00FFFF',
      lineWidth: rule.triggered ? 2 : 1, lineStyle: 2, title: rule.type === 'stop_below' ? '止损' : '参考' });
  }
}

export function areaChart(container, points) {
  clearChart(container);
  if (!points.length) return;
  const chart = createChart(container, chartOptions);
  charts.set(container, chart);
  const series = chart.addSeries(AreaSeries, {
    lineColor: '#39FF14', topColor: '#39FF1466', bottomColor: '#39FF1403',
    lineWidth: 2, lastValueVisible: false, priceLineVisible: false, pointMarkersVisible: points.length === 1,
  });
  useNumericPriceAxes(chart);
  series.setData(points);
  if (points.length === 1) chart.timeScale().setVisibleLogicalRange({ from: -10, to: 10 });
  else chart.timeScale().fitContent();
}

const bollColors = { mid: '#E0B4FF', ub: '#78E6BE', lb: '#78E6BE' };
const volumeColors = { mavol5: averages[5], mavol10: averages[10] };
const oscillators = {
  macd: { dif: ['DIF', averages[5]], dea: ['DEA', averages[60]], macd: ['MACD', up] },
  kdj: { k: ['K', averages[5]], d: ['D', averages[60]], j: ['J', averages[20]] },
  rsi: { 6: ['RSI6', averages[5]], 12: ['RSI12', averages[60]], 24: ['RSI24', averages[20]] },
};

function paneReadout(chart, index) {
  const cell = chart.panes()[index].getHTMLElement().querySelector(':scope > td:nth-child(2)');
  const readout = document.createElement('div');
  readout.className = 'spider-candle-readout num';
  cell.classList.add('spider-candle-pane');
  cell.append(readout);
  return readout;
}

function paintReadout(element, fields) {
  element.replaceChildren(...fields.map(([text, color]) => {
    const span = document.createElement('span');
    span.textContent = text;
    if (color) span.style.color = color;
    return span;
  }));
}

export function candles(container, data, { compact = false, rules = [], visibleBars = 120 } = {}) {
  clearChart(container);
  if (!data.bars.length) return;
  const chart = createChart(container, chartOptions);
  charts.set(container, chart);
  const minMove = 1 / data.priceScale;
  const priceFormat = { type: 'price', precision: data.precision, minMove };
  const volumeFormat = { type: 'volume' };
  const main = chart.addSeries(CandlestickSeries, {
    upColor: up, downColor: down, wickUpColor: up, wickDownColor: down, borderVisible: false, priceFormat,
  });
  if (data.kind !== 'index') candleSeries.set(container, main);
  main.setData(data.bars.map(({ date, open, high, low, close }) => ({ time: date, open, high, low, close })));
  const { ma, boll, vol } = data.indicators;

  function addLine(points, color, pane, format, histogram = false) {
    const series = chart.addSeries(histogram ? HistogramSeries : LineSeries, {
      color, lineWidth: 1, lastValueVisible: false, priceLineVisible: false, priceFormat: format,
    }, pane);
    series.setData(points.filter(({ value }) => value !== null).map((point) => histogram
      ? { ...point, color: point.value >= 0 ? up : down } : point));
    return series;
  }

  const maSeries = Object.fromEntries(Object.entries(averages).filter(([period]) => ma?.[period])
    .map(([period, color]) => [period, addLine(ma[period], color, 0, priceFormat)]));
  const volume = chart.addSeries(HistogramSeries, {
    priceFormat: volumeFormat, lastValueVisible: false, priceLineVisible: false,
  }, 1);
  volume.setData(data.bars.map(({ date, open, close, volume: value }) => ({
    time: date, value, color: close > open ? up : close < open ? down : '#AAAAAA',
  })));
  updatePriceLines(container, rules);

  const dates = new Map(data.bars.map(({ date }, i) => [date, i]));
  const markers = data.kind === 'index' || !data.markers.length ? null : createSeriesMarkers(main, []);
  function setMarkers(group) {
    markers?.setMarkers((group?.events ?? []).filter(({ date }) => dates.has(date)).map(({ date, side }) => {
      const purchase = side === '买入' || side === 'BUY';
      return { time: date, position: purchase ? 'belowBar' : 'aboveBar',
        shape: purchase ? 'arrowUp' : 'arrowDown', size: 0, text: purchase ? '▲' : '▼', color: purchase ? up : down };
    }).sort((a, b) => a.time.localeCompare(b.time)));
  }
  const timeScale = chart.timeScale();
  if (compact) {
    setMarkers(data.markers[0]);
    chart.panes()[0].setStretchFactor(3);
    requestAnimationFrame(() => {
      if (charts.get(container) === chart) useNumericPriceAxes(chart);
    });
    timeScale.fitContent();
    return;
  }

  const bollSeries = Object.entries(bollColors).map(([line, color]) => addLine(boll[line], color, 0, priceFormat));
  for (const [line, color] of Object.entries(volumeColors)) addLine(vol[line], color, 1, volumeFormat);
  const oscillatorSeries = Object.fromEntries(Object.entries(oscillators).map(([name, lines]) => [
    name, Object.entries(lines).map(([line, [, color]]) => addLine(data.indicators[name][line], color, 2,
      name === 'macd' ? priceFormat : { type: 'price', precision: 2, minMove: 0.01 }, line === 'macd')),
  ]));
  chart.panes()[0].setStretchFactor(3);
  let readouts;
  // 5.3.0 creates the new pane DOM during the chart's scheduled layout.
  requestAnimationFrame(() => {
    if (charts.get(container) !== chart) return;
    useNumericPriceAxes(chart);
    readouts = [0, 1, 2].map((index) => paneReadout(chart, index));
    readout();
  });
  const price = (value) => value == null ? '—' : value.toFixed(data.precision);
  const quantity = (value) => value == null ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
  const ratio = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2, signDisplay: 'exceptZero' });
  let settings;
  let cursor;
  let keyboardCursor = false;
  const last = data.bars.length - 1;

  function readout() {
    if (!readouts) return;
    const [priceReadout, volumeReadout, oscillatorReadout] = readouts;
    const i = cursor ?? last;
    const { date, open, high, low, close, changePct, volume, amount } = data.bars[i];
    const maFields = Object.entries(averages).filter(([period]) => period !== '200' || settings.ma200)
      .filter(([period]) => ma?.[period]).map(([period, color]) => [`MA${period} ${price(ma[period][i].value)}`, color]);
    const bollFields = settings.boll ? Object.entries({ mid: '中', ub: '上', lb: '下' })
      .map(([line, label]) => [`BOLL${label} ${price(boll[line][i].value)}`, bollColors[line]]) : [];
    paintReadout(priceReadout, [[date], [`开 ${price(open)}`], [`高 ${price(high)}`], [`低 ${price(low)}`], [`收 ${price(close)}`],
      [`涨跌 ${changePct == null ? '—' : ratio.format(changePct)}`, changePct > 0 ? up : changePct < 0 ? down : null],
      [`量 ${quantity(volume)}`], [`额 ${quantity(amount)} 元`], ...maFields, ...bollFields]);
    paintReadout(volumeReadout, [[`VOL ${quantity(volume)}`], ...Object.entries(volumeColors).map(([line, color]) =>
      [`${line.toUpperCase()} ${quantity(vol[line][i].value)}`, color])]);
    const name = settings.oscillator;
    paintReadout(oscillatorReadout, Object.entries(oscillators[name]).map(([line, [label, color]]) => {
      const value = data.indicators[name][line][i].value;
      return [`${label} ${value == null ? '—' : value.toFixed(name === 'macd' ? data.precision : 2)}`, color];
    }));
  }

  function setOptions(next) {
    settings = next;
    maSeries[200]?.applyOptions({ visible: settings.ma200 });
    for (const series of bollSeries) series.applyOptions({ visible: settings.boll });
    for (const [name, lines] of Object.entries(oscillatorSeries)) {
      for (const line of lines) line.applyOptions({ visible: name === settings.oscillator });
    }
    readout();
  }
  setOptions({ ma200: false, boll: false, oscillator: 'macd' });
  chart.subscribeCrosshairMove(({ time, sourceEvent }) => {
    // Layout changes can emit crosshair events while the keyboard target is being scrolled into view.
    if (keyboardCursor && !sourceEvent) return;
    keyboardCursor = false;
    const next = dates.get(time);
    if (cursor === next) return;
    cursor = next;
    readout();
  });
  chart.chartElement().addEventListener('pointerleave', () => {
    keyboardCursor = false;
    cursor = undefined;
    chart.clearCrosshairPosition();
    readout();
  });

  function reset(count = 120) {
    timeScale.setVisibleLogicalRange({ from: Math.max(0, last - count + 1) - 0.5, to: last + 0.5 });
    keyboardCursor = false;
    cursor = undefined;
    chart.clearCrosshairPosition();
    readout();
  }
  function keydown(event) {
    const { key } = event;
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) {
      const delta = key === 'ArrowLeft' ? -1 : 1;
      keyboardCursor = true;
      cursor = key === 'Home' ? 0 : key === 'End' ? last : Math.min(last, Math.max(0, (cursor ?? last) + delta));
      const index = cursor;
      const { date, close } = data.bars[index];
      const range = timeScale.getVisibleLogicalRange();
      if (range && (index < range.from || index > range.to)) {
        const shift = index < range.from ? Math.floor(index - range.from) : Math.ceil(index - range.to);
        timeScale.setVisibleLogicalRange({ from: range.from + shift, to: range.to + shift });
        requestAnimationFrame(() => {
          if (charts.get(container) === chart && cursor === index) chart.setCrosshairPosition(close, date, main);
        });
      } else {
        chart.setCrosshairPosition(close, date, main);
      }
      readout();
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      const range = timeScale.getVisibleLogicalRange();
      if (!range) return;
      const width = range.to - range.from;
      const next = Math.max(5, Math.min(data.bars.length, width * (key === 'ArrowUp' ? 0.8 : 1.25)));
      timeScale.setVisibleLogicalRange({ from: range.to - next, to: range.to });
    } else {
      return;
    }
    event.preventDefault();
  }
  reset(visibleBars);
  return { setOptions, setMarkers, reset, keydown, visibleBars: () => {
    const range = timeScale.getVisibleLogicalRange();
    return range && Math.max(1, Math.round(range.to - range.from));
  } };
}
