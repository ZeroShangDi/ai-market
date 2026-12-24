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
