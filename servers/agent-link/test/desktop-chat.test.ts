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
    const send = async (taskId: string, taskStatus: string, memberId='a', agent='@workgroup', recovery=false) => {
      const response = await fetch(baseUrl + '/api/host/send', {
        method:'POST', headers:{Authorization:'Bearer ' + hostToken,'Content-Type':'application/json'},
        body:JSON.stringify({agent,text:taskStatus,source:{target:'agent',taskId,memberId,taskStatus,
          reason:recovery ? 'restart-recovery' : taskStatus === 'processing' ? 'acknowledgement' : 'fc-call'}})
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    for (const status of ['completed','failed','interrupted','waiting']) {
      const result = await send(status,status);
      const late = await send(status,'processing');
      expect(late.id).toBe(result.id);
      expect((await send(status,'interrupted','a','@workgroup',true)).id).toBe(result.id);
    }
    const first = await send('new','processing');
    expect((await send('new','processing')).id).toBe(first.id);
    const completed = await send('new','completed');
    await link.stop();
    link = createPhoneLink(options);
    ({baseUrl,hostToken} = await link.start());
    expect((await send('new','interrupted','a','@workgroup',true)).id).toBe(completed.id);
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
    const notice = await send('new','interrupted','b','@workgroup',true);
    expect((await send('new','interrupted','b','@workgroup',true)).id).toBe(notice.id);
    expect(link.messagesAfter(0).at(-1)?.source).toMatchObject({memberId:'b',taskStatus:'interrupted'});
    expect(link.messagesAfter(0).length).toBe(9);
  } finally {
    await link.stop();
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
});

it('dedicated query endpoint preserves intent and refuses invalid operations without enqueueing', async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'read-only-'));
  const link=createPhoneLink({dataDir:dir,port:0,host:'127.0.0.1',agents:[{id:'a',name:'A',icon:'a'}]});
  try {
    const {baseUrl,hostToken}=await link.start();
    const send=(query:string)=>fetch(baseUrl+'/api/desktop/query',{method:'POST',
      headers:{Authorization:'Bearer '+hostToken,'Content-Type':'application/json'},
      body:JSON.stringify({agent:'@workgroup',mentions:['@all'],query})});
    expect((await send('run')).status).toBe(400);
    expect(link.messagesAfter(0)).toHaveLength(0);
    expect((await send('status')).status).toBe(200);
    expect(link.messagesAfter(0)).toMatchObject([{query:'status',recipients:['a']}]);
  } finally {await link.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

it('phone and desktop stop only the execution identified by a live group receipt',async()=>{
  const {createServer}=await import('node:http');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'group-stop-'));
  const requests:unknown[]=[];
  const hub=createServer(async(req,res)=>{
    if (req.headers.authorization!=='Bearer stop-secret'||req.url!=='/api/host/stop-turn') {
      res.writeHead(401).end();return;
    }
    let text='';
    for await(const chunk of req) text+=chunk;
    requests.push(JSON.parse(text));
    res.end(JSON.stringify({ok:requests.length===1}));
  });
  await new Promise<void>(resolve=>hub.listen(0,'127.0.0.1',resolve));
  const previous=[process.env.LINK_STOP_TOKEN,process.env.LINK_HUB_PORT];
  process.env.LINK_STOP_TOKEN='stop-secret';
  process.env.LINK_HUB_PORT=String((hub.address() as {port:number}).port);
  const link=createPhoneLink({dataDir:dir,port:0,host:'127.0.0.1',agents:[{id:'a',name:'A',icon:'a'}]});
  try {
    const {baseUrl,hostToken,payload}=await link.start();
    const post=(path:string,body:unknown,token=hostToken)=>fetch(baseUrl+'/api/'+path,{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)
    });
    const url=new URL(payload);
    const {token}=await (await post('pair/claim',{code:url.searchParams.get('c'),secret:url.searchParams.get('s'),deviceName:'mobile'})).json();
    const receipt=async(agent:string,memberId:string,taskStatus='processing')=>{
      const response=await post('host/send',{agent,text:'accepted',source:{target:'agent',taskId:'batch:'+memberId,memberId,
        reason:taskStatus==='processing'?'acknowledgement':'fc-call',taskStatus}});
      return {receiptId:(await response.json()).id};
    };
    const a=await receipt('@workgroup','a'), b=await receipt('@workgroup','b'), privateRow=await receipt('a','a');
    expect((await post('group/stop',a,'bad')).status).toBe(401);
    expect((await post('desktop/group/stop',a,token)).status).toBe(401);
    expect((await post('group/stop',{...a,memberId:'b'},token)).status).toBe(400);
    expect((await post('desktop/group/stop',privateRow)).status).toBe(409);
    await receipt('@workgroup','b','completed');
    expect((await post('group/stop',b,token)).status).toBe(409);
    expect(requests).toEqual([]);
    expect((await post('group/stop',a,token)).status).toBe(200);
    expect((await post('desktop/group/stop',a)).status).toBe(409);
    expect(requests).toEqual(Array(2).fill({agent:'@workgroup',id:'batch:a',memberId:'a'}));
  } finally {
    for (const [i,key] of ['LINK_STOP_TOKEN','LINK_HUB_PORT'].entries()) {
      if(previous[i]===undefined) delete process.env[key]; else process.env[key]=previous[i];
    }
    await link.stop();
    hub.closeAllConnections();
    await new Promise<void>(resolve=>hub.close(()=>resolve()));
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

it('receipt queries bind the server task and refuse foreign windows, members and reused client ids',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'receipt-query-'));
  const link=createPhoneLink({dataDir:dir,port:0,host:'127.0.0.1',agents:['a','b'].map(id=>({id,name:id,icon:id}))});
  try {
    const {baseUrl,hostToken}=await link.start();
    const post=(route:string,data:unknown)=>fetch(baseUrl+'/api/'+route,{method:'POST',
      headers:{Authorization:'Bearer '+hostToken,'Content-Type':'application/json'},body:JSON.stringify(data)});
    const receipt=async(id:string)=>(await (await post('host/send',{agent:'@workgroup',text:'处理中',
      source:{target:'agent',taskId:id,taskStatus:'processing',memberId:'a',reason:'acknowledgement'}})).json()).id;
    const first=await receipt('batch:a'),second=await receipt('later:a');
    const query={agent:'@workgroup',mentions:['a'],clientId:'check',query:'status',receiptId:first};
    for(const mentions of [['b'],['@all'],['@coordinator']])
      expect((await post('desktop/query',{...query,mentions})).ok).toBe(false);
    expect((await post('desktop/query',{...query,agent:'a',mentions:undefined})).status).toBe(409);
    expect((await post('desktop/messages',{...query,text:'执行'})).status).toBe(400);
    expect((await post('desktop/query',{...query,queryTask:{id:'bogus'}})).status).toBe(200);
    expect((await post('desktop/query',{...query,receiptId:second})).status).toBe(409);
    expect(link.messagesAfter(0).filter(m=>m.direction==='in')).toMatchObject([
      {query:'status',queryTask:{id:'batch:a',status:'processing'},mentions:['a']}
    ]);
  } finally {await link.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

it('bounded history search stays host-only and excludes the requesting input',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'context-host-'));
  const link=createPhoneLink({dataDir:dir,port:0,host:'127.0.0.1',agents:[{id:'a',name:'A',icon:'a'}]});
  try {
    const {baseUrl,hostToken}=await link.start();
    const post=(path:string,body:unknown,token=hostToken)=>fetch(baseUrl+'/api/'+path,{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)
    });
    for(const text of ['代号一','更正为二','查询代号']) await post('desktop/messages',{agent:'a',text});
    const pathName='host/chat-records';
    const query={keyword:'代号',hits:1,following:2,spanMs:900000,before:3};
    expect((await post(pathName,query,'wrong')).status).toBe(401);
    expect((await post(pathName,{...query,hits:500})).status).toBe(400);
    const response=await post(pathName,query);
    expect(response.status).toBe(200);
    expect((await response.json()).messages.map((m:any)=>m.text)).toEqual(['代号一','更正为二']);
  } finally {await link.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
