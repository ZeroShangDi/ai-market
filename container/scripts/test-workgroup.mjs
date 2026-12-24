import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createPhoneLink } from '../../servers/agent-link/dist/index.js';
import { ChatService } from '../../servers/agent-hub/dist/chat.js';
import { AgentRegistry } from '../../servers/agent-hub/dist/agents.js';
import { AgentLinkClient } from '../../servers/agent-hub/dist/agent-link.js';

test('paired phone and desktop share the workgroup, route once and keep private history separate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workgroup-'));
  const calls = [], contexts = [];
  const entries = ['a','b'].map(id => ({
    id, name: '同名', icon: '', state: 'ready',
    agent: { name: 'cmb', reply: async text => { calls.push([id,text]); return '目录为空'; } },
    dialogue: { name: 'llm', request: async (rows, tools) => {
      const last = rows.at(-1);
      if (last.role === 'tool') return { content: last.content };
      contexts.push(rows);
      if (last.content === '查目录' && tools && !tools[0].function.parameters.properties.agentId) return { tool_calls: [{
        id:'c', type:'function', function:{ name:'call_agent', arguments: JSON.stringify({ message:last.content }) }
      }] };
      return { content:'总控回答' };
    } }
  }));
  const registry = new AgentRegistry(entries);
  const server = createPhoneLink({ dataDir:dir, port:0, host:'127.0.0.1', agents:registry.list() });
  const info = await server.start();
  const chat = new ChatService(registry);
  const client = new AgentLinkClient({ ...info, cursorFile:path.join(dir,'cursor.json'), onMessage: m => chat.handle(m) });
  chat.attach(client);
  client.start();
  async function request(route, data, token = info.hostToken) {
    const res = await fetch(info.baseUrl+'/api/'+route,{ method:data?'POST':'GET',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}, body:JSON.stringify(data) });
    assert.equal(res.status,200,route);
    return res.json();
  }
  try {
    const url = new URL(info.payload);
    const {token} = await request('pair/claim',{code:url.searchParams.get('c'),secret:url.searchParams.get('s'),deviceName:'fixture'});
    assert.equal((await request('desktop/link/status')).workgroup,true);
    const group = {agent:'@workgroup',mentions:['b'],text:'查目录',clientId:'fixture-1'};
    await request('messages', group, token);
    await request('messages', group, token);
    for (let i=0;i<100 && !server.messagesAfter(0).some(m=>m.text==='目录为空');i++) await delay(25);
    const page = await request('desktop/messages');
    const replies = page.messages.filter(m=>m.text==='目录为空');
    assert.equal(replies.length,1);
    assert.equal(replies[0].agent,'@workgroup');
    assert.equal(replies[0].source.memberId,'b');
    assert.deepEqual(calls,[['b','查目录']]);
    assert.equal((await request('messages?agent=b',undefined,token)).messages.length,0);
    await chat.voiceTurn('刚才的结果是什么','a',undefined,undefined,'call');
    assert.ok(contexts.at(-1).some(row=>row.content.includes('目录为空')));
    await request('desktop/messages',{...group,mentions:[],clientId:'fixture-2'});
    for (let i=0;i<100 && !server.messagesAfter(0).some(m=>m.text==='总控回答');i++) await delay(25);
    const phonePage = await request('messages?agent=%40workgroup',undefined,token);
    assert.ok(phonePage.messages.some(m=>m.text==='总控回答' && m.source.target==='direct'));
    assert.equal(calls.length,1);
    const all = { ...group, mentions:['@all'], clientId:'fixture-3', recipients:['forged'], text:'各自检查' };
    await request('desktop/messages', all);
    await request('desktop/messages', all);
    for (let i=0;i<100 && server.messagesAfter(0).filter(m=>m.source?.reason==='group-all').length<2;i++) await delay(25);
    const broadcast = (await request('messages?agent=%40workgroup',undefined,token)).messages;
    const answers = broadcast.filter(m=>m.source?.reason==='group-all');
    assert.deepEqual(answers.map(m=>m.source.memberId).sort(), ['a','b']);
    assert.equal(new Set(answers.map(m=>m.source.taskId)).size,2);
    assert.deepEqual(calls.slice(1).sort(),[['a','各自检查'],['b','各自检查']]);
    assert.equal(broadcast.filter(m=>m.text==='各自检查').length,1);
  } finally {
    chat.stop();
    await client.stop();
    await server.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
