// The transport measures UTF-16 code units. Avoid splitting a surrogate pair at either edge.
function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const marker = '\n…（中间内容已省略）…\n';
  const head = Math.floor((limit - marker.length) / 2);
  const tail = limit - marker.length - head;
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + marker +
    text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '');
}

const historyLimits = Object.freeze({hits:10, following:4, spanMs:15 * 60000});

// Return whole, chronological records within the tool budget. Follow-ups are context, not hits.
function searchHistory(records, keyword, window) {
  const matches = [], selected = new Map();
  for (const [i, row] of records.entries()) {
    if ((!window || row.window === window) && row.text.includes(keyword)) matches.push(i);
  }
  let remaining = 16000;
  function include(i, hit) {
    if (selected.has(i)) return;
    const row = records[i];
    const start = Math.max(0, row.text.indexOf(keyword) - 450);
    const end = start + 1100;
    const text = hit ? (start ? '…' : '') + row.text.slice(start, end).toWellFormed() +
      (end < row.text.length ? '…' : '') : excerpt(row.text, 300);
    const value = JSON.stringify({ ...JSON.parse(row.content), hit, text });
    if (value.length + 1 > remaining) return;
    remaining -= value.length + 1;
    selected.set(i, value);
  }
  const recent = matches.slice(-historyLimits.hits).reverse();
  for (const i of recent) include(i, true);
  if (keyword) for (const i of recent) {
    if (!selected.has(i)) continue;
    const row = records[i];
    let count = 0;
    for (let j=i+1; j<records.length && count<historyLimits.following; j++) {
      if (records[j].at - row.at > historyLimits.spanMs) break;
      if (records[j].window !== row.window) continue;
      count++;
      include(j, false);
    }
  }
  return [...selected].sort(([a],[b]) => a-b).map(([,value]) => value).join('\n') ||
    '已保留的聊天记录中未找到匹配内容。';
}

// Rebuild a read-only view. Never requeue a task or change the live execution ledger.
function historicalTasks(turn, live, directory) {
  const rows = turn.chatRecords || [];
  const inputs = new Map(rows.filter(row => row.direction === 'in').map(row => [row.id, row]));
  const receipts = new Map();
  const statuses = { processing:'只有受理记录，当前进度未知', completed:'已返回结果',
    interrupted:'结果待核实', failed:'未能完成', waiting:'当时等待补充' };
  for (const row of rows) {
    const source = row.source;
    if (row.direction !== 'out' || source?.target !== 'agent' || !source.taskId ||
        !Object.hasOwn(statuses, source.taskStatus)) continue;
    const origin = row.agent;
    const agentId = ['@workgroup','@coordinator'].includes(origin) ? source.memberId : origin;
    if (!agentId || (turn.coordinator ? !directory.some(item => item.id === agentId)
        : origin !== turn.origin || agentId !== turn.boundId)) continue;
    const id = source.taskId;
    if (live.some(task => task.id === id)) continue;
    const input = inputs.get(id) || (id.endsWith(':' + agentId) && inputs.get(id.slice(0, -agentId.length - 1)));
    if (!input || input.agent !== origin || input.seq >= row.seq) continue;
    const prev = receipts.get(id);
    if (prev && (prev.agentId !== agentId || !['processing', 'waiting'].includes(prev.state) || source.taskStatus === 'processing')) continue;
    receipts.set(id, { id, origin, agentId, title: input.text.slice(0, 180),
      status: statuses[source.taskStatus], state: source.taskStatus, result: row.text });
  }
  return new Map([...receipts].slice(-32));
}


module.exports = { historyLimits, excerpt, searchHistory, historicalTasks };
