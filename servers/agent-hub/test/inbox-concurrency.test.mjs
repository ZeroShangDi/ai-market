import {narrate,narrated,eventOf,isEvent} from './event-model.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentLinkClient } from '../dist/agent-link.js';
import { ChatService } from '../dist/chat.js';
import { AgentRegistry } from '../dist/agents.js';
import { TurnRouter, RuleTextIntentRouter } from '../dist/routing/index.js';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function until(check) { for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(r => setTimeout(r, 5)); } assert.fail('condition not reached'); }
const message = (seq, text) => ({ id: `m${seq}`, seq, direction: 'in', text, agent: 'codex', at: Date.now() });

async function fixture(run, initial = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-concurrent-'));
  const cursorFile = path.join(dir, 'cursor.json');
  if (initial) fs.writeFileSync(cursorFile, JSON.stringify(initial));
  const inbox = [], output = [], activity = [];
  const firstInbox = Promise.withResolvers();
  let inboxRequests = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    let value = {};
    if (url.pathname === '/api/host/status') value = { cursor: Math.max(100, ...inbox.map(m => m.seq)) };
    if (url.pathname === '/api/host/inbox') {
      inboxRequests++;
      firstInbox.resolve();
      const rows = inbox.filter(m => m.seq > Number(url.searchParams.get('after')));
      if (!rows.length) await new Promise(r => setTimeout(r, 10));
      value = { messages: rows, cursor: rows.length ? rows.at(-1).seq : Number(url.searchParams.get('after')) };
    }
    if (url.pathname === '/api/host/send') output.push(body);
    if (url.pathname === '/api/host/activity') activity.push(body.state);
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try { await run({ baseUrl, cursorFile, inbox, output, activity, recovered:firstInbox.promise, requests: () => inboxRequests }); }
  finally { server.closeAllConnections(); await new Promise(r => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('slow desktop work does not block later read-only progress or fast chat; thinking remains leased', async () => {
  await fixture(async ({ baseUrl, cursorFile, inbox, output, activity }) => {
    const slow = deferred(), started = deferred();
    let writes = 0;
    const agent = { name: 'cmb', reply: async (_text, _files, meta) => { writes++; await meta.onAccepted(); started.resolve(); await slow.promise; return '慢任务完成'; }, read: async () => ({ kind: 'session', query: 'status', view: { messages: [], waitingForInput: false, answer: { failed: false, complete: false, text: '' } } }) };
    const direct = { name: 'llm', summarize:async(input,sys)=>isEvent(sys)?narrate(input):input, reply: async () => '快速回答' };
    const chat = new ChatService(new AgentRegistry([{ id: 'codex', name: 'Codex', icon: '', dialogue: direct, agent }]), null, new TurnRouter({route:async()=>({target:writes?'direct':'agent',reason:'semantic'})}));
    const client = new AgentLinkClient({ baseUrl, cursorFile, hostToken: 'test', onMessage: message => chat.handle(message), maxConcurrent: 4 }); chat.attach(client);
    inbox.push(message(1, '部署项目')); client.start();
    await started.promise;
    inbox.push({...message(2, '查询任务进度'),query:'status'}, message(3, '你好'));
    await until(() => output.some(m => m.text === '快速回答') && output.some(m => eventOf(m.text)?.kind==='session_read' && eventOf(m.text).data.complete===false));
    assert.equal(writes, 1);
    assert.equal(activity.at(-1), 'thinking');
    const checkpoint = JSON.parse(fs.readFileSync(cursorFile));
    assert.equal(checkpoint.cursor, 3); assert.ok(checkpoint.inFlight.some(m => m.id === 'm1'));
    let stopped = false; const stopping = client.stop().then(() => { stopped = true; });
    await new Promise(r => setTimeout(r, 15)); assert.equal(stopped, false);
    slow.resolve(); await stopping;
    assert.equal(activity.at(-1), 'idle');
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorFile)).inFlight, []);
  });
});

test('concurrency is bounded and interrupted accepted writes are reported without replay', async () => {
  await fixture(async ({ baseUrl, cursorFile, inbox, output }) => {
    const gates = [], calls = [];
    let running = 0, peak = 0;
    const client = new AgentLinkClient({ baseUrl, cursorFile, recoveryNotice:async agent=>narrate(JSON.stringify({agent})), hostToken: 'test', maxConcurrent: 2, onMessage: async m => {
      calls.push(m.id); running++; peak = Math.max(peak, running); const gate = deferred(); gates.push(gate); await gate.promise; running--;
    } });
    inbox.push(message(1, 'old uncertain'), message(2, 'next'), message(3, 'another'), message(4, 'last'));
    client.start();
    await until(() => gates.length === 2);
    assert.deepEqual(calls, ['m2', 'm3']); assert.equal(peak, 2);
    assert.deepEqual(narrated(output[0].text),{agent:'codex'}); assert.equal(output[0].source.taskStatus,'interrupted');
    gates[0].resolve(); await until(() => gates.length === 3);
    assert.equal(peak, 2); assert.deepEqual(calls, ['m2', 'm3', 'm4']);
    gates[1].resolve(); gates[2].resolve(); await client.stop();
  }, { cursor: 1, inFlight: [{ id: 'm1', seq: 1, agent: 'codex' }] });
});

test('accepted work releases both planning slots without losing shutdown checkpoints', async () => {
  await fixture(async ({baseUrl,cursorFile,inbox})=>{
    const done=deferred(), planned=deferred(), calls=[];
    const link=new AgentLinkClient({baseUrl,cursorFile,hostToken:'test',maxConcurrent:2,onMessage:async row=>{
      calls.push(row.id);
      if(row.id==='m3'){planned.resolve();return;}
      link.releaseSlot(row.id);
      await done.promise;
    }});
    inbox.push(message(1,'first'),message(2,'second'),message(3,'third'));
    link.start();
    try {
      await planned.promise;
      assert.deepEqual(calls,['m1','m2','m3']);
      const checkpoint=JSON.parse(fs.readFileSync(cursorFile,'utf8'));
      assert.deepEqual(checkpoint.inFlight.slice(0,2).map(row=>row.id),['m1','m2']);
    } finally {done.resolve();await link.stop();}
  });
});

test('corrupt cursor cannot reopen earlier inputs for execution',async()=>{
  await fixture(async({baseUrl,cursorFile})=>{
    for (const invalid of ['{','{}','{"cursor":-1}','{"cursor":2,"inFlight":[{"seq":3,"id":"x"}]}']) {
      fs.writeFileSync(cursorFile,invalid);
      assert.throws(()=>new AgentLinkClient({baseUrl,cursorFile,hostToken:'test',onMessage:()=>assert.fail()}),/检查点/);
      assert.equal(fs.readFileSync(cursorFile,'utf8'),invalid);
    }
  });
});

test('restart keeps each group execution and unfinished call separate, without replaying a query',async()=>{
  await fixture(async({baseUrl,cursorFile,output,inbox,recovered})=>{
    const options={baseUrl,cursorFile,recoveryNotice:async agent=>narrate(JSON.stringify({agent})),hostToken:'test',onMessage:()=>assert.fail('replayed input')};
    const before=new AgentLinkClient(options);
    before.recordDispatch('m1',{taskId:'m1:a',memberId:'a'});
    before.recordDispatch('m1',{taskId:'m1:b',memberId:'b'});
    before.recordDispatch('m1',{taskId:'m1:b',memberId:'b'});
    before.beginVoiceTask('call1','a');
    before.beginVoiceTask('call2','b');
    before.finishVoiceTask('call2');
    inbox.push(message(1,'first'),message(2,'query'));
    const after=new AgentLinkClient(options);
    after.start();
    try {
      // The first inbox request follows acknowledgement and checkpoint persistence.
      await recovered;
      assert.equal(output.length,3); for(const row of output) assert.equal(narrated(row.text).agent,row.agent);
      assert.deepEqual(JSON.parse(fs.readFileSync(cursorFile,'utf8')).inFlight,[]);
      assert.deepEqual(output.map(row=>[row.agent,row.source.taskId,row.source.memberId]),[
        ['@workgroup','m1:a','a'],['@workgroup','m1:b','b'],['a','call1',undefined]
      ]);
      assert.ok(output.every(row=>row.source.reason==='restart-recovery'&&row.source.taskStatus==='interrupted'));
    } finally { await after.stop(); }
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorFile,'utf8')).inFlight,[]);
  },{cursor:2,inFlight:[{seq:1,id:'m1',agent:'@workgroup'},{seq:2,id:'m2',agent:'a',readOnly:true}]});
});

test('restart accepts a second delivery attempt only for its actual member', async () => {
  await fixture(async ({baseUrl,cursorFile}) => {
    for (const taskId of ['m1:a:2','m1:b:2','m1:a:1','m1:a:2:3','m2:a:2']) {
      const executions = [{taskId,memberId:'a'}];
      fs.writeFileSync(cursorFile,JSON.stringify({cursor:1,inFlight:[{id:'m1',seq:1,agent:'@coordinator',executions}]}));
      const load = () => new AgentLinkClient({baseUrl,cursorFile,hostToken:'test',onMessage:()=>assert.fail()});
      if (taskId === 'm1:a:2') assert.doesNotThrow(load);
      else assert.throws(load,/检查点/);
    }
  });
});

test('missing or failed recovery generation retains the original checkpoint without replay',async()=>{
  for(const recoveryNotice of [undefined,async()=>{throw Error('private');}]) {
    const ref={taskId:'m1:a',memberId:'a'};
    await fixture(async({baseUrl,cursorFile,inbox,output,recovered})=>{
      const calls=[];
      const client=new AgentLinkClient({baseUrl,cursorFile,hostToken:'test',recoveryNotice,onMessage:m=>calls.push(m)});
      inbox.push(message(1,'old'));
      client.start();
      try { await recovered; } finally { await client.stop(); }
      assert.deepEqual(calls,[]);
      assert.deepEqual(output,[]);
      const state=JSON.parse(fs.readFileSync(cursorFile));
      assert.equal(state.cursor,1);
      assert.deepEqual(state.inFlight.map(({id,agent,executions})=>({id,agent,executions})),
        [{id:'m1',agent:'@workgroup',executions:[ref]}]);
    },{cursor:1,inFlight:[{id:'m1',agent:'@workgroup',seq:1,executions:[ref]}]});
  }
});

test('a voice batch recovers only its distinct accepted children',async()=>{
  await fixture(async({baseUrl,cursorFile})=>{
    const link=new AgentLinkClient({baseUrl,cursorFile,hostToken:'test',onMessage:assert.fail});
    link.beginVoiceTask('batch','dev');
    for(const taskId of ['batch:dev','batch:dev:2','batch:dev:2'])
      link.recordDispatch('batch',{taskId,memberId:'dev'});
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorFile)).inFlight[0].executions.map(r=>r.taskId),
      ['batch:dev','batch:dev:2']);
    link.finishVoiceTask('batch');
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorFile)).inFlight,[]);
  });
});
