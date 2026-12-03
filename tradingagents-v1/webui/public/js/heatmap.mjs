function formatPct(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(2)}%`;
}

function formatCap(value) {
  if (!Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1e12) return `${(value / 1e12).toFixed(2)} 万亿`;
  if (Math.abs(value) >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (Math.abs(value) >= 1e4) return `${(value / 1e4).toFixed(2)} 万`;
  return `${value.toFixed(0)} 元`;
}

function worst(row, length) {
  if (!Array.isArray(row) || row.length <= 0 || !(length > 0)) return Infinity;
  const sum = row.reduce((total, value) => total + value, 0);
  let max = 0;
  let min = Infinity;
  for (const value of row) {
    if (value > max) max = value;
    if (value < min) min = value;
  }
  if (!(sum > 0) || !(min > 0)) return Infinity;
  const a = (length * length * max) / (sum * sum);
  const b = (sum * sum) / (length * length * min);
  const w = Math.max(a, b);
  return Number.isFinite(w) ? w : Infinity;
}

export function squarify(items, x, y, width, height) {
  const total = items.reduce((sum, item) => sum + item.value, 0);
  if (!(total > 0) || width <= 0 || height <= 0) return [];
  const area = width * height;
  const nodes = items
    .filter((item) => item.value > 0)
    .map((item) => ({ ...item, value: (item.value / total) * area }));
  const result = [];
  const layout = (children, left, top, boxWidth, boxHeight) => {
    const sumAll = children.reduce((s, n) => s + n.value, 0);
    if (!children.length || !(sumAll > 0) || !(boxWidth > 0) || !(boxHeight > 0)) return;
    const shortest = Math.min(boxWidth, boxHeight);
    const row = [];
    const rest = children.slice();
    while (rest.length) {
      const next = rest[0];
      if (row.length && worst(row.map((item) => item.value).concat(next.value), shortest)
        > worst(row.map((item) => item.value), shortest)) break;
      row.push(rest.shift());
    }
    const sum = row.reduce((total, item) => total + item.value, 0);
    if (!row.length || !Number.isFinite(sum) || !(sum > 0)) return;
    if (boxWidth >= boxHeight) {
      const rowWidth = sum / boxHeight;
      if (!Number.isFinite(rowWidth) || !(rowWidth > 0)) return;
      let cursor = top;
      for (const item of row) {
        const rowHeight = item.value / rowWidth;
        if (!Number.isFinite(rowHeight) || !(rowHeight > 0)) {
          continue;
        }
        const node = { ...item, x: left, y: cursor, width: rowWidth, height: rowHeight };
        if (
          Number.isFinite(node.x) && Number.isFinite(node.y) &&
          Number.isFinite(node.width) && Number.isFinite(node.height) &&
          node.width > 0 && node.height > 0
        ) {
          result.push(node);
        }
        cursor += rowHeight;
      }
      layout(rest, left + rowWidth, top, boxWidth - rowWidth, boxHeight);
    } else {
      const rowHeight = sum / boxWidth;
      if (!Number.isFinite(rowHeight) || !(rowHeight > 0)) return;
      let cursor = left;
      for (const item of row) {
        const rowWidth = item.value / rowHeight;
        if (!Number.isFinite(rowWidth) || !(rowWidth > 0)) {
          continue;
        }
        const node = { ...item, x: cursor, y: top, width: rowWidth, height: rowHeight };
        if (
          Number.isFinite(node.x) && Number.isFinite(node.y) &&
          Number.isFinite(node.width) && Number.isFinite(node.height) &&
          node.width > 0 && node.height > 0
        ) {
          result.push(node);
        }
        cursor += rowWidth;
      }
      layout(rest, left, top + rowHeight, boxWidth, boxHeight - rowHeight);
    }
  };
  layout(nodes, x, y, width, height);
  return result;
}

export function changeColor(changePct) {
  const clipped = Math.max(-0.1, Math.min(0.1, Number(changePct) || 0));
  const strength = Math.abs(clipped) / 0.1;
  const mix = (from, to, t) => Math.round(from + (to - from) * t);
  const base = [18, 24, 38];
  const target = clipped >= 0 ? [255, 85, 92] : [53, 212, 154];
  return `rgb(${mix(base[0], target[0], strength)}, ${mix(base[1], target[1], strength)}, ${mix(base[2], target[2], strength)})`;
}

export function createHeatmap({ el, make, request, openLday }) {
  const board = el('heatmap-board');
  const tooltip = el('heatmap-tooltip');
  const message = el('heatmap-message');
  const view = el('heatmap-view');
  let data;
  let hover;

  function hideTip() {
    tooltip.hidden = true;
    hover = undefined;
  }

  function showTip(event, stock, sector) {
    hover = { event, stock, sector };
    tooltip.hidden = false;
    tooltip.replaceChildren(
      make('div', `${stock.code} ${stock.name || ''}`.trim(), 'heatmap-tip-title'),
      make('div', `涨跌幅 ${formatPct(stock.changePct)}`),
      make('div', `流通A股市值 ${formatCap(stock.marketCap)}`),
      make('div', `所属板块 ${sector.name}`),
    );
    const x = Math.min(event.clientX + 14, window.innerWidth - 240);
    const y = Math.min(event.clientY + 14, window.innerHeight - 140);
    tooltip.style.left = `${x}px`;
    tooltip.style.top = `${y}px`;
  }

  function paint() {
    board.replaceChildren();
    hideTip();
    if (!data?.sectors?.length) {
      board.append(make('p', data ? '当前视图没有可展示的完整数据。' : '', 'heatmap-empty'));
      return;
    }
    const gap = 3;
    const width = Math.max(board.clientWidth, 320);
    const height = Math.max(board.clientHeight, 360);
    const stage = make('div', null, 'heatmap-stage');
    stage.style.width = `${width}px`;
    stage.style.height = `${height}px`;
    const sectors = squarify(data.sectors.map((sector) => ({ sector, value: sector.marketCap })), 0, 0, width, height);
    for (const box of sectors) {
      const group = make('section', null, 'heatmap-sector');
      group.style.left = `${box.x}px`;
      group.style.top = `${box.y}px`;
      group.style.width = `${box.width}px`;
      group.style.height = `${box.height}px`;
      const heading = make('h3', box.sector.name, 'heatmap-sector-title');
      const headH = box.height < 48 ? 0 : 18;
      if (headH) group.append(heading);
      const innerW = Math.max(box.width - gap * 2, 0);
      const innerH = Math.max(box.height - headH - gap * 2, 0);
      const cells = squarify(box.sector.stocks.map((stock) => ({ stock, value: stock.marketCap })), 0, 0, innerW, innerH);
      const body = make('div', null, 'heatmap-sector-body');
      body.style.top = `${headH}px`;
      for (const cell of cells) {
        const button = make('button', null, 'heatmap-cell');
        button.type = 'button';
        button.style.left = `${cell.x}px`;
        button.style.top = `${cell.y}px`;
        button.style.width = `${Math.max(cell.width - 1, 0)}px`;
        button.style.height = `${Math.max(cell.height - 1, 0)}px`;
        button.style.background = changeColor(cell.stock.changePct);
        const label = cell.stock.name || cell.stock.code;
        button.title = `${cell.stock.code} ${label}`;
        button.setAttribute('aria-label', `${cell.stock.code} ${label} ${formatPct(cell.stock.changePct)}`);
        if (cell.width >= 48 && cell.height >= 28) {
          button.append(make('span', label, 'heatmap-cell-name'));
        }
        if (cell.width >= 48 && cell.height >= 40) {
          button.append(make('span', formatPct(cell.stock.changePct), 'heatmap-cell-pct'));
        }
        button.addEventListener('pointerenter', (event) => showTip(event, cell.stock, box.sector));
        button.addEventListener('pointermove', (event) => showTip(event, cell.stock, box.sector));
        button.addEventListener('pointerleave', hideTip);
        button.addEventListener('click', () => {
          hideTip();
          openLday?.(cell.stock.code, cell.stock.market);
        });
        body.append(button);
      }
      group.append(body);
      stage.append(group);
    }
    board.append(stage);
  }

  function meta() {
    el('heatmap-quote-date').textContent = data.quoteDate || '—';
    el('heatmap-quote-note').textContent = data.quoteDateNote || '';
    const asOf = data.ltagAsOf;
    el('heatmap-ltag-range').textContent = asOf?.min || asOf?.max ? `${asOf.min ?? '—'} 至 ${asOf.max ?? '—'}` : '—';
    el('heatmap-ltag-note').textContent = asOf?.note || '';
    const rows = el('heatmap-incomplete-rows');
    rows.replaceChildren();
    const list = data.incomplete ?? [];
    el('heatmap-incomplete').hidden = !list.length;
    el('heatmap-incomplete-title').textContent = `数据不全（${list.length}）`;
    for (const row of list) {
      const tr = document.createElement('tr');
      tr.append(make('td', row.code), make('td', row.name || '—'), make('td', row.reason));
      rows.append(tr);
    }
  }

  async function load() {
    message.textContent = '正在读取本地板块与日线…';
    try {
      const selected = view.value || 'industry';
      data = await request(`/api/heatmap?view=${encodeURIComponent(selected)}`);
      message.textContent = data.disclaimer || '';
      meta();
      paint();
    } catch (error) {
      data = undefined;
      message.textContent = error?.message || '热图加载失败。';
      el('heatmap-quote-date').textContent = '—';
      el('heatmap-quote-note').textContent = '';
      el('heatmap-ltag-range').textContent = '—';
      el('heatmap-ltag-note').textContent = '';
      el('heatmap-incomplete').hidden = true;
      board.replaceChildren();
    }
  }

  view.addEventListener('change', load);
  el('heatmap-refresh').addEventListener('click', load);
  window.addEventListener('resize', () => {
    if (el('heatmap-page').hidden || !data) return;
    paint();
  });
  return { load };
}
