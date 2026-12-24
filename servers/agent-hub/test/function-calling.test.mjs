import test from 'node:test';
import assert from 'node:assert/strict';
import { runMessage } from '../dist/routing/index.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';
import { LlmClient } from '../dist/llm.js';

const call = (name, args) => ({ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } });
const execute = call('call_agent', { message: '运行检查' });
function run(text, request, agent, extras = {}) {
  const turn = { text, fromVoice: false, attachments: [], kind: 'text', ...extras };
  return runMessage({ route: () => assert.fail('unexpected classifier') }, { turn, agent, direct: { name: 'llm', request } });
}

test('ordinary messages and discussion take one completion', async () => {
  for (const text of ['你好', '只讨论，先别执行']) {
    let requests = 0;
    const { result } = await run(text, async (_, tools) => {
      requests++;
      assert.equal(tools?.length, text === '你好' ? 2 : undefined);
      return { content: '好' };
    });
    assert.equal(result.text, '好');
    assert.equal(requests, 1);
  }
});

test('exact message, separate attachments and voice metadata, correlated report without tools', async () => {
  const attachments = [{ name: 'x', buffer: Buffer.from('private') }];
  let sent = 0;
  const { result } = await run('运行检查', async (rows, tools) => {
    if (tools) {
      assert.deepEqual(tools[0].function.parameters.properties.message.enum, ['运行检查']);
      assert.deepEqual(Object.keys(tools[0].function.parameters.properties), ['message', 'prompt', 'context']);
      return { tool_calls: [execute] };
    }
    assert.equal(rows.at(-2).tool_calls[0].id, 'c1');
    assert.deepEqual(rows.at(-1), { role: 'tool', tool_call_id: 'c1', content: '原结果' });
    return { content: '汇报' };
  }, { name: 'cmb', reply: async (text, files, meta) => {
    sent++;
    assert.equal(text, '运行检查');
    assert.equal(files, attachments);
    assert.equal(meta.fromVoice, true);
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
    assert.match((await run('查询进度', request, agent)).result.text, /还没有绑定/);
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
    await assert.rejects(run(text, async () => ({ tool_calls: [call('call_agent', { message: text })] }), agent), /不允许/);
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
  const registry = new AgentRegistry([{ id: 'a', agent, dialogue: { name: 'llm', request: async () => {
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
      if (id === 'a') return { content: '需要检查工作目录吗' };
      assert.match(rows[0].content, /tmp\/b/);
      assert.match(rows.at(-2).content, /工作目录/);
      return { tool_calls: [call('call_agent', { message: '看下', prompt: '检查目录', context: '执行方自身环境' })] };
    } },
    agent: { name: 'cmb', reply: async text => { sent.push([id, JSON.parse(text.split('\n')[1])]); return '目录为空'; } }
  }))));
  chat.attach({ send: async () => {} });
  await chat.handle({ id:'1', direction:'in', text:'你的工作环境', agent:'a' });
  await chat.handle({ id:'2', direction:'in', text:'看下', agent:'b' });
  assert.deepEqual(sent, [['b', { message:'看下', prompt:'检查目录', context:'执行方自身环境' }]]);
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
  assert.match((await ask({taskId:'天气'})).result.text, /天气结果/);
  assert.match((await ask({})).result.text, /多个任务/);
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
    id, name:'同名', dialogue: { name:'llm', request: async (rows, tools) => tools && !tools[0].function.parameters.properties.agentId ? { tool_calls:[execute] } : { content:'总控答复' } },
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

test('short confirmation uses original text with concrete delegation and passes clarification through', async () => {
  let sends = 0;
  const { result } = await run('需要。', async (_, tools) => {
    assert.ok(tools);
    return { tool_calls:[call('call_agent',{prompt:'查找项目的最新会话',context:'项目名已给出'})] };
  }, { name:'cmb', reply:async text => {
    sends++;
    assert.equal(JSON.parse(text.split('\n')[1]).message,'需要。');
    assert.match(text,/无需重复询问/);
    return '请提供项目名？';
  }});
  assert.equal(sends,1);
  assert.equal(result.waiting,true);
  assert.equal(result.text,'请提供项目名？');
});

test('direct response and summary cannot promise an unsent follow-up', async () => {
  const direct = await run('你催了吗',async()=>({content:'[总控] [总控] 我现在就让执行方去查。'}));
  assert.match(direct.result.text,/没有调用委派工具/);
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
  const chat = new ChatService(registry);
  chat.attach({send:async (text,files,source,agent)=>sent.push({text,source,agent})});
  await chat.handle({agent:'@workgroup',id:'group',direction:'in',mentions:['@all'],recipients:['a','a','b','old'],text:'各自检查'});
  assert.deepEqual(calls.sort(),['a','b']);
  assert.ok(sent.every(row=>row.agent==='@workgroup'));
  assert.deepEqual(sent.map(row=>[row.source.memberId,row.source.taskStatus]).sort(),
    [['a','completed'],['b','failed'],['old','failed']]);
});

test('coordinator selects a live target, queries it and cannot borrow a private binding', async () => {
  const sent = [], calls = [];
  let args = {agentId:'dsh'}, tool = 'call_agent';
  const entries = ['codex','dsh','offline'].map(id => ({
    id, name:id, state:id === 'offline' ? 'stopped' : 'ready',
    dialogue:{name:'llm',request:async (rows,tools) => {
      if (!tools) return {content:'已汇报'};
      return {tool_calls:[call(tool,args)]};
    }},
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
  assert.match(sent.at(-1).text,/测试结果/);
  tool='call_agent';args={agentId:'offline'};
  await send('three','让离线成员执行');
  assert.match(sent.at(-1).text,/离线/);
  args={agentId:'dsh'};
  await send('four','检查目录','codex');
  assert.deepEqual(calls,[['dsh','让 DSH 检查目录']]);
});

test('read_chat retrieves stored text without dispatching an agent', async () => {
  const { result } = await run('找聊天记录里的编号', async rows => {
    if (rows.at(-1).role === 'tool') return { content: rows.at(-1).content };
    return { tool_calls: [call('read_chat', { keyword: '编号', window: '@workgroup' })] };
  }, undefined, { searchChat: (key, window) => key + window + '9527' });
  assert.equal(result.text, '编号@workgroup9527');
});

test('chat lookup returns the matching passage, without metadata or other windows creating hits', async () => {
  const chat = new ChatService(new AgentRegistry([]));
  const row = { at: Date.now(), direction: 'in', agent: 'alpha', text: '前'.repeat(3500) + '编号9527' };
  chat.attach({ chatRecords: async () => [row, { ...row, agent: 'beta', text: '编号1234' }] });
  const { searchChat } = await chat.transcript();
  assert.match(searchChat('编号', 'alpha'), /编号9527/);
  assert.doesNotMatch(searchChat('编号', 'alpha'), /1234/);
  assert.match(searchChat('sender'), /未找到/);
});

test('coordinator resolves one private task and disambiguates across windows before reading', async () => {
  const sent = [], calls = [];
  let query = false;
  const chat = new ChatService(new AgentRegistry([{ id:'dev', name:'dev', state:'ready',
    dialogue:{ name:'llm', request:async (_, tools) => !tools ? {content:'收到'} : {
      tool_calls:[query ? call('query_agent',{agentId:'dev',query:'status'}) :
        call('call_agent',calls.length ? {agentId:'dev'} : {})]
    }},
    agent:{name:'dev', reply:async text => {calls.push(text);return '结果-' + calls.length;},
      read:async()=>{throw Error('unexpected native read');}}
  }]));
  chat.attach({send:async text=>sent.push(text)});
  const send = (id,text,agent='@workgroup')=>chat.handle({id,text,agent,direction:'in',
    mentions:agent==='@workgroup'?['@coordinator']:undefined});
  await send('a','检查目录','dev');
  query = true;
  await send('b','任务进度');
  assert.match(sent.at(-1),/结果-1/);
  query = false;
  await send('c','检查版本');
  query = true;
  await send('d','任务进度');
  assert.match(sent.at(-1),/检查目录/);
  assert.match(sent.at(-1),/检查版本/);
  assert.doesNotMatch(sent.at(-1),/结果-/);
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
      ? { tool_calls:[execute] } : { content:'已汇报' },
    {name:'dev',reply:async()=>raw}, { tasks, taskId:'check' });
    assert.equal(!!result.waiting, waiting, raw.slice(-30));
    assert.equal(tasks.get('check').status, waiting ? '等待用户补充' : '已返回结果');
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
  const ask = (extras={}) => run('进度如何',async () => ({
    tool_calls:[call('query_agent', {query:'status',taskId:'old',agentId:'dev'})]
  }),undefined,{coordinator:true,directory:[{id:'dev',ready:false}],chatRecords,...extras});
  assert.match((await ask()).result.text,/当前进度未知/);
  assert.doesNotMatch((await ask()).result.text,/正在检查/);
  chatRecords.push(receipt(3,'completed','测试通过'),receipt(4,'processing','延迟受理'));
  assert.match((await ask()).result.text,/测试通过/);
  await assert.rejects(ask({directory:[{id:'other',ready:true,read:true}]}));
  await assert.rejects(ask({chatRecords:[input,{...chatRecords[2],agent:'other'}]}));
});

test('named coordinator delegation cannot silently substitute an online member', async () => {
  const directory = [{id:'codex',name:'Codex',ready:true,execute:true},
    {id:'dsh',name:'DeepSeek Harness',ready:false,execute:true}];
  const ask = text => run(text, async () => ({
    tool_calls:[call('call_agent',{agentId:'codex',prompt:'转交给 DSH'})]
  }),undefined,{coordinator:true,directory});
  assert.match((await ask('请让 DSH 只读清点用例')).result.text,/离线/);
  directory[1].ready = true;
  assert.match((await ask('安排 DeepSeek Harness 检查 Codex 的输出')).result.text,/未派发/);
  assert.match((await ask('不要让 Codex 执行')).result.text,/未派发/);
});

test('coordinator respects negation, distinct CLI names and the object of a review', async () => {
  const directory = [['codex','Codex'],['codex-cli','Codex CLI'],['dsh','DeepSeek Harness']]
    .map(([id,name]) => ({ id,name,ready:true,execute:true,read:true }));
  const check = async (text, expected) => {
    let ids;
    await run(text, async (_, tools) => {
      ids = tools?.find(tool => tool.function.name === 'call_agent')?.function.parameters.properties.agentId.enum || [];
      return {content:'收到'};
    },undefined,{coordinator:true,directory});
    assert.deepEqual(ids,expected,text);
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
  const multi = await run('请让 Codex 和 DSH 一起清点用例。', async () => assert.fail('should explain the dispatch limit locally'),
    undefined,{coordinator:true,directory});
  assert.match(multi.result.text,/一次只能委派一位/);
  await check('让 Codex 和 DSH 一起执行可以吗？',[]);
});

test('long tool results keep the final conclusion for both reporting and task lookup', async () => {
  const tasks = new Map();
  const raw = '开始核对。' + '📁'.repeat(10000) + '最终失败，缺少配置。';
  let reported;
  const { result } = await run('运行检查', async (rows, tools) => {
    if (tools) return { tool_calls:[execute] };
    reported = rows.at(-1).content;
    return {content:'缺少配置，检查失败。'};
  }, { name:'dev',reply:async()=>raw }, { tasks,taskId:'long' });
  assert.match(result.text,/失败/);
  for (const [value,limit] of [[reported,16000],[tasks.get('long').result,3200]]) {
    assert.ok(value.length <= limit && value.isWellFormed());
    assert.ok(value.startsWith('开始核对。') && value.endsWith('最终失败，缺少配置。'));
    assert.match(value,/中间内容已省略/);
  }
});

test('history search includes nearby corrections in order without crossing windows or later topics', async () => {
  const chat = new ChatService(new AgentRegistry([]));
  const at = Date.now() - 3600000;
  const records = ['晨会编号原值','收到','其他窗口的编号','更正，以新值为准','后续无关话题'].map((text,i) =>
    ({ text, at:at+(i===4?3500000:i*1000), seq:i+1, id:String(i), direction:i===1?'out':'in',agent:i===2?'beta':'alpha' }));
  chat.attach({chatRecords:async()=>records});
  const {searchChat} = await chat.transcript();
  const result = searchChat('晨会编号','alpha');
  assert.match(result,/晨会编号原值[\s\S]*以新值为准/);
  assert.doesNotMatch(result,/其他窗口|无关话题/);
  assert.match(searchChat('晨会编号','beta'),/未找到/);
});

test('failed history summarization never posts raw neighboring records to the chat', async () => {
  const { result } = await run('回查编号', async (_,tools) => {
    if (tools) return {tool_calls:[call('read_chat',{keyword:'编号'})]};
    throw Error('offline');
  }, undefined, {searchChat:()=> '编号1234，邻近话题不应回传'});
  assert.match(result.text,/未能整理/);
  assert.doesNotMatch(result.text,/1234|邻近/);
});

test('planner uses shared context but a single execution report cannot borrow unrelated results', async () => {
  const history = [{role:'assistant',content:'上次清点共17份，文件未修改'}];
  let report;
  const {result} = await run('运行检查',async (rows,tools) => {
    if (tools) {
      assert.ok(rows.some(row=>row.content===history[0].content));
      return {tool_calls:[call('call_agent',{prompt:'按此前清点17份的背景运行检查',context:history[0].content})]};
    }
    report = rows;
    return {content:'缺少配置，检查未运行。'};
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
    assert.equal(tools,undefined);
    assert.deepEqual(rows.slice(1,-1),history);
    return {content:'清点已完成，回归未执行。'};
  },undefined,{history});
  assert.equal(result.target,'direct');
});

test('group status remains available during broadcast without echoing prompts or dispatching again', {timeout:5000}, async () => {
  const sent = [], calls = [], release = Promise.withResolvers(), accepted = Promise.withResolvers();
  const chat = new ChatService(new AgentRegistry(['fast','slow'].map(id => ({
    id, name:id, state:'ready',
    dialogue:{name:'llm',request:async rows=>({tool_calls:[call('query_agent',{
      agentId:rows.at(-1).content,query:'status',taskId:'batch:'+rows.at(-1).content
    })]})},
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
    assert.equal(sent.at(-1).text,'已受理，等待结果');
    assert.equal(sent.at(-1).source.memberId,'slow');
    await query('fast');
    assert.equal(sent.at(-1).text,'fast 已核对');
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
  assert.match(searchChat('清点'),/fc-query/);
  assert.match(searchChat('fc-query'),/未找到/);
});

test('brief replies during a native group prompt never dispatch or substitute for its bound decision', async () => {
  for (const kind of ['approval','question']) {
    const open = Promise.withResolvers(), decision = Promise.withResolvers();
    const sent = [], calls = [], answers = [];
    const chat = new ChatService(new AgentRegistry([{id:'dev', name:'Dev', state:'ready',
      dialogue:{name:'llm',request:async (_,tools)=>tools
        ? {tool_calls:[call('call_agent',{agentId:'dev',prompt:'继续上一项检查'})]} : {content:'检查结束'}},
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
        assert.match(sent.at(-1).text,/待办/);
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
  const chat = new ChatService(new AgentRegistry(['codex','codex-cli'].map(id=>({
    id, name:id==='codex'?'Codex':'Codex CLI', state:'ready',
    dialogue:{name:'llm',request:async (rows,tools)=>{
      if (!tools) return {content:'检查结束'};
      const text = rows.at(-1).content;
      const agentId = text.includes('CLI')?'codex-cli':'codex';
      return {tool_calls:[text.includes('进度')?call('query_agent',{query:'status',agentId}):
        call('call_agent',{agentId,prompt:'按已明确的要求检查'})]};
    }},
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
    assert.match(sent.at(-1).text,/等待人工确认/);
    await ask('让 Codex CLI 继续');
    assert.deepEqual(calls,['codex','codex-cli']);
    for (const text of ['让 Codex 继续','请让 Codex 继续执行。','Codex，继续吧','同意 Codex 继续']) {
      await ask(text);
      assert.deepEqual(calls,['codex','codex-cli']);
      assert.match(sent.at(-1).text,/待办/);
    }
  } finally {
    answer.resolve({decision:'decline'});
    await work;
    chat.stop();
  }
});
