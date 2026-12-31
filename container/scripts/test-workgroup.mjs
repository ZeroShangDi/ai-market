import protocol from '../../plugins/conversation-router/scope.cjs';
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

function historyRecords(rows) {
  const record = rows.find(row => row.role === 'assistant' && row.content.includes('\n['));
  assert.ok(record, 'missing history envelope');
  return JSON.parse(record.content.slice(record.content.indexOf('\n') + 1));
}

test('paired phone and desktop share the workgroup, route once and keep private history separate', async () => {
  // Dialogue, delegation and read turns are scripted independently of their wording.
  const decisions = ['delegate','answer','answer','delegate','answer','read','read',
    'delegate','answer','delegate','answer','delegate'];
  const waiting = [false,false,false,true,false,false,false];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workgroup-'));
  const calls = [], contexts = [];
  let archivedId, archivedAgent = 'a';
  const entries = ['a','b'].map(id => ({
    id, name: '同名', icon: '', state: 'ready',
    agent: { name: 'cmb', reply: async (payload, files, meta) => {
      const text = payload;
      if (text==='查目录') await meta.onAccepted();
      calls.push([id,text]);
      if (text === '测试审批') {
        const answer = await meta.onPrompt({ kind:'approval',id:'fixture',title:'无操作确认',reason:'仅供测试' },meta.signal);
        return answer.decision === 'decline' ? '已拒绝，未执行' : '异常允许';
      }
      if (text === '查目录') {
        await meta.onAccepted();
        for (let i=0;i<100 && !server.messagesAfter(0).some(m=>m.source?.reason==='acknowledgement');i++) await delay(10);
      }
      if (text === '查长报告') return '开头' + '📁'.repeat(2600) + '。请提供项目名？';
      return '目录为空'; } },
    dialogue: { name: 'llm', request: async (rows, tools) => {
      const last = rows.at(-1);
      if (rows[0].content === protocol.prompt) return {content:JSON.stringify({operation:'plan',members:[]})};
      if (rows[0].content === protocol.questionPrompt) return {content:JSON.stringify({waiting:waiting.shift()})};
      if (last.role === 'tool') return { content: JSON.stringify(rows.at(-3).content==='查长报告'?{state:'needs_input'}:{state:'reported',text:last.content}) };
      contexts.push(rows);
      const decision = decisions.shift();
      assert.ok(decision, 'unexpected planner request');
      if (decision === 'read') {
        const ids = tools?.find(t => t.function.name === 'query_agent')?.function.parameters.properties.taskId?.enum;
        if (!ids?.includes(archivedId)) return { content:'缺少任务索引' };
        return { tool_calls:[{ id:'find', type:'function', function:{name:'query_agent',
          arguments:JSON.stringify({agentId:archivedAgent,taskId:archivedId,query:'status'})} }] };
      }
      if (decision === 'delegate') return { tool_calls: [{
        id:'c', type:'function', function:{ name:'call_agent', arguments: JSON.stringify({ message:last.content }) }
      }] };
      return { content:'{"state":"reported","text":"总控回答"}' };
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
    const fresh = new ChatService(registry);
    fresh.attach(client);
    await fresh.voiceTurn('上一轮谁回答了','a');
    const rows = contexts.at(-1);
    assert.deepEqual(rows.filter(row => row.role === 'user').map(row=>row.content), ['上一轮谁回答了']);
    assert.equal(historyRecords(rows).filter(row=>row.window==='@workgroup' && row.sender==='用户' && row.text==='各自检查').length,1);
    for (const answer of answers) assert.ok(historyRecords(rows).some(row => row.task === answer.source.taskId && row.sender === answer.source.memberId));
    archivedId = answers.find(m => m.source.memberId === 'a').source.taskId;
    await fresh.handle({ id:'lookup', seq:broadcast.at(-1).seq + 1, agent:'@workgroup', direction:'in',
      mentions:['@coordinator'], text:'回查群发任务', type:'text', at:Date.now() });
    const lastReply = server.messagesAfter(0).at(-1);
    assert.match(lastReply.text,/历史回执/);
    assert.match(lastReply.text,/目录为空/);
    assert.equal(calls.length,3);
    assert.ok(page.messages.some(m=>m.source?.reason==='acknowledgement' && m.source.taskStatus==='completed'));
    archivedId = replies[0].source.taskId;
    archivedAgent = 'b';
    await fresh.handle({ id:'lookup-b', seq:lastReply.seq + 1, agent:'@workgroup', direction:'in',
      mentions:['@coordinator'], text:'回查群发任务', type:'text', at:Date.now() });
    const archived = server.messagesAfter(0).at(-1);
    assert.match(archived.text,/目录为空/);
    assert.doesNotMatch(archived.text,/已接收，正在处理。/);
    assert.equal(calls.length,3);
    await request('desktop/messages',{...group,text:'查长报告',clientId:'fixture-long'});
    for (let i=0;i<100 && !server.messagesAfter(0).some(m=>m.source?.taskStatus==='waiting');i++) await delay(25);
    for (const page of [await request('desktop/messages'),await request('messages?agent=%40workgroup',undefined,token)]) {
      const waiting = page.messages.find(m=>m.source?.taskStatus==='waiting');
      assert.ok(waiting.text.startsWith('开头') && waiting.text.endsWith('请提供项目名？'));
      assert.ok(waiting.text.length <= 4000 && waiting.text.isWellFormed());
    }
    await fresh.voiceTurn('最后问了什么','a');
    const record = historyRecords(contexts.at(-1)).find(row=>row.window==='@workgroup' && row.text.startsWith('开头'));
    assert.ok(record.text.endsWith('请提供项目名？'));
    fresh.stop();
    await request('desktop/messages',{...group,text:'测试审批',clientId:'fixture-prompt'});
    for (let i=0;i<100 && !server.messagesAfter(0).some(m=>m.type==='approval');i++) await delay(25);
    const approval = server.messagesAfter(0).find(m=>m.type==='approval');
    assert.equal(approval.agent,'@workgroup');
    await request('messages',{...group,mentions:['@coordinator'],text:'继续',clientId:'fixture-continue'},token);
    for (let i=0;i<100 && !server.messagesAfter(approval.seq).some(m=>m.source?.reason==='bound-prompt');i++) await delay(25);
    assert.ok(server.messagesAfter(approval.seq).some(m=>m.source?.reason==='bound-prompt'));
    await request('desktop/messages',{...group,mentions:['@coordinator'],text:'让 b 继续',clientId:'fixture-named'});
    for (let i=0;i<100 && server.messagesAfter(approval.seq).filter(m=>m.source?.reason==='bound-prompt').length<2;i++) await delay(25);
    assert.equal(server.messagesAfter(approval.seq).filter(m=>m.source?.reason==='bound-prompt').length,2);
    assert.equal(approval.status,'pending');
    await request('desktop/approvals/decision',{agent:'@workgroup',id:approval.approvalId,decision:'deny'});
    for (let i=0;i<100 && !server.messagesAfter(approval.seq).some(m=>m.text==='已拒绝，未执行');i++) await delay(25);
    assert.ok(server.messagesAfter(approval.seq).some(m=>m.text==='已拒绝，未执行' && m.source.memberId==='b'));
    assert.equal(calls.length,5);
    await request('messages',{agent:'@coordinator',text:'您好',clientId:'solo'},token);
    for (let i=0;i<100 && !server.messagesAfter(0).some(m=>m.agent==='@coordinator' && m.direction==='out');i++) await delay(25);
    const solo = await request('messages?agent=%40coordinator',undefined,token);
    assert.deepEqual(solo.messages.map(row=>row.text),['您好','总控回答']);
    await request('messages',{...group,mentions:['a','b'],text:'@a @b 请检查',clientId:'multi'},token);
    for(let i=0;i<100 && calls.length<7;i++) await delay(25);
    assert.deepEqual(decisions, []);
    assert.deepEqual(calls.slice(5).sort(),[['a','@a @b 请检查'],['b','@a @b 请检查']]);
  } finally {
    chat.stop();
    await client.stop();
    await server.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
