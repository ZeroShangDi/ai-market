const copyText = require('./resources/scope.json');
const questionPrompt = require('./skills.cjs').skill('question');
const prompt = require('node:fs').readFileSync(require('node:path').join(__dirname,'scope.md'),'utf8');

async function scopeFor(turn, direct, signal, restricted) {
  const live = turn.liveCall === true;
  const directory = turn.directory || (turn.binding ? [turn.binding] : []);
  const pending = [...(turn.interactions?.values() || [])];
  const tasks = (turn.coordinator ? (turn.refreshIndex?.() ?? turn.index ?? []).filter(t=>t.origin===turn.origin)
    : Array.from(turn.tasks || [], ([id,t])=>({id,...t}))).map(({id,title,status,root,groupId})=>({id,title,status,root,groupId}));
  let decision = {operation:'plan', members:[]};
  if (!restricted && (turn.verifyBatch || pending.length || turn.coordinator || (live && (turn.binding?.execute || turn.binding?.read || turn.searchChat)))) {
    const reply = await direct.request([
      {role:'system',content:prompt},
      {role:'user',content:JSON.stringify({directory,pending,origin:turn.origin,live,tasks,
        history:turn.history, attachments:turn.attachments?.length, request:turn.text})}
    ],undefined,signal);
    signal?.throwIfAborted();
    try { decision = JSON.parse(reply.content); } catch { decision = null; }
    if (reply.tool_calls?.length || !decision || !['plan','discussion','status','history','stop'].includes(decision.operation) ||
        !Array.isArray(decision.members) || new Set(decision.members).size !== decision.members.length ||
        decision.members.some(id=>!directory.some(item=>item.id===id)) ||
        (decision.choiceTask !== undefined && typeof decision.choiceTask !== 'string')) {
      throw Object.assign(new Error(copyText.invalidScope),{code:'INVALID_TOOL_ARGUMENTS'});
    }
  }
  const groupId = decision.relatedTask && tasks.find(row=>row.id===decision.relatedTask)?.groupId;
  if (decision.relatedTask && !groupId)
    throw Object.assign(new Error(copyText.invalidScope),{code:'INVALID_TOOL_ARGUMENTS'});
  const required = decision.members;
  const allowed = item => !required.length || required.includes(item.id);
  const members = directory.filter(item=>allowed(item) && item.ready && item.execute);
  const missing = directory.find(item=>required.includes(item.id) && !members.includes(item));
  const read = ['status','history'].includes(decision.operation);
  return {
    tasks, groupId, newSessions:decision.operation==='plan' && Number.isSafeInteger(decision.newSessions) && decision.newSessions>0 ? decision.newSessions : undefined,
    independent:decision.independent === true, choiceTask:decision.choiceTask,
    discuss:decision.operation === 'discussion', stop:decision.operation === 'stop',
    intent:read ? {target:'read',query:decision.operation} : {target:'agent',needsSearch:false},
    limit:{members,allowed,required,unavailable:!!missing,
      reason:missing ? {member:missing.name,ready:missing.ready,execute:missing.execute} :
        {required:required.length,conflict:true}}
  };
}

// Only a typed model verdict may initiate a clarification. Keep the native text on uncertainty.
function questionCheck(direct, signal) {
  const cache = new Map();
  return async text => {
    if (!direct?.request) return false;
    if (!cache.has(text)) {
      try {
        const reply = await direct.request([
          {role:'system',content:questionPrompt},
          {role:'user',content:text}
        ],undefined,signal);
        const verdict = JSON.parse(reply.content);
        const waiting = verdict?.state === 'needs_input' ? true :
          verdict?.state === 'reported' ? false : verdict?.waiting;
        cache.set(text,!reply.tool_calls?.length && typeof waiting === 'boolean' ? waiting : undefined);
      } catch { signal?.throwIfAborted(); cache.set(text,undefined); }
    }
    return cache.get(text);
  };
}
module.exports = {scopeFor,questionCheck,prompt,questionPrompt};
