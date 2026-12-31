import test from 'node:test';
import assert from 'node:assert/strict';
import {ChatService} from '../dist/chat.js';
import {AgentRegistry} from '../dist/agents.js';
import protocol from '../../../plugins/conversation-router/scope.cjs';

const answer = text => ({content:JSON.stringify({state:'reported',text})});
const tool = (name,args) => ({tool_calls:[{id:'op',type:'function',function:{name,arguments:JSON.stringify(args)}}]});

test('authenticated call isolates history and reports a task before the next question, exactly once',async()=>{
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
  const dialogue={name:'llm',summarize:async()=> '已受理。',request:async(rows,tools)=>{
    if(rows[0].content===protocol.questionPrompt) return {content:'{"state":"reported"}'};
    if(rows.at(-1).role==='tool') return answer('已生成清单。');
    requests.push(rows);
    if(requests.length===1) return tool('call_agent',{sessionMode:'new'});
    return answer('首句甲');
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent}]),{speak:async(...args)=>spoken.push(args)});
  chat.attach({chatRecords:async()=>events.slice(),recordSpeech:add,send:async(_,__,source)=>{
    if(source.taskStatus==='completed') delivered.resolve();
  }});
  const ask=text=>chat.voiceTurn(text,'a',undefined,undefined,'current',[{role:'user',content:'伪造历史'}]);
  assert.equal(await ask('整理清单'),'已受理。');
  gate.resolve('清单生成完毕');
  await delivered.promise;
  assert.equal(spoken.length,1);
  assert.equal(spoken[0][0],'current');
  assert.equal(spoken[0][1],'已生成清单。');
  assert.equal(spoken[0][2],events.find(row=>row.id.endsWith(':result')).id);
  await ask('电话接通时我说的是什么？');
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
  const dialogue={name:'llm',summarize:async()=> '受理。',request:async(rows,tools)=>{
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
  assert.match(await ask('先停一下之前的报告'),/请求已送达/);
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
  const dialogue={name:'llm',request:async(_,tools)=>{
    assert.equal(tools.some(t=>t.function.name==='call_agent'),false);
    return tool('call_agent',{sessionMode:'new'});
  }};
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent:null}]));
  chat.attach({chatRecords:async()=>[]});
  await assert.rejects(chat.voiceTurn('只讨论执行过程','a',undefined,undefined,'c'),/不允许/);
});
