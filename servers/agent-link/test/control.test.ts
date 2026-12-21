import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createPhoneLink } from '../src/index.js';

async function fixture(realPhone = false) {
 const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-control-'));
 const link = createPhoneLink({ dataDir, port: 0, host: '127.0.0.1' });
 const info = await link.start(), pairUrl = new URL(info.payload);
 const pair = await (await fetch(info.baseUrl + '/api/pair/claim', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:pairUrl.searchParams.get('c'),secret:pairUrl.searchParams.get('s'),deviceName:'control-test'})})).json();
 const host = {Authorization:`Bearer ${info.hostToken}`,'Content-Type':'application/json'};
 const post = async (endpoint:string, body:any, headers=host) => { const r=await fetch(info.baseUrl+'/api/host/control/'+endpoint,{method:'POST',headers,body:JSON.stringify(body)});return {status:r.status,body:await r.json()}; };
 const ws = new WebSocket(info.baseUrl.replace('http:','ws:')+'/api/control/socket',{headers:{Authorization:`Bearer ${pair.token}`}});
 await new Promise<void>((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)});
 const ready = new Promise<void>(resolve=>ws.once('message',()=>resolve()));
 let session: any, dispatches = 0;
 if (realPhone) {
  const { ControlSession } = await import('../../../applications/call-phone-uni/src/modules/mobile-control/transport/session.mjs');
  const { dispatchRuntimeCall } = await import('../../../applications/call-phone-uni/src/modules/mobile-control/runtime/calls.mjs');
  const runtime = { execute: async (action: any) => { dispatches++; return { status: 'completed', verified: false, data: { operation: action.operation, nodes: [{ nodeRef: 'n:0' }] } }; }, stop() {}, async close() {} };
  const accepted = new Set<string>();
  session = new ControlSession({ deviceId: 'phone', epoch: 'epoch1', runtime, capabilities: ['observe'], dispatch: dispatchRuntimeCall,
    send: (value: any) => ws.send(JSON.stringify(value)), scope: 'test-desktop', checkpoint: (id: string) => { if (accepted.has(id)) return false; accepted.add(id); return true; } });
  ws.on('message', bytes => { void session.receive(JSON.parse(bytes.toString())); });
  ws.send(JSON.stringify(session.hello()));
 } else ws.send(JSON.stringify({type:'hello',deviceId:'phone',epoch:'epoch1',capabilities:['observe','click']}));
 await ready;
 const command = (id:string) => ({requestId:id,deviceId:'phone',deviceEpoch:'epoch1',expiresAt:new Date(Date.now()+10000).toISOString(),call:{operation:'action',action:{operation:'observe',arguments:{}}}});
 return {link,info,pair,ws,post,command,dataDir,dispatches:()=>dispatches,close:async()=>{ws.terminate();await link.stop();fs.rmSync(dataDir,{recursive:true,force:true});}};
}
it('authenticated control runs through actual websocket and duplicate IDs never repeat actions',async()=>{
 const f=await fixture();let executions=0;
 try {
  f.ws.on('message',bytes=>{const message=JSON.parse(bytes.toString());if(message.type!=='execute')return;executions++;f.ws.send(JSON.stringify({type:'result',requestId:message.requestId,deviceEpoch:message.deviceEpoch,result:{status:'completed',verified:true,data:{test:'observed'}}}));});
  const command=f.command('one');
  expect((await f.post('execute',command,{Authorization:`Bearer ${f.pair.token}`,'Content-Type':'application/json'})).status).toBe(401);
  const first=await f.post('execute',command);expect(first.body.result.status).toBe('completed');expect(first.body.result.verified).toBe(false);
  expect((await f.post('execute',command)).body).toEqual(first.body);expect(executions).toBe(1);
  expect((await f.post('execute',{...command,call:{operation:'waitFor'}})).body.result.error.code).toBe('REQUEST_CONFLICT');
  expect((await f.post('execute',{...f.command('stale'),deviceEpoch:'old'})).body.result.error.code).toBe('STALE_DEVICE_EPOCH');
 } finally {await f.close();}
});
it('disconnect makes accepted work unknown and keeps the accepted ID checkpoint',async()=>{
 const f=await fixture();
 try {
  const command=f.command('disconnect');
  f.ws.once('message',()=>f.ws.terminate());
  expect((await f.post('execute',command)).body.result.error.code).toBe('PHONE_DISCONNECTED');
  expect((await f.post('execute',command)).body.result.status).toBe('unknown');
  const journal=JSON.parse(fs.readFileSync(path.join(f.dataDir,'control-receipts.json'),'utf8'));
  expect(journal[0].requestId).toBe('disconnect');expect(JSON.stringify(journal)).not.toContain('observe');
 } finally {await f.close();}
});
it('cancellation reaches phone and explicit queued cancellation result settles the original request',async()=>{
 const f=await fixture();let received!:()=>void;const dispatched=new Promise<void>(resolve=>received=resolve);
 try {
  f.ws.on('message',bytes=>{const m=JSON.parse(bytes.toString());if(m.type==='execute')received();if(m.type==='cancel')f.ws.send(JSON.stringify({type:'result',requestId:m.requestId,deviceEpoch:m.deviceEpoch,result:{status:'failed',verified:false,error:{code:'CANCELLED'}}}));});
  const pending=f.post('execute',f.command('cancel'));await dispatched;
  expect((await f.post('cancel',{requestId:'cancel'})).body.ok).toBe(true);
  expect((await pending).body.result.error.code).toBe('CANCELLED');
 } finally {await f.close();}
});
it('phone token cannot be omitted and unpair revokes an already connected socket',async()=>{
 const f=await fixture();
 try {
  const code = await new Promise<number>(resolve=>{
    const ws=new WebSocket(f.info.baseUrl.replace('http:','ws:')+'/api/control/socket');
    ws.on('unexpected-response',(_req,res)=>{resolve(res.statusCode || 0);res.resume();ws.terminate();});ws.on('error',()=>{});
  });expect(code).toBe(401);
  const closed=new Promise<void>(resolve=>f.ws.once('close',()=>resolve()));
  const response=await fetch(f.info.baseUrl+'/api/host/unpair',{method:'POST',headers:{Authorization:`Bearer ${f.info.hostToken}`,'Content-Type':'application/json'},body:'{}'});
  expect(response.status).toBe(200);await closed;
  expect((await f.post('execute',f.command('after-unpair'))).body.result.error.code).toBe('PHONE_OFFLINE');
 } finally {await f.close();}
});

it('real phone ControlSession accepts server execute envelope through actual WS and Runtime dispatcher', async () => {
 const f = await fixture(true);
 try {
  const command = f.command('phone-session-integration');
  const response = await f.post('execute', command);
  expect(response.body.result).toEqual({ status: 'completed', verified: false, data: { operation: 'observe', nodes: [{ nodeRef: 'n:0' }] } });
  expect(f.dispatches()).toBe(1);
  expect((await f.post('execute', command)).body).toEqual(response.body);
  expect(f.dispatches()).toBe(1);
 } finally { await f.close(); }
});

it('valid JSON primitives are rejected without crashing the control service', async () => {
 const f = await fixture();
 try {
  const closed = new Promise<number>(resolve => f.ws.once('close', code => resolve(code)));
  f.ws.send('null');
  expect(await closed).toBe(1008);
  expect((await f.post('execute', f.command('after-invalid-frame'))).body.result.error.code).toBe('PHONE_OFFLINE');
 } finally { await f.close(); }
});

it('large receipt data is evicted while accepted request IDs still prevent replay', async () => {
 const f = await fixture(); let executions = 0;
 try {
  f.ws.on('message', bytes => {
   const message = JSON.parse(bytes.toString()); if (message.type !== 'execute') return;
   executions++;
   f.ws.send(JSON.stringify({type:'result',requestId:message.requestId,deviceEpoch:message.deviceEpoch,result:{status:'completed',data:{base64:'x'.repeat(5*1024*1024)}}}));
  });
  const command = f.command('large-result');
  expect((await f.post('execute', command)).body.result.status).toBe('completed');
  expect((await f.post('execute', command)).body.result.error.code).toBe('RECEIPT_DATA_EVICTED');
  expect(executions).toBe(1);
 } finally { await f.close(); }
});

it('rejects request IDs the phone cannot accept without journaling or dispatching', async () => {
 const f = await fixture(true);
 try {
  expect((await f.post('cancel', null)).body).toEqual({ ok: false, error: 'INVALID_REQUEST' });
  for (const requestId of ['contains spaces', 'x'.repeat(129), 123]) {
   const execution = await f.post('execute', { ...f.command('shape'), requestId });
   expect(execution.body.result).toEqual({
    status: 'failed', verified: false, error: { code: 'INVALID_REQUEST' }
   });
   const cancellation = await f.post('cancel', { requestId });
   expect(cancellation.status).toBe(200);
   expect(cancellation.body).toEqual({ ok: false, error: 'INVALID_REQUEST' });
  }
  expect(f.dispatches()).toBe(0);
  expect(fs.existsSync(path.join(f.dataDir, 'control-receipts.json'))).toBe(false);

  const validId = 'request:part-1._';
  expect((await f.post('cancel', { requestId: validId })).body).toEqual({ ok: false, error: 'REQUEST_NOT_FOUND' });
  expect((await f.post('execute', f.command(validId))).body.result.status).toBe('completed');
  expect((await f.post('cancel', { requestId: validId })).body).toMatchObject({ ok: true, settled: true });
  expect(f.dispatches()).toBe(1);
 } finally { await f.close(); }
});
