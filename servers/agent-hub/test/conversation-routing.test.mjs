import {isEvent,narrate,narrated} from './event-model.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { TurnRouter, RuleTextIntentRouter, LlmTextIntentRouter } from '../dist/routing/index.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';
import { LlmDialogue } from '../dist/dialogue.js';
import { buildConfiguredEntry } from '../dist/index.js';

const router = new TurnRouter(new RuleTextIntentRouter());
const turn = (text, extra = {}) => ({ kind: 'text', text, fromVoice: false, attachments: [], ...extra });

test('text and transcribed speech share routing; attachments cannot enter fast text mode', async () => {
  for (const [text, target] of [['你好', 'direct'], ['补充回答桌面 Agent 的提问：\n格式？\n我的回答：PDF', 'agent'], ['解释一下光合作用', 'direct'], ['查询任务进度', 'read'], ['翻看上次聊天记录', 'read'], ['继续上次的任务', 'agent'], ['搜索今天的天气', 'agent']]) {
    const router = new TurnRouter(new LlmTextIntentRouter({complete:async()=>JSON.stringify({
      target,needsTask:target==='agent',needsSearch:false,query:'status'
    })}));
    const textRoute = await router.route(turn(text));
    const voiceRoute = await router.route(turn(text, { kind: 'voice', fromVoice: true }));
    assert.equal(textRoute.target, target, text);
    assert.equal(voiceRoute.target, target, text);
    assert.equal(voiceRoute.reply, 'voice');
  }
  assert.equal((await router.route(turn('你好', { attachments: [{ name: 'a.png', mime: 'image/png' }] }))).target, 'agent');
});

test('invalid semantic output falls back; no input wording can force an operation', async () => {
  const semantic = new LlmTextIntentRouter({ complete: async () => '{"target":"direct"}' });
  assert.equal((await semantic.route('你好')).target, 'direct');
  assert.equal((await semantic.route('查询任务进度')).target, 'direct');
  assert.equal((await semantic.route('部署这个项目')).target, 'direct');
});

test('desktop entries keep fast model configuration separate while missing LLM routes to Agent', async () => {
  const old = { ...process.env };
  try {
    process.env.CMB_CONTROLLER_URL = 'http://127.0.0.1:1';
    process.env.CMB_CONTROLLER_TOKEN = 'test';
    delete process.env.HUB_LLM_URL; delete process.env.HUB_LLM_MODEL; delete process.env.HUB_LLM_API_KEY;
    const entry = buildConfiguredEntry({ id: 'codex', kind: 'cmb-controller' });
    assert.equal(entry.dialogue.name, 'unconfigured');
    assert.equal(entry.agent.name, 'cmb');
    assert.notEqual(entry.dialogue, entry.agent);
    const chat = new ChatService(new AgentRegistry([entry]), null, router);
    assert.equal((await chat.routeText('你好')).target, 'agent');
    process.env.HUB_LLM_URL = 'http://127.0.0.1:1'; process.env.HUB_LLM_MODEL = 'fast'; process.env.HUB_LLM_API_KEY = 'test';
    const first = buildConfiguredEntry({ id: 'codex', kind: 'cmb-controller' });
    const second = buildConfiguredEntry({ id: 'deepseek', kind: 'cmb-controller' });
    assert.equal(first.dialogue.name, 'llm');
    assert.notEqual(first.dialogue, first.agent);
    assert.notEqual(first.dialogue, second.dialogue);
  } finally { for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]; Object.assign(process.env, old); }
});

test('fast chat is stateless and does not leak earlier messages or other agent results', async () => {
  const calls = [];
  const backend = new LlmDialogue({ complete: async messages => { calls.push(messages); return 'ok'; } });
  await backend.reply('secret-first'); await backend.reply('second');
  assert.equal(calls[1].length, 2);
  assert.equal(calls[1][1].content, 'second');
  assert.ok(!JSON.stringify(calls[1]).includes('secret-first'));
});

test('read-only query avoids reply/send, and acknowledgement remains distinct from final reply', async () => {
  const sent = [], activity = [], prompts = [];
  const direct = { name: 'llm', reply: async () => 'fast', summarize: async text => `摘要：${text}` };
  const agent = { name: 'cmb', reply: async (text,files,meta) => { await meta.onAccepted(); prompts.push(text); return '真实结果'; }, read: async query => `只读${query}` };
  const chat = new ChatService(new AgentRegistry([{ id: 'codex', name: 'Codex', icon: '', dialogue: direct, agent }]), null,
    new TurnRouter({route:async()=>({target:'agent',needsTask:true,needsSearch:false,reason:'semantic'})}, { complete: async () => JSON.stringify({notify:true,text:'模型决定提示'}) }));
  chat.attach({ send: async (text, attachments, source) => sent.push({ text, source }), setActivity: async (id, state) => activity.push(state) });
  await chat.handle({ id: '1', agent: 'codex', direction: 'in', query:'status',text: '查询任务进度' });
  assert.equal(sent[0].text, '只读status'); assert.equal(prompts.length, 0);
  await chat.handle({ id: '2', agent: 'codex', direction: 'in', text: '部署这个项目' });
  assert.equal(sent[1].source.reason, 'acknowledgement');
  assert.equal(sent[1].text, '模型决定提示');
  assert.equal(sent[2].text, '摘要：真实结果');
  assert.equal(sent[2].source.target, 'agent');
  assert.deepEqual(prompts, ['部署这个项目']);
  assert.equal(await chat.voiceTurn('重新说一遍，刚才没听清。', 'codex'), 'fast');
  assert.deepEqual(prompts, ['部署这个项目'], 'a recap cannot repeat the desktop task');
  assert.deepEqual(activity, ['thinking', 'idle', 'thinking', 'idle']);
});

test('short audio transcription enters text intent without forwarding the original recording', async () => {
  const calls = [], sent = [];
  const direct = { name: 'llm', reply: async (text, files) => { calls.push({ text, files }); return '你好'; } };
  const agent = { name: 'cmb', reply: async () => { throw new Error('must not reach desktop'); } };
  const chat = new ChatService(new AgentRegistry([{ id: 'codex', name: 'Codex', icon: '', dialogue: direct, agent }]), { transcribe: async () => '你好', synthesize: async () => { throw new Error('text fallback'); } }, router);
  chat.attach({ send: async text => sent.push(text), download: async () => ({ buffer: Buffer.from('audio'), mime: 'audio/webm' }) });
  await chat.handle({ id: 'a', agent: 'codex', direction: 'in', type: 'audio', text: '', attachments: [{ id: 'file', name: 'voice.webm', mime: 'audio/webm' }] });
  assert.deepEqual(calls, [{ text: '你好', files: [] }]);
  assert.deepEqual(sent, ['你好']);
});

test('short audio without ASR is rejected instead of being silently sent to a desktop agent', async () => {
  const sent = [], activity = [];
  const backend = { name: 'cmb', summarize:narrate, reply: async () => { throw new Error('must not execute'); } };
  const chat = new ChatService(new AgentRegistry([{ id: 'codex', name: 'Codex', icon: '', dialogue: backend, agent: backend }]), null, router);
  chat.attach({ send: async text => sent.push(text), setActivity: async (id, state) => activity.push(state), download: async () => ({ buffer: Buffer.from('audio'), mime: 'audio/webm' }) });
  await chat.handle({ id: 'a', agent: 'codex', direction: 'in', type: 'audio', text: '', attachments: [{ id: 'file', name: 'voice.webm', mime: 'audio/webm' }] });
  assert.deepEqual(sent.map(narrated),[{kind:'media_unavailable'}]);
  assert.deepEqual(activity, []);
});

test('Agent-only never invokes a model or emits a speculative notification', async()=>{
  const {runMessage,createRouter}=await import('../dist/routing/index.js');
  const notes=[];
  let models=0, dispatched=0;
  const model={complete:async()=>{models++;return '{"notify":true,"text":"模型提示"}';}};
  const {result}=await runMessage(createRouter(model),{mode:'agent',onDispatched:()=>{dispatched++;},turn:turn('整理项目'),
    direct:{name:'llm'},agent:{name:'ds',reply:async(_,files,meta)=>{
      assert.deepEqual(notes,[]);
      await meta.onAccepted();
      await meta.onAccepted();
      return 'done';
    }},notify:async text=>notes.push(text)});
  assert.equal(result.text,'done');
  assert.equal(models,0);
  assert.deepEqual(notes,[]); assert.equal(dispatched,1);
});

test('automatic legacy adapter only emits valid model notifications after acceptance',async()=>{
  const {runMessage}=await import('../dist/routing/index.js');
  for(const raw of ['{"notify":false}', 'bad', null, '{"notify":true,"text":"模型提示"}']) {
    const notes=[];
    const model={complete:async()=>{if(!raw)throw Error('offline');return raw;}};
    const legacy=new TurnRouter({route:async()=>({target:'agent'})},model);
    await runMessage(legacy,{turn:turn('整理项目'),direct:{name:'llm'},agent:{name:'ds',
      reply:async(_,files,meta)=>{assert.deepEqual(notes,[]);await meta.onAccepted();return 'done';}},
      notify:async text=>notes.push(text)});
    assert.deepEqual(notes,raw?.includes('模型提示')?['模型提示']:[]);
  }
});

test('a call returns a generated receipt, preserves pending input and delivers after hangup', async () => {
  const sent = [], spoken = [], abort = new AbortController();
  const promptOpened = Promise.withResolvers(), answer = Promise.withResolvers(), delivered = Promise.withResolvers();
  const spokenPrompt=Promise.withResolvers(); const direct={name:'llm',summarize:async(text,sys)=>isEvent(sys)?narrate(text):text==='完成'?'导出功能已加好。':assert.fail()};
  let runs = 0;
  const agent = { name: 'cmb', async reply(text, files, meta) {
    runs++;
    await meta.onAccepted();
    await meta.onPrompt({ kind: 'question', questions: [{ question: '文件格式？' }] }, meta.signal);
    assert.equal(meta.signal.aborted, false);
    return '完成';
  } };
  const chat = new ChatService(new AgentRegistry([{ id: 'a', dialogue: direct, agent }]), {
    async speak(call, text) { spoken.push([call, text]); spokenPrompt.resolve(); if (abort.signal.aborted) throw Error('gone'); }
  }, new TurnRouter({route:async()=>({target:'agent',needsTask:true,needsSearch:false,reason:'semantic'})}));
  chat.attach({ requestPrompt: () => {promptOpened.resolve();return answer.promise;}, send: async (text, files, source, id) => {
    sent.push([id, text]); delivered.resolve();
  } });
  const receipt=narrated(await chat.voiceTurn('给项目增加导出功能','a',undefined,abort.signal,'call-a')); assert.equal(receipt.kind,'accepted'); assert.equal(receipt.task,'给项目增加导出功能');
  await promptOpened.promise;
  await spokenPrompt.promise; assert.equal(spoken[0][0],'call-a'); assert.deepEqual(narrated(spoken[0][1]),{kind:'pending',type:'question',question:'文件格式？'});
  abort.abort();
  answer.resolve({ answers: { format: ['csv'] } });
  await delivered.promise;
  assert.equal(runs, 1);
  assert.deepEqual(sent, [['a', '导出功能已加好。']]);
  assert.deepEqual(spoken.at(-1), ['call-a', '导出功能已加好。']);
});

test('voice task failure reaches the original call and chat without replay', async () => {
  const failed = Promise.withResolvers(), delivered = Promise.withResolvers(), spoken = [];
  let runs = 0;
  const agent = { name: 'cmb', async reply(text,files,meta) { runs++; await meta.onAccepted(); return failed.promise; } };
  const chat = new ChatService(new AgentRegistry([{ id: 'a', dialogue: { name: 'llm',summarize:narrate }, agent }]),
    { speak: async (id, text) => spoken.push([id, text]) }, new TurnRouter({route:async()=>({target:'agent',reason:'semantic'})}));
  chat.attach({ send: async text => delivered.resolve(text) });
  await chat.voiceTurn('执行任务', 'a', undefined, undefined, 'call-b');
  failed.reject(Error('private details'));
  const message = await delivered.promise;
  assert.deepEqual(narrated(message),{kind:'execution_failed'});
  assert.deepEqual(spoken, [['call-b', message]]);
  assert.equal(runs, 1);
});

test('early failure prevents a late model receipt from contradicting the error', async () => {
  const router = new TurnRouter({route:async()=>({target:'agent',needsTask:true,needsSearch:false,reason:'semantic'})});
  const model = Promise.withResolvers(), sent = [];
  const direct = { name: 'llm', summarize: input=>JSON.parse(input).kind==='accepted'?model.promise:narrate(input) };
  const agent = { name: 'cmb', reply: async () => { throw Error('offline'); } };
  const chat = new ChatService(new AgentRegistry([{ id: 'a', dialogue: direct, agent }]), null, router);
  chat.attach({ send: async text => sent.push(text) });
  await chat.handle({ direction: 'in', agent: 'a', text: '部署项目' });
  model.resolve('正在处理。');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(narrated(sent[0]).kind,'not_dispatched'); assert.equal(narrated(sent[0]).accepted,false);
  assert.doesNotMatch(sent[0], /offline/);
});

test('classifier failure cannot authorize tools for speech or text', async () => {
  const semantic = new TurnRouter(new LlmTextIntentRouter({ complete: async () => {
    throw Error('unavailable');
  } }));
  for (const fromVoice of [false, true]) {
    const input = turn('请执行连接测试，只回复测试成功，不调用任何工具。', { fromVoice });
    const decision = await semantic.route(input);
    assert.equal(decision.target, 'direct');
    assert.equal(decision.needsTask, false);
    assert.match(decision.reason, /no-dispatch/);
  }
});

test('plain text layout applies to messages and summaries, not spoken replies', async () => {
  const prompts = [];
  const direct = new LlmDialogue({ complete: async messages => {
    prompts.push(messages[0].content);
    return '已完成。\n\n1. 第一项\n2. 第二项';
  } });
  await direct.reply('介绍一下');
  await direct.reply('介绍一下', [], { fromVoice: true });
  const plugin = (await import('../dist/conversation-plugin.js')).loadConversationPlugin();
  const result = await plugin.run({ turn: turn('执行测试'), route: { target: 'agent' }, direct,
    agent: { name: 'fixture', reply: async () => '测试完成' } });
  for (const prompt of [prompts[0], prompts[2]]) {
    assert.match(prompt, /纯文本/);
    assert.match(prompt, /逐项换行/);
  }
  assert.doesNotMatch(prompts[1], /逐项换行/);
  assert.match(result.text, /\n\n1\. 第一项\n2\. 第二项/);
});

test('voice recap uses only caller context, with no repeated desktop operation or cross-call memory', async () => {
  const calls = [];
  const direct = new LlmDialogue({ complete: async rows => { calls.push(rows); return '答复'; } });
  const agent = { name: 'cmb', reply: () => assert.fail('recap must not start a task') };
  const chat = new ChatService(new AgentRegistry([{ id: 'a', dialogue: direct, agent }]), null, router);
  const history = [{ role: 'user', content: '我喜欢蓝色' }, { role: 'assistant', content: '选蓝色。' }];
  await chat.voiceTurn('刚才说了什么？', 'a', undefined, undefined, 'first', history);
  assert.deepEqual(calls[0].slice(1, -1), history);
  await chat.voiceTurn('你好', 'a', undefined, undefined, 'second');
  assert.equal(calls[1].length, 2);
  await direct.reply('你好', [], { history });
  assert.equal(calls[2].length, 2);
});

test('barge-in during routing prevents a stale dispatch', async () => {
  const abort = new AbortController();
  const entry = { id: 'a', dialogue: { name: 'llm' }, agent: { name: 'cmb', reply: () => assert.fail('cancelled') } };
  const chat = new ChatService(new AgentRegistry([entry]), null, {
    route: async () => { abort.abort(); return { target: 'agent' }; }
  });
  chat.attach({ send: () => assert.fail('cancelled') });
  await assert.rejects(chat.voiceTurn('执行任务', 'a', undefined, abort.signal, 'first'), { name: 'AbortError' });
});

test('voice capability and opening questions do not dispatch and reflect available backends', async () => {
  for (const enabled of [true, false]) {
    const requests = [];
    const direct = new LlmDialogue({ complete: async rows => { requests.push(rows); return '答复'; } });
    const agent = enabled ? {name:'cmb', reply:assert.fail, read:assert.fail} : null;
    const chat = new ChatService(new AgentRegistry([{id:'a', dialogue:direct, agent}]), null, router);
    const history = [{role:'user', content:'早上好'}];
    for (const text of ['你能调用哪些工具？','你还记得我第一句话是什么吗？']) {
      await chat.voiceTurn(text,'a',undefined,undefined,'call',history);
    }
    assert.equal(requests.length, 2);
    const facts=JSON.parse(requests[0][0].content.split('\n').at(-1)); assert.equal(facts.canRead,enabled); assert.equal(facts.canDelegate,enabled);
    assert.equal(requests[1][1].content, '早上好');
  }
});

test('an invalid long spoken summary keeps the original chat result without rerunning work', async () => {
  const raw = '回执'.repeat(100);
  const spoken = [], done = Promise.withResolvers();
  let runs = 0;
  const agent = {name:'cmb',reply:async(_,__,meta)=>{runs++;await meta.onAccepted();return raw;}};
  let summaries=0; const dialogue={name:'llm',summarize:async text=>{if(text===raw){summaries++;return raw;}return narrate(text);}};
  const chat = new ChatService(new AgentRegistry([{id:'a',dialogue,agent}]),
    {speak:async(id,text)=>spoken.push([id,text])},new TurnRouter({route:async()=>({target:'agent'})}));
  chat.attach({send:async text=>done.resolve(text)});
  await chat.voiceTurn('执行任务','a',undefined,undefined,'call');
  assert.equal(await done.promise,raw);
  assert.equal(runs,1);
  assert.equal(summaries,1);
  assert.deepEqual(spoken,[]);

});

test('a prompt from a previous native turn does not acknowledge a queued voice write',async()=>{
  const {loadConversationPlugin}=await import('../dist/conversation-plugin.js');
  const events=[];
  await assert.rejects(loadConversationPlugin().run({
    liveCall:true,turn:turn('新任务'),route:{target:'agent'},direct:{name:'llm'},
    agent:{name:'cmb',reply:async(_,files,meta)=>{
      await meta.onPrompt({kind:'approval'});
      throw Error('cancelled before send');
    }},
    onPrompt:async()=>events.push('prompt'),onDispatched:()=>events.push('sent'),
    notify:async()=>events.push('receipt')
  }),/cancelled before send/);
  assert.deepEqual(events,['prompt']);
});

test('live call without a provider acceptance event returns only its actual answer',async()=>{
  const sent=[],spoken=[];
  const chat=new ChatService(new AgentRegistry([{id:'dev',dialogue:{name:'unconfigured'},
    agent:{name:'cmb',reply:async()=> '实际结果'}}]),{speak:async()=>spoken.push('duplicate')},router);
  chat.attach({send:async text=>sent.push(text)});
  assert.equal(await chat.voiceTurn('查看项目','dev',undefined,undefined,'call-x'),'实际结果');
  assert.deepEqual(sent,['实际结果']);
  assert.deepEqual(spoken,[]);
});

test('without a model a failed call retains the task binding without invented speech or replay', async () => {
  const failed = Promise.withResolvers(), finished = Promise.withResolvers();
  const messages = [], errors = [];
  let runs = 0, taskId;
  const agent = {name:'cmb', async reply(_, files, meta) {
    runs++;
    await meta.onAccepted();
    return failed.promise;
  }};
  const chat = new ChatService(new AgentRegistry([{id:'a', dialogue:{name:'unconfigured'}, agent}]),
    {speak:async (...args)=>messages.push(args)}, router);
  chat.status.on('unavailable', event=>errors.push(event));
  chat.attach({beginVoiceTask:id=>{taskId=id;},finishVoiceTask:id=>finished.resolve(id),
    send:async (...args)=>messages.push(args)});
  assert.equal(await chat.voiceTurn('执行任务','a',undefined,undefined,'call-b'),'');
  failed.reject(Error('private details'));
  assert.ok(taskId);
  assert.equal(await finished.promise,taskId);
  assert.deepEqual(errors,[{kind:'execution_failed',origin:'a',
    source:{target:'agent',memberId:'a',taskId,taskStatus:'failed'}}]);
  assert.deepEqual(messages,[]);
  assert.equal(runs,1);
});
