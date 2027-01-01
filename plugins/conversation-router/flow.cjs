const schema = require('./tools.json');
const {skill, sections} = require('./skills.cjs');
const planning = sections('planning');
const voice = sections('voice');
const correction = sections('correction');
const copyText = require('./resources/flow.json');
function unavailable(message) {
  return Object.assign(new Error(message), {code:'ROUTE_UNAVAILABLE'});
}
function invalidArguments(message) {
  return Object.assign(new Error(message), {code:'INVALID_TOOL_ARGUMENTS'});
}

const { assess, checkAssignment, acceptDelivery } = require('./acceptance.cjs');
const { hasLlmConfiguration, normalizeMode } = require('./configuration.js');
// 能力策略与提示词属于插件；宿主只提供模型、选定会话和消息传输。
const dependencySkill = skill('dependencies');
const handoffSkill = skill('handoff');
const deliveryReport = skill('delivery-report');
const answerContract = skill('answer-contract');
const sharedSkill = skill('SKILL');
const coordinatorSkill = skill('coordinator');
const executorSkill = skill('executor');
function delegationText(turn, detail) {
  const task = detail?.prompt?.trim() || turn.text;
  const context = detail?.context?.trim();
  return context && !task.includes(context) ? task + '\n\n' + context : task;
}
const { sessionFields, selectSession, addressMember, broadcastSession } = require('./session.cjs');
const { decide } = require('./decision.cjs');
const { assignmentFields, validateAssignment, planTool, validateSteps, reviewDependencies, executeSteps, executeDelivery } = require('./work-plan.cjs');
const { inspectTool, inspectWork } = require('./inspect-work.cjs');
const boundSkill = skill('bound');
const messageStyle = skill('communication');
const progressPrompt = skill('progress');
const speechStyle = skill('speech');
const basePrompt = skill('direct');
const directPrompt = basePrompt + '\n' + messageStyle;
const voicePrompt = voice.direct + '\n' + speechStyle;
const intentPrompt = skill('intent');
async function notification(model, turn) {
  if (!model) return;
  try {
    const raw = await model.complete([
      { role: 'system', content: skill('waiting-notice') },
      { role: 'user', content: JSON.stringify({ text: turn.text.slice(0, 4000), attachments: turn.attachments.length }) }
    ]);
    const result = JSON.parse(raw);
    const text = typeof result.text === 'string' && result.text.trim();
    if (result.notify === true && text && !hasToolMarkup(text) && text.length <= 120 && !/[\r\n]/.test(text)) return text;
  } catch { /* An unavailable model never causes a canned reply or blocks execution. */ }
}
const summaryPrompt = [skill('REPORT'),messageStyle].join('\n');
function defaultRoute() {
  return {target:'direct', needsSearch:false, needsTask:false, reason:'no-dispatch'};
}
function validateIntent(parsed) {
  if (!parsed || !['direct', 'agent', 'read'].includes(parsed.target) || typeof parsed.needsSearch !== 'boolean' || typeof parsed.needsTask !== 'boolean') throw new Error('INVALID_INTENT');
  if (parsed.target === 'read' && !['status', 'history'].includes(parsed.query)) throw new Error('INVALID_READ_QUERY');
  return { target: parsed.needsSearch || parsed.needsTask ? 'agent' : parsed.target, needsSearch: parsed.needsSearch, needsTask: parsed.needsTask, reason: String(parsed.reason || 'semantic').slice(0, 80), ...(parsed.target === 'read' ? { query: parsed.query } : {}) };
}
function formatRead(result) {
  if (typeof result === 'string') return result;
  if (result?.kind === 'unbound') return JSON.stringify({bound:false});
  if (result?.kind !== 'session' || !result.view) throw new Error('INVALID_SESSION_VIEW');
  const {messages,waitingForInput,answer} = result.view;
  return JSON.stringify(result.query === 'history'
    ? {history:messages.slice(-12).map(({role,text})=>({role,text:excerpt(text,1200)}))}
    : {waitingForInput,complete:answer?.complete,failed:answer?.failed,text:excerpt(answer?.text || '',2000)});
}
async function routeMode(mode, turn, hasLlm, automatic, model) {
  mode = normalizeMode(mode, hasLlm);
  const reply = turn.fromVoice ? 'voice' : 'text';
  if (mode === 'agent') return {target:'agent',reply,reason:'mode-agent',needsTask:true,needsSearch:false};
  if (mode === 'auto' && turn.fromVoice && Array.isArray(turn.history) && !turn.attachments.length && model)
    return require('./live-intent.cjs').liveIntent(model, turn);
  if (mode === 'llm') {
    const route = await automatic();
    if (route.target !== 'direct') throw unavailable(copyText.llmOnly);
    return { ...route, reason: 'mode-llm' };
  }
  return automatic();
}
const eventSkill = skill('event-response');
async function describeEvent(direct, event, voice = false, signal) {
  if (!direct || direct.name === 'unconfigured') throw unavailable('NO_EVENT_MODEL');
  const timeout = AbortSignal.timeout(voice ? 2500 : 8000);
  const limit = signal ? AbortSignal.any([signal,timeout]) : timeout;
  const system = [eventSkill, voice ? speechStyle : messageStyle, voice && event.kind==='accepted' ? skill('voice-receipt') : ''].join('\n');
  const data = JSON.stringify(event);
  limit.throwIfAborted();
  async function generate() {
    if (direct?.summarize) return direct.summarize(data,system,limit);
    if (!direct?.request) throw unavailable('NO_EVENT_MODEL');
    const result = await direct.request([{role:'system',content:system},{role:'user',content:data}],undefined,limit);
    if (!result.tool_calls?.length) return result.content;
  }
  // Custom providers may ignore AbortSignal. Never deliver a late status update.
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(limit.reason);
    limit.addEventListener('abort',abort,{once:true});
  });
  const text = await Promise.race([generate(),cancelled]).finally(()=>limit.removeEventListener('abort',abort));
  limit.throwIfAborted();
  if (typeof text !== 'string' || !text.trim() || hasToolMarkup(text) || text.length > (voice ? 120 : 1200))
    throw unavailable('NO_EVENT_RESPONSE');
  if (/^\s*[\[{]/.test(text)) throw unavailable('INVALID_EVENT_RESPONSE');
  return text.trim();
}

const execute = schema.call_agent;
const query = schema.query_agent;

// Only free-text results reach this check. Native approvals stay on the bound prompt channel.
function userFacts(turn) {
  const messages = (turn.history || []).flatMap(row=>{
    if (row.role !== 'user') return [];
    try {
      const data = JSON.parse(row.content);
      return data.window === turn.origin && typeof data.text === 'string' ? [data.text.slice(0,800)] : [];
    } catch { return []; }
  });
  return [...messages.slice(-8),turn.text];
}

function hasToolMarkup(text) {
  if (typeof text !== 'string') return false;
  if (/^\[\d+ · [^\n]+ · (?:processing|completed|waiting|failed)\]/u.test(text)) return true;
  if (/<(?:[|｜]+DSML[|｜]+|tool_call\b|function_calls\b)/iu.test(text)) return true;
  if (!text.trimStart().startsWith('{')) return false;
  try {
    const record = JSON.parse(text);
    return ['window', 'sender', 'text', 'at'].every(key => Object.hasOwn(record, key));
  } catch { return false; }
}

function readState(value) {
  try { return JSON.parse(value)?.state; } catch { return undefined; }
}
function cleanAnswer(value, fallback, requireEnvelope = false) {
  if (hasToolMarkup(value)) return fallback;
  try {
    const report = JSON.parse(value);
    if (report?.state === 'reported' && typeof report.text === 'string' && !hasToolMarkup(report.text)) return report.text.trim() || fallback;
    if (report?.state) return fallback;
  } catch { /* Plain conversation text. */ }
  return requireEnvelope ? fallback : value.trim() || fallback;
}

const {historyLimits, excerpt, searchHistory, historicalTasks} = require('./history.cjs');

// Resolve one operation for the entire server-bound recipient snapshot.
async function planBroadcast(turn, direct, mode, signal) {
  if (turn.query) {
    if (!['status','history'].includes(turn.query)) throw new Error(copyText.invalidRead);
    return {target:'read',query:turn.query};
  }
  if (mode === 'llm') throw unavailable(copyText.llmBroadcast);
  if (mode === 'agent' || direct.name === 'unconfigured') return {target:'agent'};
  if (!direct.request || mode !== 'auto') throw new Error(copyText.noMembers);
  const broadcast = structuredClone(schema.broadcast);
  broadcast.function.parameters.properties.message.enum = [turn.text];
  const reply = await direct.request([
    {role:'system',content:coordinatorSkill + '\n' + skill('broadcast')},
    ...(turn.history || []), {role:'user',content:turn.text}
  ],[broadcast,query],signal);
  const calls = reply.tool_calls ?? [];
  if (Array.isArray(calls) && !calls.length && reply.content?.trim()) return {target:'direct',answer:reply.content.trim()};
  const [call] = Array.isArray(calls) ? calls : [];
  if (calls.length !== 1 || typeof call?.id !== 'string' || !call.id.trim() || typeof call.function?.arguments !== 'string' || call.type !== 'function') throw new Error(copyText.invalidBroadcast);
  let args;
  try { args = JSON.parse(call.function.arguments); } catch { throw new Error(copyText.invalidBroadcastArgs); }
  if (args && Object.keys(args).length === 1) {
    if (call.function.name === 'query_agent' && ['status','history'].includes(args.query))
      return {target:'read',query:args.query};
    if (call.function.name === 'call_agent' && args.message === turn.text) return {target:'agent'};
  }
  throw new Error(copyText.invalidBroadcastTarget);
}

const {scopeFor, questionCheck} = require('./scope.cjs');
function pendingInteraction(turn) {
  const pending = [...(turn.interactions?.values() || [])].filter(item => turn.coordinator || item.agentId === turn.boundId);
  if (!pending.length) return;
  return { target:'direct', reason:'bound-prompt', reply:turn.fromVoice ? 'voice' : 'text',
    needsTask:false, needsSearch:false, event:{kind:'pending',windows:pending.map(row=>row.origin)} };
}

// A progress read already has an authoritative source. No model-selected
// commands are needed to inspect tasks in the current conversation.
async function conversationProgress(turn, direct, signal) {
  const current = (turn.refreshIndex?.() ?? turn.index ?? []).filter(row => row.origin === turn.origin);
  const snapshot = inspectWork(turn.coordinator ? turn.directory : [turn.binding], { ...turn, index:current, refreshIndex:undefined }, new Map(), {});
  const route = { target:'direct', reason:'fc-inspect', reply:turn.fromVoice ? 'voice' : 'text',
    needsTask:false, needsSearch:false };
  const timeout = AbortSignal.timeout(8000);
  try {
    const response = await direct.request([
      {role:'system',content:(turn.fromVoice ? speechStyle : messageStyle) + '\n' + progressPrompt},
      {role:'user',content:JSON.stringify({query:turn.text,...snapshot,history:turn.liveCall ? turn.history?.slice(-6) : undefined})}
    ], undefined, signal ? AbortSignal.any([signal,timeout]) : timeout);
    if (!response.tool_calls?.length && response.content?.trim() && !hasToolMarkup(response.content))
      route.answer = cleanAnswer(response.content,route.answer);
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('progress_summary_unavailable', Number.isInteger(error?.status) ? error.status :
      timeout.aborted ? 'timeout' : 'request_failed');
  }
  if (!route.answer) throw Object.assign(unavailable('NO_PROGRESS_RESPONSE'), {
    snapshot:{tasks:snapshot.recent.map(({title,status})=>({title,status}))}
  });
  return route;
}

async function plan(turn, direct, mode, signal, onText) {
  // Retry only pre-dispatch validation. Never replay an execution or partial speech.
  let emitted = false;
  const forward = onText && (async text=>{ emitted = true; await onText(text); });
  try { return await planOnce(turn,direct,mode,signal,forward); }
  catch (error) {
    if (!turn.liveCall || emitted || error?.code !== 'INVALID_TOOL_ARGUMENTS' || error.batch) throw error;
    signal?.throwIfAborted();
    return planOnce(turn,direct,mode,signal,onText,true);
  }
}

async function planOnce(turn, direct, mode, signal, onText, retry=false) {
  mode = normalizeMode(mode, direct.name !== 'unconfigured');
  if (turn.query) {
    if (!['status','history'].includes(turn.query) || turn.coordinator || turn.attachments?.length || mode === 'llm') {
      throw new Error(copyText.selectMember);
    }
    if (turn.queryTask && (turn.broadcast || turn.query !== 'status' || !turn.queryTask.id))
      throw new Error(copyText.missingTask);
    return { target:'read', query:turn.query, taskId:turn.queryTask?.id, reason:'explicit-query', reply:'text', needsTask:false, needsSearch:false };
  }
  if (turn.broadcast && turn.allowExecution === false && turn.broadcastIntent?.target !== 'read') throw new Error(copyText.denied);
  const reminder = pendingInteraction(turn);
  const explain = (kind, facts = {}) => describeEvent(direct, {kind,...facts}, turn.fromVoice, signal);
  if (reminder && !direct.request) return reminder;
  if (turn.broadcast && turn.broadcastIntent?.target === 'read')
    return {...turn.broadcastIntent,reason:'group-query',reply:turn.fromVoice?'voice':'text'};
  if (turn.broadcast && mode !== 'llm') {
    if (reminder) return reminder;
    if (turn.broadcastIntent?.target !== 'agent') throw new Error(copyText.missingDecision);
    const session = mode === 'auto' ? await broadcastSession(turn,direct,signal,historicalTasks(turn,[],[])) : {};
    return {...await routeMode('agent',turn,false), ...session, reason:'group-all'};
  }
  const restricted = mode === 'llm' || turn.allowExecution === false;
  if (turn.allowExecution === false && (!direct.request || mode === 'agent')) throw new Error(copyText.denied);
  if (!direct.request || (!turn.coordinator && mode === 'llm') || mode === 'agent') return reminder || null;
  const directory = turn.directory || [];
  const scopeDecision = await scopeFor(turn,direct,signal,restricted);
  if (reminder && !scopeDecision.independent && scopeDecision.intent.target !== 'read') return reminder;
  const intent = scopeDecision.intent;
  const limit = scopeDecision.limit;
  const discuss = restricted || scopeDecision.discuss || (turn.binding && turn.binding.execute === false && turn.binding.read === false && !turn.coordinator && !turn.searchChat);
  const liveVoice = turn.liveCall === true;
  const conversational = liveVoice && scopeDecision.discuss;
  if (liveVoice && !turn.coordinator && turn.binding && intent.query==='status' && turn.tasks?.size) {
    return conversationProgress(turn,direct,signal);
  }
  const lookup = structuredClone(query);
  const dispatch = structuredClone(execute);
  if (reminder && scopeDecision.independent) dispatch.function.parameters.properties.independent = {type:'boolean',const:true};
  // The transport supplies the original text. Keep the legacy field exact if supplied.
  dispatch.function.parameters.properties.message.enum = [turn.text];
  const planIds = limit.members.map(item => item.id);
  const canPlan = turn.coordinator && turn.dispatchStep && !discuss && intent.target !== 'read' &&
    planIds.length > 1 && limit.required.every(id => planIds.includes(id));
  if (turn.coordinator && !discuss && intent.target !== "read" && (limit.unavailable || (!canPlan && limit.required.length > 1))) {
    return { target:'direct', reason:'fc-target', reply:turn.fromVoice ? 'voice' : 'text',
      needsTask:false, needsSearch:false, answer:await explain('not_dispatched', {reason:limit.reason}) };
  }
  const live = turn.index || Array.from(turn.tasks || [], ([id, task]) => ({ id, title: task.title, status: task.status, finished: task.finished }));
  if (!discuss && turn.coordinator && !turn.attachments.length && intent.query === 'status' && directory.length) {
    const active = turn.index?.filter(task => !task.finished && task.origin === turn.origin) || [];
    // Explicit member lookups may need a native read or a different window.
    const named = limit.required.length > 0;
    if (active.length > 1 || (active.length && turn.origin && !named))
      return conversationProgress(turn, direct, signal);
  }
  const archived = historicalTasks(turn, live, directory);
  const index = [...Array.from(archived.values(), ({id, origin, agentId, title, status}) =>
    ({id, origin, agentId, title, status: status, archived:true})), ...live.map(({ id, agentId, origin, title, status }) => ({ id, agentId, origin, title, status }))];
  if (index.length) lookup.function.parameters.properties.taskId = {...schema.optional.taskId,enum:index.map(task=>task.id)};
  const environments = turn.coordinator ? directory : turn.binding ? [turn.binding] : [];
  if (environments.length) dispatch.function.parameters.properties.acknowledgement = schema.optional.acknowledgement;
  const sessionIds = new Set(environments.filter(item => item.taskSessions).map(item => item.id));
  const parents = index.map(row => ({ id: row.id, agentId: row.agentId || turn.boundId }))
    .filter(row => sessionIds.has(row.agentId));
  if (environments.length) {
    Object.assign(dispatch.function.parameters.properties, sessionFields(parents));
    if (sessionIds.size) Object.assign(dispatch.function.parameters.properties,assignmentFields);
    dispatch.function.parameters.required.push('sessionMode');
  }
  const tools = [];
  for (const candidate of intent.target === 'read' ? [lookup] : [dispatch, lookup]) {
    if (discuss) break;
    if (!turn.coordinator && turn.binding && turn.fromVoice) {
      if (candidate === dispatch && (turn.binding.ready === false || turn.binding.execute === false)) continue;
      if (candidate === lookup && !index.length && (turn.binding.ready === false || turn.binding.read === false)) continue;
    }
    if (turn.coordinator && candidate === lookup && intent.query === 'status' &&
        live.filter(task => !task.finished && task.origin === turn.origin).length > 1) continue;
    if (turn.coordinator) {
      const ids = directory.filter(item => candidate === dispatch ? item.ready && item.execute && limit.allowed(item)
        : (item.ready && item.read) || index.some(t => t.agentId === item.id && (item.ready || archived.has(t.id)))).map(item => item.id);
      if (!ids.length) continue;
      candidate.function.parameters.properties.agentId = { ...schema.optional.agentId, enum:ids };
      candidate.function.parameters.required.push('agentId');
    }
    tools.push(candidate);
  }
  const stoppable = live.filter(task => !task.finished && environments.some(item =>
    item.stop && item.ready && item.id === (task.agentId || turn.boundId) && (!turn.coordinator || limit.allowed(item))));
  if (!discuss && intent.target !== 'read' && stoppable.length) {
    const stop = structuredClone(schema.stop_task);
    stop.function.parameters.properties.taskId.enum = stoppable.map(row=>row.id);
    tools.push(stop);
  }
  const assigned = limit.required.length > 1;
  if (canPlan) {
    const plan = planTool(planIds, parents);
    if (assigned) delete plan.function.parameters.properties.deliveryOwner;
    tools.push(plan);
  }
  const scope = environments;
  if (!discuss && scope.length) tools.push(inspectTool);
  if (!discuss && turn.searchChat) tools.push(structuredClone(schema.read_chat));
  const processReasons = new Set(['acknowledgement','queued','plan-step','delegation','plan-outline','review','follow-up']);
  // Completed and concurrent turns are reference data, not outstanding user
  // requests. Keep transport history out of the actionable user-message lane.
  const records = [], plain = [];
  for (const row of turn.history || []) {
    if (hasToolMarkup(row.content) && row.role === 'assistant' && !row.content.startsWith('{')) continue;
    try {
      const {at,window,sender,task,reason,text,media} = JSON.parse(row.content);
      if (window && sender && typeof text === 'string') {
        if (!processReasons.has(reason) && !hasToolMarkup(text))
          records.push({at,window,sender,task,reason,text,media,role:row.role});
        continue;
      }
    } catch { /* Voice history and legacy text are not envelopes. */ }
    if (row.role !== 'assistant' || !hasToolMarkup(row.content)) plain.push(row);
  }
  // Keep the last visible exchange adjacent to a short reply. The task
  // ledger and concurrent agent output are not the user's choice list.
  const last = records.findLast(row => row.window === turn.origin && row.task === scopeDecision.choiceTask);
  const focus = turn.coordinator && last?.task && last.role === 'assistant' && last.reason === 'fc-plan'
    ? { request:turn.chatRecords?.find(row => row.id === last.task && row.agent === turn.origin &&
        row.direction === 'in')?.text, reply:last.text } : undefined;
  const choosing = !!(focus?.request && !discuss && scopeDecision.choiceTask);
  const messages = [
    { role: 'system', content: [
      sharedSkill,
      executorSkill,
      turn.coordinator ? '' : boundSkill,
      restricted ? planning.restricted : '',
      planning.context,
      JSON.stringify({environment:turn.coordinator ? {role:'coordinator',directory} : turn.binding || null,
        tasks:index,taskCount:index.length,attachments:turn.attachments.length}),
      discuss ? planning.noTools : '',
      turn.fromVoice ? speechStyle : messageStyle,
      turn.coordinator ? coordinatorSkill : ''
    ].join('\n') },
    ...plain,
    ...(!choosing && records.length ? [{role:'assistant', content:JSON.stringify(records)}] : []),
    ...(choosing ? [{role:'assistant',content:JSON.stringify({previousDelivery:focus})}] : []),
    { role: 'user', content: turn.text }
  ];
  // Completed task IDs stay in the index. Avoid conditioning the model on
  // transport records or sequences of self-generated receipt messages.
  const assignedWork = assigned && canPlan;
  const singleAssignment = turn.coordinator && !discuss && !scopeDecision.stop && intent.target !== 'read' &&
    limit.required.length === 1 && !choosing;
  if (singleAssignment) {
    delete dispatch.function.parameters.properties.message;
    dispatch.function.description = schema.selected.description;
    dispatch.function.parameters.properties.prompt = schema.selected.prompt;
    dispatch.function.parameters.required.push('prompt');
  }
  const requested = scopeDecision.newSessions;
  const separate = requested && !discuss && !assignedWork && !choosing && !reminder &&
    sessionIds.size && tools.includes(dispatch) && turn.dispatchStep;
  if (separate) {
    delete dispatch.function.parameters.properties.continueTask;
    dispatch.function.parameters.properties.sessionMode.enum = ['new'];
    if (requested > 1) {
      dispatch.function.parameters.required.push('title');
      if (!dispatch.function.parameters.required.includes('prompt')) dispatch.function.parameters.required.push('prompt');
      messages[0].content += '\n' + correction.independent + '\n' + JSON.stringify({newSessions:requested});
    }
  }
  const preferredTool = choosing || singleAssignment || separate ? 'call_agent' : assignedWork ? 'plan_work' : undefined;
  const applicable = preferredTool ? tools.filter(t => t.function.name === preferredTool) : tools;
  if (choosing) {
    // The transport owns the verbatim reply. Expose only the executor fields.
    const spec = dispatch.function;
    delete spec.parameters.properties.message;
    spec.description = schema.choice.description;
    const related = parents.filter(row => row.id === last.task + ':' + row.agentId);
    delete spec.parameters.properties.continueTask;
    Object.assign(spec.parameters.properties, sessionFields(related));
  }
  const offered = scopeDecision.stop ? applicable.filter(item=>item.function.name === 'stop_task') : applicable;
  if (conversational) {
    const members = turn.coordinator ? directory : [turn.binding].filter(Boolean);
    messages[0].content = [voicePrompt,voice.conversation,voice.facts,JSON.stringify({
      tasks:scopeDecision.tasks,
      canDelegate:!restricted && members.some(item=>item.ready && item.execute),
      canRead:members.some(item=>item.ready && item.read),
      canSearchChat:!!turn.searchChat
    })].join('\n');
  } else if (turn.fromVoice) messages[0].content += '\n' + voice.permissions + '\n' + JSON.stringify({tools:offered.map(t=>t.function.name)});
  const available = offered.length ? offered : undefined;
  if (available) messages[0].content += '\n' + answerContract;
  function parseIndependent(calls,count) {
    if (!Array.isArray(calls) || calls.length!==count || count<2 || count>16) return;
    const seen = new Set(), prompts = new Set(), jobs = [];
    for (const call of calls) {
      if (call?.type!=='function' || call.function?.name!=='call_agent' ||
          typeof call.id!=='string' || !call.id.trim() || seen.has(call.id)) return;
      seen.add(call.id);
      let args;
      try { args=JSON.parse(call.function.arguments); } catch { return; }
      const id = turn.coordinator ? args?.agentId : turn.boundId;
      if (!args || typeof args!=='object' || Array.isArray(args) || !sessionIds.has(id) || !environments.some(t=>t.id===id && t.ready && t.execute) ||
          (turn.coordinator && !limit.allowed({id})) || args.sessionMode!=='new' || 'continueTask' in args ||
          Object.keys(args).some(key=>!Object.hasOwn(dispatch.function.parameters.properties,key)) ||
          (args.message!==undefined && args.message!==turn.text) ||
          typeof args.prompt!=='string' || !args.prompt.trim() || args.prompt.length>800 ||
          typeof args.title!=='string' || !args.title.trim() || hasToolMarkup(args.prompt) || hasToolMarkup(args.title) ||
          prompts.has(args.prompt.trim())) return;
      try { validateAssignment(args); } catch { return; }
      prompts.add(args.prompt.trim());
      jobs.push({agentId:id,prompt:args.prompt,title:args.title,criteria:args.criteria});
    }
    return jobs;
  }
  if (retry) messages[0].content += '\n' + correction.retry;
  const streaming = onText && direct.streamRequest;
  const provisional = streaming && available;
  let reply = streaming ? await direct.streamRequest(messages, available, provisional ? async () => {} : onText, signal)
    : await direct.request(messages, available, signal);
  // Never interpret textual imitations of tool calls as executable arguments.
  if (separate && requested>1 && !parseIndependent(reply.tool_calls,requested)) {
    signal?.throwIfAborted();
    reply=await direct.request([...messages,{role:'system',content:correction.independent+'\n'+JSON.stringify({newSessions:requested})}],available,signal);
  } else if ((singleAssignment || separate) && !reply.tool_calls?.length) {
    signal?.throwIfAborted();
    reply = await direct.request([...messages, { role:'system', content:
      correction.requireDispatch
    }], available, signal);
  } else if (!streaming && available && !reply.tool_calls?.length && hasToolMarkup(reply.content)) {
    const retry = [messages[0], messages.at(-1)];
    retry[0] = { ...retry[0], content: retry[0].content +
      correction.nativeOnly };
    reply = await direct.request(retry, available, signal);
  }
  function stepSession(step) {
    if (!step.sessionMode && !step.continueTask && parents.some(row => row.agentId === step.agentId))
      throw invalidArguments(copyText.missingStepSession);
    return selectSession(step, step.agentId, parents, turn.interactions);
  }
  // Before any side effect, give the planner one chance to correct an incomplete
  // multi-member call. Never repair a plan by dispatching extra work afterwards.
  if (canPlan && limit.required.length > 1 && reply.tool_calls?.length === 1) {
    const selected = reply.tool_calls[0].function;
    let complete = false;
    if (selected?.name === 'plan_work') {
      try {
        const {steps} = JSON.parse(selected.arguments);
        validateSteps(steps, planIds, limit.required);
        steps.forEach(stepSession);
        complete = true;
      } catch { /* Retry only the planning request. */ }
    }
    if (!complete && (assignedWork || ['call_agent','plan_work'].includes(selected?.name))) {
      reply = await direct.request([...messages, {role:'system',content:
        correction.plan + '\n' + JSON.stringify({required:limit.required})}],
        tools.filter(t => t.function.name === 'plan_work'), signal);
    }
  }
  if (choosing && reply.tool_calls?.length === 1) {
    const selected = reply.tool_calls[0].function;
    try {
      const args = JSON.parse(selected.arguments);
      if (selected.name !== 'call_agent' || args.message || !args.sessionMode ||
          (args.continueTask && args.continueTask !== last.task + ':' + args.agentId))
        throw new Error('invalid choice binding');
      selectSession(args, args.agentId, parents, turn.interactions);
    } catch {
      reply = await direct.request([...messages,{role:'system',content:
        correction.correctChoice}],available,signal);
    }
  }
  const base = { reply: turn.fromVoice ? 'voice' : 'text', needsTask: false, needsSearch: false };
  const pendingAfterPlan = pendingInteraction(turn);
  if (pendingAfterPlan && intent.target !== 'read' && (!reminder || !scopeDecision.independent)) return pendingAfterPlan;
  const calls = reply.tool_calls ?? [];
  if (!Array.isArray(calls)) throw new Error(copyText.invalidCalls);
  if (calls.length > 1 || (separate && requested > 1)) {
    if (!turn.dispatchStep || !offered.includes(dispatch) || choosing || reminder || assignedWork ||
        intent.target==='read' || scopeDecision.stop || turn.attachments.length || !sessionIds.size)
      throw new Error(copyText.invalidCalls);
    let count = requested;
    if (!count) {
      const checked = await scopeFor({...turn,verifyBatch:true},direct,signal,restricted);
      if (checked.discuss || checked.intent.target==='read' || checked.stop) throw new Error(copyText.invalidCalls);
      count = checked.newSessions;
    }
    const jobs = parseIndependent(calls,count);
    if (!jobs) throw Object.assign(invalidArguments(copyText.invalidCalls),{batch:true});
    return {...base,target:'agent',reason:'fc-plan',executePlan:async parent=>{
      parent?.throwIfAborted();
      if (!turn.coordinator && [...(turn.tasks?.values() || [])].filter(task=>!task.finished).length+jobs.length>16)
        throw unavailable(copyText.overloaded);
      const results = await Promise.allSettled(jobs.map(({agentId,prompt,title,criteria})=>
        turn.dispatchStep(agentId,prompt,[],{sessionMode:'new',title,criteria,groupId:scopeDecision.groupId,assignment:turn.text})));
      const rows = results.map((r,i)=>({title:jobs[i].title,
        ...(r.status==='fulfilled' ? {result:excerpt(r.value.text,1200),failed:r.value.failed,waiting:r.value.waiting,uncertain:r.value.uncertain} : {failed:true})}));
      return {target:'direct',backend:direct.name,failed:rows.some(r=>r.failed),waiting:rows.some(r=>r.waiting),
        uncertain:rows.some(r=>r.uncertain),text:await describeEvent(direct,{kind:'batch_result',rows},turn.fromVoice,parent)};
    }};
  }
  if (!calls.length) {
    if (singleAssignment || separate) {
      let clarification;
      try { clarification = JSON.parse(reply.content); } catch { /* No confirmed dispatch. */ }
      const question = clarification?.state === 'needs_input' && typeof clarification.text === 'string' &&
        !hasToolMarkup(clarification.text) && clarification.text.trim();
      return {...base,target:'direct',reason:'fc-clarify',answer:question || await explain('not_dispatched')};
    }
    if (!discuss && turn.coordinator && intent.query === 'status' && !streaming) {
      const current = inspectWork(scope,turn,archived,{}).recent.filter(row=>!row.historical && row.assignment);
      if (current.length) {
        const response = await direct.request([
          {role:'system',content:progressPrompt + '\n' + messageStyle},
          {role:'user',content:JSON.stringify({query:turn.text,tasks:current,members:directory.map(({id,name})=>({id,name}))})}
        ],undefined,signal);
        if (response.content?.trim() && !hasToolMarkup(response.content))
          return {...base,target:'direct',reason:'fc-inspect',answer:cleanAnswer(response.content, '') || await explain('progress_unverified')};
      }
    }
    if (typeof reply.content !== 'string' || !reply.content.trim()) throw new Error(copyText.emptyReply);
    let answer = cleanAnswer(reply.content, '', !!available);
    if (!answer && liveVoice && available && !preferredTool && !scopeDecision.stop && !hasToolMarkup(reply.content)) {
      signal?.throwIfAborted();
      const review = await direct.request([...messages,{role:'system',content:voice.reconsider}],undefined,signal);
      signal?.throwIfAborted();
      if (review.tool_calls?.length) throw invalidArguments(copyText.forbiddenTool);
      answer = cleanAnswer(review.content, '', true);
      if (!answer && readState(review.content) !== 'unconfirmed') throw unavailable('NO_EVENT_RESPONSE');
    }
    return { ...base, target: 'direct', reason: 'fc-direct', streamed: Boolean(streaming && !provisional), answer: answer || await explain('not_dispatched',{restricted,discuss}) };
  }
  const call = calls[0];
  const fn = call?.function;
  if (turn.coordinator && !discuss && intent.target !== 'read' && fn?.name === 'call_agent' &&
      !tools.some(t => t.function.name === fn.name)) {
    return { ...base, target:'direct', reason:'fc-target', answer:await explain('not_dispatched', {reason:limit.reason}) };
  }
  if (choosing && fn?.name !== 'call_agent') throw new Error(copyText.forbiddenTool);
  if (restricted && fn) throw invalidArguments(copyText.forbiddenTool);
  if (discuss && fn) return {...base,target:'direct',reason:'fc-target',answer:await explain('discussion_only')};
  if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() ||
      !offered.some(t => t.function.name === fn?.name) || typeof fn.arguments !== 'string') {
    throw new Error(copyText.forbiddenTool);
  }
  let args;
  try { args = JSON.parse(fn.arguments); } catch { throw invalidArguments(copyText.invalidArgs); }
  if (fn.name === 'call_agent' && args?.message === '') delete args.message;
  const read = fn.name === 'query_agent';
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(tools.find(t => t.function.name === fn.name).function.parameters.properties, key)) ||
      ['prompt','context'].some(key => Object.hasOwn(args, key) &&
        (typeof args[key] !== 'string' || args[key].length > (key === 'prompt' ? 800 : 1600))) ||
      (read ? !['status', 'history'].includes(args.query) : Object.hasOwn(args, 'message') && args.message !== turn.text)) {
    throw invalidArguments(copyText.modifiedMessage);
  }
  if (typeof args.acknowledgement === 'string') {
    const notice = args.acknowledgement.trim();
    if (notice && !hasToolMarkup(notice) && notice.length <= 80 && !/[\r\n]/u.test(notice)) base.notification = notice;
  }
  if (fn.name === 'call_agent') {
    if ('independent' in args && args.independent !== true) throw invalidArguments(copyText.invalidIndependent);
    validateAssignment(args);
    base.title = args.title;
    if (scopeDecision.groupId) base.groupId=scopeDecision.groupId;
    base.clarification = args.clarification;
    base.criteria = args.criteria;
    if (separate && (args.sessionMode !== 'new' || args.continueTask !== undefined))
      throw invalidArguments(copyText.missingSession);
    const target = turn.coordinator ? args.agentId : turn.boundId;
    if (choosing && args.continueTask && args.continueTask !== last.task + ':' + target)
      throw invalidArguments(copyText.invalidChoice);
    if (args.sessionMode === undefined && !args.continueTask && parents.some(row => row.agentId === target))
      throw invalidArguments(copyText.missingSession);
    Object.assign(base, selectSession(args, target, parents, turn.interactions));
    if (base.parentTask) {
      delete args.context;
      delete args.prompt;
      if (turn.coordinator) {
        // Only the user's own instruction for this exact child may accompany
        // a selection. Never forward assistant output or planner arguments.
        args.prompt = choosing && base.parentTask === last.task + ':' + target ? turn.text +  '\n\n' + JSON.stringify({originalRequest:focus.request})
          : await addressMember(turn.text, direct, signal);
      }
    }
  }
  if (fn.name === 'plan_work') {
    validateSteps(args.steps, planIds, limit.required);
    const owner = args.deliveryOwner;
    if (owner !== undefined && (!sessionIds.has(owner) || !args.steps.some(step=>step.agentId===owner && !step.after?.length)))
      throw Error(copyText.repairUnsupported);
    if (args.outline !== undefined && (typeof args.outline !== 'string' || args.outline.length > 160 || hasToolMarkup(args.outline)))
      throw Error(copyText.invalidOutline);
    if (assigned && !owner && live.some(task => !task.finished && task.origin === turn.origin)) {
      args.steps.forEach(stepSession);
      await reviewDependencies(args.steps, live.filter(row=>row.origin===turn.origin), async data=>{
        const result = await direct.request([
          {role:'system',content:dependencySkill},
          {role:'user',content:JSON.stringify({request:turn.text,...data})}
        ],undefined,signal);
        return JSON.parse(result.content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'));
      });
    }
    for (const step of args.steps) {
      if (owner) delete step.criteria;
      else if (assigned && sessionIds.has(step.agentId) && !step.criteria?.trim()) step.criteria = step.prompt;
      Object.assign(step, stepSession(step));
    }
    const verify = async (nextStep, inputs) => {
      const review = await direct.request([
        {role:'system',content:handoffSkill},
        {role:'user',content:JSON.stringify({request:turn.text, nextStep,
          inputs:inputs.map(item => ({...item,result:excerpt(item.result,Math.floor(12000/inputs.length))}))})}
      ], undefined, AbortSignal.timeout(8000));
      if (review.tool_calls?.length) return false;
      const verdict = JSON.parse(review.content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'));
      return verdict.accepted === true;
    };
    const executePlan = async parent => {
      parent?.throwIfAborted();
      if (!assigned && args.outline?.trim() && !turn.fromVoice)
        await turn.trace?.('plan-outline', args.outline.trim(), '@coordinator', turn.taskId);
      const snapshot = rows => rows.map(({taskId,...row}) => ({
        ...row, name:directory.find(item=>item.id===row.agentId)?.name, text:row.text && excerpt(row.text,Math.floor(12000/rows.length))
      }));
      const facts = userFacts(turn);
      const dispatch = (agentId,prompt,inputs,session) => {
        const downstream = args.steps.filter(step => step.after?.includes(agentId)).map(step => step.agentId);
        return turn.dispatchStep(agentId,prompt,inputs,{...session, facts, downstream, groupId:scopeDecision.groupId,
          assignment:turn.text, member:directory.find(row=>row.id===agentId)?.name});
      };
      const gate = outcomes => acceptDelivery({
        owner, outcomes, signal:parent, dispatch:turn.dispatchStep,
        review:rows=>assess(direct,{goal:turn.text,owner,results:snapshot(rows)},parent),
        trace:text=>turn.trace?.('review',text,'@coordinator',turn.taskId)
      });
      const outcomes = owner
        ? await executeDelivery(args.steps,dispatch,verify,gate)
        : await executeSteps(args.steps,dispatch,verify);
      const evidence = snapshot(outcomes);
      const waiting = outcomes.some(row => row.waiting);
      const failed = !waiting && outcomes.some(row => !row.accepted);
      return { target:'direct', backend:direct.name, waiting, failed, text:await report(JSON.stringify(evidence),parent) };
    };
    return { ...base, target:'agent', reason:'fc-plan', executePlan };
  }
  if (fn.name === 'stop_task') {
    const target = stoppable.find(row => row.id === args.taskId);
    if (!target) throw invalidArguments(copyText.invalidStop);
    return { ...base, target: 'agent', reason: 'fc-stop', agentId: target.agentId, taskId: target.id };
  }
  if (fn.name === 'inspect_work') {
    const snapshot = inspectWork(scope, turn, archived, args);
    return { ...base, target: 'direct', reason: 'fc-inspect', answer: await report(JSON.stringify(snapshot), signal) };
  }
  if (fn.name === 'read_chat') {
    if (typeof args.keyword !== 'string' || args.keyword.length > 200 ||
        ('window' in args && typeof args.window !== 'string')) throw new Error(copyText.invalidHistory);
    const raw = await turn.searchChat(args.keyword, args.window);
    return { ...base, target: 'direct', reason: 'fc-chat', answer: await report(raw, signal) };
  }
  if (!read && !turn.text.trim() && !turn.attachments.length) throw new Error(copyText.missingText);
  if (turn.coordinator) {
    const choice = directory.find(item => item.id === args.agentId);
    if (!choice) throw new Error(copyText.noTarget);
    if (!read && !limit.allowed(choice))
      return { ...base, target:'direct', reason:'fc-target', answer:await explain('not_dispatched', {reason:limit.reason}) };
    if (!choice.ready && !read) throw Object.assign(new Error(choice.name + copyText.offline), {code:'ROUTE_UNAVAILABLE'});
    if (!read && !choice.execute) throw new Error(choice.name + copyText.unsupported);
    if (read && args.query === 'status' && !Object.hasOwn(args, 'taskId')) {
      const matches = index.filter(task => task.agentId === choice.id);
      if (matches.length > 1) {
        return { ...base, target:'direct', reason:'fc-clarify',
          answer:await explain('choose_task',{member:choice.name,tasks:matches.slice(-5).map(({origin,title})=>({origin,title}))}) };
      }
      if (matches.length === 1) args.taskId = matches[0].id;
    }
    base.agentId = choice.id;
  }
  if (read && Object.hasOwn(args, 'taskId') && !index.some(task => task.id === args.taskId &&
      (!turn.coordinator || task.agentId === args.agentId))) throw invalidArguments(copyText.invalidTask);
  if (read && !turn.coordinator && args.query === 'status' && !args.taskId && archived.size) {
    if (index.length > 1) return { ...base, target: 'direct', reason:'fc-clarify',
      answer: await explain('choose_task',{tasks:index.slice(-5).map(task=>task.title)}) };
    args.taskId = index[0].id;
  }
  if (read && archived.has(args.taskId)) {
    const task = archived.get(args.taskId);
    return { reply: base.reply, needsSearch:false, needsTask:false, target:'direct',
      reason:'fc-archive', answer:await explain('archive',{state:task.state,result:task.state==='processing'?undefined:task.result}) };
  }
  if (read && turn.coordinator && !directory.find(item => item.id === args.agentId)?.ready)
    throw new Error(copyText.offlineHistory);
  async function report(raw, parent) {
    // The delegation prompt and context can contain old results. Keep them out of the report.
    const evidenceCall = fn.name === 'call_agent'
      ? { ...call, function: { ...fn, arguments: JSON.stringify({ agentId:base.agentId }) } }
      : fn.name === 'plan_work'
        ? { ...call, function: { ...fn, arguments: JSON.stringify({
            steps:args.steps.map(({agentId,title})=>({agentId,title}))
          }) } }
        : call;
    // A native reply is evidence. Never expose a tool payload as a chat message.
    const fallback = fn.name === 'call_agent' ? raw : '';
    const timeout = AbortSignal.timeout(fn.name === 'plan_work' ? 20000 : 8000);
    try {
      const result = await direct.request([
        { role: 'system', content: [
          fn.name === 'inspect_work' ? progressPrompt + '\n' + messageStyle
            : fn.name === 'plan_work' || args.criteria ? messageStyle + '\n' + deliveryReport
            : summaryPrompt,
          fn.name === 'call_agent' ? answerContract : '',
          base.agentId ? planning.member + JSON.stringify({agentId:base.agentId}) : '',
          turn.fromVoice ? speechStyle + voice.result : ''
        ].join('\n') },
        // Shared history resolves intent during planning. The selected tool supplies the evidence.
        messages.at(-1),
        { role: 'assistant', content: null, tool_calls: [evidenceCall] },
        { role: 'tool', tool_call_id: call.id, content: excerpt(raw, 16000) }
      ], undefined, parent ? AbortSignal.any([parent, timeout]) : timeout);
      if (!result.tool_calls?.length && result.content?.trim() &&
          !hasToolMarkup(result.content)) {
        const text = cleanAnswer(result.content, fallback, fn.name === 'call_agent');
        if (text) return text;
      }
    } catch { /* 汇报失败不重试执行。 */ }
    parent?.throwIfAborted();
    if (fallback) return fallback;
    throw unavailable('REPORT_UNAVAILABLE');
  }
  return read
    ? { ...base, target: 'read', query: args.query, taskId: args.taskId, reason: 'fc-query', report }
    : { ...base, target: 'agent', needsTask: true, needsSearch: intent.needsSearch, reason: 'fc-call', delegation: { prompt: args.prompt, context: args.context }, report };
}

async function run(input) {
  const result = await executeTurn(input);
  if (!input.liveCall) return result;
  const {direct,mode,route} = input;
  const short = text => text && text.length <= 80 && !/[。！？!?\n]./s.test(text);
  if ((!route.report || !short(result.text)) && result.target !== 'direct' && !result.waiting && !result.uncertain && !result.failed && mode !== 'agent' && direct?.summarize) {
    try {
      const line = (await direct.summarize(result.text, speechStyle + voice.summary,AbortSignal.timeout(8000)))?.trim();
      if (short(line) && !hasToolMarkup(line)) return {...result,text:route.report ? result.text : line,speech:line};
    } catch { /* Preserve the original receipt. */ }
  }
  return {...result,speech:short(result.text) ? result.text : ''};
}
async function executeTurn({ turn, liveCall = false, route, direct, agent, notify, onNoticeUnavailable, onAccepted, onDispatched, onPrompt, onText, signal, mode = 'auto' }) {
  mode = normalizeMode(mode, direct?.name !== 'unconfigured');
  // Enforce the configured mode again at execution, including legacy callers without a router.
  const explain = (kind, facts = {}) => describeEvent(mode==='agent' ? null : direct,{kind,...facts},turn.fromVoice,signal);
  if (route?.reason === 'bound-prompt') {
    await onAccepted?.();
    return { text:await describeEvent(mode==='agent' ? null : direct,route.event,turn.fromVoice,signal), target:'direct', backend:'router' };
  }
  if (mode === 'agent' && !['explicit-query','group-query'].includes(route?.reason)) route = { ...await routeMode(mode, turn, false), notification: route?.notification };
  if (mode === 'llm' && route?.target !== 'direct') throw unavailable(copyText.modeUnsupported);
  if (route?.target === 'read') {
    if (route.taskId || (['fc-query','explicit-query','group-query'].includes(route.reason) && route.query === 'status' && turn.tasks?.size)) {
      const task = route.taskId ? turn.tasks.get(route.taskId)
        : turn.tasks.size === 1 ? turn.tasks.values().next().value : null;
      await onAccepted?.();
      // The selected receipt must never fall through to a different native turn.
      const facts = task ? {status:task.status,...(task.result ? {result:task.result} : {})} : route.taskId
        ? {archived:true,status:turn.queryTask?.status ?? 'not_found'}
        : {tasks:[...turn.tasks.values()].map(({title,status})=>({title,status}))};
      if (mode==='agent' && task?.result) return {text:task.result, backend:agent?.name, target:'agent'};
      if (mode === 'agent') throw Object.assign(unavailable('NO_EVENT_MODEL'), {snapshot:facts});
      const text = await explain('task_status',facts);
      return { text, backend:direct.name, target:'direct' };
    }
    if (!agent?.read) throw new Error(copyText.readUnsupported);
    const result = await agent.read(route.query || 'status');
    const raw = formatRead(result);
    await onAccepted?.();
    let text;
    if (result?.kind === 'unbound') text = await explain('unbound');
    else if (route.report) text = await route.report(raw, signal);
    else if (typeof result === 'string') text = result;
    else if (mode === 'agent' && result.query === 'history')
      text = result.view.messages.slice(-12).map(row=>excerpt(row.text,1200)).join('\n');
    else if (mode === 'agent' && result.view.answer?.complete && result.view.answer.text)
      text = result.view.answer.text;
    else text = await explain('session_read',{data:JSON.parse(raw)});
    if (!text.trim()) throw unavailable('NO_READ_EVIDENCE');
    return route.report || result?.kind==='unbound' || (typeof result!=='string' && mode!=='agent')
      ? { text, backend:direct.name, target:'direct' } : { text, backend:agent.name, target:'agent' };
  }
  if (route?.reason === 'fc-plan') {

    return route.executePlan(signal);
  }
  if (route?.reason === 'fc-stop') {
    const task = turn.tasks?.get(route.taskId);
    let stopped;
    try {
      stopped = !!task && !task.finished && await task.stop?.();
    } catch (error) {
      if (error?.code !== 'OUTCOME_UNKNOWN') throw error;
      return {target:'direct',backend:'router',uncertain:true,text:await explain('stop_unknown')};
    }
    return { target: 'direct', backend: 'router', text: await explain('stop',{delivered:Boolean(stopped)}) };
  }
  if (route?.target === 'agent') {
    if (turn.query || turn.allowExecution === false) throw new Error(copyText.denied);
    if (!agent) throw unavailable(copyText.notReady);
    const delegated = mode === 'auto' && (route.reason === 'fc-call' || turn.broadcast);
    const bindTask = agent.taskSessions && turn.taskId && delegated;
    if (route.sessionMode === 'continue' && (!bindTask || !route.parentTask)) {
      return {target:'direct', backend:'router', failed:true, text:await explain('missing_parent')};
    }
    const notice = async kind => {
      if (!notify || signal?.aborted || mode==='agent' || task.finished) return;
      const member = route.agentId ? turn.directory?.find(item=>item.id===route.agentId)?.name : turn.binding?.name;
      const text = kind==='accepted' && route.notification || await explain(kind,{
        member,task:route.title || turn.text.slice(0,800),sessionMode:route.sessionMode
      });
      if (!signal?.aborted && !task.finished && !(kind==='queued' && accepted) && !hasToolMarkup(text))
        await notify(text,kind==='queued'?'queued':'acknowledgement');
    };
    let raw, awaitingAnswer = false;
    const exchanges = [];
    const task = { groupId:route.groupId || turn.tasks?.get(route.parentTask)?.groupId, root:turn.tasks?.get(route.parentTask)?.root || route.parentTask || turn.taskId, assignment:route.assignment?.slice(0,240), title: (route.title || turn.text || turn.attachments?.[0]?.name || turn.taskId || '').slice(0, 180), status: 'submitting' };
    if ((route.reason === 'fc-call' || turn.broadcast) && turn.tasks && turn.taskId) {
      if (turn.tasks.has(turn.taskId)) throw new Error(copyText.duplicate);
      if (turn.tasks.size >= 16) {
        const done = [...turn.tasks].find(([, value]) => value.finished);
        if (!done) throw new Error(copyText.overloaded);
        turn.tasks.delete(done[0]);
      }
      turn.tasks.set(turn.taskId, task);
    }
    const managed = !liveCall && delegated;
    let accepted = false;
    let queuedNotice;
    const needsClarification = questionCheck(mode === 'auto' ? direct : undefined, signal);
    try {
      const text = delegated ? delegationText(turn, route.delegation) : turn.text;
      const metadata = {
        sessionSubject:route.title || route.delegation?.prompt || turn.text,
        taskGroup:route.groupId || (turn.broadcast ? turn.taskId?.split(':')[0] : undefined),
        ...(delegated ? { delegatedBy: 'llm' } : {}),
        ...(bindTask
          ? { task: { id: turn.taskId, sessionMode: route.sessionMode || 'new', parent: route.parentTask } } : {}),
        fromVoice: turn.fromVoice, needsSearch: route.needsSearch, needsTask: route.needsTask,
        onQueued: () => {
          task.status = 'queued';
          if ((managed || liveCall) && !queuedNotice) queuedNotice = notice('queued').catch(()=>{});
        },
        onAccepted: async () => {
          if (accepted) return;
          accepted = true;
          const stop = onDispatched?.();
          if (stop) task.stop = stop;
          else if (agent.stopTurn && signal) {
            let stopping;
            task.stop = () => stopping ??= agent.stopTurn(signal);
          }
          task.status = 'acceptedPending';
          await onAccepted?.();
          if (notify && !signal?.aborted) {
            await queuedNotice;
            try { await notice('accepted'); }
            catch { if (liveCall) onNoticeUnavailable?.(); }
          }
        },
        onPrompt: onPrompt && (async (prompt, cancel) => {
          task.status = 'pending';
          const member = route.agentId || turn.boundId;
          if (turn.taskId && member) turn.interactions?.set(turn.taskId, { agentId:member, origin:turn.origin });
          try {
            const answer = await onPrompt(prompt, cancel);
            // Native prompts are always answered through the original, bound UI.
            // Only a confirmed delivery becomes evidence for this task.
            if (prompt.kind === 'question' && answer?.answers && answer.confirm) {
              const confirm = answer.confirm;
              return { ...answer, confirm: async delivered => {
                await confirm(delivered);
                if (!delivered) return;
                for (const {id,question} of prompt.questions || []) {
                  const value = answer.answers[id]?.join('、').trim();
                  if (value) exchanges.push({question,answer:value,fromUser:true});
                }
                task.status = 'answered';
              }};
            }
            task.status = 'stillWaiting';
            return answer;
          } finally {
            if (turn.taskId && member) turn.interactions?.delete(turn.taskId);
          }
        }), signal
      };
      const trace = async (kind, content) => {
        try { await turn.trace?.(kind,content,route.agentId || turn.boundId,turn.taskId,route.title); }
        catch { /* Trace delivery never replays a task. */ }
      };
      let delivery;
      const resume = async message => {
        const confirm = delivery;
        delivery = undefined;
        let acknowledged = false;
        const acknowledge = async delivered => {
          if (!confirm || acknowledged) return;
          acknowledged = true;
          try { await confirm(delivered); } catch { /* A receipt failure never replays an answer. */ }
        };
        try {
          signal?.throwIfAborted();
          const output = await agent.reply(message, [], {
            ...metadata, task:{id:require('node:crypto').randomUUID(),sessionMode:'continue',parent:turn.taskId},
            onAccepted:async()=>{ await acknowledge(true); await metadata.onAccepted(); }
          });
          await acknowledge(Boolean(output?.trim()));
          return output;
        } catch (error) {
          await acknowledge(false);
          throw error;
        }
      };
      if (metadata.task) await trace('delegation',text);
      raw = await agent.reply(text, turn.attachments, metadata);
      const answerQuestion = async question => {
        const responsibility = {member:route.member || route.agentId || turn.boundId, goal:route.criteria, title:route.title, clarification:
          route.clarification && (route.assignment || turn.text).includes(route.clarification)
            ? route.clarification : undefined};
        const answer = await decide(direct,turn.text,question,signal,route.facts || userFacts(turn),responsibility);
        if (answer) {
          exchanges.push({question,answer});
          await trace('member-question',question);
          await trace('coordinator-answer',answer);
          task.status = 'autoAnswered';
        }
        if (answer || !metadata.onPrompt || !signal) return answer;
        // The native turn ended with a text question. Keep this plan alive while the
        // user decides, and route only this request's answer back to its own session.
        await metadata.onAccepted();
        const key = require('node:crypto').randomUUID();
        const name = route.agentId && turn.directory?.find(item=>item.id===route.agentId)?.name;
        const title = [name,route.title || question].filter(Boolean).join(' · ');
        const response = await metadata.onPrompt({
          id:key,kind:'question',title,questions:[{id:key,question}]
        },signal);
        const reply = response?.answers?.[key]?.join('\n').trim();
        if (!reply) {
          await response?.confirm?.(false);
          return;
        }
        if (!response.confirm) exchanges.push({question,answer:reply,fromUser:true});
        delivery = response.confirm;
        return reply;
      };
      if (metadata.task) {
        const asked = new Set();
        while (typeof raw === 'string' && await needsClarification(raw) && !asked.has(raw)) {
          asked.add(raw);
          const answer = await answerQuestion(raw);
          if (!answer) break;
          raw = await resume(answer);
          if (!metadata.onPrompt || !signal) break;
        }
      }
      if (metadata.task && route.criteria?.trim() && typeof raw === 'string') {
        const checked = await checkAssignment({
          direct, signal, criteria:route.criteria, goal:text, result:raw, trace, exchanges, availableFiles:turn.availableFiles,
          downstream:route.downstream, sessionMode:metadata.task.sessionMode,
          assignment:route.assignment || turn.text, member:route.member || route.agentId || turn.boundId,
          isQuestion:needsClarification, answerQuestion, resume:message=>{
            task.status = 'repairSent';
            return resume(message);
          }
        });
        raw = checked.result;
        awaitingAnswer = checked.waiting;
        if (checked.missing) {
          task.finished = true;
          task.status = 'notPassed';
          task.result = checked.missing;
          const text = checked.missing === 'noVerdict'
            ? await explain('verification_unavailable') : checked.missing;
          return {failed:true,text,backend:direct.name,target:'direct'};
        }
      }
    } catch (error) {
      task.status = error?.code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'failed';
      task.finished = true;
      throw error;
    }
    if (typeof raw !== 'string' || !raw.trim()) {
      task.status = 'unknown';
      task.finished = true;
      throw Object.assign(new Error(copyText.noEvidence), {code:'OUTCOME_UNKNOWN'});
    }
    // Preserve clarification questions verbatim. A finished model turn may still need user input.
    const clarification = awaitingAnswer || await needsClarification(raw);
    if (clarification === undefined) {
      task.status = 'unknown';
      task.finished = true;
      task.result = excerpt(raw,3200);
      await onAccepted?.();
      return {text:raw,backend:agent.name,target:'agent',uncertain:true};
    }
    task.status = clarification ? 'waitingUser' : 'returned';
    task.result = excerpt(raw, 3200);
    task.finished = true;
    // Older adapters can confirm only on a successful completed result.
    await onAccepted?.();

    if (clarification) return { text: raw, backend: agent.name, target: 'agent', waiting: true, clarification: true };
    let text = raw;
    // 汇总失败时保留真实原结果；绝不再次执行 Agent。
    if (route.report) text = await route.report(raw, signal);
    else if (!liveCall && !route.assignment && !turn.broadcast && mode !== 'agent' && direct?.summarize) { try { text = (await direct.summarize(raw, summaryPrompt + '\n' + JSON.stringify({request:turn.text}), AbortSignal.timeout(8000)))?.trim() || raw; } catch {} }
    // File collection must not trust links invented or altered by the reporting model.
    const answers = exchanges.filter(row=>row.fromUser).map(({question,answer})=>({question,answer}));
    const result = { text, backend: agent.name, target: 'agent', ...(answers.length ? {userAnswers:answers} : {}) };
    if (turn.taskId && turn.collectOutputs) await turn.collectOutputs(raw);
    return result;
  }
  if (route?.answer) {
    await onAccepted?.();
    if (!route.streamed) await onText?.(route.answer);
    return { text: route.answer, backend: direct.name, target: 'direct' };
  }
  const systemPrompt = turn.fromVoice ? [voicePrompt,voice.capabilities,JSON.stringify({
    canDelegate:mode==='auto' && !!agent?.reply,canRead:mode==='auto' && !!agent?.read,reason:route?.reason
  })].join('\n') : undefined;
  const text = await direct.reply(turn.text, turn.attachments, { systemPrompt, fromVoice: turn.fromVoice, history: turn.history, onAccepted, onPrompt, onText, signal });
  await onAccepted?.();
  return { text, backend: direct.name, target: ['cmb', 'dsh'].includes(direct.name) ? 'agent' : 'direct' };
}
// Only for workgroup messages. The caller supplies the server-side member list.
function resolveGroupMention(mentions, members) {
  if (!Array.isArray(mentions)) return { error: 'INVALID_MENTIONS' };
  if (!mentions.length) return { error: 'MENTION_REQUIRED' };
  if (mentions.length !== 1) return { error: 'MULTIPLE_MENTIONS' };
  const [id] = mentions;
  if (typeof id !== 'string' || !id.trim() || id !== id.trim()) return { error: 'INVALID_MENTIONS' };
  const matches = members.filter(member => member.id === id);
  if (matches.length !== 1) return { error: 'UNKNOWN_MEMBER' };
  return { agentId: id };
}

module.exports = { searchHistory, excerpt, plan, resolveGroupMention, notification, describeEvent, hasLlmConfiguration, normalizeMode, directPrompt, voicePrompt, intentPrompt, historyLimits, planBroadcast, defaultRoute, validateIntent, formatRead, routeMode, run };
