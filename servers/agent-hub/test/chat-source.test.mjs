import {narrate,narrated} from './event-model.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';

function message(text, id = text, agent = 'dsh') {
  return { id, seq: 1, direction: 'in', text, type: 'text', at: Date.now(), agent };
}

function setup({ withAgent = true } = {}) {
  const sent = [];
  const direct = { name: 'llm', summarize:narrate, reply: async () => '直连回答' };
  const agent = { name: 'dsh', reply: async (_,files,meta) => { await meta.onAccepted(); return '桌面回答'; } };
  const router = {
    route: async (turn) => ({
      target: turn.text.includes('天气') ? 'agent' : 'direct',
      notification: '模型提示',
      needsSearch: turn.text.includes('天气'),
      needsTask: false,
      reason: turn.text.includes('天气') ? 'search' : 'direct-text',
      reply: 'text'
    })
  };
  const link = {
    send: async (text, attachments, source, agentId) => sent.push({ text, source, agent: agentId }),
    download: async () => ({ buffer: Buffer.from(''), name: 'file', mime: 'text/plain' })
  };
  const registry = new AgentRegistry([
    { id: 'dsh', name: 'DSH', icon: 'dsh', dialogue: direct, agent: withAgent ? agent : null }
  ]);
  const chat = new ChatService(registry, null, router);
  chat.attach(link);
  return { chat, sent };
}

test('replies carry direct or desktop agent source metadata', async () => {
  const { chat, sent } = setup();
  await chat.handle(message('普通聊天', 'm1'));
  await chat.handle(message('查一下天气', 'm2'));
  assert.deepEqual(sent.map((item) => item.source), [
    { target: 'direct', backend: 'llm', reason: 'direct-text' },
    { target: 'agent', backend: 'router', reason: 'acknowledgement', taskId: 'm2', taskStatus: 'processing' },
    { target: 'agent', backend: 'dsh', reason: 'search', taskId: 'm2', taskStatus: 'completed' }
  ]);
  assert.deepEqual(sent.map((item) => item.agent), ['dsh', 'dsh', 'dsh']);
});

test('routing to an unavailable agent does not fabricate tool results using the fast model', async () => {
  const { chat, sent } = setup({ withAgent: false });
  await chat.handle(message('查一下天气', 'm3'));
  assert.equal(sent.length, 1);
  const event=narrated(sent[0].text); assert.equal(event.kind,'not_dispatched'); assert.equal(event.agentAvailable,false);
  assert.equal(sent[0].source, undefined);
});

test('same link routes to the agent named on the message', async () => {
  const sent = [];
  const replies = {};
  const make = (id) => ({
    name: id,
    reply: async (text) => {
      replies[id] = (replies[id] || 0) + 1;
      return `${id} 收到 ${text}`;
    }
  });
  const registry = new AgentRegistry([
    { id: 'dsh', name: 'DSH', icon: 'dsh', dialogue: make('dsh'), agent: make('dsh') },
    { id: 'codex', name: 'Codex', icon: 'codex', dialogue: make('codex'), agent: make('codex') }
  ]);
  const link = {
    send: async (text, attachments, source, agentId) => sent.push({ text, agent: agentId }),
    download: async () => ({ buffer: Buffer.from(''), name: 'file', mime: 'text/plain' })
  };
  const chat = new ChatService(registry, null, null);
  chat.attach(link);
  await chat.handle(message('你好', 'a1', 'codex'));
  await chat.handle(message('你好', 'a2', 'dsh'));
  assert.deepEqual(sent, [
    { text: 'codex 收到 你好', agent: 'codex' },
    { text: 'dsh 收到 你好', agent: 'dsh' }
  ]);
  assert.equal(registry.get('codex').name, 'Codex');
  assert.deepEqual(registry.list().map((item) => item.id), ['dsh', 'codex']);
});

test('voice keeps the selected agent and shares its existing chat dialogue', async () => {
  const calls = [];
  const backend = id => ({ name: id, reply: async text => { calls.push({ id, text }); return `${id}回复`; } });
  const registry = new AgentRegistry(['dsh', 'codex'].map(id => {
    const dialogue = backend(id);
    return { id, name: id, icon: id, dialogue, agent: dialogue };
  }));
  const chat = new ChatService(registry);
  chat.attach({ send: async () => {} });
  await chat.handle(message('已有聊天', 'text', 'codex'));
  assert.equal(await chat.voiceTurn('继续这个话题', 'codex'), 'codex回复');
  assert.deepEqual(calls.map(item => item.id), ['codex', 'codex']);
  await assert.rejects(chat.voiceTurn('不能转发到其他 Agent', 'removed'), /停用或不存在/);
  assert.equal(calls.length, 2);
});
