const schema = require('./tools.json');
function planningError(planReason) {
  return Object.assign(new Error(planReason), {code:'ROUTE_UNAVAILABLE',planReason});
}
// A plan is a bounded DAG: one step per environment, references only to earlier steps.
const { sessionFields } = require('./session.cjs');
const assignmentFields = schema.assignment;
function validateAssignment(args) {
  for (const [key,field] of Object.entries(assignmentFields)) {
    if (Object.hasOwn(args,key) && (typeof args[key] !== 'string' || args[key].length > field.maxLength))
      throw planningError('invalidAssignment');
  }
}
function planTool(ids, parents) {
  const tool = structuredClone(schema.plan_work);
  const {deliveryOwner,steps} = tool.function.parameters.properties;
  deliveryOwner.enum = ids;
  steps.maxItems = ids.length;
  const fields = steps.items.properties;
  Object.assign(fields,sessionFields(parents),assignmentFields);
  fields.agentId.enum = ids;
  fields.after.items.enum = ids;
  return tool;
}

function validateSteps(steps, ids, required) {
  const seen = new Set();
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > ids.length) throw planningError('invalidCount');
  for (const step of steps) {
    if (!step || !ids.includes(step.agentId) || seen.has(step.agentId) ||
        Object.keys(step).some(key => !Object.hasOwn(assignmentFields,key) && !['agentId','prompt','after','sessionMode','continueTask'].includes(key)) ||
        typeof step.prompt !== 'string' || !step.prompt.trim() || step.prompt.length > 800 ||
        (Object.hasOwn(step,'after') && (!Array.isArray(step.after) || step.after.some(id=>!seen.has(id)) ||
          new Set(step.after).size !== step.after.length))) throw planningError('invalidMember');
    validateAssignment(step);
    seen.add(step.agentId);
  }
  if (required.some(id=>!seen.has(id))) throw planningError('missingMember');
}

async function executeSteps(steps, dispatch, verify, completed = []) {
  const jobs = new Map(completed.map(row=>[row.agentId,Promise.resolve(row)]));

  for (const step of steps) {
    if (jobs.has(step.agentId)) continue;
    const {agentId, prompt, after=[], sessionMode, parentTask} = step;
    let checking = after.length > 0;
    const job = Promise.all(after.map(id=>jobs.get(id))).then(async inputs=>{
      if (inputs.length && (inputs.some(input => !input.accepted) ||
          !await verify(prompt, inputs.map(({ agentId, text }) => ({
            agentId, goal: steps.find(item => item.agentId === agentId).prompt, result: text
          }))))) {
        return { agentId, status: 'blocked' };
      }
      checking = false;
      const result = await dispatch(agentId,prompt,inputs.map(({agentId,text})=>({agentId,text})), {sessionMode, parentTask, title:step.title, criteria:step.criteria, clarification:step.clarification});
      const accepted = !result.uncertain && !result.waiting && !result.failed && Boolean(result.text?.trim());
      return {agentId,taskId:result.taskId,text:result.text,deliveredFiles:result.deliveredFiles,userAnswers:result.userAnswers,accepted,clarification:result.clarification,waiting:result.waiting,status:result.waiting?'waiting':accepted?'returned':'rejected'};
    }).catch(()=>({agentId,status:checking ? 'checkFailed' : 'unknown'}));
    jobs.set(agentId,job);
  }
  return Promise.all(jobs.values());
}
// A delivery gate runs before dependent consumers, so they never receive a
// stale baseline and a rejected build cannot trigger additional work.
async function executeDelivery(steps, dispatch, verify, gate) {
  const independent = steps.filter(step=>!step.after?.length);
  const initial = await executeSteps(independent, dispatch, verify);
  await gate(initial);
  return executeSteps(steps, dispatch, verify, initial);
}
module.exports = { assignmentFields, validateAssignment, planTool, validateSteps, executeSteps, executeDelivery };

// Restrict an advisory review to adding ordering edges and isolating unrelated
// work. Neither prompts, recipients nor permissions can be supplied by it.
async function reviewDependencies(steps, live, review) {
  const running = live.filter(row => !row.finished && steps.some(step =>
    step.agentId === row.agentId && step.continueTask === row.id));
  if (!running.length && steps.slice(1).every(step => step.after?.length)) return;
  const advice = await review({
    steps:steps.map(({agentId,prompt,title,after})=>({agentId,prompt,title,after})),
    running:running.map(({agentId,title})=>({agentId,title}))
  });
  if (!Array.isArray(advice?.dependencies) || !Array.isArray(advice?.independent))
    throw planningError('dependencyError');
  const byId = new Map(steps.map(step=>[step.agentId,step]));
  for (const {producer,consumer} of advice.dependencies) {
    const step = byId.get(consumer);
    if (!step || !byId.has(producer) || producer === consumer) throw planningError('dependencyInvalid');
    step.after = [...new Set([...(step.after || []), producer])];
  }
  for (const id of advice.independent) {
    if (!running.some(row=>row.agentId===id)) continue;
    const step = byId.get(id);
    step.sessionMode = 'new';
    delete step.continueTask;
  }
  validateSteps(steps,[...byId.keys()],[]);
}
module.exports.reviewDependencies = reviewDependencies;
