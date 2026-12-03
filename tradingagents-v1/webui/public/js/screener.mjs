import { marketColor, price } from './chart.mjs';

const factorNames = { trend: '趋势', momentum: '动量', value: '估值', quality: '质量', flow: '资金流' };
const indicatorNames = {
  return60d: '60 日涨幅', returnYtd: '年初至今涨幅', changePct: '当日涨跌幅',
  pe: 'PE', pb: 'PB', roe: '净资产收益率', grossMargin: '销售毛利率',
  profitYoy: '净利润同比', revenueYoy: '营业总收入同比', mainFlow5d: '5 日资金流',
};
const dropReasons = {
  disabled: '已关闭', unavailable: '接口数据缺失', zero_coverage: '有效覆盖为零', zero_weight: '权重为零',
  '资金流未启用（默认 off）': '默认关闭',
};
const columns = [
  ['rank', '排名'], ['identity', '代码 / 名称'], ['close', '收盘'], ['changePct', '涨跌幅'],
  ['turnoverCny', '成交额（亿元）'], ['pe', 'PE'], ['pb', 'PB'],
  ...Object.entries(factorNames), ['total', '总分'],
];
const scoreNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const weightNumber = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium',
});

export function createScreener({ el, make, request, onSelection, addWatchlist }) {
  let rows = [];
  let sortKey = 'rank';
  let ascending = true;
  let loading = false;
  let canAdd = false;
  let saved = new Set();
  const selected = new Set();
  const addButtons = new Map();
  const headers = new Map();
  const message = (value = '') => { el('screener-message').textContent = value; };
  const valueOf = (row, key) => key === 'identity' ? `${row.code} ${row.name}` : row.scores[key] ?? row[key];
  const header = el('screener-header');

  for (const [key, label] of columns) {
    const th = make('th');
    th.scope = 'col';
    const button = make('button', label);
    button.type = 'button';
    button.addEventListener('click', () => {
      ascending = key === sortKey ? !ascending : key === 'rank' || key === 'identity';
      sortKey = key;
      render();
    });
    th.append(button);
    header.append(th);
    headers.set(key, th);
  }
  const actions = make('th', '自选股');
  actions.scope = 'col';
  header.append(actions);

  function updateWatchlistButtons(available, keys) {
    canAdd = available;
    saved = new Set(keys);
    for (const [key, button] of addButtons) {
      button.disabled = !canAdd || saved.has(key);
      button.textContent = saved.has(key) ? '已加入' : '加入自选';
    }
  }

  function render() {
    for (const [key, th] of headers) {
      if (key === sortKey) th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
    }
    const sorted = [...rows].sort((a, b) => {
      const left = valueOf(a, sortKey);
      const right = valueOf(b, sortKey);
      if (left == null || right == null) return Number(left == null) - Number(right == null) || a.rank - b.rank;
      const order = typeof left === 'string' ? left.localeCompare(right, 'zh-CN') : left - right;
      return (ascending ? order : -order) || a.rank - b.rank;
    });
    addButtons.clear();
    el('screener-rows').replaceChildren(...sorted.map((row) => {
      const tr = make('tr');
      const check = make('input');
      check.type = 'checkbox';
      check.checked = selected.has(row.key);
      check.setAttribute('aria-label', `分析 ${row.code} ${row.name}`);
      check.addEventListener('change', () => {
        if (check.checked) selected.add(row.key);
        else selected.delete(row.key);
        onSelection();
      });
      const selectCell = make('td');
      selectCell.append(check);
      tr.append(selectCell);
      for (const [key] of columns) {
        const value = valueOf(row, key);
        let text = value == null ? '—' : value;
        if (Number.isFinite(value)) {
          if (key === 'close') text = price(value);
          else if (key === 'changePct') text = `${value > 0 ? '+' : ''}${price(value)}%`;
          else if (key === 'turnoverCny') text = scoreNumber.format(value / 1e8);
          else text = scoreNumber.format(value);
        }
        if (key === 'pe' || key === 'pb') {
          if (row.invalid.includes(key)) text = `无效（${text}）`;
          else if (value == null) text = '缺失';
        }
        const cell = make('td', text, key === 'identity' ? 'screener-identity' : 'num');
        if (key === 'changePct' && Number.isFinite(value)) cell.classList.add(marketColor(value));
        tr.append(cell);
      }
      const add = make('button');
      add.type = 'button';
      add.setAttribute('aria-label', `${row.code} ${row.name} 加入自选`);
      add.addEventListener('click', () => addWatchlist(row));
      addButtons.set(row.key, add);
      const addCell = make('td');
      addCell.append(add);
      tr.append(addCell);
      return tr;
    }));
    updateWatchlistButtons(canAdd, saved);
  }

  async function load() {
    if (loading) return;
    loading = true;
    el('screener-refresh').disabled = true;
    message('正在读取选股结果…');
    try {
      const result = await request('/api/screener/latest');
      const keys = new Set(result.rows.map(({ key }) => key));
      for (const key of selected) if (!keys.has(key)) selected.delete(key);
      rows = result.rows;
      el('screener-date').textContent = result.dataDate;
      el('screener-date').dateTime = result.dataDate;
      const generatedAt = new Date(result.generatedAt);
      el('screener-time').textContent = Number.isFinite(generatedAt.getTime()) ? beijingTime.format(generatedAt) : '—';
      el('screener-time').dateTime = result.generatedAt;
      const weights = result.weightsUsed ?? result.weights;
      el('screener-weights').textContent = Object.keys(weights)
        .map((key) => `${factorNames[key]} ${weightNumber.format(weights[key])}`).join(' · ') || '—';
      el('screener-coverage-row').hidden = !result.coverage;
      el('screener-coverage').textContent = Object.entries(result.coverage ?? {}).map(([key, coverage]) => {
        const reason = dropReasons[result.factorsDropped?.[key]];
        return `${factorNames[key]} ${coverage.valid}/${coverage.candidates}${reason ? `（${reason}）` : ''}`;
      }).join(' · ');
      const incomplete = result.incomplete ?? [];
      el('screener-incomplete').hidden = incomplete.length === 0;
      el('screener-incomplete-title').textContent = `数据不全（${incomplete.length} 只）`;
      el('screener-incomplete-rows').replaceChildren(...incomplete.map((row) => {
        const tr = make('tr');
        tr.append(make('td', `${row.code} ${row.name}`), make('td', scoreNumber.format(row.total), 'num'),
          make('td', row.missingFactors.map((key) => factorNames[key]).join('、') || '—'),
          make('td', row.missing.map((key) => indicatorNames[key]).join('、') || '—'));
        return tr;
      }));
      el('screener-result').hidden = false;
      el('screener-table').hidden = !rows.length;
      render();
      const notices = [];
      if (result.status === 'degraded') notices.push('本次部分接口数据缺失，已按可用因子生成结果。');
      if (!rows.length) notices.push('本次没有因子齐全的股票进入正式排名。');
      message(notices.join(''));
    } catch (error) {
      rows = [];
      selected.clear();
      el('screener-result').hidden = true;
      render();
      message(error.message);
    } finally {
      loading = false;
      el('screener-refresh').disabled = false;
      onSelection();
    }
  }

  return {
    load, message, updateWatchlistButtons,
    selectedRows: () => rows.filter(({ key }) => selected.has(key)),
  };
}
