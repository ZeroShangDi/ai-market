const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const skill = readFileSync(join(__dirname,'acceptance.md'),'utf8');

const followUp = readFileSync(join(__dirname,'follow-up.md'),'utf8');
async function assess(direct, data, signal, instructions = skill) {
  const timeout = AbortSignal.timeout(20000);
  try {
    const answer = await direct.request([
      {role:'system',content:instructions},
      {role:'user',content:JSON.stringify(data)}
    ], undefined, signal ? AbortSignal.any([signal,timeout]) : timeout);
    const result = JSON.parse(answer.content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'));
    if (!answer.tool_calls?.length && (['pass','repair','hold'].includes(result.decision) || (instructions === followUp && result.decision === 'question')) &&
        typeof result.evidence === 'string' && result.evidence.trim() && result.evidence.length <= 600 &&
        (result.decision !== 'repair' || (typeof result.request === 'string' && result.request.trim() &&
          result.request.length <= 800 && !/^(?:\s*[{`]|\s*<)/u.test(result.request)))) return result;
  } catch { signal?.throwIfAborted(); }
  return {decision:'hold', evidence:'noVerdict'};
}

async function checkAssignment({direct, signal, criteria, goal, result, resume, trace, isQuestion, answerQuestion, assignment, member, sessionMode, exchanges, availableFiles, downstream}) {
  for (let round=0; ; round++) {
    if (!result?.trim() || await isQuestion(result) !== false) return {result};
    signal?.throwIfAborted();
    const data = {assignment,member,sessionMode,goal,criteria,downstream,exchanges,result,availableFiles:availableFiles?.(result)};
    const verdict = await assess(direct,data,signal,followUp);
    signal?.throwIfAborted();
    if (verdict.decision === 'pass') return {result};
    if (verdict.decision === 'question') {
      const answer = round < maxRepairs && await answerQuestion(result);
      if (!answer) return {result, waiting:true};
      result = await resume(answer);
      continue;
    }
    if (verdict.decision !== 'repair' || round >= maxRepairs)
      return {result, missing:verdict.evidence};
    exchanges.push({result,request:verdict.request});
    await trace('follow-up',verdict.request);
    result = await resume(verdict.request);
  }
}

module.exports = { assess, checkAssignment };

// A repair is a new tracked turn in the owner's existing native session.
const maxRepairs = 2;
async function acceptDelivery({owner, outcomes, review, dispatch, trace, signal}) {
  const item = outcomes.find(row=>row.agentId === owner);
  // Only a completed, ordinary text turn can contain a technical question.
  // Native prompts stay with the transport and never enter this branch.
  if (!item || outcomes.some(row=>!row.accepted &&
      !(row === item && row.clarification && row.waiting && row.text?.trim()))) return;
  for (let round=0; ; round++) {
    signal?.throwIfAborted();
    const verdict = await review(outcomes);
    signal?.throwIfAborted();
    item.assessment = verdict.evidence;
    if (item.waiting && verdict.decision !== 'repair') return;
    if (verdict.decision === 'pass') {
      item.status = 'passed';
      return;
    }
    item.accepted = false;
    item.status = 'failed';
    if (verdict.decision !== 'repair' || round >= maxRepairs || !item.taskId) return;
    await trace(verdict.evidence);
    item.waiting = false;
    item.clarification = false;
    try {
      const result = await dispatch(owner, verdict.request, [], {sessionMode:'continue',parentTask:item.taskId});
      Object.assign(item, {taskId:result.taskId,text:result.text,waiting:result.waiting,
        status:result.waiting?'waiting':'repairUnverified'});
      if (result.waiting || result.failed || !result.text?.trim()) return;
      item.status = 'recheck';
      item.accepted = true;
    } catch {
      signal?.throwIfAborted();
      item.status = 'repairUnknown';
      return;
    }
  }
}
module.exports.acceptDelivery = acceptDelivery;
