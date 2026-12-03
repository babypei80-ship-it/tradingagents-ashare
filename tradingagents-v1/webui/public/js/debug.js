const el = (id) => document.getElementById(id);
let session;
let source;
let running;
async function request(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-TA-Token': session.token },
    body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
function report(error) {
  el('status').textContent = error.message;
}
function onClick(id, fn) {
  el(id).onclick = () => fn().catch(report);
}
function selection() {
  return { symbol: el('symbol').value, model: el('model').value };
}
async function refresh() {
  el('history').textContent = JSON.stringify(await request('/api/jobs'), null, 2);
}
function buttons() {
  el('analyze').disabled = !session || !!running || !el('confirm').checked;
  el('cancel').disabled = !running;
}
el('confirm').onchange = buttons;
for (const id of ['symbol', 'model']) {
  el(id).onchange = () => {
    el('confirm').checked = false;
    buttons();
  };
}
el('matches').onchange = () => {
  el('symbol').value = el('matches').value;
  el('symbol').onchange();
};
onClick('lookup', async () => {
  const data = await request('/api/lookup?q=' + encodeURIComponent(el('lookupQuery').value));
  el('matches').replaceChildren(...data.matches.map(({ key, name }) => new Option(name ? `${key} ${name}` : key, key)));
  if (data.matches.length) el('matches').onchange();
  el('lookupOutput').textContent = JSON.stringify(data, null, 2);
});
onClick('cost', async () => {
  const data = await request('/api/cost-check', selection());
  el('notice').textContent = data.notice + ' ' + data.confirmPhrase;
});
onClick('analyze', async () => {
  el('analyze').disabled = true;
  try {
    const { jobId, streamUrl } = await request('/api/analyze', {
      ...selection(), question: el('question').value, confirmCost: el('confirm').checked,
    });
    running = jobId;
    el('confirm').checked = false;
    el('status').textContent = `正在分析 ${jobId}`;
    el('events').textContent = '';
    source?.close();
    source = new EventSource(streamUrl);
    for (const type of ['ta', 'graph', 'status', 'done']) {
      source.addEventListener(type, (event) => {
        el('events').append(document.createTextNode(`event: ${type}\ndata: ${event.data}\n\n`));
        if (type === 'done') {
          source.close();
          running = undefined;
          el('status').textContent = `任务结束：${JSON.parse(event.data).status}`;
          buttons();
          refresh().catch(report);
        }
      });
    }
  } finally {
    buttons();
  }
});
onClick('cancel', async () => {
  await request(`/api/jobs/${running}/cancel`, {});
  el('status').textContent = '正在取消。';
});
onClick('refresh', refresh);
request('/api/session').then((data) => {
  session = data;
  el('model').replaceChildren(...data.models.map((model) => new Option(model, model)));
  el('model').value = data.defaultModel;
  el('notice').textContent = data.costNotice;
  buttons();
  return refresh();
}).catch(report);
