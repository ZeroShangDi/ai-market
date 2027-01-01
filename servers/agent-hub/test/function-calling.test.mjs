import {withEvents,narrate,narrated,isEvent,reported} from './event-model.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runMessage } from '../dist/routing/index.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';
import { LlmClient } from '../dist/llm.js';

import protocol from '../../../plugins/conversation-router/scope.cjs';

// Script independent scope and clarification turns separately from the planner.
function modelFixture(planner, scope = {}, questions = []) {
  return withEvents(async (rows, ...args) => {
    if (rows[0].content === protocol.prompt) {
      const input = JSON.parse(rows[1].content);
      assert.ok(Array.isArray(input.directory));
      const decision = typeof scope === 'function' ? scope(input) : Array.isArray(scope) ? scope.shift() : scope;
      assert.ok(decision, 'unexpected scope request');
      return {content:JSON.stringify({operation:'plan',members:[],...decision})};
    }
    if (rows[0].content === protocol.questionPrompt)
      return {content:JSON.stringify({waiting:questions.shift() ?? false})};
    return planner(rows,...args);
  });
}

const call = (name, args) => ({ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } });
const execute = call('call_agent', { message: '运行检查' });
function run(text, request, agent, extras = {}) {
  const turn = { text, fromVoice: false, attachments: [], kind: 'text', ...extras };
  return runMessage({ route: () => assert.fail('unexpected classifier') }, { turn, agent, direct: { name: 'llm', request:withEvents(request) } });
}

test('ordinary messages and discussion take one completion', async () => {
  for (const text of ['你好', '只讨论，先别执行']) {
    let requests = 0;
    const { result } = await run(text, async (_, tools) => {
      requests++;
      assert.equal(tools?.length, 2);
      return { content:JSON.stringify({state:'reported',text:'好'}) };
    });
    assert.equal(result.text, '好');
    assert.equal(requests, 1);
  }
});

test('exact message, separate attachments and voice metadata, correlated report without tools', async () => {
  const attachments = [{ name: 'x', buffer: Buffer.from('private') }];
  let sent = 0;
  const { result } = await run('运行检查', async (rows, tools) => {
    if (rows[0].content === protocol.questionPrompt) return {content:'{"waiting":false}'};
    if (tools) {
      assert.deepEqual(tools[0].function.parameters.properties.message.enum, ['运行检查']);
      assert.deepEqual(Object.keys(tools[0].function.parameters.properties), ['message', 'prompt', 'context']);
      return { tool_calls: [execute] };
    }
    assert.equal(rows.at(-2).tool_calls[0].id, 'c1');
    assert.deepEqual(rows.at(-1), { role: 'tool', tool_call_id: 'c1', content: '原结果' });
    return { content: JSON.stringify({state:'reported',text:'汇报'}) };
  }, { name: 'cmb', reply: async (text, files, meta) => {
    sent++;
    assert.equal(text, '运行检查');
    assert.equal(files, attachments);
    assert.equal(meta.fromVoice, true);
    assert.equal(meta.delegatedBy, 'llm');
    return '原结果';
  } }, { attachments, fromVoice: true });
  assert.equal(sent, 1);
  assert.deepEqual(result, { text: '汇报', backend: 'cmb', target: 'agent' });
});

test('queries stay passive, unbound and unsupported sessions never start work', async () => {
  for (const query of ['status', 'history']) {
    const request = async () => ({ tool_calls: [call('query_agent', { query })] });
    const agent = { name: 'cmb', read: async key => {
      assert.equal(key, query);
      return { kind: 'unbound' };
    } };
    assert.equal(narrated((await run('查询进度', request, agent)).result.text).kind,'unbound');
    await assert.rejects(run('查询进度', request, {}), /不支持只读/);
  }
});

test('bad tool calls and forbidden execution fail closed', async () => {
  let sent = 0;
  const agent = { reply: async () => { sent++; } };
  for (const calls of [[execute, execute], [call('other', {})], [call('query_agent', { query: 'send' })],
    [call('call_agent', { message: '运行检查', agent: 'b' })], [call('call_agent', { message: '改写' })]]) {
    await assert.rejects(run('运行检查', async () => ({ tool_calls: calls }), agent), /工具/);
  }
  for (const text of ['查询进度', '只讨论，先别执行']) {
    await assert.rejects(run(text, async () => ({ tool_calls: [call('call_agent', { message: text })] }), agent,{allowExecution:false}), /不允许/);
  }
  assert.equal(sent, 0);
});

test('failed reporting preserves each original window and never replays work', async () => {
  const sent = [], executed = [];
  const registry = new AgentRegistry(['a', 'b'].map(id => ({ id, workspace: '/tmp/' + id,
    dialogue: { name: 'llm', request: async (_, tools) => {
      if (!tools) throw new Error('offline');
      return { tool_calls: [execute] };
    } },
    agent: { name: 'cmb', reply: async () => { executed.push(id); return '结果' + id; } }
  })));
  const chat = new ChatService(registry);
  chat.attach({ send: async (text, _, source, id) => { if (source?.backend === 'cmb') sent.push([id, text]); } });
  await Promise.all(['a', 'b'].map(agent => chat.handle({ agent, id: agent, direction: 'in', text: '运行检查' })));
  assert.deepEqual(executed.sort(), ['a', 'b']);
  assert.deepEqual(sent.sort(), [['a', '结果a'], ['b', '结果b']]);
});

test('streamed arguments are assembled only after tool completion', async t => {
  const client = new LlmClient({ model: 'test', url: 'https://example.org', apiKey: 'test' });
  const parts = [{ ...execute, index: 0, function: { name: 'call_agent', arguments: '{"message":' } },
    { index: 0, function: { arguments: '"运行检查"}' } }];
  const data = parts.map(part => 'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [part] } }] }) + '\n').join('');
  let end = 'data: [DONE]\n';
  t.mock.method(globalThis, 'fetch', async () => new Response(data + end));
  await assert.rejects(client.streamRequest([], [{}], assert.fail), /incomplete/);
  end = 'data: {"choices":[{"finish_reason":"tool_calls"}]}\n';
  assert.deepEqual((await client.streamRequest([], [{}], assert.fail)).tool_calls, [execute]);
});

test('replacing the target during model selection blocks dispatch to both entries', async () => {
  let sent = 0;
  const agent = { name: 'cmb', reply: async () => { sent++; } };
  const registry = new AgentRegistry([{ id: 'a', agent, dialogue: { name: 'llm', request: async rows => {
    if(rows[0].content===protocol.prompt) return {content:JSON.stringify({operation:'plan',members:[]})};
    registry.replace([{ id: 'a', agent }]);
    return { tool_calls: [execute] };
  } } }]);
  const chat = new ChatService(registry);
  await assert.rejects(chat.voiceTurn('运行检查', 'a'), /已变更/);
  assert.equal(sent, 0);
});

test('execution failure propagates once without retry or summary', async () => {
  let sent = 0;
  await assert.rejects(run('运行检查', async () => ({ tool_calls: [execute] }), {
    reply: async () => { sent++; throw new Error('unavailable'); }
  }), /unavailable/);
  assert.equal(sent, 1);
});

test('follow-up retains verbatim request and separates context from bound target', async () => {
  const sent = [];
  const chat = new ChatService(new AgentRegistry(['a','b'].map(id => ({
    id, name: id, workspace: '/tmp/' + id,
    dialogue: { name: 'llm', request: async (rows, tools) => {
      if (!tools) return { content: '已查' };
      if (id === 'a') return { content:JSON.stringify({state:'reported',text:'需要检查工作目录吗'}) };
      assert.match(rows[0].content, /tmp\/b/);
      assert.match(rows.at(-2).content, /工作目录/);
      return { tool_calls: [call('call_agent', { message: '看下', prompt: '检查目录', context: '执行方自身环境' })] };
    } },
    agent: { name: 'cmb', reply: async text => { sent.push([id, text]); return '目录为空'; } }
  }))));
  chat.attach({ send: async () => {} });
  await chat.handle({ id:'1', direction:'in', text:'你的工作环境', agent:'a' });
  await chat.handle({ id:'2', direction:'in', text:'看下', agent:'b' });
  assert.deepEqual(sent, [['b', '检查目录\n\n执行方自身环境']]);
});

test('rejects non-text or oversized delegation details', async () => {
  for (const extra of [{ prompt: {} }, { context: 'x'.repeat(1601) }, { workspace: '/tmp' }]) {
    await assert.rejects(run('看下', async () => ({ tool_calls: [call('call_agent', { message: '看下', ...extra })] }), {}), /工具/);
  }
});

test('task reads are scoped and ambiguous references never fall back to latest', async () => {
  const tasks = new Map();
  const agent = { name: 'dsh', reply: async text => text + '结果' };
  for (const text of ['天气', '环境']) {
    await run(text, async (_, tools) => tools ? { tool_calls:[call('call_agent', { message:text })] } : { content:'汇报' }, agent, { tasks, taskId:text });
  }
  const ask = args => run('查询进度', async () => ({ tool_calls:[call('query_agent', { query:'status', ...args })] }), agent, { tasks });
  assert.equal(narrated((await ask({taskId:'天气'})).result.text).result,'天气结果');
  const choices=narrated((await ask({})).result.text); assert.equal(choices.tasks.length,2); assert.doesNotMatch(JSON.stringify(choices),/天气结果/);
  await assert.rejects(ask({taskId:'跨窗口'}), /未知任务/);
});

test('native child receipt is not the final reply', async () => {
  const { waitForReply } = await import('../dist/agent-control.js');
  let reads = 0;
  const control = { readSession: async () => {
    reads++;
    return { messages:[{role:'user',id:'u'}], tasks:[{id:'child:1',status:reads===1?'running':'idle'}],
      answer:{complete:true,fingerprint:reads<3?'1':'2',text:reads<3?'请稍等':'真实结果'} };
  }};
  assert.equal((await waitForReply(control,'s','',AbortSignal.timeout(4000))).answer.text,'真实结果');
  assert.equal(reads,3);
});

test('group dispatch binds one member, callback and approval to the originating group', async () => {
  const sent = [], executed = [], prompts = [];
  const chat = new ChatService(new AgentRegistry(['a','b'].map(id => ({
    id, name:'同名', dialogue: { name:'llm', request: modelFixture(async (rows, tools) => tools && !tools[0].function.parameters.properties.agentId ? { tool_calls:[execute] } : { content:'总控答复' }) },
    agent: { name:'cmb', reply: async (_, files, meta) => {
      executed.push(id);
      await meta.onPrompt({kind:'approval'}, new AbortController().signal);
      return '完成';
    } }
  }))));
  chat.attach({ send:async (text, files, source, origin) => sent.push({text,source,origin}),
    requestPrompt:async origin => { prompts.push(origin); return {decision:'decline'}; } });
  for (const [i, mentions] of [['b'], [], ['gone'], ['a','b']].entries()) {
    await chat.handle({ agent:'@workgroup', mentions, direction:'in', id:String(i), text:'运行检查' });
  }
  assert.deepEqual(executed,['b']);
  assert.deepEqual(prompts,['@workgroup']);
  assert.ok(sent.every(row => row.origin === '@workgroup'));
  assert.ok(sent.some(row => row.source?.memberId === 'b' && row.source.taskStatus === 'completed'));
  assert.ok(sent.some(row => row.source?.target === 'direct' && !row.source.memberId));
});

test('a different native user turn cannot supply a previous asynchronous result', async () => {
  const { waitForReply } = await import('../dist/agent-control.js');
  let reads = 0;
  const control = { readSession: async () => {
    reads++;
    return { messages:[{role:'user',id:String(reads)}], tasks:[{id:'child:1',status:reads===1?'running':'idle'}],
      answer:{complete:true,fingerprint:String(reads),text:reads===1?'等待':'不相关回复'} };
  }};
  await assert.rejects(waitForReply(control,'s','',AbortSignal.timeout(4000)), e => e.code === 'OUTCOME_UNKNOWN');
  assert.equal(reads,2);
});

test('short confirmation sends a self-contained plain-text delegation and passes clarification through', async () => {
  let sends = 0;
  const { result } = await run('需要。', async (_, tools) => {
    if(!tools) return {content:JSON.stringify({state:'needs_input'})};
    return { tool_calls:[call('call_agent',{prompt:'查找项目的最新会话',context:'项目名已给出'})] };
  }, { name:'cmb', reply:async text => {
    sends++;
    assert.equal(text,'查找项目的最新会话\n\n项目名已给出');
    return '请提供项目名？';
  }});
  assert.equal(sends,1);
  assert.equal(result.waiting,true);
  assert.equal(result.text,'请提供项目名？');
});

test('direct response and summary cannot promise an unsent follow-up', async () => {
  const direct = await run('你催了吗',async()=>({content:'[总控] [总控] 我现在就让执行方去查。'}),undefined,{fromVoice:true});
  assert.equal(narrated(direct.result.text).kind,'not_dispatched');
  const report = await run('运行检查',async(_,tools)=>tools?{tool_calls:[execute]}:{content:'我继续催它实际执行。'},
    {name:'cmb',reply:async()=> '未执行'});
  assert.equal(report.result.text,'未执行');
});

test('broadcast isolates failure and offline members without adding newly online agents', async () => {
  const sent = [], calls = [];
  const registry = new AgentRegistry(['a','b','new'].map(id => ({ id, name:id,
    dialogue:{name:'llm'}, agent:{name:'cmb',reply:async () => {
      calls.push(id);
      if(id==='b') throw new Error('failed b');
      return 'ok';
    }}
  })));
  const chat = new ChatService(registry,null,null,'agent');
  chat.attach({send:async (text,files,source,agent)=>sent.push({text,source,agent})});
  const failures=[]; chat.status.on('unavailable',event=>failures.push(event));
  await chat.handle({agent:'@workgroup',id:'group',direction:'in',mentions:['@all'],recipients:['a','a','b','old'],text:'各自检查'});
  assert.deepEqual(calls.sort(),['a','b']);
  assert.ok(sent.every(row=>row.agent==='@workgroup'));
  assert.deepEqual(sent.map(row=>row.text),['ok']); assert.ok(failures.every(row=>row.origin==='@workgroup'));
  assert.deepEqual([...sent,...failures].map(row=>[row.source.memberId,row.source.taskStatus]).sort(),
    [['a','completed'],['b','failed'],['old','failed']]);
});

test('coordinator selects a live target, queries it and cannot borrow a private binding', async () => {
  const sent = [], calls = [];
  let args = {agentId:'dsh'}, tool = 'call_agent';
  const entries = ['codex','dsh','offline'].map(id => ({
    id, name:id, state:id === 'offline' ? 'stopped' : 'ready',
    dialogue:{name:'llm',request:modelFixture(async (rows,tools) => {
      if (!tools && rows.at(-1).role==='user') return {content:JSON.stringify({ids:['dsh']})};
      if (!tools) return {content:'已汇报'};
      return {tool_calls:[call(tool,args)]};
    }, ()=>({members:[args.agentId],operation:tool==='query_agent'?'status':'plan'}))},
    agent:{name:id,reply:async text=>{calls.push([id,text]);return '测试结果';},read:async()=>{throw Error('不应读取其他任务');}}
  }));
  const chat = new ChatService(new AgentRegistry(entries));
  chat.attach({send:async (text,files,source,origin)=>sent.push({text,source,origin})});
  const send = (id,text,agent='@workgroup')=>chat.handle({agent,mentions:agent==='@workgroup'?['@coordinator']:undefined,id,text,direction:'in'});
  await send('one','让 DSH 检查目录');
  assert.equal(sent.at(-1).source.memberId,'dsh');
  assert.equal(sent.at(-1).origin,'@workgroup');
  tool='query_agent';args={agentId:'dsh',query:'status',taskId:'one'};
  await send('two','刚才的任务进度');
  assert.match(narrated(sent.at(-1).text).result,/测试结果/);
  tool='call_agent';args={agentId:'offline'};
  await send('three','让离线成员执行');
  assert.equal(narrated(sent.at(-1).text).reason.ready,false);
  args={agentId:'dsh'};
  await send('four','检查目录','codex');
  assert.deepEqual(calls,[['dsh','让 DSH 检查目录']]);
});

test('read_chat retrieves stored text without dispatching an agent', async () => {
  const { result } = await run('找聊天记录里的编号', async rows => {
    if (rows.at(-1).role === 'tool') return { content: JSON.stringify({state:'reported',text:rows.at(-1).content}) };
    return { tool_calls: [call('read_chat', { keyword: '编号', window: '@workgroup' })] };
  }, undefined, { searchChat: (key, window) => key + window + '9527' });
  assert.equal(result.text, '编号@workgroup9527');
});

test('chat lookup returns the matching passage, without metadata or other windows creating hits', async () => {
  const chat = new ChatService(new AgentRegistry([]));
  const row = { at: Date.now(), direction: 'in', agent: 'alpha', text: '前'.repeat(3500) + '编号9527' };
  chat.attach({ chatRecords: async () => [row, { ...row, agent: 'beta', text: '编号1234' }] });
  const { searchChat } = await chat.transcript();
  assert.match(await searchChat('编号', 'alpha'), /编号9527/);
  assert.doesNotMatch(await searchChat('编号', 'alpha'), /1234/);
  assert.equal(await searchChat('sender'),'[]');
});

test('coordinator resolves one private task and disambiguates across windows before reading', async () => {
  const sent = [], calls = [];
  let query = false;
  const chat = new ChatService(new AgentRegistry([{ id:'dev', name:'dev', state:'ready',
    dialogue:{ name:'llm', request:modelFixture(async (_, tools) => !tools ? {content:'收到'} : {
      tool_calls:[query ? call('query_agent',{agentId:'dev',query:'status'}) :
        call('call_agent',calls.length ? {agentId:'dev'} : {})]
    }, ()=>({operation:query?'status':'plan'}))},
    agent:{name:'dev', reply:async text => {calls.push(text);return '结果-' + calls.length;},
      read:async()=>{throw Error('unexpected native read');}}
  }]));
  chat.attach({send:async text=>sent.push(text)});
  const send = (id,text,agent='@workgroup')=>chat.handle({id,text,agent,direction:'in',
    mentions:agent==='@workgroup'?['@coordinator']:undefined});
  await send('a','检查目录','dev');
  query = true;
  await send('b','任务进度');
  assert.match(narrated(sent.at(-1)).result,/结果-1/);
  query = false;
  await send('c','检查版本');
  query = true;
  await send('d','任务进度');
  const choice=narrated(sent.at(-1)); assert.equal(choice.kind,'choose_task');
  assert.deepEqual(choice.tasks.map(t=>t.title).sort(),['检查版本','检查目录']);
  assert.doesNotMatch(JSON.stringify(choice),/结果-/);
  assert.equal(calls.length,2);
});

test('optional offers after results do not block, but missing facts survive length and punctuation', async () => {
  for (const [raw, waiting] of [
    ['测试已通过。还需要我另外整理报告吗？', false],
    ['请提供项目名。', true],
    ['检查中。'.repeat(900) + '请问要查哪个工作区？', true],
    ['已完成第一步。请确认是否允许发布？', true],
    ['检查已完成。', false]
  ]) {
    const tasks = new Map();
    const { result } = await run('运行检查', async (_, tools) => tools
      ? { tool_calls:[execute] } : { content:JSON.stringify(waiting?{state:'needs_input'}:{state:'reported',text:'已汇报'}) },
    {name:'dev',reply:async()=>raw}, { tasks, taskId:'check' });
    assert.equal(!!result.waiting, waiting, raw.slice(-30));
    assert.equal(tasks.get('check').status, waiting ? 'waitingUser' : 'returned');
    if (waiting) {
      assert.equal(result.text,raw);
      assert.ok(tasks.get('check').result.endsWith(raw.slice(-20)));
    }
  }
});

test('historical receipts are scoped, never execute, and acknowledgement alone is inconclusive', async () => {
  const input = { id:'old', seq:1, agent:'dev', direction:'in', text:'检查旧版本' };
  const receipt = (seq, taskStatus, text) => ({seq, direction:'out', agent:'dev', text,
    source:{target:'agent', taskId:'old', taskStatus}});
  const chatRecords = [input,receipt(2,'processing','正在检查')];
  const ask = (extras={}) => run('进度如何',modelFixture(async () => ({
    tool_calls:[call('query_agent', {query:'status',taskId:'old',agentId:'dev'})]
  }), {operation:'status'}),undefined,{coordinator:true,directory:[{id:'dev',ready:false}],chatRecords,...extras});
  assert.deepEqual(narrated((await ask()).result.text),{kind:'archive',state:'processing'});
  assert.doesNotMatch(JSON.stringify(narrated((await ask()).result.text)),/正在检查/);
  chatRecords.push(receipt(3,'completed','测试通过'),receipt(4,'processing','延迟受理'));
  assert.deepEqual(narrated((await ask()).result.text),{kind:'archive',state:'completed',result:'测试通过'});
  await assert.rejects(ask({directory:[{id:'other',ready:true,read:true}]}));
  await assert.rejects(ask({chatRecords:[input,{...chatRecords[2],agent:'other'}]}));
});

test('named coordinator delegation cannot silently substitute an online member', async () => {
  const directory = [{id:'codex',name:'Codex',ready:true,execute:true},
    {id:'dsh',name:'DeepSeek Harness',ready:false,execute:true}];
  const ask = text => run(text, modelFixture(async (_,tools) => !tools?{content:JSON.stringify({ids:['dsh']})}:({
    tool_calls:[call('call_agent',{agentId:'codex',prompt:'转交给 DSH'})]
  }), {members:['dsh']}),undefined,{coordinator:true,directory});
  assert.equal(narrated((await ask('请让 DSH 只读清点用例')).result.text).reason.ready,false);
  directory[1].ready = true;
  assert.equal(narrated((await ask('安排 DeepSeek Harness 检查 Codex 的输出')).result.text).kind,'not_dispatched');
  assert.equal(narrated((await ask('不要让 Codex 执行')).result.text).kind,'not_dispatched');
});

test('coordinator respects negation, distinct CLI names and the object of a review', async () => {
  const directory = [['codex','Codex'],['codex-cli','Codex CLI'],['dsh','DeepSeek Harness']]
    .map(([id,name]) => ({ id,name,ready:true,execute:true,read:true }));
  const check = async (text, expected) => {
    const selected = [];
    const {result} = await runMessage(null,{
      turn:{text,attachments:[],coordinator:true,directory},
      direct:{name:'llm',request:modelFixture(async (rows,tools)=>{
        if (tools) return {tool_calls:[call('call_agent',{agentId:expected[0] || 'codex'})]};
        if (rows.at(-1).role==='tool') return {content:'{"state":"reported","text":"完成"}'};
        assert.equal(rows.at(-1).content,text);
        assert.ok(rows.every(row=>!row.tool_calls));
        return {content:'未派发，执行范围未确认。'};
      }, {members:expected,operation:expected.length?'plan':'discussion'})},
      selectAgent:id=>({tasks:new Map(),agent:{name:id,reply:async()=>{selected.push(id);return '完成';}}})
    });
    assert.deepEqual(selected,expected,text);
    if (!expected.length) assert.match(result.text,/未派发/);
  };
  await check('让 Codex 检查 DSH 的输出',['codex']);
  await check('请交给 Codex CLI 复核 Codex 的修改',['codex-cli']);
  await check('不要让 Codex 做，改让 DSH 看一下',['dsh']);
  await check('不要 让 Codex 执行',[]);
  await check('请不要再 安排给 Codex CLI',[]);
  await check('禁止把任务交给 Codex',[]);
  await check('把任务安排给 Codex CLI',['codex-cli']);
  await check('不要让 Codex 代为执行，交给 Codex CLI',['codex-cli']);
  await check('安排 Ｃｏｄｅｘ   CLI 检查',['codex-cli']);
  const multi = await run('请让 Codex 和 DSH 一起清点用例。', modelFixture(async (_,tools) => tools?{tool_calls:[call('call_agent',{agentId:'codex'})]}:{content:JSON.stringify({ids:['codex','dsh']})}, {members:['codex','dsh']}),
    undefined,{coordinator:true,directory});
  assert.equal(narrated(multi.result.text).reason.required,2);
  await check('让 Codex 和 DSH 一起执行可以吗？',[]);
});

test('long tool results keep the final conclusion for both reporting and task lookup', async () => {
  const tasks = new Map();
  const raw = '开始核对。' + '📁'.repeat(10000) + '最终失败，缺少配置。';
  let reported;
  const { result } = await run('运行检查', async (rows, tools) => {
      if (rows[0].content === protocol.questionPrompt) return {content:'{"waiting":false}'};
    if (tools) return { tool_calls:[execute] };
    reported = rows.at(-1).content;
    return {content:JSON.stringify({state:'reported',text:'缺少配置，检查失败。'})};
  }, { name:'dev',reply:async()=>raw }, { tasks,taskId:'long' });
  assert.match(result.text,/失败/);
  for (const [value,limit] of [[reported,16000],[tasks.get('long').result,3200]]) {
    assert.ok(value.length <= limit && value.isWellFormed());
    assert.ok(value.startsWith('开始核对。') && value.endsWith('最终失败，缺少配置。'));
    assert.match(value,/\n…\n/);
  }
});

test('history search includes nearby corrections in order without crossing windows or later topics', async () => {
  const chat = new ChatService(new AgentRegistry([]));
  const at = Date.now() - 3600000;
  const records = ['晨会编号原值','收到','其他窗口的编号','更正，以新值为准','后续无关话题'].map((text,i) =>
    ({ text, at:at+(i===4?3500000:i*1000), seq:i+1, id:String(i), direction:i===1?'out':'in',agent:i===2?'beta':'alpha' }));
  chat.attach({chatRecords:async()=>records});
  const {searchChat} = await chat.transcript();
  const result = await searchChat('晨会编号','alpha');
  assert.match(result,/晨会编号原值[\s\S]*以新值为准/);
  assert.doesNotMatch(result,/其他窗口|无关话题/);
  assert.equal(await searchChat('晨会编号','beta'),'[]');
});

test('failed history summarization never posts raw neighboring records to the chat', async () => {
  await assert.rejects(run('回查编号', async (_,tools) => {
    if (tools) return {tool_calls:[call('read_chat',{keyword:'编号'})]};
    throw Error('offline');
  }, undefined, {searchChat:()=> '编号1234，邻近话题不应回传'}),error=>{
  assert.equal(error.message,'REPORT_UNAVAILABLE');
  assert.doesNotMatch(String(error),/1234|邻近/); return true;
  });
});

test('planner uses shared context but a single execution report cannot borrow unrelated results', async () => {
  const history = [{role:'assistant',content:'上次清点共17份，文件未修改'}];
  let report;
  const {result} = await run('运行检查',async (rows,tools) => {
      if (rows[0].content === protocol.questionPrompt) return {content:'{"waiting":false}'};
    if (tools) {
      assert.ok(rows.some(row=>row.content===history[0].content));
      return {tool_calls:[call('call_agent',{prompt:'按此前清点17份的背景运行检查',context:history[0].content})]};
    }
    report = rows;
    return {content:JSON.stringify({state:'reported',text:'缺少配置，检查未运行。'})};
  },{name:'dev',reply:async()=> '缺少配置，检查未运行。'}, {history});
  assert.equal(result.text,'缺少配置，检查未运行。');
  assert.deepEqual(report.map(row=>row.role),['system','user','assistant','tool']);
  assert.equal(report[1].content,'运行检查');
  assert.doesNotMatch(JSON.stringify(report),/17份|文件未修改/);
  assert.equal(report.at(-1).content,'缺少配置，检查未运行。');
});

test('summary-only follow-up uses both recent results without calling a member again', async () => {
  const history = ['清点结束，缺两份','回归未执行，缺配置'].map(content=>({role:'assistant',content}));
  const {result} = await run('刚才这两件事都办好了吗？只总结。', async (rows,tools) => {
    assert.ok(tools);
    assert.deepEqual(rows.slice(1,-1),history);
    return reported('清点已完成，回归未执行。');
  },undefined,{history});
  assert.equal(result.target,'direct');
});

test('group status remains available during broadcast without echoing prompts or dispatching again', {timeout:5000}, async () => {
  const sent = [], calls = [], release = Promise.withResolvers(), accepted = Promise.withResolvers();
  const chat = new ChatService(new AgentRegistry(['fast','slow'].map(id => ({
    id, name:id, state:'ready',
    dialogue:{name:'llm',request:modelFixture(async rows=>rows.at(-1).content==='逐项核对详细清单'?{tool_calls:[call('call_agent',{message:rows.at(-1).content})]}:({tool_calls:[call('query_agent',{
      agentId:rows.at(-1).content,query:'status',taskId:'batch:'+rows.at(-1).content
    })]}), [{operation:'status',members:['slow']},{operation:'status',members:['fast']}])},
    agent:{name:id,reply:async (_,files,meta)=>{
      calls.push(id);
      await meta.onAccepted();
      if (id==='slow') { accepted.resolve(); await release.promise; }
      return id+' 已核对';
    }}
  }))));
  const first = Promise.withResolvers();
  chat.attach({send:async (text,files,source)=>{
    sent.push({text,source});
    if (source.memberId==='fast' && source.taskStatus==='completed') first.resolve();
  }});
  const group = {agent:'@workgroup',direction:'in'};
  const pending = chat.handle({...group,id:'batch',mentions:['@all'],recipients:['fast','slow'],text:'逐项核对详细清单'});
  const query = id=>chat.handle({...group,id:'q-'+id,mentions:['@coordinator'],text:id});
  try {
    await Promise.all([first.promise,accepted.promise]);
    await query('slow');
    assert.deepEqual(narrated(sent.at(-1).text),{kind:'task_status',status:'acceptedPending'});
    assert.equal(sent.at(-1).source.memberId,'slow');
    await query('fast');
    assert.equal(narrated(sent.at(-1).text).result,'fast 已核对');
  } finally {
    release.resolve();
    await pending;
    chat.stop();
  }
  assert.deepEqual(calls.sort(),['fast','slow']);
  assert.equal(sent.at(-1).text,'slow 已核对');
  assert.equal(sent.at(-1).source.taskId,'batch:slow');
});

test('coordinator can distinguish one execution from multiple reads of its result', async () => {
  const chat = new ChatService(new AgentRegistry([]));
  const records = ['acknowledgement','fc-call','fc-query','fc-archive','fc-chat'].map((reason,i)=>({
    id:String(i),seq:i+1,at:Date.now(),direction:'out',text:'清点共37份',agent:'@workgroup',
    source:{reason,target:'agent',memberId:'codex',taskId:i<2?'one':undefined}
  }));
  chat.attach({chatRecords:async()=>records});
  const {history,searchChat} = await chat.transcript();
  const rows = history.map(row=>JSON.parse(row.content));
  assert.deepEqual(rows.map(row=>row.reason),records.map(row=>row.source.reason));
  assert.equal(rows.filter(row=>row.reason==='fc-call').length,1);
  assert.match(await searchChat('清点'),/fc-query/);
  assert.equal(await searchChat('fc-query'),'[]');
});

test('brief replies during a native group prompt never dispatch or substitute for its bound decision', async () => {
  for (const kind of ['approval','question']) {
    const open = Promise.withResolvers(), decision = Promise.withResolvers();
    const sent = [], calls = [], answers = [];
    const chat = new ChatService(new AgentRegistry([{id:'dev', name:'Dev', state:'ready',
      dialogue:{name:'llm',request:modelFixture(async (rows,tools)=>tools
        ? {tool_calls:[call('call_agent',{agentId:'dev',prompt:'继续上一项检查',...(rows.at(-1).content==='安排 Dev 进行独立的只读检查'?{independent:true}:{})})]} : {content:'检查结束'}, [{},{},{},{},{},{independent:true},{}])},
      agent:{name:'dev',reply:async (text,files,meta)=>{
        calls.push(text);
        if (calls.length === 1) answers.push(await meta.onPrompt({kind,title:'测试',id:'p'},new AbortController().signal));
        return '检查结束';
      }}
    }]));
    chat.attach({send:async (text,files,source)=>sent.push({text,source}),
      requestPrompt:async()=>{open.resolve();return decision.promise;}});
    let seq=0;
    const send = text=>chat.handle({agent:'@workgroup',id:String(++seq),direction:'in',mentions:['@coordinator'],text});
    const pending = send('安排 Dev 运行检查');
    try {
      await open.promise;
      for (const text of ['继续','同意','好的。','拒绝']) {
        await send(text);
        assert.equal(calls.length,1);
        assert.equal(narrated(sent.at(-1).text).kind,'pending');
        assert.equal(sent.at(-1).source.target,'direct');
        assert.equal(answers.length,0);
      }
      await send('安排 Dev 进行独立的只读检查');
      assert.equal(calls.length,2);
      assert.equal(answers.length,0);
    } finally {
      decision.resolve(kind==='approval'?{decision:'decline'}:{answers:{q:['否']}});
      await pending;
    }
    assert.deepEqual(answers,[kind==='approval'?{decision:'decline'}:{answers:{q:['否']}}]);
    if (kind === 'question') {
      await send('继续');
      assert.equal(calls.length,3);
    }
    chat.stop();
  }
});

test('named follow-up respects the member with an open prompt and leaves other members available', async () => {
  const open = Promise.withResolvers(), answer = Promise.withResolvers();
  const calls = [], sent = [];
  const decisions = [
    call('call_agent',{agentId:'codex',prompt:'按已明确的要求检查'}),
    call('query_agent',{query:'status',agentId:'codex'}),
    call('call_agent',{agentId:'codex-cli',prompt:'按已明确的要求检查'})
  ];
  const chat = new ChatService(new AgentRegistry(['codex','codex-cli'].map(id=>({
    id, name:id==='codex'?'Codex':'Codex CLI', state:'ready',
    dialogue:{name:'llm',request:modelFixture(async (rows,tools)=>{
      if (!tools && rows.at(-1).role==='user') return {content:JSON.stringify({ids:[calls.length?'codex-cli':'codex']})};
      if (!tools) return {content:'检查结束'};
      return {tool_calls:[decisions.shift()]};
    }, [{members:['codex']},{operation:'status',members:['codex'],independent:true},{members:['codex-cli'],independent:true},{},{},{},{}])},
    agent:{name:id,reply:async (text,files,meta)=>{
      calls.push(id);
      if (calls.length===1) await meta.onPrompt({id:'p',kind:'approval',title:'检查'},new AbortController().signal);
      return '结束';
    }}
  }))));
  chat.attach({send:async (text,files,source)=>sent.push({text,source}),
    requestPrompt:async()=>{open.resolve();return answer.promise;}});
  let seq = 0;
  const ask = text=>chat.handle({id:String(++seq),text,agent:'@workgroup',mentions:['@coordinator'],direction:'in'});
  const work = ask('让 Codex 检查目录');
  try {
    await open.promise;
    await ask('Codex 进度');
    assert.equal(narrated(sent.at(-1).text).status,'pending');
    await ask('让 Codex CLI 继续');
    assert.deepEqual(calls,['codex','codex-cli']);
    for (const text of ['让 Codex 继续','请让 Codex 继续执行。','Codex，继续吧','同意 Codex 继续']) {
      await ask(text);
      assert.deepEqual(calls,['codex','codex-cli']);
      assert.equal(narrated(sent.at(-1).text).kind,'pending');
    }
  } finally {
    answer.resolve({decision:'decline'});
    await work;
    chat.stop();
  }
});

test('auto uses one shared assistant with mutually exclusive scope instructions', async () => {
  for (const coordinator of [true, false]) {
    for (const fromVoice of [true, false]) {
      let system;
      await run('你好', modelFixture(async messages => {
        system = messages[0].content;
        return reported('你好');
      }), undefined, { coordinator, fromVoice });
      assert.match(system, /统一助理/);
      assert.equal(system.includes('## 总控选环境'), coordinator);
      assert.equal(system.includes('## 分控绑定'), !coordinator);
    }
  }
});

test('work overview counts distinct workers and limits task evidence to the selected scope', async () => {
  const directory = ['a','b','c'].map(id=>({id,name:id,ready:id!=='c',execute:true}));
  const index = ['a','a','b','outside'].map((agentId,i)=>({id:String(i),agentId,finished:i===2,result:'detail'+i}));
  let evidence;
  const inspect = (args,extra={}) => run('查询工作情况',modelFixture(async(rows,tools)=>{
    if (tools) return {tool_calls:[call('inspect_work',args)]};
    evidence=JSON.parse(rows.at(-1).content);
    return {content:'查询完成'};
  }),null,{coordinator:true,directory,index,...extra});
  await inspect({});
  assert.deepEqual([evidence.online,evidence.busy,evidence.activeTasks,evidence.retainedTasks],[2,1,2,3]);
  assert.equal(evidence.recent.at(-1).summary,'detail2');
  assert.deepEqual([evidence.idle, evidence.offline], [1, 1]);
  assert.deepEqual(evidence.members.filter(m => m.busy).map(m => m.id), ['a']);
  await inspect({ taskId: '2' });
  assert.deepEqual([evidence.busy, evidence.idle, evidence.activeTasks], [1, 1, 0]);
  await assert.rejects(inspect({taskId:'3'}),/未找到/);
  await assert.rejects(inspect({agentId:'b'},{coordinator:false,binding:directory[0],boundId:'a'}),/范围/);
  await assert.rejects(inspect({agentId:'a',taskId:'2'}),/未找到/);
});

test('FC stops only the live bound task and rejects a forged continuation', async () => {
  let stops = 0;
  const tasks = new Map([['live',{status:'执行中',stop:async()=>++stops}],['done',{finished:true}]]);
  const options = {tasks,boundId:'a',binding:{id:'a',ready:true,stop:true,taskSessions:true}};
  const stop = taskId => run('停止任务',async()=>({tool_calls:[call('stop_task',{taskId})]}),{},options);
  assert.deepEqual(narrated((await stop('live')).result.text),{kind:'stop',delivered:true});
  await assert.rejects(stop('done'),/不可停止/);
  await assert.rejects(run('补充一个要求',async()=>({tool_calls:[call('call_agent',{continueTask:'other'})]}),{},options),/续聊绑定/);
  assert.equal(stops,1);
});

test('acceptance is emitted once after native confirmation while another message can complete', async () => {
  const gate = Promise.withResolvers(), accepted = Promise.withResolvers(), sent = [];
  const chat = new ChatService(new AgentRegistry([{id:'a',name:'A',dialogue:{name:'llm',
    request:async (rows,tools)=>tools && rows.at(-1).content==='运行检查'?{tool_calls:[call('call_agent',{acknowledgement:'已经安排检查了。'})]}:{content:'回复'}},
    agent:{name:'cmb',reply:async(_,files,meta)=>{
      assert.deepEqual(sent,[]);
      await meta.onAccepted();
      await meta.onAccepted();
      accepted.resolve();
      return gate.promise;
    }}}]));
  chat.attach({send:async(text,files,source)=>{
    if(source.reason==='acknowledgement') assert.equal(text,'已经安排检查了。');
    sent.push(source.reason);
  }});
  const send = (id,text)=>chat.handle({direction:'in',agent:'a',id,text});
  const work = send('1','运行检查');
  await accepted.promise;
  await send('2','你好');
  assert.deepEqual(sent,['acknowledgement','fc-direct']);
  gate.resolve('已完成');
  await work;
  assert.deepEqual(sent,['acknowledgement','fc-direct','fc-call']);
});

test('coordinator validates the complete plan before dispatch, runs independent jobs and gates dependencies', async () => {
  const events = [], sent = [];
  const steps = [{agentId:'a',prompt:'分析'}, {agentId:'b',prompt:'独立检查'}, {agentId:'c',prompt:'复核',after:['a']}];
  let accept = true;
  const request = modelFixture(async (rows,tools) => {
    if (tools) return {tool_calls:[call('plan_work',{steps})]};
    if (rows.length===2) {
      const evidence = JSON.parse(rows[1].content);
      assert.equal(evidence.nextStep, '复核');
      assert.equal(evidence.request, '协作检查');
      assert.equal(evidence.inputs[0].result, '证据a');
      return {content:JSON.stringify({accepted:accept})};
    }
    return {content:'已汇总'};
  });
  const chat = new ChatService(new AgentRegistry(['a','b','c'].map(id=>({
    id,name:id,dialogue:{name:'llm',request,summarize:async(input,system)=>isEvent(system)?narrate(input): '展示摘要不含证据'},
    agent:{name:id,reply:async text=>{
      events.push(id);
      await new Promise(resolve=>setImmediate(resolve));
      if(id==='c') assert.match(text,/证据a/);
      events.push('done'+id);
      return '证据'+id;
    }}
  }))));
  chat.attach({send:async text=>sent.push(text)});
  const send = id=>chat.handle({direction:'in',id,agent:'@workgroup',mentions:[],text:'协作检查'});
  await send('1');
  assert.deepEqual(events,['a','b','donea','c','doneb','donec']);
  assert.equal(sent.at(-1),'已汇总');
  accept=false;
  events.length=0;
  await send('2');
  assert.deepEqual(events,['a','b','donea','doneb']);
  steps[0].after=['c'];
  events.length=0;
  await send('3');
  assert.deepEqual(events,[]);
  assert.equal(narrated(sent.at(-1)).reason,'invalidMember');
});

test('ordinary question may use a quoted fact once, with exact trace and no approval substitution', async () => {
  for(const answer of ['蓝色','不存在']) {
    const trace=[],sent=[];
    const result = await run('按蓝色制作',modelFixture(async(rows,tools)=>{
      if(tools) return {tool_calls:[call('call_agent',{})]};
      if(rows.length===2) return {content:JSON.stringify({kind:'fact',answer})};
      return {content:'结果'};
    }, {}, [true,true]),{name:'controller',taskSessions:true,reply:async(text,files,meta)=>{
      sent.push(meta.task);
      return sent.length===1?'请提供颜色？':'还需要什么？';
    }},{taskId:'one',trace:async(...args)=>trace.push(args)});
    assert.equal(result.result.waiting,true);
    if(answer==='蓝色') {
      assert.equal(sent.length,2);
      assert.equal(sent[1].parent,'one');
      assert.equal(trace[1][1],'请提供颜色？');
      assert.match(trace[2][1],/蓝色/);
    } else assert.equal(sent.length,1);
  }
});

test('standalone coordinator routes text and calls to selected environment, keeps its own origin', async () => {
  const sent=[], calls=[];
  const request=modelFixture(async(rows,tools)=>tools?{tool_calls:[call('call_agent',{agentId:'b'})]}:{content:'汇报'});
  const chat=new ChatService(new AgentRegistry(['a','b'].map(id=>({id,name:id,dialogue:{name:'llm',request},
    agent:{name:id,reply:async()=>{calls.push(id);return '完成'}}}))));
  chat.attach({send:async(text,files,source,origin)=>sent.push({source,origin})});
  await chat.handle({direction:'in',agent:'@coordinator',text:'检查项目',id:'one'});
  assert.equal(sent.at(-1).origin,'@coordinator');
  assert.equal(sent.at(-1).source.memberId,'b');
  await chat.voiceTurn('检查项目','@coordinator');
  assert.deepEqual(calls,['b','b']);
});

test('short native identifiers survive reporting without a second interpretation',async()=>{
  const value='d5f789ea';
  const {result}=await run('运行检查',async(_,tools)=>{
    assert.ok(tools);
    return {tool_calls:[execute]};
  },{name:'test',reply:async()=>value});
  assert.equal(result.text,value);
});

test('native continuation cannot echo private planner history through either optional field', async()=>{
  const tasks=new Map([['old',{title:'previous',finished:true}]]);
  const request=async(_,tools)=>tools?{tool_calls:[call('call_agent',{
    continueTask:'old',prompt:'planner-only',context:'planner-only'
  })]}:{content:'ok'};
  let payload;
  await run('继续原任务',request,{name:'test',taskSessions:true,reply:async(text,files,meta)=>{
    assert.equal(meta.task.parent,'old');
    payload=text;
    return 'ok';
  }},{tasks,boundId:'a',taskId:'next',binding:{id:'a',taskSessions:true}});
  assert.equal(payload,'继续原任务');
});

test('live voice coordinator acknowledges a plan before its children finish and returns to the same call', async()=>{
  const delivered=Promise.withResolvers(), gate=Promise.withResolvers();
  const spoken=[], ids=['a','b'];
  const request=modelFixture(async(_,tools)=>tools ? {tool_calls:[call('plan_work',{steps:ids.map(agentId=>({agentId,prompt:'只读'}))})]} : {content:'两个检查都返回了'});
  const chat=new ChatService(new AgentRegistry(ids.map(id=>({
    id,name:id,dialogue:{name:'llm',request},agent:{name:id,reply:async(_,files,meta)=>{await meta.onAccepted(); return gate.promise;}}
  }))),{speak:async(id,text)=>spoken.push([id,text])});
  chat.attach({send:async(text,files,source,origin)=>{
    if(source.reason==='fc-plan') delivered.resolve({text,origin});
  }});
  const receipt=await chat.voiceTurn('并行检查','@coordinator',undefined,undefined,'first');
  assert.ok(receipt);
  assert.deepEqual(spoken,[]);
  gate.resolve('完成');
  assert.deepEqual(await delivered.promise,{text:'两个检查都返回了',origin:'@coordinator'});
  assert.deepEqual(spoken,[['first','两个检查都返回了']]);
});

test('artifact collection uses native evidence even when the final report rewrites links',async()=>{
  const evidence=[];
  await run('运行检查',modelFixture(async(_,tools)=>tools?{tool_calls:[execute]}:{content:JSON.stringify({state:'reported',text:'[修改](other.txt)'})}),
    {name:'test',reply:async()=>'[报告](report.txt)'},{taskId:'file',collectOutputs:text=>evidence.push(text)});
  assert.deepEqual(evidence,['[报告](report.txt)']);
});

test('plan outputs use each member workspace and raw evidence, never links from the summary', async t => {
  const fs = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = await fs.mkdtemp(join(tmpdir(), 'plan-output-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const steps = ['a', 'b'].map(agentId => ({ agentId, prompt: '生成文件' }));
  const request = modelFixture(async (_, tools) => tools
    ? { tool_calls: [call('plan_work', { steps })] }
    : { content: '[其他文件](other.txt)' });
  const chat = new ChatService(new AgentRegistry(steps.map(({ agentId: id }) => {
    const workspace = join(root, id);
    return {
      id, name: id, workspace, dialogue: { name: 'llm', request },
      agent: { name: id, reply: async () => {
        await fs.mkdir(workspace);
        await fs.writeFile(join(workspace, 'report.txt'), id);
        await fs.writeFile(join(workspace, 'other.txt'), 'unrequested');
        return '[报告](report.txt)';
      } }
    };
  })));
  const delivered = [];
  chat.attach({
    upload: async bytes => ({ id: bytes.toString() }),
    send: async (_, files, source, origin) => {
      if (files.length) delivered.push([source.memberId, ...files, origin]);
    }
  });
  t.after(() => chat.stop());
  await chat.handle({ direction: 'in', id: 'p', agent: '@coordinator', text: '分别生成报告' });
  assert.deepEqual(delivered.sort(), [['a', 'a', '@coordinator'], ['b', 'b', '@coordinator']]);
});

test('plain delegation preserves user data, multiline trace and model-only guidance', async () => {
  const message = '请检查下面的配置，禁止写文件。\n{"port":8080}';
  const received = [], traces = [];
  const request = async (rows, tools) => {
    if (!tools) return { content: '已核对' };
    assert.match(rows[0].content, /给执行成员发消息/);
    return { tool_calls: [call('call_agent', {})] };
  };
  await run(message, request, {
    name: 'controller', taskSessions: true,
    reply: async text => { received.push(text); return '已核对'; }
  }, { taskId: 'plain', trace: async (kind, text) => traces.push([kind, text]) });
  assert.deepEqual(received, [message]);
  assert.deepEqual(traces, [['delegation', message]]);
});

test('session mode is explicit at dispatch and mismatched modes never create windows', async () => {
  const tasks = new Map([['original', { finished: true, title: '检查' }]]);
  const sent = [];
  const invoke = args => run('继续检查', async (_, tools) => {
    if (!tools) return { content: '已核对' };
    const schema = tools.find(item => item.function.name === 'call_agent').function.parameters;
    assert.ok(schema.required.includes('sessionMode'));
    return { tool_calls: [call('call_agent', args)] };
  }, { name: 'native', taskSessions: true, reply: async (text, files, meta) => {
    sent.push(meta.task);
    return '检查完成';
  } }, { tasks, boundId: 'a', binding: { id: 'a', taskSessions: true }, taskId: 'next' });
  for (const args of [{}, { sessionMode: 'continue' }, { sessionMode: 'new', continueTask: 'original' },
    { sessionMode: 'continue', continueTask: 'foreign' }, { sessionMode: 'other' }])
    await assert.rejects(invoke(args), /工具参数/);
  assert.deepEqual(sent, []);
  await invoke({ sessionMode: 'continue', continueTask: 'original' });
  assert.deepEqual(sent, [{ id: 'next', sessionMode: 'continue', parent: 'original' }]);
});

test('explicit group recipients can continue their individual native windows', async () => {
  const tasks = new Map([['first', { title: '检查', finished: true }]]);
  const sent = [];
  const request = async () => ({ tool_calls: [call('select_session', { sessionMode: 'continue', continueTask: 'first' })] });
  await run('再查一次', request, { name: 'native', taskSessions: true, reply: async (_, files, meta) => {
    assert.equal(meta.delegatedBy, 'llm');
    sent.push(meta.task);
    return '完成';
  } }, { tasks, boundId: 'a', binding: { id: 'a', taskSessions: true }, taskId: 'next', broadcast: true, broadcastIntent:{target:'agent'} });
  assert.deepEqual(sent, [{ id: 'next', sessionMode: 'continue', parent: 'first' }]);
});

test('broadcast after restart offers only previous receipts of this member', async () => {
  const chatRecords = [
    { direction: 'in', agent: '@workgroup', id: 'root', seq: 1, text: '检查' },
    ...['a','b'].map((memberId, i) => ({
      direction: 'out', agent: '@workgroup', seq: 2 + i, text: '完成',
      source: { memberId, target: 'agent', taskId: 'root:' + memberId, taskStatus: 'completed' }
    }))
  ];
  const request = async (_, tools) => {
    assert.deepEqual(tools[0].function.parameters.properties.continueTask.enum, ['root:a']);
    return { tool_calls: [call('select_session', { sessionMode: 'continue', continueTask: 'root:a' })] };
  };
  const sent = [];
  await run('继续', request, { name: 'native', taskSessions: true, reply: async (_, files, meta) => {
    sent.push(meta.task);
    return '完成';
  } }, { chatRecords, origin: '@workgroup', boundId: 'a', binding: { id: 'a', taskSessions: true },
    taskId: 'next:a', broadcast: true, broadcastIntent:{target:'agent'} });
  assert.deepEqual(sent, [{ id: 'next:a', sessionMode: 'continue', parent: 'root:a' }]);
});

test('textual tool protocol is never executed or displayed and may be replanned once', async () => {
  const content = '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="call_agent">';
  let attempts = 0;
  const result = await run('运行检查', async rows => {
    assert.ok(!rows.some(row => row.role === 'assistant' && row.content === content));
    attempts++;
    return { content };
  }, { name:'native', reply:async()=>assert.fail('unexpected execution') },
  {history:[{role:'assistant',content}]});
  assert.equal(attempts, 2);
  assert.doesNotMatch(result.result.text, /DSML/);
  assert.equal(narrated(result.result.text).kind,'not_dispatched');
});

test('named member may reason without commands while an explicit tool ban still blocks dispatch', async () => {
  const options = { coordinator:true, directory:[{ id:'a',name:'Alpha',ready:true,execute:true }] };
  for (const [text, allowed] of [['让 Alpha 心算，不执行命令', true],
    ['让 Alpha 心算，不执行命令，也不调用工具', false], ['不要执行命令', false]]) {
    await run(text, modelFixture(async (rows, tools) => {
      assert.equal(Boolean(tools?.some(t => t.function.name === 'call_agent')), allowed);
      assert.equal(rows.at(-1).content, text);
      return reported('收到');
    }, {operation:allowed?'plan':'discussion'}), null, options);
  }
});

test('history excludes process messages from both planner context and source excerpts',async()=>{
  const history=['review','plan-outline','delegation','plan-step'].map(reason=>({role:'assistant',
    content:JSON.stringify({window:'a',sender:'a',reason,text:'OLD_PROCESS'})}));
  await run('你好',async rows=>{
    assert.doesNotMatch(JSON.stringify(rows),/OLD_PROCESS/);
    return {content:'你好'};
  },{}, {history});
});

test('assigned work follows up missing evidence in the same window and never repeats unknown work',async()=>{
  for (const decision of ['repair','hold']) {
    const sessions=[], traces=[];
    const out=await run('请交付文件',async(rows,tools)=>{
      if (rows[0].content === protocol.questionPrompt) return {content:'{"waiting":false}'};
      if(tools) return {tool_calls:[call('call_agent',{sessionMode:'new',title:'交付文件',criteria:'文件及验证'})]};
      if(rows.length===2) {
        const {result}=JSON.parse(rows[1].content);
        return {content:JSON.stringify({decision:result==='已交付并验证'?'pass':decision,evidence:'缺少验证',request:'补齐验证'})};
      }
      return {content:JSON.stringify({state:'reported',text:'交付并验证完成'})};
    },{name:'worker',taskSessions:true,reply:async(text,files,meta)=>{
      sessions.push(meta.task);
      return sessions.length===1?'只完成草稿':'已交付并验证';
    }},{taskId:'root',boundId:'a',binding:{id:'a',taskSessions:true},trace:async(...args)=>traces.push(args)});
    assert.equal(traces[0][4],'交付文件');
    if(decision==='repair'){
      assert.equal(sessions.length,2);
      assert.equal(sessions[1].parent,'root');
      assert.equal(traces[1][0],'follow-up');
      assert.equal(out.result.text,'交付并验证完成');
    } else {
      assert.equal(sessions.length,1);
      assert.equal(out.result.failed,true);
    }
  }
});

test('ordinary embedded question can be answered from same-window user facts only',async()=>{
  const sent=[];
  const history=['other','a'].map(window=>({role:'user',content:JSON.stringify({window,sender:'用户',text:window==='a'?'批量单位为箱':'另一事项'})}));
  const outcome=await run('按刚才口径统计',async(rows,tools)=>{
    if(tools) return {tool_calls:[call('call_agent',{sessionMode:'new',title:'统计',criteria:'数量与单位'})]};
    if(rows[0].content===protocol.questionPrompt) return {content:JSON.stringify({waiting:sent.length===1})};
    if(rows.length>2)return {content:'{"state":"reported","text":"三箱"}'};
    const data=JSON.parse(rows[1].content);
    if(data.question){
      assert.ok(data.facts.includes('批量单位为箱'));
      assert.ok(!data.facts.includes('另一事项'));
      return {content:JSON.stringify({kind:'fact',index:data.candidates.find(item=>item.text==='批量单位为箱').index})};
    }
    return {content:JSON.stringify({decision:data.result==='三箱'?'pass':'question',evidence:'核对单位'})};
  },{name:'worker',taskSessions:true,reply:async text=>{
    sent.push(text);
    return sent.length===1?'按什么单位？我等答复再算。':'三箱';
  }},{origin:'a',history,taskId:'root',boundId:'a',binding:{id:'a',taskSessions:true}});
  assert.equal(sent[1],'批量单位为箱');
  assert.equal(outcome.result.text,'三箱');
});

test('model billing failure does not blame local agents or dispatch',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response('private provider details',{status:402}));
  const model=new LlmClient({url:'http://localhost',apiKey:'test',model:'test'});
  const dialogue={name:'model',request:model.request.bind(model)};
  const messages=[];
  const chat=new ChatService(new AgentRegistry([{id:'one',name:'One',dialogue,
    agent:{name:'One',reply:async()=>assert.fail('no fallback')}}]));
  chat.attach({send:async text=>messages.push(text)});
  const failures=[]; chat.status.on('unavailable',event=>failures.push(event));
  await chat.handle({id:'billing',agent:'@coordinator',direction:'in',text:'检查当前状态'});
  assert.deepEqual(messages,[]);
  assert.deepEqual(failures,[{kind:'model_failed',origin:'@coordinator',status:402}]);
});

test('human assignments keep the final goal after a partial return and an ordinary question',async()=>{
  const calls=[],receipts=[];
  const steps=[
    {agentId:'a',sessionMode:'new',title:'导出',prompt:'先筛选',criteria:'交付文件'},
    {agentId:'b',sessionMode:'new',title:'核算',prompt:'核算总数',criteria:'交付总数'}
  ];
  const request=modelFixture(async(rows,tools)=>{
    if(tools) return {tool_calls:[call('plan_work',{steps})]};
    if(rows.length===2){
      const data=JSON.parse(rows[1].content);
      if(data.question) return {content:JSON.stringify({kind:'fact',index:data.candidates.find(row=>row.text==='计量单位为箱').index})};
      assert.match(data.assignment,/导出文件/);
      if(data.result==='筛选了三条')return {content:JSON.stringify({decision:'repair',request:'请补齐文件',evidence:'未交付'})};
      assert.ok(data.exchanges.length);
      return {content:JSON.stringify({decision:'pass',evidence:data.result})};
    }
    const result=JSON.parse(rows.at(-1).content);
    assert.match(rows[0].content,/交代成一个结果/);
    assert.doesNotMatch(rows[0].content,/必须逐行编号/);
    assert.doesNotMatch(rows.at(-2).tool_calls[0].function.arguments,/先筛选|criteria/);
    assert.deepEqual(result.map(row=>row.name),['Alpha','Beta']);
    assert.deepEqual(result.map(row=>row.text),['已导出并核验','共三箱']);
    return {content:'文件已核验，共三箱。'};
  }, {members:['a','b']}, [false,true,false,false]);
  const chat=new ChatService(new AgentRegistry(['a','b'].map((id,i)=>({
    id,name:i?'Beta':'Alpha',dialogue:{name:'model',request},
    agent:{name:id,taskSessions:true,reply:async(text,files,{task})=>{
      calls.push({id,text,task});
      if(!task.parent)return i?'计量单位是什么？':'筛选了三条';
      return i?'共三箱':'已导出并核验';
    }}
  }))));
  chat.attach({send:async(text,files,source)=>receipts.push({source,text})});
  await chat.handle({id:'root',agent:'@coordinator',direction:'in',text:'计量单位为箱，让 Alpha 导出文件，让 Beta 核算总数'});
  assert.deepEqual(calls.filter(row=>row.task.parent).map(row=>row.task.parent).sort(),['root:a','root:b']);
  assert.equal(receipts.filter(row=>row.source.reason==='follow-up').length,1);
  assert.equal(receipts.find(row=>row.source.reason==='coordinator-answer').text,'计量单位为箱');
  assert.equal(receipts.at(-1).source.taskStatus,'completed');
  assert.equal(receipts.at(-1).text,'文件已核验，共三箱。');
});

test('two ordinary questions wait independently and reverse answers resume their own native sessions',async()=>{
  const calls=[],prompts=[],receipts=[],confirmed=[];
  const steps=['a','b'].map(agentId=>({agentId,prompt:'检查'+agentId,sessionMode:'new',title:'任务'+agentId}));
  const request=modelFixture(async(rows,tools)=>{
    if(tools) return {tool_calls:[call('plan_work',{steps})]};
    if(rows.length===2) return {content:'{"kind":"human"}'};
    return {content:'已核对'};
  }, {}, [true,true,false]);
  const chat=new ChatService(new AgentRegistry(['a','b'].map(id=>({
    id,name:id,dialogue:{name:'model',request},
    agent:{name:id,taskSessions:true,reply:async(text,files,meta)=>{
      assert.equal(meta.delegatedBy,'llm');
      assert.equal(meta.fromVoice,false);
      calls.push({id,text,parent:meta.task.parent});
      if(!meta.task.parent)return id+' 采用哪个方案？';
      if(id==='a')throw Error('not delivered');
      await meta.onAccepted();
      return '已处理';
    }}
  }))));
  const open=Promise.withResolvers();
  chat.attach({send:async(text,files,source)=>receipts.push({text,source}),
    requestPrompt:async(origin,prompt)=>{
      const answer=Promise.withResolvers();
      prompts.push({origin,prompt,answer});
      if(prompts.length===2)open.resolve();
      return answer.promise;
    }});
  const done=chat.handle({id:'batch',agent:'@coordinator',direction:'in',text:'分头检查两个方案'});
  await open.promise;
  assert.equal(calls.length,2);
  assert.equal(new Set(prompts.map(p=>p.prompt.id)).size,2);
  for(const {origin,prompt,answer} of prompts.reverse()){
    assert.equal(origin,'@coordinator');
    const id=prompt.questions[0].question[0];
    assert.ok(prompt.title.includes('任务'+id));
    answer.resolve({answers:{[prompt.questions[0].id]:['选'+id]},confirm:async ok=>confirmed.push([id,ok])});
    await new Promise(resolve=>setImmediate(resolve));
  }
  await done;
  assert.deepEqual(confirmed.sort(),[['a',false],['b',true]]);
  assert.equal(calls.length,4);
  for(const {id,text,parent} of calls.slice(2)) {
    assert.equal(text,'选'+id);
    assert.equal(parent,'batch:'+id);
  }
  assert.equal(receipts.at(-1).source.taskStatus,'failed');
});

test('overlapping desktop requests keep only the newest instruction actionable',async()=>{
  const history=['写插画提示词','另开窗口写文案'].map(text=>({role:'user',content:JSON.stringify({window:'@coordinator',sender:'用户',text})}));
  await run('校对开业信息',async rows=>{
    assert.deepEqual(rows.filter(r=>r.role==='user').map(r=>r.content),['校对开业信息']);
    assert.ok(rows.some(r=>r.role==='assistant'&&r.content.includes('另开窗口写文案')));
    return reported('等你提供原稿');
  },{}, {history});
});

test('coordinator reports concurrent tasks from one member in one read', async () => {
  const directory = [{id:'a',name:'A',ready:true,execute:true,read:true}];
  const index = ['写文案','核对时间'].map((title,i) => ({
    id:String(i),agentId:'a',origin:'room',title,finished:false,status:'进行中'
  }));
  let reads = 0;
  await run('两项任务进度如何？',modelFixture(async (rows,tools) => {
    assert.equal(tools,undefined);
    reads++;
    assert.equal(JSON.parse(rows.at(-1).content).activeTasks,2);
    return {content:'文案和校对都在进行中。'};
  }, {operation:'status'}),null,{coordinator:true,origin:'room',directory,index});
  assert.equal(reads,1);
});

test('spoken assignments resolve configured aliases and subject verbs without losing the second member', async () => {
  const directory = ['dsh','artist','writer'].map(id=>({id,name:id,ready:true,execute:true,taskSessions:true}));
  const {plan} = await import('../../../plugins/conversation-router/flow.cjs');
  for (const [text,expected] of [['让 DS 写初稿，artist 检查后给我看',['dsh','artist']],['DS 负责构思，artist 来画图',['dsh','artist']],['让 writer 写，之后交给 artist 复核',['writer','artist']]]) {
    await plan({text,directory,coordinator:true,attachments:[],dispatchStep(){}},{request:modelFixture(async(_,tools)=>{
      const schema = tools.find(t=>t.function.name==='plan_work').function.parameters;
      assert.deepEqual(schema.properties.steps.items.properties.agentId.enum.sort(),expected.sort());
      assert.ok(!tools.some(t=>t.function.name==='call_agent'));
      return reported('尚未派发');
    }, {members:expected})},'auto');
  }
});

test('inspection refreshes after a concurrent dispatch while planning the query', async () => {
  const directory = [{id:'writer',name:'Writer',ready:true,execute:true}];
  const index = [{id:'first',agentId:'writer',finished:false}];
  let latest = index;
  await run('进度如何',modelFixture(async (rows,tools) => {
    if (tools) {
      latest = [{...index[0],finished:true},{id:'second',agentId:'writer',finished:false}];
      return {tool_calls:[call('inspect_work',{})]};
    }
    assert.deepEqual(JSON.parse(rows.at(-1).content).recent.map(row=>row.active),[false,true]);
    return {content:'后一项正在做。'};
  }, {operation:'status'}),null,{coordinator:true,directory,index,refreshIndex:()=>latest});
});

test('native answers become acceptance evidence only on confirmed delivery',async()=>{
  const {run:executeTurn}=await import('../../../plugins/conversation-router/flow.cjs');
  const confirmations=[];
  const result=await executeTurn({
    turn:{taskId:'one',text:'制作封面',attachments:[],tasks:new Map()},
    route:{target:'agent',reason:'fc-call',criteria:'按用户选项交付'},
    direct:{name:'model',request:async rows=>{
      if (rows[0].content === protocol.questionPrompt) return {content:'{"waiting":false}'};
      const data=JSON.parse(rows.at(-1).content);
      assert.deepEqual(data.exchanges,[{question:'色调？',answer:'暖色',fromUser:true}]);
      return {content:JSON.stringify({decision:'pass',evidence:'已按选择交付'})};
    }},
    onPrompt:async()=>({answers:{color:['暖色']},confirm:async ok=>confirmations.push(ok)}),
    agent:{name:'artist',taskSessions:true,reply:async(_,files,meta)=>{
      for(const ok of [false,true]){
        const response=await meta.onPrompt({kind:'question',questions:[{id:'color',question:'色调？'}]});
        await response.confirm(ok);
      }
      return '已交付暖色封面';
    }}
  });
  assert.deepEqual(confirmations,[false,true]);
  assert.deepEqual(result.userAnswers,[{question:'色调？',answer:'暖色'}]);
});

test('explicit summary without dispatch is read only even with members available',async()=>{
  const history=[{role:'assistant',content:'海报已完成'}];
  const directory=[{id:'a',name:'A',execute:true,ready:true}];
  const {result}=await run('把刚才的交付汇总一下，不要再派任务。',modelFixture(async(_,tools)=>{
    assert.equal(tools,undefined);
    return {content:'海报已完成'};
  }, {operation:'discussion'}),null,{history,directory,coordinator:true});
  assert.equal(result.text,'海报已完成');
});

test('short choice follows the question in this conversation, not task order',async()=>{
  const {plan}=await import('../../../plugins/conversation-router/flow.cjs');
  const origin='@coordinator';
  const directory=[{id:'writer',name:'作者',ready:true,execute:true,taskSessions:true}];
  const index=[{id:'draft:writer',agentId:'writer',origin,title:'拟稿',finished:true}];
  const history=['draft','other'].map(task=>({role:'assistant',content:JSON.stringify({
    window:origin,sender:'总控',reason:'fc-plan',task,text:task==='draft'?'请你选一版。':'海报已交付'
  })}));
  history.push(
    {role:'user',content:JSON.stringify({window:origin,sender:'用户',text:'进度如何了？'})},
    {role:'assistant',content:JSON.stringify({window:origin,sender:'总控',reason:'fc-inspect',text:'还在绘图。'})}
  );
  const chatRecords=[{id:'draft',agent:origin,direction:'in',text:'选好后排版'}];
  const result=await plan({origin,coordinator:true,directory,index,history,chatRecords,text:'要第一个。',attachments:[]},{
    request:modelFixture(async (rows,tools)=>{
      assert.deepEqual(tools.map(t=>t.function.name),['call_agent']);
      assert.ok(!Object.hasOwn(tools[0].function.parameters.properties,'message'));
      assert.match(rows.at(-2).content,/请你选一版/);
      return {tool_calls:[call('call_agent',{message:'',agentId:'writer',sessionMode:'continue',continueTask:'draft:writer',context:'private',prompt:'private'})]};
    }, {choiceTask:'draft'})
  },'auto');
  assert.match(result.delegation.prompt,/选好后排版/);
  assert.doesNotMatch(result.delegation.prompt,/private/);
});

test('producer acceptance identifies downstream reviewers and hands off long material intact', async()=>{
  const draft = '开头'+'正文'.repeat(1000)+'中间证据'+'正文'.repeat(600)+'结尾';
  const steps=[{agentId:'author',prompt:'拟稿',criteria:'稿件完整',sessionMode:'new'},
    {agentId:'editor',after:['author'],prompt:'审稿',sessionMode:'new'}];
  const checks=[],calls=[];
  const request=modelFixture(async(rows,tools)=>{
    if(tools) return {tool_calls:[call('plan_work',{steps})]};
    if(rows.length===2){
      const data=JSON.parse(rows.at(-1).content);
      if(data.nextStep)return {content:'{"accepted":true}'};
      checks.push(data.downstream);
      return {content:'{"decision":"pass","evidence":"已交稿"}'};
    }
    return {content:'已核对'};
  }, {members:steps.map(step=>step.agentId)});
  const chat=new ChatService(new AgentRegistry(steps.map(({agentId:id})=>({
    id,name:id,dialogue:{name:'llm',request},agent:{name:id,taskSessions:true,reply:async text=>{
      calls.push(text);
      return id==='author'?draft:'通过';
    }}
  }))));
  chat.attach({send:async()=>{}});
  await chat.handle({id:'staged',agent:'@coordinator',direction:'in',text:'author 负责写，editor 负责审核'});
  assert.deepEqual(checks,[['editor'],[]]);
  assert.equal(calls.length,2);
  assert.ok(calls[1].includes(draft));
});

test('a foreign continuation in a multi-member plan is corrected before any dispatch',async()=>{
  const {plan}=await import('../../../plugins/conversation-router/flow.cjs');
  const directory=['maker','reviewer'].map(id=>({id,name:id,ready:true,execute:true,taskSessions:true}));
  const index=[{id:'draft',agentId:'maker',origin:'room',title:'旧稿',finished:true}];
  let rounds=0;
  const result=await plan({directory,index,coordinator:true,origin:'room',attachments:[],text:'maker 负责写，reviewer 负责审核',dispatchStep(){assert.fail('premature dispatch')}},{
    request:modelFixture(async()=>({tool_calls:[call('plan_work',{steps:[
      {agentId:'maker',prompt:'写稿',sessionMode:'new'},
      {agentId:'reviewer',prompt:'检查',after:['maker'],...(++rounds===1?{sessionMode:'continue',continueTask:'draft'}:{sessionMode:'new'})}
    ]})]}), {members:['maker','reviewer']})
  },'auto');
  assert.equal(result.reason,'fc-plan');
  assert.equal(rounds,2);
});

test('parallel progress remains readable on model failures without leaking other windows',async()=>{
  const directory=[{id:'member',name:'Member',ready:true,execute:true}];
  const index=['绘图','校对','其他窗口'].map((title,i)=>({
    id:String(i),title,agentId:'member',origin:i===2?'other':'room',status:'已接手',finished:false
  }));
  for(const answer of [null,{content:''},{tool_calls:[execute]}]) {
    await assert.rejects(run('进度如何了？',modelFixture(async(rows,tools)=>{
      assert.equal(tools,undefined);
      assert.ok(!rows.at(-1).content.includes('其他窗口'));
      if (!answer) throw Error('network error');
      return answer;
    }, {operation:'status'}),null,{coordinator:true,origin:'room',directory,index}),error=>{
    assert.equal(error.message,'NO_PROGRESS_RESPONSE'); const facts=JSON.stringify(error.snapshot);
      for(const term of ['绘图','校对','已接手']) assert.ok(facts.includes(term));
      assert.doesNotMatch(facts,/其他窗口/); return true;
    });
  }
});

test('parallel progress respects cancellation instead of delivering stale progress',async()=>{
  const {plan}=await import('../../../plugins/conversation-router/flow.cjs');
  const cancel=new AbortController();
  const directory=[{id:'a',name:'A',ready:true,execute:true}];
  const index=['first','second'].map(id=>({id,agentId:'a',title:id,origin:'room',finished:false}));
  await assert.rejects(plan({text:'两项工作进度如何？',origin:'room',coordinator:true,directory,index,attachments:[]},{
    request:async()=>{cancel.abort();throw cancel.signal.reason;}
  },'auto',cancel.signal),{name:'AbortError'});
});

test('local status survives a single remaining task, completion races and a failed model',async()=>{
  const directory=[{id:'member',name:'Member',ready:true,execute:true}];
  const current={id:'1',title:'排版',agentId:'member',origin:'room',status:'等待人工确认',finished:false};
  const other={...current,id:'2',origin:'other',title:'私聊内容'};
  for (const finished of [false,true]) {
    const latest={...current,finished,status:finished?'已返回结果':'等待人工确认'};
    const requests=[];
    await assert.rejects(run('进度如何了？',modelFixture(async(rows,tools)=>{
      requests.push({tools,body:rows.at(-1).content});
      throw Error('network error');
    },{operation:'status'}),null,{coordinator:true,origin:'room',directory,index:[current,other],refreshIndex:()=>[latest,other]}),error=>{
    assert.equal(requests.length,1);
    assert.equal(requests[0].tools,undefined);
    assert.ok(!requests[0].body.includes(other.title));
    assert.equal(error.message,'NO_PROGRESS_RESPONSE'); const facts=JSON.stringify(error.snapshot); assert.match(facts,/排版/);
    assert.ok(facts.includes(latest.status));
    assert.doesNotMatch(facts,/私聊内容/); return true;
    });
  }
});

test('short audio and file captions reach the next window without re-sending attachments', async () => {
  const history = [];
  const records = [{id:'file',seq:1,at:Date.now(),direction:'in',agent:'b',type:'file',text:'合同',media:[{name:'doc.pdf'}]},
    {id:'audio',seq:2,at:Date.now(),direction:'in',agent:'a',type:'audio',text:'',attachments:[{id:'one'}]}];
  const direct = { name:'llm',request:async rows=>{history.push(rows);return reported('知道了');} };
  const chat = new ChatService(new AgentRegistry(['a','b'].map(id=>({id,dialogue:direct}))),
    {transcribe:async()=> '代号小鹿'});
  chat.attach({chatRecords: async()=>records, download:async()=>({buffer:Buffer.alloc(1)}),
    recordSpeech:async(id,agent,text)=>{assert.equal(id,'audio');assert.equal(agent,'a');records[1].text=text;},
    markRead:async()=>{},send:async()=>{}});
  await chat.handle(records[1]);
  await chat.handle({id:'next',seq:3,at:Date.now(),direction:'in',agent:'b',text:'代号是什么'});
  assert.equal(history.length,2);
  const context=JSON.parse(history[1].at(-2).content.split('\n').at(-1));
  assert.deepEqual(context.map(row=>row.text),['合同','代号小鹿']);
  assert.equal(context[0].media[0].name,'doc.pdf');
});

test('only structured incompatibility errors suggest changing mode; never dispatch on HTTP errors', async t => {
  const client = new LlmClient({url:'https://example.org',apiKey:'test',model:'test'});
  let status=400, error={code:'unsupported_parameter',param:'tools',message:'sensitive'};
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({error},{status});});
  for (const op of [()=>client.request([], [{}]),()=>client.streamRequest([],[{}],assert.fail)]) {
    status=400; error.param='tools';
    await assert.rejects(op(),/不支持工具调用/);
    error.param='other';
    await assert.rejects(op(),e=>e.message.includes('400') && !e.message.includes('sensitive'));
    status=401;
    await assert.rejects(op(),/鉴权失败/);
  }
  assert.equal(calls,6);
});

test('an already idle new child cannot turn its parent receipt into a completed result', async () => {
  const {waitForReply} = await import('../dist/agent-control.js');
  const view = {tasks:[{id:'child:fast',status:'idle'}], messages:[],
    answer:{complete:true,fingerprint:'parent',text:'已委派'}};
  await assert.rejects(waitForReply({readSession:async()=>view},'session','before'),{code:'OUTCOME_UNKNOWN'});
});

test('acceptance unlocks planning and a group stop remains bound to the original execution', async () => {
  const ack = Promise.withResolvers(), done = Promise.withResolvers(), releases = [], messages = [];
  let active, stops=0;
  const chat = new ChatService(new AgentRegistry([{id:'a',name:'A',dialogue:{name:'llm',request:async (rows,tools)=>
    rows[0].content === protocol.questionPrompt ? {content:'{"waiting":false}'} :
    tools ? {tool_calls:[execute]} : {content:'done'}},agent:{name:'a',
    reply:async (_,files,meta)=>{active=meta.signal;await meta.onAccepted();await meta.onAccepted();ack.resolve();return done.promise;},
    stopTurn:async signal=>{stops++;return signal===active;}
  }}]));
  chat.attach({releaseSlot:id=>releases.push(id),send:async(text,_,source)=>messages.push(source)});
  const work = chat.handle({direction:'in',id:'one',agent:'@workgroup',mentions:['a'],text:'运行检查'});
  await ack.promise;
  assert.deepEqual(releases,['one']);
  assert.deepEqual(messages.map(source=>source.taskStatus),['processing']);
  assert.equal(await chat.stopTurn('a','one'),false);
  assert.equal(await chat.stopTurn('@workgroup','one'),false);
  assert.equal(await chat.stopTurn('@workgroup','one','other'),false);
  assert.equal(stops,0);
  assert.deepEqual(await Promise.all([chat.stopTurn('@workgroup','one','a'),chat.stopTurn('@workgroup','one','a')]),[true,true]);
  assert.equal(stops,1);
  done.resolve('ok');
  await work;
  assert.equal(await chat.stopTurn('@workgroup','one','a'),false);
  assert.deepEqual(messages.map(source=>source.taskStatus),['processing','completed']);
});

test('explicit status across private, single member and broadcast is read-only without tools or a model', async () => {
  for(const mode of ['auto','agent']) {
    const output=[], reads=[];
    const chat = new ChatService(new AgentRegistry(['a','b'].map(id=>({id,name:id,
      dialogue:{name:mode==='agent'?'unconfigured':'llm',request:assert.fail},
      agent:{name:id,reply:assert.fail,read:async key=>{reads.push([id,key]);return 'ok';}}
    }))), null,null,mode);
    chat.attach({send:async(text,_,source)=>output.push({text,source})});
    for(const destination of [{agent:'a'},{agent:'@workgroup',mentions:['b']},
      {agent:'@workgroup',mentions:['@all'],recipients:['a','b']}]) {
      await chat.handle({...destination,id:String(output.length),direction:'in',query:'status',text:'任意正文'});
    }
    assert.deepEqual(reads,[['a','status'],['b','status'],['a','status'],['b','status']]);
    assert.equal(output.length,4);
    for(const {text,source} of output) {
      assert.equal(text,'ok');assert.equal(source.reason,'explicit-query');
      assert.equal(source.taskId,undefined);assert.equal(source.taskStatus,undefined);
    }
  }
});

test('a mixed group uses one configured planner regardless of recipient order and reads even on model-less members', async () => {
  let plans=0, writes=0;
  const reads=[];
  const chat=new ChatService(new AgentRegistry(['a','b'].map(id=>({
    id,name:id,state:'ready',
    dialogue:id==='a'?{name:'unconfigured'}:{name:'llm',request:async()=>{
      plans++;
      return {tool_calls:[call('query_agent',{query:'status'})]};
    }},
    agent:{name:id,reply:async()=>{writes++;return 'wrong';},read:async()=>{reads.push(id);return 'ok';}}
  }))));
  const sent=[];
  chat.attach({send:async(text,files,source)=>sent.push(source)});
  await chat.handle({id:'read',agent:'@workgroup',mentions:['@all'],recipients:['a','b'],direction:'in',text:'两边到哪一步了？'});
  assert.deepEqual(reads.sort(),['a','b']);
  assert.equal(plans,1);
  assert.equal(writes,0);
  assert.ok(sent.every(row=>!row.taskId));
});

test('failed explicit query never falls back to a write or model request',async()=>{
  let writes=0;
  await assert.rejects(run('现在请执行',async()=>assert.fail('no model'),{
    read:async()=>{throw new Error('offline');},reply:async()=>{writes++;}
  },{query:'status'}),/offline/);
  assert.equal(writes,0);
});

test('voice never forwards provisional output when tools are available',async()=>{
  const {loadConversationPlugin}=await import('../dist/conversation-plugin.js');
  const spoken=[];
  const route=await loadConversationPlugin().plan({text:'进度如何',fromVoice:true,attachments:[],binding:{execute:true,read:true}},{
    name:'llm',request:async()=>assert.fail(),streamRequest:async(_,tools,emit)=>{
      await emit('已经发出了。');
      return {tool_calls:[call('query_agent',{query:'status'})]};
    }
  },'auto',undefined,text=>spoken.push(text));
  assert.equal(route.target,'read');
  assert.deepEqual(spoken,[]);
});

test('receipt lookup stays scoped in Agent-only mode and cannot read an unrelated native turn',async()=>{
  const tasks=new Map([
    ['first',{title:'整理目录',status:'等待确认'}],
    ['second',{title:'编写报告',status:'等待结果'}]
  ]);
  const calls=[];
  const ask=async queryTask=> (await runMessage(null,{mode:'agent',
    turn:{text:'查询进度',attachments:[],query:'status',queryTask,tasks},
    direct:{name:'unconfigured'},
    agent:{name:'dev',reply:async()=>calls.push('write'),read:async()=>calls.push('read')}
  })).result.text;
  const check=(query, snapshot)=>assert.rejects(ask(query),{message:'NO_EVENT_MODEL',snapshot});
  await check({id:'second',status:'processing'},{status:'等待结果'});
  await check({id:'first',status:'processing'},{status:'等待确认'});
  await check(undefined,{tasks:[...tasks.values()]});
  tasks.get('first').result='目录已整理'; assert.equal(await ask({id:'first'}),'目录已整理');
  tasks.clear();
  await check({id:'first',status:'processing'},{archived:true,status:'processing'});
  await check({id:'first',status:'completed'},{archived:true,status:'completed'});
  assert.deepEqual(calls,[]);
});

test('history retrieval passes time, scope and result limits without asking for an unbounded archive',async()=>{
  const chat=new ChatService(new AgentRegistry([]));
  const calls=[];
  chat.attach({chatRecords:async(since,query)=>{calls.push({since,query});return [];}});
  const {searchChat}=await chat.transcript({id:'current',seq:52});
  await searchChat('先前的代号','alpha');
  assert.ok(calls[0].since>0);
  assert.deepEqual(calls[1],{since:0,query:{hits:10,following:4,spanMs:900000,
    keyword:'先前的代号',window:'alpha',before:52,excludeCall:undefined}});
});

test('scope protocol rejects malformed, unknown and duplicate recipients before planning', async () => {
  const directory = [{id:'worker',ready:true,execute:true}];
  for (const content of ['{}','not JSON', '{"operation":"plan","members":["foreign"]}',
    '{"operation":"plan","members":["worker","worker"]}']) {
    let requests = 0;
    await assert.rejects(run('请把材料交给合适的人', async (rows, tools) => {
      assert.equal(rows[0].content, protocol.prompt);
      assert.equal(tools,undefined);
      requests++;
      return {content};
    }, undefined, {coordinator:true,directory}), {code:'INVALID_TOOL_ARGUMENTS'});
    assert.equal(requests,1);
  }
});

test('read scope rejects an execution tool even when the model supplies the exact message',async()=>{
  for (const text of ['这份草案走到哪一步了','我只想了解上次的情况']) {
    const directory=[{id:'worker',ready:true,execute:true,read:true}];
    await assert.rejects(run(text,modelFixture(async (_,tools)=>{
      assert.ok(!tools.some(tool=>['call_agent','stop_task','plan_work'].includes(tool.function.name)));
      return {tool_calls:[call('call_agent',{agentId:'worker',message:text})]};
    },{operation:'history'}),undefined,{coordinator:true,directory}),/不允许/);
  }
});

test('unavailable or malformed clarification verdict keeps the original evidence and blocks follow-up',async()=>{
  for (const content of [null, 'invalid', '{}', '{"waiting":"false"}']) {
    let writes=0;
    const {result}=await run('核对交付物',async(rows,tools)=>{
      if (tools) return {tool_calls:[call('call_agent',{criteria:'验证产物',sessionMode:'new'})]};
      assert.equal(rows[0].content,protocol.questionPrompt);
      if (content===null) throw Error('offline');
      return {content};
    },{name:'worker',taskSessions:true,reply:async()=>{writes++;return '请提供目标目录。';}},
    {taskId:'root',boundId:'a',binding:{id:'a',taskSessions:true}});
    assert.equal(result.uncertain,true);
    assert.equal(result.text,'请提供目标目录。');
    assert.equal(writes,1);
  }
});

test('a named assignment cannot be replaced by a direct result or dispatched twice', async () => {
  const router = await import('../../../plugins/conversation-router/flow.cjs');
  const turn = { coordinator:true, text:'请 Alpha 另开窗口核对', attachments:[],
    directory:[{id:'a',name:'Alpha',ready:true,execute:true,taskSessions:true,read:true}] };
  for (const retry of ['call','direct','clarify']) {
    let attempts = 0;
    const request = modelFixture(async (_, tools) => {
      assert.deepEqual(tools.map(t => t.function.name), ['call_agent']);
      assert.ok(tools[0].function.parameters.required.includes('prompt'));
      assert.equal(tools[0].function.parameters.properties.message, undefined);
      if (++attempts === 2) {
        if (retry === 'call') return {tool_calls:[call('call_agent',{agentId:'a',sessionMode:'new',prompt:'核对总数'})]};
        if (retry === 'clarify') return {content:'{"state":"needs_input","text":"要核对哪一份？"}'};
      }
      return {content:'{"state":"reported","text":"已经完成"}'};
    }, {members:['a']});
    const result = await router.plan(turn,{request},'auto');
    assert.equal(attempts,2);
    assert.equal(result.reason,retry === 'call' ? 'fc-call' : 'fc-clarify');
    if (retry === 'direct') assert.equal(narrated(result.answer).kind,'not_dispatched');
    if (retry === 'clarify') assert.equal(result.answer,'要核对哪一份？');
  }
});

test('clarification states distinguish reported work, questions and invalid output', async () => {
  for (const [content,expected] of [['{"state":"reported"}',false],['{"state":"needs_input"}',true],
      ['{"waiting":#####}',undefined]]) {
    let requests = 0;
    const check = protocol.questionCheck({ request:async () => { requests++; return {content}; } });
    assert.equal(await check('成员原文'), expected);
    assert.equal(await check('成员原文'), expected);
    assert.equal(requests,1);
  }
});

test('queued work rejected before acceptance never becomes an accepted or uncertain dispatch',async()=>{
  const sent=[],dispatches=[],reads=[];
  let runs=0;
  const chat=new ChatService(new AgentRegistry([{id:'a',name:'A',
    dialogue:{name:'llm',request:withEvents(async()=>({tool_calls:[execute]}))},
    agent:{name:'cmb',reply:async(_,files,meta)=>{
      runs++;
      meta.onQueued();
      await new Promise(resolve=>setImmediate(resolve));
      throw Error('private');
    }}}]));
  chat.attach({
    send:async(text,files,source)=>sent.push({event:narrated(text),source}),
    recordDispatch:id=>dispatches.push(id),markRead:async ids=>reads.push(ids)
  });
  await chat.handle({direction:'in',agent:'a',id:'queued',text:'运行检查'});
  assert.equal(runs,1);
  assert.deepEqual(sent.map(row=>row.event.kind),['queued','not_dispatched']);
  assert.equal(sent[1].event.accepted,false);
  assert.equal(sent[1].source.taskStatus,'failed');
  assert.doesNotMatch(JSON.stringify(sent),/private/);
  assert.deepEqual(dispatches,[]);
  assert.deepEqual(reads,[]);
});
