import {isEvent,narrate,narrated} from './event-model.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { TurnRouter, LlmTextIntentRouter } from '../dist/routing/index.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';
import { buildConfiguredEntry } from '../dist/index.js';

function setup(mode, configured = true, fail = false, target = "direct") {
  const calls = { intent: 0, direct: 0, agent: 0, summary: 0, read: 0 }, sent = [];
  const direct = { name: configured ? 'llm' : 'unconfigured', reply: async () => { calls.direct++; if (!configured || fail) throw new Error('LLM unavailable'); return 'LLM answer'; }, summarize: async (input,sys) => { if(isEvent(sys)) return narrate(input); calls.summary++; return 'summary'; } };
  const agent = { name: 'cmb', reply: async () => { calls.agent++; if (fail) throw new Error('Agent unavailable'); return 'Agent answer'; }, read: async () => { calls.read++; return 'read-only'; } };
  const router = new TurnRouter(new LlmTextIntentRouter({ complete: async () => { calls.intent++; return JSON.stringify({target,needsSearch:false,needsTask:target==="agent"}); } }));
  const chat = new ChatService(new AgentRegistry([{ id: 'a', name: 'A', icon: '', dialogue: direct, agent }]), null, router, mode);
  chat.attach({ send: async (text, files, source) => sent.push({ text, source }), download: async () => ({ buffer: Buffer.from('x'), mime: 'image/png' }) });
  const send = (text, extra = {}) => chat.handle({ id: '1', direction: 'in', agent: 'a', text, ...extra });
  return { calls, sent, chat, send };
}

test('all modes honor configured and missing LLM without implicit switching', async () => {
  for (const configured of [true, false]) for (const mode of ['auto', 'llm', 'agent']) {
    const s = setup(mode, configured);
    await s.send('你好');
    const useAgent = mode === 'agent' || !configured;
    assert.equal(s.calls.agent, useAgent ? 1 : 0, `${mode}/${configured}`);
    assert.equal(s.calls.direct, !useAgent && configured ? 1 : 0);
    if (useAgent) assert.equal(s.calls.intent, 0);
    if (!configured) assert.equal(s.sent.at(-1).source.reason, 'mode-agent');
    if (useAgent) assert.equal(s.calls.summary, 0);
  }
});

test('LLM-only refuses tools, read queries and attachments before execution', async () => {
  for (const [text, extra] of [['联网查一下这个网站', {}], ['调用工具处理', {}], ['搜索今天的天气', {}], ['查询任务进度', {}], ['继续上次的任务', {}], ['你好', { attachments: [{ id: 'x', name: 'x.png', mime: 'image/png' }] }]]) {
    const s = setup('llm',true,false,'agent'); await s.send(text, extra);
    const event=narrated(s.sent.at(-1).text); assert.equal(event.mode,'llm'); assert.equal(event.accepted,false);
    assert.equal(s.calls.direct + s.calls.agent + s.calls.read, 0);
  }
});

test('Agent-only and auto without LLM preserve read-only queries; attachments never become read queries', async () => {
  for (const mode of ['agent', 'auto', 'llm']) {
    const s = setup(mode, false); await s.send('查询任务进度',{query:'status'});
    assert.equal(s.calls.read, 1); assert.equal(s.calls.agent, 0); assert.equal(s.calls.intent, 0);
    await s.send('查询任务进度', { attachments: [{ id: 'x', name: 'x.png', mime: 'image/png' }] });
    assert.equal(s.calls.read, 1); assert.equal(s.calls.agent, 1);
  }
});

test('explicit backend failures never execute the other backend or replay the turn', async () => {
  for (const mode of ['llm', 'agent']) {
    const s = setup(mode, true, true); const errors=[]; s.chat.status.on('unavailable',e=>errors.push(e)); await s.send('你好');
    assert.equal(s.calls.direct, mode === 'llm' ? 1 : 0);
    assert.equal(s.calls.agent, mode === 'agent' ? 1 : 0);
    if (mode==='agent') { assert.deepEqual(s.sent,[]); assert.equal(errors[0].kind,'not_dispatched'); }
    else assert.deepEqual(narrated(s.sent.at(-1).text),{kind:'not_dispatched',mode,accepted:false,agentAvailable:true});
  }
});

test('voice and route preview share modes; Agent-only never calls semantic or summary LLM', async () => {
  const s = setup('agent');
  assert.equal((await s.chat.routeText('你好')).target, 'agent');
  assert.equal(await s.chat.voiceTurn('你好', 'a'), 'Agent answer');
  assert.deepEqual(s.calls, { intent: 0, direct: 0, agent: 1, summary: 0, read: 0 });
  const llm = setup('llm', false);
  assert.equal(await llm.chat.voiceTurn('你好', 'a'), 'Agent answer');
  assert.equal(llm.calls.direct + llm.calls.intent + llm.calls.summary, 0);
});


test('missing Agent reports availability instead of using the configured LLM', async () => {
  const calls = [];
  const direct = { name: 'llm', reply: async () => { calls.push('llm'); return 'wrong'; } };
  const chat = new ChatService(new AgentRegistry([{ id: 'a', name: 'A', icon: '', dialogue: direct, agent: null }]), null, new TurnRouter(new LlmTextIntentRouter({ complete: async () => { throw new Error('must not classify'); } })), 'agent');
  const errors=[]; chat.status.on('unavailable',e=>errors.push(e)); const sent = []; chat.attach({ send: async text => sent.push(text) });
  await chat.handle({ id: '1', direction: 'in', text: '你好' });
  assert.deepEqual(sent,[]); assert.equal(errors.length,1); assert.equal(errors[0].agentAvailable,false);
  assert.deepEqual(calls, []);
});


test('plugin execution enforces migration for legacy and bypassed routes even without a router', async () => {
  const { loadConversationPlugin } = await import('../dist/conversation-plugin.js');
  const plugin = loadConversationPlugin();
  let calls = 0;
  const direct = { name: 'unconfigured', reply: async () => { throw new Error('must not call LLM'); }, summarize: async () => { throw new Error('must not summarize'); } };
  const agent = { name: 'cmb', reply: async () => { calls++; return 'agent'; } };
  for (const mode of ['auto', 'llm', 'agent']) {
    const result = await plugin.run({ mode, turn: { text: '你好', fromVoice: false, attachments: [] }, route: { target: 'direct' }, direct, agent });
    assert.equal(result.backend, 'cmb');
  }
  assert.equal(calls, 3);
});

test('invalid or partial environment model configuration cannot unlock LLM entries', () => {
  const old = { ...process.env };
  try {
    process.env.CMB_CONTROLLER_URL = 'http://127.0.0.1:1'; process.env.CMB_CONTROLLER_TOKEN = 'test';
    for (const [url, model, key] of [['http://', 'model', 'key'], ['file:///tmp/model', 'model', 'key'], ['https://example.test/v1', 'model', '   '], ['https://example.test/v1', '', 'key']]) {
      process.env.HUB_LLM_URL = url; process.env.HUB_LLM_MODEL = model; process.env.HUB_LLM_API_KEY = key;
      assert.equal(buildConfiguredEntry({ id: 'test', kind: 'cmb-controller' }).dialogue.name, 'unconfigured');
    }
  } finally { for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]; Object.assign(process.env, old); }
});

test('merged modes preserve native question and approval binding for text and voice with cancellation', async () => {
  const { RuleTextIntentRouter } = await import('../dist/routing/index.js');
  for (const mode of ['auto', 'agent']) for (const voice of [false, true]) for (const kind of ['question', 'approval']) {
    const prompt = kind === 'approval'
      ? { id: 'fixture-approval', kind, title: 'Synthetic approval', reason: 'No business operation' }
      : { id: 'fixture-question', kind, title: 'Synthetic question', questions: [{ id: 'q1', question: 'Choose a fixture' }] };
    const expected = kind === 'approval' ? { decision: 'decline' } : { answers: { q1: ['fixture'] } };
    const calls = [];
    const voiceAbort = new AbortController();
    const direct = { name: 'llm', reply: async () => assert.fail('must use selected Agent'), summarize: async text => text };
    const agent = { name: 'cmb', reply: async (text, files, options) => {
      assert.ok(options.signal instanceof AbortSignal);
      if (voice) assert.equal(options.signal, voiceAbort.signal);
      const response = await options.onPrompt(prompt, options.signal);
      assert.deepEqual(response, expected);
      return 'fixture completed';
    } };
    const chat = new ChatService(new AgentRegistry([{ id: 'fixture-agent', name: 'Fixture', icon: '', dialogue: direct, agent }]), null,
      new TurnRouter({route:async()=>({target:'agent',needsTask:true,needsSearch:false,reason:'semantic'})}), mode);
    chat.attach({
      send: async () => {}, markRead: async () => {}, setActivity: async () => {},
      requestPrompt: async (id, actual, signal) => { calls.push(id); assert.equal(actual, prompt); assert.ok(signal instanceof AbortSignal); return expected; }
    });
    if (voice) assert.equal(await chat.voiceTurn('执行合成测试', 'fixture-agent', undefined, voiceAbort.signal), 'fixture completed');
    else await chat.handle({ id: 'fixture-message', direction: 'in', agent: 'fixture-agent', text: '执行合成测试' });
    assert.deepEqual(calls, ['fixture-agent'], `${mode}/${voice}/${kind}`);
    chat.stop();
  }
});
