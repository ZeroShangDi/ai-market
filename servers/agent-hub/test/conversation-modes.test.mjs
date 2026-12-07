import test from 'node:test';
import assert from 'node:assert/strict';
import { TurnRouter, LlmTextIntentRouter } from '../dist/routing/index.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';

function setup(mode, configured = true, fail = false) {
  const calls = { intent: 0, direct: 0, agent: 0, summary: 0, read: 0 }, sent = [];
  const direct = { name: configured ? 'llm' : 'unconfigured', reply: async () => { calls.direct++; if (!configured || fail) throw new Error('LLM unavailable'); return 'LLM answer'; }, summarize: async () => { calls.summary++; return 'summary'; } };
  const agent = { name: 'cmb', reply: async () => { calls.agent++; if (fail) throw new Error('Agent unavailable'); return 'Agent answer'; }, read: async () => { calls.read++; return 'read-only'; } };
  const router = new TurnRouter(new LlmTextIntentRouter({ complete: async () => { calls.intent++; return '{"target":"direct","needsSearch":false,"needsTask":false}'; } }));
  const chat = new ChatService(new AgentRegistry([{ id: 'a', name: 'A', icon: '', dialogue: direct, agent }]), null, router, mode);
  chat.attach({ send: async (text, files, source) => sent.push({ text, source }), download: async () => ({ buffer: Buffer.from('x'), mime: 'image/png' }) });
  const send = (text, extra = {}) => chat.handle({ id: '1', direction: 'in', agent: 'a', text, ...extra });
  return { calls, sent, chat, send };
}

test('all modes honor configured and missing LLM without implicit switching', async () => {
  for (const configured of [true, false]) for (const mode of ['auto', 'llm', 'agent']) {
    const s = setup(mode, configured);
    await s.send('你好');
    const useAgent = mode === 'agent' || (mode === 'auto' && !configured);
    assert.equal(s.calls.agent, useAgent ? 1 : 0, `${mode}/${configured}`);
    assert.equal(s.calls.direct, !useAgent && configured ? 1 : 0);
    if (useAgent) assert.equal(s.calls.intent, 0);
    if (!configured && mode === 'llm') assert.match(s.sent.at(-1).text, /仅 LLM.*配置/);
    if (!configured && mode === 'auto') {
      assert.match(s.sent[0].text, /未配置 LLM.*Agent/);
      assert.equal(s.sent.at(-1).source.reason, 'auto-without-llm');
    }
    if (mode === 'agent') assert.equal(s.calls.summary, 0);
  }
});

test('LLM-only refuses tools, read queries and attachments before execution', async () => {
  for (const [text, extra] of [['联网查一下这个网站', {}], ['调用工具处理', {}], ['搜索今天的天气', {}], ['查询任务进度', {}], ['继续上次的任务', {}], ['你好', { attachments: [{ id: 'x', name: 'x.png', mime: 'image/png' }] }]]) {
    const s = setup('llm'); await s.send(text, extra);
    assert.match(s.sent.at(-1).text, /仅 LLM 模式不支持/);
    assert.equal(s.calls.direct + s.calls.agent + s.calls.read, 0);
  }
});

test('Agent-only and auto without LLM preserve read-only queries; attachments never become read queries', async () => {
  for (const mode of ['agent', 'auto']) {
    const s = setup(mode, false); await s.send('查询任务进度');
    assert.equal(s.calls.read, 1); assert.equal(s.calls.agent, 0); assert.equal(s.calls.intent, 0);
    await s.send('查询任务进度', { attachments: [{ id: 'x', name: 'x.png', mime: 'image/png' }] });
    assert.equal(s.calls.read, 1); assert.equal(s.calls.agent, 1);
  }
});

test('explicit backend failures never execute the other backend or replay the turn', async () => {
  for (const mode of ['llm', 'agent']) {
    const s = setup(mode, true, true); await s.send('你好');
    assert.equal(s.calls.direct, mode === 'llm' ? 1 : 0);
    assert.equal(s.calls.agent, mode === 'agent' ? 1 : 0);
    assert.match(s.sent.at(-1).text, /unavailable/);
  }
});

test('voice and route preview share modes; Agent-only never calls semantic or summary LLM', async () => {
  const s = setup('agent');
  assert.equal((await s.chat.routeText('你好')).target, 'agent');
  assert.equal(await s.chat.voiceTurn('你好', 'a'), 'Agent answer');
  assert.deepEqual(s.calls, { intent: 0, direct: 0, agent: 1, summary: 0, read: 0 });
  const llm = setup('llm', false);
  await assert.rejects(llm.chat.voiceTurn('你好', 'a'), /仅 LLM.*配置/);
});


test('missing Agent reports availability instead of using the configured LLM', async () => {
  const calls = [];
  const direct = { name: 'llm', reply: async () => { calls.push('llm'); return 'wrong'; } };
  const chat = new ChatService(new AgentRegistry([{ id: 'a', name: 'A', icon: '', dialogue: direct, agent: null }]), null, new TurnRouter(new LlmTextIntentRouter({ complete: async () => { throw new Error('must not classify'); } })), 'agent');
  const sent = []; chat.attach({ send: async text => sent.push(text) });
  await chat.handle({ id: '1', direction: 'in', text: '你好' });
  assert.match(sent[0], /Agent 尚未就绪/);
  assert.deepEqual(calls, []);
});
