import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import router from '../../../plugins/conversation-router/flow.cjs';
import {ChatService} from '../dist/chat.js';
import {AgentRegistry} from '../dist/agents.js';

const turn = () => ({text:randomUUID(), fromVoice:false, attachments:[], taskId:randomUUID(), tasks:new Map()});
const route = {target:'agent',reason:'fc-call',sessionMode:'new'};
function narrator(log) {
  return {name:'llm',summarize:async (input,system) => {
    const facts = JSON.parse(input);
    const text = randomUUID();
    log.push({facts,text,system});
    return text;
  }};
}

test('acceptance and queue are generated from events, in order, once',async()=>{
  const log=[], sent=[], request=turn(), raw=randomUUID();
  const agent={name:'fixture',reply:async (_,__,meta)=>{
    assert.deepEqual(sent,[]);
    meta.onQueued();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(log.map(row=>row.facts.kind),['queued']);
    await meta.onAccepted();
    await meta.onAccepted();
    return raw;
  }};
  const result=await router.run({turn:request,route:{...route,assignment:'test'},agent,
    direct:narrator(log),notify:async text=>sent.push(text)});
  assert.deepEqual(log.map(row=>row.facts.kind),['queued','accepted']);
  assert.ok(log.every(row=>row.facts.task===request.text));
  assert.deepEqual(sent,log.map(row=>row.text));
  assert.equal(result.text,raw);
});

test('failed narration does not replay dispatch or write a substitute receipt',async()=>{
  const sent=[], raw=randomUUID();
  let count=0;
  const result=await router.run({turn:turn(),route,notify:async text=>sent.push(text),
    direct:{name:'llm',summarize:async()=>{throw Error('offline');}},
    agent:{name:'native',reply:async(_,__,meta)=>{count++;await meta.onAccepted();return raw;}}});
  assert.equal(count,1);
  assert.deepEqual(sent,[]);
  assert.equal(result.text,raw);
});

test('status narration receives only the selected task, never a different native turn',async()=>{
  const log=[], request=turn(), secret=randomUUID(), evidence=randomUUID();
  request.tasks.set('a',{status:'returned',result:evidence});
  request.tasks.set('b',{status:'returned',result:secret});
  const result=await router.run({turn:request,direct:narrator(log),agent:{read:assert.fail},
    route:{target:'read',reason:'explicit-query',taskId:'a',query:'status'}});
  assert.equal(log.length,1);
  assert.deepEqual(log[0].facts,{kind:'task_status',status:'returned',result:evidence});
  assert.equal(result.text,log[0].text);
});

test('stop and pending notices are model replies, not new operations',async()=>{
  const request=turn(), log=[], direct=narrator(log);
  let stops=0;
  request.tasks.set('a',{stop:()=>{stops++;return true;}});
  const stopped=await router.run({turn:request,direct,route:{target:'agent',reason:'fc-stop',taskId:'a'}});
  assert.equal(stops,1);
  assert.deepEqual(log[0].facts,{kind:'stop',delivered:true});
  assert.equal(stopped.text,log[0].text);
  request.interactions=new Map([['a',{agentId:'member',origin:'private'}]]);
  request.boundId='member';
  const next=await router.plan(request,direct,'auto');
  const result=await router.run({turn:request,direct,route:next});
  assert.equal(log[1].facts.kind,'pending');
  assert.equal(result.text,log[1].text);
});

test('event generation exposes no tools, rejects tool calls and protocol leaks',async()=>{
  for(const response of [{tool_calls:[{id:'bad'}]}, {content:'{"state":"unconfirmed"}'}, {content:'  '}]) {
    let called=0;
    await assert.rejects(router.describeEvent({request:async(rows,tools)=>{
      called++;
      assert.equal(tools,undefined);
      assert.deepEqual(rows.map(r=>r.role),['system','user']);
      assert.deepEqual(JSON.parse(rows[1].content),{kind:'pending'});
      return response;
    }},{kind:'pending'}),/EVENT_RESPONSE/);
    assert.equal(called,1);
  }
});

test('voice greeting is fresh and unavailable models cannot fabricate one',async()=>{
  const log=[];
  const chat=new ChatService(new AgentRegistry([{id:'a',dialogue:narrator(log)},{id:'b',dialogue:{name:'unconfigured'}}]));
  assert.equal(await chat.describeEvent('call_connected','a',true),log[0].text);
  assert.equal(await chat.describeEvent('call_connected','a',true),log[1].text);
  assert.notEqual(log[0].text,log[1].text);
  await assert.rejects(chat.describeEvent('call_connected','b',true),/NO_EVENT_MODEL/);
  assert.equal(log.length,2);
});

test('Agent-only receives no invented acknowledgement, preserves original delivery',async()=>{
  const log=[], sent=[], raw=randomUUID();
  const result=await router.run({turn:turn(),mode:'agent',route,direct:narrator(log),notify:async s=>sent.push(s),
    agent:{name:'native',reply:async(_,__,meta)=>{await meta.onAccepted();return raw;}}});
  assert.deepEqual(log,[]);
  assert.deepEqual(sent,[]);
  assert.equal(result.text,raw);
});


test('chat sends precisely the generated failure notice and never forwards a thrown message',async()=>{
  const secret=randomUUID();
  for (const offline of [false,true]) {
    const log=[],sent=[];
    const dialogue=narrator(log);
    if (offline) dialogue.summarize=async()=>{throw Error(secret);};
    const chat=new ChatService(new AgentRegistry([{id:'a',name:'A',dialogue,agent:null}]));
    chat.attach({download:async()=>{throw Error(secret);},send:async text=>sent.push(text)});
    await chat.handle({direction:'in',agent:'a',id:randomUUID(),text:'',attachments:[{id:'x'}]});
    if (offline) assert.deepEqual(sent,[]);
    else {
      assert.equal(log.length,1);
      assert.deepEqual(log[0].facts,{kind:'download_failed'});
      assert.deepEqual(sent,[log[0].text]);
      assert.ok(!JSON.stringify(log).includes(secret));
    }
  }
});

test('aborted generation cannot deliver a late reply even if the provider ignores its signal',async()=>{
  const pending=Promise.withResolvers();
  const abort=new AbortController();
  const message=router.describeEvent({summarize:()=>pending.promise},{kind:'pending'},true,abort.signal);
  abort.abort();
  await assert.rejects(message,{name:'AbortError'});
  pending.resolve(randomUUID());
});

test('failed history report does not post raw tool records or a fixed apology',async()=>{
  const privateRecord=randomUUID(),sent=[];
  let reads=0;
  const request=async(rows,tools)=>{
    if (tools) return {tool_calls:[{id:'read',type:'function',function:{name:'read_chat',arguments:'{"keyword":"item"}'}}]};
    assert.equal(rows.at(-1).role,'tool');
    assert.equal(rows.at(-1).content,privateRecord);
    throw Error('offline');
  };
  await assert.rejects(router.plan({...turn(),searchChat:()=>{reads++;return privateRecord;}},{name:'llm',request},'auto')
    .then(route=>sent.push(route.answer)),/REPORT_UNAVAILABLE/);
  assert.equal(reads,1);
  assert.deepEqual(sent,[]);
});
