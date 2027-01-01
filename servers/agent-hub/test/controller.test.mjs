import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ControllerDialogue } from '../dist/adapters/controller.js';
import { waitForReply } from '../dist/agent-control.js';

async function fixture(run, handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmb-controller-'));
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer local-secret');
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const value = JSON.parse(Buffer.concat(chunks));
    const result = handler(value);
    res.writeHead(result.error ? 409 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = { endpoint: `http://127.0.0.1:${server.address().port}`, token: 'local-secret', provider: 'deepseek', workspace: dir, sessionFile: path.join(dir, 'session.json') };
    await run(config);
  } finally { await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a running desktop turn can complete after the old reply deadline', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const view = { messages: [], waitingForInput: false, answer: { fingerprint: 'new-turn', failed: false, text: '', complete: false } };
  const control = { readSession: async () => {
    if (now > 180000) return { ...view, answer: { ...view.answer, text: 'late answer', complete: true } };
    now = 181000;
    return view;
  } };
  assert.equal((await waitForReply(control, 'existing', 'old-turn')).answer.text, 'late answer');
});

test('a pending native question is forwarded once, then the original turn completes', async () => {
  let reads = 0;
  let resolveAnswer;
  const answer = new Promise(resolve => { resolveAnswer = resolve; });
  const prompt = { id: 'native-3', kind: 'question', title: 'Choose', questions: [{ id: 'q', question: 'A or B?' }] };
  let answered = false;
  const calls = [];
  const control = {
    readSession: async () => {
      if (++reads === 2) resolveAnswer({ answers: { q: ['A'] } });
      return { messages: [], waitingForInput: !answered,
        pendingInput: answered ? undefined : prompt,
        answer: { fingerprint: 'turn-2', text: answered ? 'received A' : '', complete: answered, failed: false } };
    },
    respond: async (...args) => { calls.push(args); answered = true; }
  };
  let requests = 0;
  const view = await waitForReply(control, 'bound', 'turn-1', undefined, async value => {
    assert.equal(value, prompt); requests++; return answer;
  });
  assert.equal(requests, 1);
  assert.deepEqual(calls, [['bound', 'native-3', { answers: { q: ['A'] } }]]);
  assert.equal(view.answer.text, 'received A');
});

test('waits for a new completed turn, accepts repeated text, and restores the session', async () => {
  let turn = 0; let reads = 0; let creates = 0; let uploads = 0;
  await fixture(async config => {
    assert.equal(await new ControllerDialogue(config).reply('first', [{ name: 'photo.png', mime: 'image/png', buffer: Buffer.from('image') }]), 'same answer');
    assert.equal(await new ControllerDialogue(config).reply('again'), 'same answer');
    assert.equal(creates, 1); assert.equal(uploads, 1);
  }, request => {
    assert.equal(request.agentId, 'deepseek');
    if (request.action === 'session.prepare') return { prepared: true };
    if (request.action === 'session.create') { creates++; return { id: 'session-1', initialMessageSent: false }; }
    if (request.action === 'session.upload') { uploads++; return { id: 'upload-1' }; }
    if (request.action === 'session.send') { turn++; reads = 0; if (turn === 1) assert.deepEqual(request.body.attachments, ['upload-1']); return { ok: true }; }
    reads++;
    return { id: 'session-1', waitingForInput: false, answer: { text: 'same answer', fingerprint: String(turn), complete: reads > 1, failed: false }, messages: [{ id: String(turn), role: 'assistant', text: 'same answer' }] };
  });
});

test('never replays a write whose outcome is unknown', async () => {
  let sends = 0;
  await fixture(async config => {
    await assert.rejects(new ControllerDialogue(config).reply('hi'), /结果待核对/);
    assert.equal(sends, 1);
  }, request => {
    if (request.action === 'session.prepare') return { prepared: true };
    if (request.action === 'session.create') return { id: 'session-1' };
    if (request.action === 'session.send') { sends++; return { status: 'unknown', message: '结果待核对' }; }
    return { answer: { text: '', fingerprint: '', complete: false, failed: false }, messages: [], waitingForInput: false };
  });
});

test('a controller that sends the first message during creation is not sent a duplicate', async () => {
  let sends = 0;
  await fixture(async config => {
    assert.equal(await new ControllerDialogue({ ...config, createRequiresMessage: true }).reply('hello'), 'first answer');
    assert.equal(sends, 0);
  }, request => {
    if (request.action === 'session.prepare') return { prepared: true };
    if (request.action === 'session.create') { assert.equal(request.body.firstMessage, 'hello'); return { id: 'session-1', initialMessageSent: true }; }
    if (request.action === 'session.send') { sends++; return {}; }
    return { id: 'session-1', answer: { text: 'first answer', fingerprint: 'message-1', complete: true, failed: false }, messages: [], waitingForInput: false };
  });
});

test('passive status/history reads use only the bound session without activating or sending', async () => {
  const actions = [];
  await fixture(async config => {
    fs.writeFileSync(config.sessionFile, JSON.stringify({ id: 'existing', workspace: config.workspace }));
    const dialogue = new ControllerDialogue(config);
    assert.equal((await dialogue.read('status')).view.waitingForInput, true);
    assert.equal((await dialogue.read('history')).view.messages[0].text, 'original request');
    assert.deepEqual(actions, ['session.read', 'session.read']);
  }, request => {
    actions.push(request.action);
    assert.equal(request.sessionId, 'existing');
    return { id: 'existing', waitingForInput: true, messages: [{ role: 'user', text: 'original request' }], answer: { text: '', complete: false, failed: false } };
  });
});

test('acceptance receipts follow confirmed sends and remain unset while queued', async () => {
  let turn = 0, reads = 0, firstAccepted = false, secondAccepted = false;
  await fixture(async config => {
    const dialogue = new ControllerDialogue(config);
    const first = dialogue.reply('first', [], { onAccepted: async () => { firstAccepted = true; } });
    const second = dialogue.reply('second', [], { onAccepted: async () => { secondAccepted = true; } });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(firstAccepted, true); assert.equal(secondAccepted, false);
    await Promise.all([first, second]);
    assert.equal(secondAccepted, true);
  }, request => {
    if (request.action === 'session.create') return { id: 'existing', initialMessageSent: false };
    if (request.action === 'session.prepare') return { prepared: true };
    if (request.action === 'session.send') { turn++; reads = 0; return { ok: true }; }
    reads++;
    return { id: 'existing', messages: [], waitingForInput: false, answer: { fingerprint: String(turn), text: 'answer', failed: false, complete: reads > 1 } };
  });
});

test('unknown or rejected sends never confirm backend acceptance', async () => {
  for (const result of [{ status: 'unknown', message: 'unknown' }, { error: 'rejected' }]) {
    let accepted = 0;
    await fixture(async config => {
      await assert.rejects(new ControllerDialogue(config).reply('write', [], { onAccepted: async () => { accepted++; } }));
      assert.equal(accepted, 0);
    }, request => {
      if (request.action === 'session.create') return { id: 'existing' };
      if (request.action === 'session.prepare') return {};
      if (request.action === 'session.send') return result;
      return { id: 'existing', messages: [], waitingForInput: false, answer: { fingerprint: '', text: '', failed: false, complete: false } };
    });
  }
});

test('create-with-initial-message confirms acceptance before waiting for final result', async () => {
  let accepted = 0;
  await fixture(async config => {
    assert.equal(await new ControllerDialogue(config).reply('first', [], { onAccepted: async () => { accepted++; } }), 'answer');
    assert.equal(accepted, 1);
  }, request => {
    if (request.action === 'session.create') return { id: 'existing', initialMessageSent: true };
    assert.equal(accepted, 1);
    return { id: 'existing', messages: [], waitingForInput: false, answer: { fingerprint: 'done', text: 'answer', failed: false, complete: true } };
  });
});

test('stop targets only the active turn and waits for the provider response', async () => {
  let running;
  const ready = new Promise(resolve => { running = resolve; });
  let stopped = false;
  await fixture(async config => {
    const backend = new ControllerDialogue(config);
    const controller = new AbortController();
    const pending = backend.reply('run', [], { signal: controller.signal });
    await ready;
    assert.equal(await backend.stopTurn(new AbortController().signal), false);
    assert.equal(stopped, false);
    assert.equal(await backend.stopTurn(controller.signal), true);
    await assert.rejects(pending, /未完成/);
    assert.equal(await backend.stopTurn(controller.signal), false);
  }, request => {
    if (request.action === 'session.create') return { id: 's1', initialMessageSent: true };
    if (request.action === 'session.stop') {
      assert.equal(request.sessionId, 's1');
      stopped = true;
      return { status: 'accepted' };
    }
    running();
    return { answer: { fingerprint: 'one', complete: false, failed: stopped } };
  });
});

test('restored CLI question is delivered before new work, without replaying the old task', async () => {
  const writes = [];
  await fixture(async config => {
    fs.writeFileSync(config.sessionFile, JSON.stringify({ id: 'existing', workspace: config.workspace }));
    const dialogue = new ControllerDialogue({ ...config, provider: 'codex-cli' });
    const result = await dialogue.reply('new task', [], { onPrompt: async prompt => {
      assert.equal(prompt.id, 'q1');
      return { answers: { color: ['blue'] } };
    } });
    assert.equal(result, 'new answer');
    assert.deepEqual(writes, ['q1', 'new task']);
  }, request => {
    assert.equal(request.sessionId, 'existing');
    if (request.action === 'session.respond') writes.push(request.body.requestId);
    if (request.action === 'session.send') writes.push(request.body.text);
    return { waitingForInput: !writes.length, messages: [],
      pendingInput: writes.length ? undefined : { id: 'q1', kind: 'question', questions: [{ id: 'color', question: 'Color?' }] },
      answer: { complete: true, text: writes.length === 2 ? 'new answer' : 'old', fingerprint: String(writes.length) } };
  });
});

test('closed native request reports failed delivery instead of confirming an answer', async () => {
  const receipts = [];
  const control = {
    readSession: async () => ({ waitingForInput: true, pendingInput: { id: 'original', kind: 'question' } }),
    respond: async () => { throw Error('closed'); }
  };
  await assert.rejects(waitForReply(control, 'bound', '', AbortSignal.timeout(3000), async () => ({
    answers: { q: ['A'] }, confirm: async ok => { receipts.push(ok); }
  })), /closed/);
  assert.deepEqual(receipts, [false]);
});

test('task sessions isolate roots and resolve chained continuations after restart', async () => {
  let created = 0;
  const sent = [];
  await fixture(async config => {
    const first = new ControllerDialogue(config);
    const send = (backend,id,parent) => backend.reply(id,[],{task:{id,parent,sessionMode:parent?'continue':'new'}});
    await send(first,'a');
    await send(first,'b');
    await send(first,'c','a');
    const restored = new ControllerDialogue(config);
    await send(restored,'d','c');
    await assert.rejects(send(restored,'d','b'), /重复/);
    await assert.rejects(send(restored,'e','missing'));
    assert.equal(created,2);
    assert.deepEqual(sent,['s1','s2','s1','s1']);
  }, req => {
    if (req.action === 'session.create') return {id:'s'+ ++created};
    if (req.action === 'session.prepare') return {prepared:true};
    if (req.action === 'session.send') { sent.push(req.sessionId); return {status:'ok'}; }
    return {messages:[], waitingForInput:false, answer:{text:'ok',fingerprint:String(sent.length),complete:true,failed:false}};
  });
});

test('six independent Codex task windows can all be accepted before any completes', {timeout: 10000}, async () => {
  const messages = new Map();
  const tasks = Array.from({length: 6}, (_, i) => 'task-' + i);
  await fixture(async config => {
    const dialogue = new ControllerDialogue({...config, provider: 'codex'});
    const ready = Promise.withResolvers(), gate = Promise.withResolvers();
    const accepted = new Set();
    const pending = tasks.map(id => dialogue.reply(id, [], {
      task: {id, sessionMode: 'new'},
      onQueued: () => ready.resolve(false),
      onAccepted: async () => {
        accepted.add(id);
        if (accepted.size === tasks.length) ready.resolve(true);
        await gate.promise;
      }
    }));
    const allAccepted = await ready.promise;
    gate.resolve();
    const replies = await Promise.all(pending);
    assert.equal(allAccepted, true);
    assert.equal(messages.size, tasks.length);
    assert.deepEqual(replies, tasks.map(id => 'done ' + id));
  }, request => {
    if (request.action === 'session.create') {
      const id = 'session-' + messages.size;
      messages.set(id, undefined);
      return {id};
    }
    if (request.action === 'session.prepare') return {prepared: true};
    if (request.action === 'session.send') {
      messages.set(request.sessionId, request.body.text);
      return {status: 'ok'};
    }
    const text = messages.get(request.sessionId);
    return {messages: [], waitingForInput: false, answer: {text: 'done ' + text, fingerprint: text || 'empty', complete: true}};
  });
});

test('rechecks transient terminal status without accepting a different turn', async()=>{
  for(const fingerprint of ['same','other']){
    let reads=0;
    const control={readSession:async()=>({answer:++reads===1
      ? {fingerprint:'same',failed:true}
      : {fingerprint,complete:true,text:'ok'}})};
    const result=waitForReply(control,'session','before');
    if(fingerprint==='same') assert.equal((await result).answer.text,'ok');
    else await assert.rejects(result,e=>e.code==='OUTCOME_UNKNOWN');
    assert.equal(reads,2);
  }
});

test('a native job can finish within its original unfinished turn', async () => {
  let reads = 0;
  const control = { readSession: async () => {
    const running = ++reads === 1;
    return {
      messages: [{ role: 'user', id: 'u' }],
      tasks: [{ id: 'job:1', status: running ? 'running' : 'idle' }],
      answer: { fingerprint: 'same', complete: !running, text: running ? '' : 'report' }
    };
  } };
  const result = await waitForReply(control, 'session', '', AbortSignal.timeout(4000));
  assert.equal(result.answer.text, 'report');
  assert.equal(reads, 2);
});

test('running task continuation queues before native acceptance and reuses one window', {timeout:10000}, async()=>{
  const sent=[], accepted=[], gate=Promise.withResolvers(), ready=Promise.withResolvers();
  let created=0, queued=0;
  await fixture(async config=>{
    const backend=new ControllerDialogue(config);
    const first=backend.reply('原任务',[],{task:{id:'a',sessionMode:'new'},
      onAccepted:async()=>{accepted.push('a');ready.resolve();await gate.promise;}});
    await ready.promise;
    const next=backend.reply('补充',[],{task:{id:'b',sessionMode:'continue',parent:'a'},
      onQueued:()=>queued++,onAccepted:async()=>{accepted.push('b');}});
    try {
      assert.equal(queued,1);
      assert.deepEqual(accepted,['a']);
      assert.deepEqual(sent,['s1']);
    } finally {gate.resolve();}
    await Promise.all([first,next]);
    assert.deepEqual(accepted,['a','b']);
    assert.deepEqual(sent,['s1','s1']);
    assert.equal(created,1);
  },req=>{
    if(req.action==='session.create') return {id:'s'+ ++created};
    if(req.action==='session.prepare') return {prepared:true};
    if(req.action==='session.send'){sent.push(req.sessionId);return {status:'ok'};}
    return {messages:[],waitingForInput:false,answer:{text:'ok',fingerprint:String(sent.length),complete:true,failed:false}};
  });
});

test('after confirmed stop and failed original turn, resume sends only to the bound task window', {timeout:10000}, async()=>{
  const ready=Promise.withResolvers(), writes=[];
  let stopped=false, resumed=false;
  await fixture(async config=>{
    const backend=new ControllerDialogue(config);
    const signal=new AbortController().signal;
    const first=backend.reply('run',[],{signal,task:{id:'a',sessionMode:'new'},onAccepted:async()=>ready.resolve()});
    await ready.promise;
    assert.equal(await backend.stopTurn(signal),true);
    await assert.rejects(first,/未完成/);
    assert.equal(await backend.stopTurn(signal),false);
    const result=await backend.reply('resume',[],{task:{id:'b',sessionMode:'continue',parent:'a'}});
    assert.equal(result,'done');
    assert.deepEqual(writes,['create','stop:s1','send:s1']);
  },req=>{
    if(req.action==='session.create'){writes.push('create');return {id:'s1',initialMessageSent:true};}
    if(req.action==='session.stop'){writes.push('stop:'+req.sessionId);stopped=true;return {status:'accepted'};}
    if(req.action==='session.prepare') return {prepared:true};
    if(req.action==='session.send'){writes.push('send:'+req.sessionId);resumed=true;return {status:'ok'};}
    return {messages:[],waitingForInput:false,answer:resumed
      ? {text:'done',fingerprint:'two',complete:true,failed:false}
      : {fingerprint:'one',complete:false,failed:stopped}};
  });
});

test('LLM origin is a per-message native header, including initial sends, tool follow-ups and voice continuation', async () => {
  const { loadConversationPlugin } = await import('../dist/conversation-plugin.js');
  const { questionPrompt } = (await import('../../../plugins/conversation-router/scope.cjs')).default;
  const plugin = loadConversationPlugin();
  const writes = [], trace = [];
  let created = 0;
  await fixture(async config => {
    const agent = new ControllerDialogue(config);
    const direct = {name:'llm', request:async rows => {
      if (rows[0].content === questionPrompt)
        return {content:JSON.stringify({waiting:rows[1].content === '请提供颜色？'})};
      return {content:JSON.stringify({kind:'fact',answer:'蓝色'})};
    }};
    const delegate = (taskId, text, fromVoice, parentTask) => plugin.run({
      agent, direct, mode:'auto',
      turn:{taskId, text, fromVoice, attachments:[], trace:async (kind,value) => trace.push([kind,value])},
      route:{target:'agent',reason:'fc-call',sessionMode:parentTask?'continue':'new',parentTask}
    });
    await delegate('first','按蓝色制作\n保留原格式',false);
    await delegate('next','增加日期',true,'first');
    await delegate('another','只读检查',true);
    await plugin.run({agent,direct,mode:'agent',turn:{text:'直接输入',fromVoice:true,attachments:[]},
      route:{target:'agent',reason:'agent'}});
    assert.deepEqual(trace.filter(([kind])=>kind==='delegation').map(([,text])=>text),
      ['按蓝色制作\n保留原格式','增加日期','只读检查']);
    const supplement = writes[1][2].match(/^\[Workbench:LLM mid=([a-f0-9-]{36})\]\n蓝色$/);
    assert.ok(supplement);
    assert.equal(new Set(['first', 'next', 'another', supplement[1]]).size, 4);
    assert.deepEqual(writes,[
      ['create','s1','[Workbench:LLM mid=first]\n按蓝色制作\n保留原格式'],
      ['send','s1',`[Workbench:LLM mid=${supplement[1]}]\n蓝色`],
      ['send','s1','[Workbench:LLM:Voice mid=next]\n增加日期'],
      ['create','s2','[Workbench:LLM:Voice mid=another]\n只读检查'],
      ['send','s2','[Workbench:LLM:Voice mid=another]\n只读检查'],
      ['create','s3','直接输入'],
      ['send','s3','直接输入']
    ]);
  }, req => {
    if (req.action === 'session.create') {
      const id='s'+ ++created;
      writes.push(['create',id,req.body.firstMessage]);
      return {id, initialMessageSent:created===1};
    }
    if (req.action === 'session.prepare') return {prepared:true};
    if (req.action === 'session.send') {
      writes.push(['send',req.sessionId,req.body.text]);
      return {status:'ok'};
    }
    return {messages:[],waitingForInput:false,answer:{text:writes.length===1?'请提供颜色？':'完成',fingerprint:String(writes.length),complete:true,failed:false}};
  });
});

test('native window titles share daily numbering across agents, groups and restarts',async()=>{
  const titles=[];
  await fixture(async config=>{
    const send=(provider,id,group,parent)=>new ControllerDialogue({...config,provider,
      sessionFile:path.join(config.workspace,provider+'.json')}).reply('body',[],{
      task:{id,sessionMode:parent?'continue':'new',parent},sessionSubject:id,taskGroup:group});
    await send('one','alpha');
    await send('one','beta','g1');
    await send('two','gamma','g1');
    await send('one','delta','g2');
    await send('one','again',undefined,'alpha');
    await send('two','more','g1');
    assert.deepEqual(titles,['S1 · alpha','T1 · S2 · beta','T1 · S3 · gamma','T2 · S4 · delta','T1 · S5 · more']);
    const {sessionTitle}=await import('../dist/session-title.js');
    const tomorrow=new Date(); tomorrow.setDate(tomorrow.getDate()+1);
    assert.equal(sessionTitle('next','g',config.workspace,tomorrow),'T1 · S1 · next');
  },req=>{
    if(req.action==='session.create'){titles.push(req.body.title);return {id:'s'+titles.length};}
    if(req.action==='session.prepare')return {prepared:true};
    if(req.action==='session.send')return {status:'ok'};
    return {messages:[],waitingForInput:false,answer:{text:'ok',fingerprint:crypto.randomUUID(),complete:true,failed:false}};
  });
});
