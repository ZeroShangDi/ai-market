import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmClient } from '../dist/llm.js';
import { LlmDialogue } from '../dist/dialogue.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';
import { createRouter } from '../dist/routing/index.js';

const options = { url: 'https://api.deepseek.com/v1', apiKey: 'test', model: 'deepseek-chat' };
test('stream reaches speech before model completion, decodes split UTF-8 and does not duplicate final answer', async () => {
  const original = globalThis.fetch;
  let finish, first;
  const gate = new Promise(resolve => { finish = resolve; });
  const heard = new Promise(resolve => { first = resolve; });
  const requests = [];
  globalThis.fetch = async (_, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(new ReadableStream({ async start(controller) {
      const data = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"你好。"}}]}\n\n');
      const index = data.indexOf(0xe4);
      controller.enqueue(data.slice(0, index + 1)); controller.enqueue(data.slice(index + 1));
      await gate;
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"再见。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      controller.close();
    } }));
  };
  try {
    const backend = new LlmDialogue(new LlmClient(options));
    const chat = new ChatService(new AgentRegistry([{ id: 'test', name: 'test', icon: '', dialogue: backend, agent: null }]), null, createRouter());
    const chunks = [];
    const result = chat.voiceTurn('你好', 'test', async text => { chunks.push(text); first(); });
    await heard;
    assert.deepEqual(chunks, ['你好。']);
    finish();
    assert.equal(await result, '你好。再见。');
    assert.deepEqual(chunks, ['你好。', '再见。']);
    assert.equal(requests[0].stream, true);
    assert.deepEqual(requests[0].thinking, { type: 'disabled' });
  } finally { finish(); globalThis.fetch = original; }
});

test('both complete and stream disable DeepSeek thinking; other hosts receive no provider option', async () => {
  const original = globalThis.fetch, requests = [];
  globalThis.fetch = async (_, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: '好' } }] });
  };
  try {
    await new LlmClient(options).complete([]);
    await new LlmClient({ ...options, url: 'https://example.com/v1' }).complete([]);
    assert.deepEqual(requests[0].thinking, { type: 'disabled' });
    assert.equal(requests[1].thinking, undefined);
    assert.equal(requests[0].stream, false);
  } finally { globalThis.fetch = original; }
});

test('truncated model stream fails without retry or repeating spoken text', async () => {
  const original = globalThis.fetch;
  let count = 0;
  globalThis.fetch = async () => { count++; return new Response('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'); };
  try {
    const chunks = [];
    await assert.rejects(new LlmClient(options).stream([], async text => { chunks.push(text); }), /incomplete/);
    assert.deepEqual(chunks, ['半句']); assert.equal(count, 1);
  } finally { globalThis.fetch = original; }
});

test('voice cleanup keeps quantities and removes decorative markup', async () => {
  const { cleanForSpeech } = await import('../dist/skills.js');
  assert.equal(cleanForSpeech('  • 【**结果**】✅ 3.5%→4%'), '结果 3.5%到4%');
});

test('automatic calls classify meaning before task keywords and never dispatch unbound controls', async () => {
  let output;
  const router = createRouter({complete:async rows=>{
    assert.equal(JSON.parse(rows.at(-1).content).history.length,1);
    return output;
  }});
  const turn = {kind:'voice',fromVoice:true,attachments:[],history:[{role:'assistant',content:'上轮'}]};
  for (const [text, decision, expected] of [
    ['聊聊为什么要部署项目', {action:'discuss'},'direct'],
    ['现在部署项目', {action:'new',explicit:true},'agent'],
    ['继续解释一下上次的部署', {action:'discuss'},'direct'],
    ['先停掉当前的部署', {action:'stop'},'direct'],
    ['刚才的任务再加一项', {action:'append'},'direct'],
    ['接着上次的任务做', {action:'resume'},'direct'],
    ['我同意审批', {action:'approval'},'direct'],
    ['查一下任务进度', {action:'status'},'read'],
    ['下载吗', {action:'new'},'direct'],
    ['部署项目', null,'direct']
  ]) {
    output = decision ? JSON.stringify(decision) : 'broken';
    assert.equal((await router.route({...turn,text})).target, expected);
  }
});

test('replacing a member during classification prevents stale dispatch', async () => {
  const gate = Promise.withResolvers();
  const entry = {id:'a',dialogue:{name:'llm'},agent:{reply:assert.fail}};
  const registry = new AgentRegistry([entry]);
  const chat = new ChatService(registry,null,createRouter({complete:()=>gate.promise}));
  const call = chat.voiceTurn('执行操作','a',undefined,undefined,'c');
  registry.replace([{...entry}]);
  gate.resolve('{"action":"new","explicit":true}');
  await assert.rejects(call,/重新选择/);
});

test('lost playback acknowledgement retries only the same notice, never a closed call', async () => {
  const {createVoiceTranscriber} = await import('../dist/voice.js');
  const saved = globalThis.fetch, seen = [];
  try {
    globalThis.fetch = async (_, init) => {
      seen.push(JSON.parse(init.body));
      if (seen.length === 1) throw new TypeError('transport');
      return new Response('',{status:seen.length === 2 ? 200 : 409});
    };
    const voice = createVoiceTranscriber('http://local','test');
    await voice.speak('call','短句','notice','回执');
    assert.deepEqual(seen[0],seen[1]);
    assert.equal(seen[0].contextText,'回执');
    await assert.rejects(voice.speak('closed','提示','second'),/409/);
    assert.equal(seen.length,3);
  } finally { globalThis.fetch = saved; }
});

test('control receipts reject a negative or mismatched native acknowledgement without retry', async () => {
  const { AgentControlClient } = await import('../dist/agent-control.js');
  const control = new AgentControlClient({endpoint:'http://local', token:'test',agentId:'deepseek'});
  const saved = globalThis.fetch;
  try {
    for (const value of [{ok:false},{accepted:false},{status:'denied'},{status:'rejected'},{sessionId:'wrong',status:'accepted'}]) {
      let writes = 0;
      globalThis.fetch = async () => { writes++; return Response.json(value); };
      await assert.rejects(control.stopSession('bound'));
      await assert.rejects(control.sendMessage('bound','补充日期'));
      assert.equal(writes,2);
    }
    globalThis.fetch = async () => Response.json({});
    await assert.rejects(control.stopSession('bound'), {code:'OUTCOME_UNKNOWN'});
    globalThis.fetch = async () => Response.json({status:'accepted'});
    await control.stopSession('bound');
  } finally { globalThis.fetch = saved; }
});
