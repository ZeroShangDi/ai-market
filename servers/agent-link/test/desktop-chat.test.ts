import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPhoneLink } from '../src/index.js';

it('desktop identity works without pairing, persists shared messages, scopes retries and binds pending answers', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-chat-'));
  let accepted = 0;
  const options = { dataDir, port: 0, host: '127.0.0.1', agents: [{ id: 'codex', name: 'Codex', icon: 'codex' }, { id: 'claude', name: 'Claude', icon: 'claude' }], onMessage: () => { accepted++; } };
  let link = createPhoneLink(options);
  try {
    let info = await link.start();
    const request = (route: string, body?: unknown, token = info.hostToken) => fetch(`${info.baseUrl}/api/${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect((await request('desktop/messages', undefined, 'wrong')).status).toBe(401);
    expect((await request('host/send', { agent: 'codex', text: 'background reply before desktop opens' })).status).toBe(200);
    expect((await request('messages')).status).toBe(401);
    expect((await request('desktop/host/unpair', {})).status).toBe(404);
    const send = (agent: string) => request('desktop/messages', { agent, text: 'hello', clientId: 'same-id' });
    expect((await send('codex')).status).toBe(200);
    await send('codex'); await send('claude');
    expect(accepted).toBe(2);
    expect(link.messagesAfter(0).filter(m => m.direction === 'in')).toHaveLength(2);
    expect((await request('host/send', { agent: 'codex', text: 'reply' })).status).toBe(200);
    const approval = link.requestApproval({ agent: 'codex', title: '确认操作' });
    const pending = link.messagesAfter(0).find(m => m.type === 'approval')!;
    expect((await request('desktop/approvals/decision', { agent: 'claude', id: pending.approvalId, decision: 'allow' })).status).toBe(404);
    expect((await request('desktop/approvals/decision', { agent: 'codex', id: pending.approvalId, decision: 'deny' })).status).toBe(200);
    await expect(approval).resolves.toBe('deny');
    expect(link.messagesAfter(0).find(m => m.type === 'approval-result')?.agent).toBe('codex');
    expect((await request('desktop/approvals/decision', { agent: 'codex', id: pending.approvalId, decision: 'allow' })).status).toBe(404);
    const question = link.requestQuestion({ agent: 'claude', questions: [{ id: 'q1', question: '怎么做？' }] });
    const q = link.messagesAfter(0).find(m => m.type === 'question')!;
    expect((await request('desktop/questions/answer', { agent: 'claude', id: q.requestId, answers: [{ id: 'q1', selected: [], custom: '继续' }] })).status).toBe(200);
    await expect(question).resolves.toEqual({ answers: [{ id: 'q1', selected: [], custom: '继续' }] });
    // A saved pending prompt must never become actionable after server restart.
    const orphan = link.requestApproval({ agent: 'codex', title: '重启前待办' }); void orphan;
    await link.stop(); link = createPhoneLink(options); info = await link.start();
    const history = await (await request('desktop/messages')).json();
    expect(history.messages.find((m: { title: string }) => m.title === '重启前待办').status).toBe('expired');
    expect(history.messages.some((m: { text: string }) => m.text === 'reply')).toBe(true);
    const group = { agent:'@workgroup', text:'检查', clientId:'group-1', mentions:['codex'] };
    for (const mentions of [['missing'],['codex','codex'],['@all','claude'],['codex','missing'],null]) {
      expect((await request('desktop/messages', { ...group, mentions })).status).toBe(409);
    }
    expect((await request('desktop/messages', group)).status).toBe(200);
    expect(link.messagesAfter(0, '@workgroup')[0].mentions).toEqual(['codex']);
    const payload = new URL(info.payload);
    const paired = await (await request('pair/claim', { code: payload.searchParams.get('c'), secret: payload.searchParams.get('s'), deviceName: 'phone' })).json();
    expect((await request('desktop/messages', undefined, paired.token)).status).toBe(401);
    expect((await request('messages', { ...group, clientId:'group-2', mentions:[] }, paired.token)).status).toBe(200);
    expect(link.messagesAfter(0, '@workgroup')).toHaveLength(2);
    expect((await request('messages', { ...group, clientId:'multi', mentions:['codex','claude'],recipients:['fake'] }, paired.token)).status).toBe(200);
    expect(link.messagesAfter(0,'@workgroup').at(-1)?.recipients).toEqual(['codex','claude']);
    const phoneHistory = await (await request('messages', undefined, paired.token)).json();
    expect(phoneHistory.messages.some((m: { text: string }) => m.text === 'reply')).toBe(true);
    expect((await request('desktop/voice/session', { agent: 'codex' })).status).toBe(503);
  } finally { await link.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

it('ignores duplicate or late processing notices only for the same window, task and member', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-order-'));
  const options = { dataDir, port:0, host:'127.0.0.1' };
  let link = createPhoneLink(options);
  try {
    let {baseUrl,hostToken} = await link.start();
    const send = async (taskId: string, taskStatus: string, memberId='a', agent='@workgroup') => {
      const response = await fetch(baseUrl + '/api/host/send', {
        method:'POST', headers:{Authorization:'Bearer ' + hostToken,'Content-Type':'application/json'},
        body:JSON.stringify({agent,text:taskStatus,source:{target:'agent',taskId,memberId,taskStatus,
          reason:taskStatus === 'processing' ? 'acknowledgement' : 'fc-call'}})
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    for (const status of ['completed','failed','interrupted','waiting']) {
      const result = await send(status,status);
      const late = await send(status,'processing');
      expect(late.id).toBe(result.id);
    }
    const first = await send('new','processing');
    expect((await send('new','processing')).id).toBe(first.id);
    const completed = await send('new','completed');
    await link.stop();
    link = createPhoneLink(options);
    ({baseUrl,hostToken} = await link.start());
    expect((await send('new','processing')).id).toBe(completed.id);
    await send('new','processing','b');
    await send('new','processing','a','a');
    const history = await (await fetch(baseUrl + '/api/host/chat-records', {
      headers:{Authorization:'Bearer ' + hostToken}
    })).json();
    expect(history.messages.slice(-4).map((m: any)=>m.source.taskStatus))
      .toEqual(['processing','completed','processing','processing']);
    expect(link.messagesAfter(0).slice(-4).map(m=>m.source?.taskStatus))
      .toEqual(['completed','completed','processing','processing']);
    expect(link.messagesAfter(0).map(m=>m.text)).toEqual([
      'completed','failed','interrupted','waiting','processing','completed','processing','processing'
    ]);
  } finally {
    await link.stop();
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
});
