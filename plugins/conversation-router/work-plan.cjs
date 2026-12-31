function planningError(message) {
  return Object.assign(new Error(message), {code:'ROUTE_UNAVAILABLE'});
}
// A plan is a bounded DAG: one step per environment, references only to earlier steps.
const { sessionFields } = require('./session.cjs');
const assignmentFields = {
  clarification:{type:'string',maxLength:160,description:'逐字摘录用户本轮关于该成员向谁提问的原话。保留你、我等代词，不解释，不改写，无则省略。'},
  title:{type:'string',maxLength:32,description:'用户可见的具体任务名，尽量十字内，不带成员名或路径'},
  criteria:{type:'string',maxLength:500,description:'需跟进时填写该成员的最终交付条件，包含需要核对的具体内容'}
};
function validateAssignment(args) {
  for (const [key,field] of Object.entries(assignmentFields)) {
    if (Object.hasOwn(args,key) && (typeof args[key] !== 'string' || args[key].length > field.maxLength))
      throw Error('工具参数中的任务说明无效');
  }
}
function planTool(ids, parents) {
  return { type:'function', function:{
    name:'plan_work', description:'按用户分工派发多人任务，每项填写 title 和 criteria。独立步骤并行，依赖步骤用 after 引用前面的成员 ID。',
    parameters:{type:'object',additionalProperties:false,required:['steps'],properties:{
      deliveryOwner:{type:'string',enum:ids,description:'仅共同验收同一已有项目且授权修复时填写。负责实测并在同一窗口接收返工的成员，必须在 steps 中且不设 after，独立核对者也不设 after。依赖步骤仅在验收通过后执行。'},
      outline:{type:'string',maxLength:160,description:'直接说谁做什么。用户已分好工时只补充确实影响进度的依赖，没有新信息就省略。'},
      steps:{type:'array',minItems:2,maxItems:ids.length,items:{
        type:'object',additionalProperties:false,required:['agentId','prompt','sessionMode'],properties:{
          ...sessionFields(parents), ...assignmentFields,
          agentId:{type:'string',enum:ids},prompt:{type:'string',maxLength:800},
          after:{type:'array',items:{type:'string',enum:ids},uniqueItems:true}
        }
      }}
    }}
  }};
}

function validateSteps(steps, ids, required) {
  const seen = new Set();
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > ids.length) throw planningError('任务规划数量无效');
  for (const step of steps) {
    if (!step || !ids.includes(step.agentId) || seen.has(step.agentId) ||
        Object.keys(step).some(key => !Object.hasOwn(assignmentFields,key) && !['agentId','prompt','after','sessionMode','continueTask'].includes(key)) ||
        typeof step.prompt !== 'string' || !step.prompt.trim() || step.prompt.length > 800 ||
        (Object.hasOwn(step,'after') && (!Array.isArray(step.after) || step.after.some(id=>!seen.has(id)) ||
          new Set(step.after).size !== step.after.length))) throw planningError('任务规划成员或依赖无效');
    validateAssignment(step);
    seen.add(step.agentId);
  }
  if (required.some(id=>!seen.has(id))) throw planningError('任务规划遗漏指定成员');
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
        return { agentId, status: '前置任务未验收，未派发' };
      }
      checking = false;
      const result = await dispatch(agentId,prompt,inputs.map(({agentId,text})=>({agentId,text})), {sessionMode, parentTask, title:step.title, criteria:step.criteria, clarification:step.clarification});
      const accepted = !result.uncertain && !result.waiting && !result.failed && Boolean(result.text?.trim());
      return {agentId,taskId:result.taskId,text:result.text,deliveredFiles:result.deliveredFiles,userAnswers:result.userAnswers,accepted,clarification:result.clarification,waiting:result.waiting,status:result.waiting?'等待答复':accepted?'已返回':'未通过前置验收'};
    }).catch(()=>({agentId,status:checking ? '前置核对失败，未派发' : '执行结果未能核实'}));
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
    throw planningError('任务规划依赖核对失败');
  const byId = new Map(steps.map(step=>[step.agentId,step]));
  for (const {producer,consumer} of advice.dependencies) {
    const step = byId.get(consumer);
    if (!step || !byId.has(producer) || producer === consumer) throw planningError('任务规划依赖无效');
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
