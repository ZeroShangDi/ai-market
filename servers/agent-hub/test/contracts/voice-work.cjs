// Run with node after integration, or pass a read-only conversation-router directory.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../../../../plugins/conversation-router'));
const plugin = require(path.join(root, 'flow.cjs'));
const {selectSession} = require(path.join(root, 'session.cjs'));

function call(tasks, taskId) {
  return {tasks, taskId, origin:'a', boundId:'a', text:'补充日期', kind:'voice', fromVoice:true,
    attachments:[], history:[], binding:{id:'a',ready:true,stop:true,execute:true,taskSessions:true}};
}
test('voice follow-up requires the same member and no pending human interaction', () => {
  const args = {sessionMode:'continue',continueTask:'prior'};
  const parents = [{id:'prior',agentId:'a'}];
  assert.throws(()=>selectSession(args,'b',parents),/绑定/);
  assert.throws(()=>selectSession(args,'a',parents,new Map([['prior',{}]])),/待办/);
  assert.throws(()=>selectSession({...args,sessionMode:'new'},'a',parents),/绑定/);
  assert.throws(()=>selectSession({...args,continueTask:'missing'},'a',parents),/绑定/);
  assert.deepEqual(selectSession(args,'a',parents),{sessionMode:'continue',parentTask:'prior'});
});
test('voice append and resume send the original text once and carry the bound parent', async () => {
  for (const finished of [false,true]) {
    const tasks = new Map([['prior',{title:'原任务',finished}]]);
    const turn = call(tasks,'child');
    const route = {target:'agent',reason:'fc-call',sessionMode:'continue',parentTask:'prior'};
    let runs = 0;
    const agent = {name:'fixture', taskSessions:true, reply:async (text, files, meta)=>{
      runs++;
      assert.equal(text,turn.text);
      assert.deepEqual(meta.task,{id:'child',sessionMode:'continue',parent:'prior'});
      await meta.onAccepted();
      return '已收到日期。';
    }};
    const response = await plugin.run({turn,route,agent,liveCall:true,direct:{name:'llm'},mode:'auto'});
    assert.equal(runs,1);
    assert.equal(response.text,'已收到日期。');
    assert.equal(tasks.get('child').finished,true);
    await assert.rejects(plugin.run({turn,route,agent,liveCall:true,direct:{name:'llm'}}),/重复|已提交/);
    assert.equal(runs,1);
  }
});
test('live stop uses one accepted signal, waits for its receipt and never restarts work', async () => {
  const tasks = new Map(), accepted = Promise.withResolvers(), result = Promise.withResolvers();
  const receipt = Promise.withResolvers(), signal = new AbortController().signal;
  let stops = 0;
  const agent = {name:'fixture',taskSessions:true,reply:async (_,__,meta)=>{
    await meta.onAccepted(); accepted.resolve(); return result.promise;
  },stopTurn:async current=>{assert.equal(current,signal); stops++; return receipt.promise;}};
  const work = plugin.run({turn:call(tasks,'live'),agent,direct:{name:'llm'},liveCall:true,signal,
    route:{target:'agent',reason:'fc-call',sessionMode:'new'}});
  await accepted.promise;
  const stop = taskId=>plugin.run({turn:call(tasks,'control'),direct:{name:'llm'},agent,
    route:{target:'agent',reason:'fc-stop',taskId}});
  assert.match((await stop('other')).text,/未能/);
  let returned = false;
  const actions = Promise.all([stop('live'),stop('live')]).then(rows=>{returned=true;return rows;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(returned,false);
  assert.equal(stops,1);
  receipt.resolve(true);
  for (const row of await actions) assert.match(row.text,/请求已送达/);
  result.resolve('执行已结束');
  await work;
  assert.match((await stop('live')).text,/未能/);
  assert.equal(stops,1);
});
test('denied stop and uncertain result never count as task success', async () => {
  const tasks = new Map([['prior',{stop:async()=>false}]]);
  const turn = call(tasks,'child');
  const direct = {name:'llm'};
  assert.match((await plugin.run({turn,direct,route:{reason:'fc-stop',taskId:'prior'}})).text,/未能/);
  const work = plugin.run({turn,direct,liveCall:true,route:{target:'agent',reason:'fc-call'},
    agent:{name:'fixture',reply:async()=>{throw Object.assign(new Error('unknown'),{code:'OUTCOME_UNKNOWN'});}}});
  await assert.rejects(work,/unknown/);
  assert.match(tasks.get('child').status,/待核实/);
});

test('bound voice planner exposes stop only for active tasks and preserves the supplied call opening', async () => {
  for (const finished of [false,true]) {
    const turn = call(new Map([['live',{title:'项目',finished,status:finished?'已完成':'运行中'}]]),'discussion');
    turn.text = '聊聊为什么要部署项目';
    turn.history = [{role:'user',content:'首句标记'},...Array.from({length:40}, (_,i)=>({
      role:i%2?'user':'assistant',content:String(i)
    }))];
    const direct = {name:'llm', request:async (rows, tools)=>{
      const names = tools.map(tool=>tool.function.name);
      assert.ok(names.includes('call_agent'));
      assert.equal(names.includes('stop_task'),!finished);
      assert.equal(rows.filter(row=>row.content==='首句标记').length,1);
      return {content:JSON.stringify({state:'reported',text:'讨论部署原理。'})};
    }};
    const route = await plugin.plan(turn,direct,'auto');
    assert.equal(route.target,'direct');
    assert.equal(route.answer,'讨论部署原理。');
  }
});

test('lost stop receipt reports uncertainty without a second command',async()=>{
  let count=0;
  const tasks=new Map([['prior',{stop:async()=>{count++;throw Object.assign(Error(),{code:'OUTCOME_UNKNOWN'});}}]]);
  const result=await plugin.run({turn:call(tasks,'stop'),direct:{name:'llm'},route:{reason:'fc-stop',taskId:'prior'}});
  assert.equal(result.uncertain,true);
  assert.equal(count,1);
});

test('a continuation without adapter session support cannot fall through to a new conversation', async()=>{
  let sends=0;
  const result=await plugin.run({liveCall:true,turn:call(new Map(),'next'),mode:'auto',
    direct:{name:'llm'},agent:{name:'legacy',reply:async()=>{sends++;}},
    route:{target:'agent',reason:'fc-call',sessionMode:'continue',parentTask:'prior'}});
  assert.equal(sends,0);
  assert.equal(result.failed,true);
  assert.match(result.speech,/未发送补充/);
});
