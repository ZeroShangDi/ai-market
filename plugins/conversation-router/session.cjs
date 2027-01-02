const schema = require('./tools.json');
const copyText = require('./resources/session.json');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const rewriteSkill = readFileSync(join(__dirname, 'continuation.md'), 'utf8').trim();

function sessionFields(parents) {
  const fields = structuredClone(schema.select_session.function.parameters.properties);
  if (parents.length) fields.continueTask.enum = parents.map(row=>row.id);
  else {
    delete fields.continueTask;
    fields.sessionMode.enum = ['new'];
  }
  return fields;
}

function selectSession(args, target, parents, interactions) {
  const parent = args.continueTask;
  const mode = args.sessionMode === undefined ? (parent === undefined ? 'new' : 'continue') : args.sessionMode;
  if (mode === 'new' && parent === undefined) return { sessionMode: mode };
  if (mode !== 'continue' || typeof parent !== 'string' || !parent ||
      !parents.some(row => row.id === parent && row.agentId === target))
    throw new Error(copyText.invalidBinding);
  if (interactions?.has(parent)) throw new Error(copyText.pending);
  return { sessionMode: mode, parentTask: parent };
}

// No history, tool output, planner arguments or member answers enter this request.
async function addressMember(text, direct, signal) {
  if (!text || !direct?.request) return text;
  const timeout = AbortSignal.timeout(8000);
  try {
    const response = await direct.request([
      { role: 'system', content: rewriteSkill },
      { role: 'user', content: text }
    ], undefined, signal ? AbortSignal.any([signal, timeout]) : timeout);
    const value = response.content?.trim();
    if (value && !response.tool_calls?.length && value.length <= text.length + 80 &&
        !/^(?:```|\{)/u.test(value) && (text.match(/\d+/g) || []).every(n => value.includes(n))) return value;
  } catch {
    signal?.throwIfAborted();
  }
  return text;
}


// An explicit group mention already determines the recipients. Select only
// the window for this member, without giving the model a way to redirect work.
async function broadcastSession(turn, direct, signal, archived) {
  const tasks = [...(turn.tasks || [])].map(([id, task]) => ({
    id, agentId: turn.boundId, title: task.title, status: task.status
  }));
  const live = new Set(tasks.map(row => row.id));
  for (const { id, agentId, title, status } of archived.values()) {
    if (agentId === turn.boundId && !live.has(id)) tasks.push({ id, agentId, title, status });
  }
  if (!turn.binding?.taskSessions || !tasks.length) return { sessionMode: 'new' };
  const tool = structuredClone(schema.select_session);
  tool.function.parameters.properties = sessionFields(tasks);
  const result = await direct.request([
    { role: 'system', content: require('./skills.cjs').skill('select-session') + JSON.stringify(tasks) },
    { role: 'user', content: turn.text }
  ], [tool], signal);
  const calls = result.tool_calls;
  if (calls?.length !== 1 || calls[0].function?.name !== 'select_session')
    throw new Error(copyText.ambiguous);
  const args = JSON.parse(calls[0].function.arguments);
  if (!args?.sessionMode) throw new Error(copyText.missingMode);
  return selectSession(args, turn.boundId, tasks, turn.interactions);
}
module.exports = { sessionFields, selectSession, addressMember, broadcastSession };
