export const defaultParams = {
  ma: [5, 10, 20, 60], boll: [20, 2], macd: [12, 26, 9], kdj: [9, 3, 3], rsi: [6, 12, 24],
};
export const indicatorNames = ['ma', 'boll', 'vol', 'macd', 'kdj', 'rsi'];

export function sma(values, n, m) {
  let previous = null;
  const alpha = m / n;
  return values.map((value) => {
    if (value === null) return null;
    previous = previous === null ? value : previous + alpha * (value - previous);
    return previous;
  });
}

export function ema(values, n) {
  return sma(values, n + 1, 2);
}

function movingAverage(values, window) {
  let sum = 0;
  return values.map((value, i) => {
    sum += value;
    if (i >= window) sum -= values[i - window];
    return i >= window - 1 ? sum / window : null;
  });
}

function bollinger(closes, window, multiple, stdMode) {
  const mid = [];
  const ub = [];
  const lb = [];
  let mean = 0;
  let deviations = 0;
  const divisor = stdMode === 'sample' ? window - 1 : window;
  for (const [i, close] of closes.entries()) {
    const previousMean = mean;
    if (i < window) {
      mean += (close - mean) / (i + 1);
      deviations += (close - previousMean) * (close - mean);
    } else {
      // Update the centered sum of squares as one observation replaces another.
      const leaving = closes[i - window];
      mean += (close - leaving) / window;
      deviations += (close - leaving) * ((close - mean) + (leaving - previousMean));
    }
    const ready = i >= window - 1;
    const width = multiple * Math.sqrt(Math.max(0, deviations) / divisor);
    mid.push(ready ? mean : null);
    ub.push(ready ? mean + width : null);
    lb.push(ready ? mean - width : null);
  }
  return { stdMode, mid, ub, lb };
}

function macd(closes, fast, slow, signal) {
  const fastLine = ema(closes, fast);
  const slowLine = ema(closes, slow);
  const dif = fastLine.map((value, i) => value - slowLine[i]);
  const dea = ema(dif, signal);
  return { dif, dea, macd: dif.map((value, i) => (value - dea[i]) * 2) };
}

function kdj(bars, window, kPeriod, dPeriod) {
  const highs = [];
  const lows = [];
  let highStart = 0;
  let lowStart = 0;
  const rsv = bars.map(({ high, low, close }, i) => {
    // Each index enters and leaves each monotonic queue at most once.
    if (highs[highStart] <= i - window) highStart++;
    if (lows[lowStart] <= i - window) lowStart++;
    while (highs.length > highStart && bars[highs.at(-1)].high <= high) highs.pop();
    while (lows.length > lowStart && bars[lows.at(-1)].low >= low) lows.pop();
    highs.push(i);
    lows.push(i);
    if (i < window - 1) return null;
    const highest = bars[highs[highStart]].high;
    const lowest = bars[lows[lowStart]].low;
    // P1 convention pending comparison with TDX: a flat window has RSV 0.
    return highest === lowest ? 0 : (close - lowest) / (highest - lowest) * 100;
  });
  const k = sma(rsv, kPeriod, 1);
  const d = sma(k, dPeriod, 1);
  return { k, d, j: k.map((value, i) => value === null ? null : 3 * value - 2 * d[i]) };
}

function rsi(closes, periods) {
  const changes = closes.map((close, i) => i === 0 ? null : close - closes[i - 1]);
  const positive = changes.map((change) => change === null ? null : Math.max(change, 0));
  const absolute = changes.map((change) => change === null ? null : Math.abs(change));
  return Object.fromEntries(periods.map((period) => {
    const gains = sma(positive, period, 1);
    const total = sma(absolute, period, 1);
    // The first bar has no LC. Once LC exists, zero movement returns 0.
    return [period, total.map((value, i) => value === null ? null : value === 0 ? 0 : (gains[i] / value) * 100)];
  }));
}

// Keep the full-history values numeric. The API attaches dates to the requested slice.
export function computeIndicators(bars, { names = indicatorNames, params = defaultParams, stdMode = 'sample' } = {}) {
  const closes = bars.map(({ close }) => close);
  const result = {};
  for (const name of names) {
    switch (name) {
      case 'ma':
        result.ma = Object.fromEntries(params.ma.map((window) => [window, movingAverage(closes, window)]));
        break;
      case 'boll':
        result.boll = bollinger(closes, ...params.boll, stdMode);
        break;
      case 'vol': {
        const volumes = bars.map(({ volume }) => volume);
        result.vol = { mavol5: movingAverage(volumes, 5), mavol10: movingAverage(volumes, 10) };
        break;
      }
      case 'macd':
        result.macd = macd(closes, ...params.macd);
        break;
      case 'kdj':
        result.kdj = kdj(bars, ...params.kdj);
        break;
      case 'rsi':
        result.rsi = rsi(closes, params.rsi);
        break;
    }
  }
  return result;
}
