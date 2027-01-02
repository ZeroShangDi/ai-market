import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContextSession } from '../dist/context-session.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('fixed time and size segments survive restart and merge voice with persisted windows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-session-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const open = () => new ContextSession(join(dir,'state'), {capacity:6,duration:10});
  const row = (at,content) => ({at,id:content,role:'user',content});
  const text = [row(1,'aa'),row(2,'bb')];
  const session = open();
  session.select(text,2);
  session.rememberVoice([{role:'assistant',content:'cc'}],3);
  const read = now => open().select(text,now).map(r=>r.content);
  assert.deepEqual(read(3),['aa','bb','cc']);
  text.push(row(4,'dd'));
  assert.deepEqual(read(4),['dd']);
  assert.deepEqual(read(13),['dd']);
  assert.deepEqual(read(14),[]);
  assert.deepEqual(read(15),[]);
});

test('automatic live calls cannot replay expired client-side context', async () => {
  const { ChatService } = await import('../dist/chat.js');
  const { AgentRegistry } = await import('../dist/agents.js');
  let messages;
  const chat = new ChatService(new AgentRegistry([{id:'a',name:'a',
    dialogue:{ name:'llm', request:async rows => { messages = rows; return {content:'好的'}; } }
  }]));
  await chat.voiceTurn('第一轮','a');
  await chat.voiceTurn('第二轮','a',undefined,undefined,'call',[{role:'user',content:'已过期'}]);
  assert.deepEqual(messages.slice(1).map(m=>m.content),['第二轮'], 'without an authenticated record store, never import another call or client replay');
});
