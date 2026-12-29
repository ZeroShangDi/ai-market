const inspectTool = { type: 'function', function: {
  name: 'inspect_work',
  description: '查询一项或多项工作进度，包括同一个成员的并行任务。只读当前范围的在线成员、工作人数、任务数及近期任务摘要。按成员或任务编号筛选，不启动任务。',
  parameters: { type: 'object', additionalProperties: false, properties: {
    agentId: { type: 'string' }, taskId: { type: 'string' }
  } }
} };

function inspectWork(scope, turn, archived, args) {
  const members = scope.filter(item => !Object.hasOwn(args, 'agentId') || item.id === args.agentId);
  if (!members.length || Object.values(args).some(value => typeof value !== 'string' || !value.trim()))
    throw new Error('查询范围无效');
  const allowed = new Set(members.map(item => item.id));
  const current = turn.coordinator ? turn.refreshIndex?.() ?? turn.index ?? [] :
    Array.from(turn.tasks || [], ([id, task]) => ({ ...task, id, agentId: turn.boundId }));
  const tasks = new Map();
  for (const [id, task] of archived) {
    if (allowed.has(task.agentId)) tasks.set(id, { ...task, id, historical: true });
  }
  for (const task of current) {
    if (allowed.has(task.agentId)) tasks.set(task.id, task);
  }
  if (args.taskId && !tasks.has(args.taskId)) throw new Error('当前范围未找到任务');
  const rows = args.taskId ? [tasks.get(args.taskId)] : [...tasks.values()];
  // A task filter narrows the evidence, not the availability of a member.
  const running = task => !task.historical && !task.finished;
  const active = rows.filter(running);
  const workers = new Set([...tasks.values()].filter(running).map(task => task.agentId));
  return {
    members: members.map(({id,name,ready,execute,read,stop}) => ({id,name,ready,execute,read,stop, busy: workers.has(id)})),
    online: members.filter(item => item.ready).length,
    busy: workers.size,
    idle: members.filter(item => item.ready && !workers.has(item.id)).length,
    offline: members.filter(item => !item.ready).length,
    activeTasks: active.length, retainedTasks: rows.length,
    recent: (rows.length > 20 ? [...rows.filter(row=>!running(row)),...active] : rows).slice(-20).map(({id,agentId,title,status,historical,result,assignment}) =>
      ({id,agentId,title,assignment,status,historical:!!historical,active:running(tasks.get(id)),summary:result?.slice(0, args.taskId ? 3200 : 240)}))
  };
}
module.exports = { inspectTool, inspectWork };
