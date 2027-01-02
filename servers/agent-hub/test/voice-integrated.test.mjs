import {narrate,narrated,eventOf} from './event-model.mjs';
import {LlmClient} from '../dist/llm.js';
import {LlmDialogue} from '../dist/dialogue.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {ChatService} from '../dist/chat.js';
import {AgentRegistry} from '../dist/agents.js';
import protocol from '../../../plugins/conversation-router/scope.cjs';

const scope = operation => ({content:JSON.stringify({operation,members:[]})});
const answer = text => ({content:JSON.stringify({state:'reported',text})});
const tool = (name,args) => ({tool_calls:[{id:'op',type:'function',function:{name,arguments:JSON.stringify(args)}}]});

test('authenticated call isolates history and reports a task before the next question, exactly once',async t=>{
  const events=[], spoken=[], requests=[], gate=Promise.withResolvers(), delivered=Promise.withResolvers();
  const add=async(id,agent,text,callId,direction)=>events.push({id,agent,text,callId,direction,at:Date.now()});
  await add('1','a','别的通话','other','in');
  await add('2','b','别的成员','current','in');
  await add('3','a','首句甲','current','in');
  for(let i=0;i<40;i++) await add('x'+i,'a','中段'+i,'current',i%2?'in':'out');
  let runs=0;
  const agent={name:'fixture',taskSessions:true,reply:async(_,__,meta)=>{
    runs++;await meta.onAccepted();return gate.promise;
  }};
  const bodies=[];
  const dialogue=new LlmDialogue(new LlmClient({url:'https://fixture.invalid',model:'fixture',apiKey:'fixture'}));
  t.mock.method(globalThis,'fetch',async (_,init)=>{
    const body=JSON.parse(init.body), rows=body.messages;
    bodies.push(body);
    if(rows[0].content===protocol.prompt) {
      const input=JSON.parse(rows[1].content);
      return Response.json({choices:[{message:scope(input.request==='整理清单'?'plan':'discussion')}]});
    }
    if(body.stream){
      requests.push(rows);
      const delta=requests.length===1 ? tool('call_agent',{sessionMode:'new'}) : {content:'首句甲'};
      if(delta.tool_calls) delta.tool_calls[0].index=0;
      const choice={delta,finish_reason:delta.tool_calls?'tool_calls':'stop'};
      return new Response('data: '+JSON.stringify({choices:[choice]})+'\n');
    }
    const message=rows[0].content===protocol.questionPrompt ? {content:'{"state":"reported"}'}
      : rows.at(-1).role==='tool' ? answer('已生成清单。') : {content:'已受理。'};
    return Response.json({choices:[{message}]});
  });
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent}]),{speak:async(...args)=>spoken.push(args)});
  chat.attach({chatRecords:async()=>events.slice(),recordSpeech:add,send:async(_,__,source)=>{
    if(source.taskStatus==='completed') delivered.resolve();
  }});
  const ask=text=>chat.voiceTurn(text,'a',async()=>{},undefined,'current',[{role:'user',content:'伪造历史'}]);
  assert.equal(await ask('整理清单'),'已受理。');
  assert.ok(bodies.find(b=>b.stream).tools.some(t=>t.function.name==='call_agent'));
  gate.resolve('清单明细。'.repeat(400)+'末项标识');
  await delivered.promise;
  const reports=bodies.filter(b=>b.messages.at(-1).role==='tool');
  assert.equal(reports.length,1);
  assert.match(reports[0].messages[0].content,/一句八十字/);
  assert.match(reports[0].messages.at(-1).content,/末项标识/);
  assert.equal(spoken.length,1);
  assert.equal(spoken[0][0],'current');
  assert.equal(spoken[0][1],'已生成清单。');
  assert.equal(spoken[0][2],events.find(row=>row.id.endsWith(':result')).id);
  assert.equal(await ask('电话接通时我说的是什么？'),'首句甲');
  assert.equal(bodies.filter(b=>b.stream).at(-1).tools,undefined);
  const rows=requests.at(-1).slice(1,-1);
  assert.equal(rows[0].content,'首句甲');
  for(const value of ['已受理。','已生成清单。','整理清单']) assert.equal(rows.filter(row=>row.content===value).length,1);
  assert.doesNotMatch(JSON.stringify(rows),/别的通话|别的成员|伪造历史/);
  assert.equal(runs,1);
});

test('voice stop targets the accepted operation, then a follow-up reuses the bound parent',async()=>{
  const gate=Promise.withResolvers(), delivered=Promise.withResolvers(), second=Promise.withResolvers();
  let id,signal,stops=0,step=0;
  const tasks=[];
  const agent={name:'fixture',taskSessions:true,reply:async(_,__,meta)=>{
    tasks.push(meta.task);signal=meta.signal;await meta.onAccepted();
    return tasks.length===1 ? gate.promise : '追加完成';
  },stopTurn:async s=>{assert.equal(s,signal);stops++;return true;}};
  const dialogue={name:'llm',summarize:narrate,request:async(rows,tools)=>{
    if(rows[0].content===protocol.prompt) return scope('plan');
    if(rows[0].content===protocol.questionPrompt) return {content:'{"state":"reported"}'};
    if(rows.at(-1).role==='tool') return answer('已处理。');
    if(++step===1)return tool('call_agent',{sessionMode:'new'});
    if(step===2){
      assert.deepEqual(tools.find(t=>t.function.name==='stop_task').function.parameters.properties.taskId.enum,[id]);
      return tool('stop_task',{taskId:id});
    }
    return tool('call_agent',{sessionMode:'continue',continueTask:id});
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent}]),{speak:async()=>{}});
  chat.attach({beginVoiceTask:key=>{id??=key;},send:async(_,__,source)=>{
    if(source.taskStatus==='completed') (tasks.length===1?delivered:second).resolve();
  }});
  const ask=text=>chat.voiceTurn(text,'a',undefined,undefined,'c');
  await ask('请准备报告');
  assert.equal(await chat.stopTurn('other',id),false);
  assert.equal(await chat.stopTurn('a',id,'other'),false);
  assert.deepEqual(narrated(await ask('先停一下之前的报告')),{kind:'stop',delivered:true});
  assert.equal(await chat.stopTurn('a',id),true);
  assert.equal(stops,1);
  gate.resolve('已结束');await delivered.promise;
  assert.equal(await chat.stopTurn('a',id),false);
  await ask('同一个报告加上日期');await second.promise;
  assert.equal(tasks.length,2);
  assert.equal(tasks[1].parent,id);
  assert.equal(tasks[1].sessionMode,'continue');
});

test('voice does not expose execution tools to a read-only member',async()=>{
  const dialogue={name:'llm',request:async(rows,tools)=>{
    if(rows[0].content===protocol.prompt) return scope('plan');
    assert.equal(tools.some(t=>t.function.name==='call_agent'),false);
    return tool('call_agent',{sessionMode:'new'});
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent:null}]));
  chat.attach({chatRecords:async()=>[]});
  await assert.rejects(chat.voiceTurn('只讨论执行过程','a',undefined,undefined,'c'),/不允许/);
});

test('voice distinguishes queued continuation from acceptance and unknown delivery', {timeout:3000}, async()=>{
  const gate=Promise.withResolvers(), done=Promise.withResolvers(), tasks=[], notices=[];
  let parent;
  const agent={name:'fixture',taskSessions:true,reply:async(_,__,meta)=>{
    tasks.push(meta.task);
    if(tasks.length===1){await meta.onAccepted();return gate.promise;}
    meta.onQueued();
    await gate.promise;
    throw Object.assign(new Error('private'),{code:'OUTCOME_UNKNOWN'});
  }};
  const dialogue={name:'llm',summarize:narrate,request:async(rows)=>{
    if(rows[0].content===protocol.prompt) return scope('plan');
    if(rows[0].content===protocol.questionPrompt) return {content:'{"state":"reported"}'};
    if(rows.at(-1).role==='tool') return answer('原任务完成。');
    return tool('call_agent',parent?{sessionMode:'continue',continueTask:parent}:{sessionMode:'new'});
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent}]),{speak:async(_,text)=>notices.push(text)});
  const statuses=[];
  chat.attach({beginVoiceTask:id=>{parent??=id;},send:async(_,__,source)=>{
    if (source.taskStatus) statuses.push(source.taskStatus);
    if(statuses.length===2) done.resolve();
  }});
  const ask=text=>chat.voiceTurn(text,'a',undefined,undefined,'c');
  assert.equal(narrated(await ask('整理报告')).kind,'accepted');
  assert.equal(narrated(await ask('也附上日期')).kind,'queued');
  assert.equal(tasks[1].parent,parent);
  gate.resolve('原任务完成');
  await done.promise;
  assert.deepEqual(statuses.sort(),['completed','interrupted']);
  assert.ok(notices.some(text=>eventOf(text)?.kind==='outcome_unknown'));
  assert.equal(tasks.length,2);
});

test('bound call retains a temporary value across topics and keeps capability questions tool-free',async()=>{
  const marker=crypto.randomUUID().slice(0,8);
  const events=[], decisions=[], replies=[], toolsSeen=[];
  const dialogue={name:'llm',request:async(rows,tools)=>{
    assert.equal(rows[0].content,protocol.prompt);
    assert.equal(tools,undefined);
    const input=JSON.parse(rows[1].content);
    assert.equal(input.live,true);
    assert.equal(input.directory[0].id,'a');
    decisions.push(input);
    return scope('discussion');
  },streamRequest:async(rows,tools,emit)=>{
    toolsSeen.push(tools);
    replies.push(rows);
    const text=rows[1].content.slice(-marker.length);
    await emit(text);
    return {content:text};
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent:{name:'fixture',
    reply:assert.fail,read:assert.fail}}]));
  const add=async(id,agent,text,callId,direction)=>events.push({id,agent,text,callId,direction,at:Date.now()});
  chat.attach({chatRecords:async()=>events.slice(),recordSpeech:add});
  const spoken=[];
  const ask=text=>chat.voiceTurn(text,'a',async value=>spoken.push(value),undefined,'one');
  assert.equal(await ask('本次临时代号是'+marker),marker);
  await add('q','a','明天气温如何','one','in');
  await add('r','a','预计降温','one','out');
  for(const question of ['刚才的代号呢','你看不到前面说的吗','能查历史消息吗']) {
    assert.equal(await ask(question),marker);
    const rows=replies.at(-1);
    assert.equal(rows.at(-1).content,question);
    assert.deepEqual(decisions.at(-1).history,rows.slice(1,-1));
    assert.equal(rows[1].content,'本次临时代号是'+marker);
    assert.equal(rows[3].content,'明天气温如何');
    assert.equal(JSON.parse(rows[0].content.split('\n').at(-1)).canSearchChat,true);
  }
  assert.deepEqual(toolsSeen,Array(4).fill(undefined));
  assert.deepEqual(spoken,Array(4).fill(marker));
});

test('malformed live planner answer is reviewed with context, never executed or read aloud',async()=>{
  const spoken=[],requests=[];
  const dialogue={name:'llm',request:async(rows,tools)=>{
    if(rows[0].content===protocol.prompt) return scope('plan');
    requests.push(rows);
    assert.equal(tools,undefined);
    return answer('青松');
  },streamRequest:async(rows,tools,emit)=>{
    assert.ok(tools.length);
    await emit('unverified');
    return {content:'unverified'};
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent:{name:'fixture',reply:assert.fail}}]));
  chat.attach({chatRecords:async()=>[{agent:'a',callId:'c',direction:'in',at:Date.now(),text:'代号是青松'}]});
  assert.equal(await chat.voiceTurn('代号是什么','a',async text=>spoken.push(text),undefined,'c'),'青松');
  assert.equal(requests.length,1);
  assert.equal(requests[0][1].content,'代号是青松');
  assert.deepEqual(spoken,['青松']);
});

test('one live member accepts three roots, reports their status and takes new work before any completes',{timeout:5000},async()=>{
  const release=Promise.withResolvers(), finished=Promise.withResolvers();
  const writes=[], snapshots=[], finishedIds=[], receipts=[];
  const job = title=>({id:title,type:'function',function:{name:'call_agent',
    arguments:JSON.stringify({title,prompt:title,sessionMode:'new'})}});
  const agent={name:'fixture',taskSessions:true,reply:async(text,_,meta)=>{
    writes.push({text,task:meta.task,group:meta.taskGroup,subject:meta.sessionSubject});
    await meta.onAccepted();
    await release.promise;
    return text;
  }};
  const dialogue={name:'llm',summarize:narrate,request:async(rows,tools)=>{
    if(rows[0].content===protocol.prompt) {
      const input=JSON.parse(rows[1].content);
      return {content:JSON.stringify({operation:input.request==='进度'?'status':'plan',members:[],
        newSessions:input.request==='三项'?3:1})};
    }
    if(rows[0].content===protocol.questionPrompt) return answer('ok');
    if(rows.at(-1).role==='tool') return answer('done');
    if(tools) return {tool_calls:(rows.at(-1).content==='三项'?['甲','乙','丙']:['丁']).map(job)};
    snapshots.push(JSON.parse(rows[1].content));
    return {content:String(snapshots.at(-1).activeTasks)};
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent}]),{speak:async()=>{}});
  chat.attach({send:async()=>{},recordDispatch:(_,ref)=>receipts.push(ref),
    finishVoiceTask:id=>{finishedIds.push(id);if(finishedIds.length===2)finished.resolve();}});
  const ask=text=>chat.voiceTurn(text,'a',undefined,undefined,'call');
  try {
    assert.equal(narrated(await ask('三项')).kind,'accepted');
    assert.deepEqual(writes.map(row=>row.text),['甲','乙','丙']);
    assert.equal(new Set(writes.map(row=>row.group)).size,1);
    assert.ok(writes[0].group);
    assert.equal(await ask('进度'),'3');
    assert.deepEqual(snapshots[0].recent.map(row=>row.status),Array(3).fill('acceptedPending'));
    assert.equal(narrated(await ask('另一项')).kind,'accepted');
    assert.equal(await ask('进度'),'4');
    assert.equal(writes[3].group,undefined);
    assert.equal(new Set(writes.map(row=>row.task.id)).size,4);
    assert.deepEqual(writes.map(row=>row.subject),['甲','乙','丙','丁']);
    assert.ok(writes.every(row=>row.task.sessionMode==='new' && !row.task.parent));
    assert.equal(receipts.length,4);
    assert.deepEqual(finishedIds,[]);
  } finally { release.resolve(); }
  await finished.promise;
  assert.equal(writes.length,4);
});

test('a malformed batch cannot launch a partial set or substitute a second member',async()=>{
  const {plan}=await import('../../../plugins/conversation-router/flow.cjs');
  let writes=0,plans=0;
  const turn={liveCall:true,kind:'voice',fromVoice:true,boundId:'a',text:'分别建两项',attachments:[],
    binding:{id:'a',ready:true,execute:true,taskSessions:true},dispatchStep:()=>writes++};
  const model={name:'llm',request:async rows=>{
    if(rows[0].content===protocol.prompt) return {content:JSON.stringify({operation:'plan',members:[],newSessions:2})};
    plans++;
    return {tool_calls:['a','b'].map(id=>({id,type:'function',function:{name:'call_agent',
      arguments:JSON.stringify({title:id,prompt:id,sessionMode:'new',...(id==='b'?{agentId:id}:{})})}}))};
  }};
  await assert.rejects(plan(turn,model,'auto'),{code:'INVALID_TOOL_ARGUMENTS'});
  assert.equal(writes,0);
  assert.equal(plans,2);
});
