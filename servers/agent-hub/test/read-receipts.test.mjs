import {narrate,narrated} from './event-model.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { LlmClient } from '../dist/llm.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';
import { LlmDialogue, UnconfiguredDialogue } from '../dist/dialogue.js';
import { TurnRouter, LlmTextIntentRouter, RuleTextIntentRouter } from '../dist/routing/index.js';

async function llmFixture(status, run) {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'answer' } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(new LlmClient({ url: `http://127.0.0.1:${server.address().port}`, apiKey: 'test', model: 'fast' })); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
const incoming = { id: 'in-1', agent: 'codex', direction: 'in', text: '你好', type: 'text' };
function setup(direct, agent, router) {
  const reads = [], sent = [];
  const chat = new ChatService(new AgentRegistry([{ id: 'codex', name: 'Codex', icon: '', dialogue: direct, agent }]), null, router || new TurnRouter(new RuleTextIntentRouter()));
  chat.attach({ markRead: async ids => reads.push(ids), send: async (text, attachments, source) => sent.push({ text, source }) });
  return { chat, reads, sent };
}

test('fast backend confirms read only after a successful HTTP response; rejected requests stay unread', async () => {
  await llmFixture(200, async llm => {
    const { chat, reads } = setup(new LlmDialogue(llm), null);
    await chat.handle(incoming); assert.deepEqual(reads, [['in-1']]);
  });
  await llmFixture(401, async llm => {
    const { chat, reads } = setup(new LlmDialogue(llm), null);
    await chat.handle(incoming); assert.deepEqual(reads, []);
  });
});

test('classification and acknowledgement do not mark read; uncertain or unconfigured backend stays unread', async () => {
  const router = new TurnRouter(new LlmTextIntentRouter({ complete: async () => '{"target":"agent","needsSearch":false,"needsTask":true,"reason":"task"}' }), {complete: async () => JSON.stringify({notify:true,text:"模型提示"})});
  const { chat, reads, sent } = setup({ name: 'llm', summarize:narrate, reply: async () => 'unused' }, { name: 'cmb', reply: async () => { throw new Error('unknown'); } }, router);
  await chat.handle(incoming);
  assert.deepEqual(reads, []);
  assert.equal(sent.length,1);
  assert.equal(narrated(sent[0].text).kind,'not_dispatched'); assert.equal(narrated(sent[0].text).accepted,false);
  assert.notEqual(sent[0].source?.taskStatus,'processing');
  const missing = setup(new UnconfiguredDialogue(), null);
  await missing.chat.handle(incoming); assert.deepEqual(missing.reads, []);
});

test('confirmed read survives a later answer failure; old adapters confirm only on successful completion', async () => {
  const confirmed = setup({ name: 'llm', reply: async (text, files, meta) => { await meta.onAccepted(); throw new Error('later failure'); } }, null);
  await confirmed.chat.handle(incoming); assert.deepEqual(confirmed.reads, [['in-1']]);
  const legacy = setup({ name: 'llm', reply: async () => 'completed' }, null);
  await legacy.chat.handle(incoming); assert.deepEqual(legacy.reads, [['in-1']]);
});

test('successful read-only status query confirms the input without sending an Agent message', async () => {
  const { chat, reads } = setup(new UnconfiguredDialogue(), { name: 'cmb', read: async () => ({ kind: 'unbound', query: 'status' }), reply: async () => { throw new Error('must not send'); } });
  await chat.handle({ ...incoming, query:'status', text: '查询任务进度' }); assert.deepEqual(reads, [['in-1']]);
});
