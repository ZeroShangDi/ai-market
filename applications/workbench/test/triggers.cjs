const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');
const { startTriggers } = require('../dist/triggers');
const { ControllerDialogue } = require('../../../servers/agent-hub/dist/adapters/controller');

test('authentication, bound controller session, reconnect and revocation', { timeout: 10000 }, async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'triggers-'));
  let answer = '';
  const calls = [];
  const controller = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const call = JSON.parse(body);
    calls.push(call);
    if (call.action === 'session.create') answer = call.body.firstMessage;
    if (call.action === 'session.send') answer = call.body.text;
    res.end(JSON.stringify({ id: 'session1', initialMessageSent: true,
      answer: { fingerprint: answer, text: answer, complete: true } }));
  });
  controller.listen(0, '127.0.0.1');
  await once(controller, 'listening');
  const service = await startTriggers(root, id => id === 'desktop', async (row, text, accepted) => {
    const dialogue = new ControllerDialogue({ endpoint: 'http://127.0.0.1:' + controller.address().port,
      token: 'mock', provider: row.agentId, workspace: row.workspace, sessionFile: path.join(root, row.id + '.json') });
    return dialogue.reply(text, [], { onAccepted: accepted });
  }, 0);
  t.after(() => {
    service.server.clients.forEach(ws => ws.terminate());
    service.server.close();
    controller.close();
    fs.rmSync(root, { recursive: true });
  });
  await once(service.server, 'listening');
  service.create({ name: 'bot', agentId: 'desktop', workspace: root });
  const { items: [item], url } = service.list();
  assert.equal(item.secret, undefined);
  const id = item.id;
  const secret = service.secret(id);
  async function connect(key) {
    const ws = new WebSocket(url);
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'auth', id, secret: key }));
    return ws;
  }
  assert.equal((await once(await connect('bad'), 'close'))[0], 4401);
  for (const text of ['one', 'two']) {
    const ws = await connect(secret);
    const events = [];
    ws.on('message', data => events.push(JSON.parse(data)));
    await once(ws, 'message');
    assert.equal(events[0].type, 'ready');
    assert.equal(events[0].id, id);
    const result = new Promise(resolve => ws.on('message', raw => {
      if (JSON.parse(raw).type === 'reply') resolve();
    }));
    const msg = { type: 'message', text, requestId: text, agentId: 'other', workspace: '/' };
    ws.send(JSON.stringify(msg));
    ws.send(JSON.stringify({ ...msg, text: 'conflict' }));
    await result;
    assert.ok(events.some(e => e.code === 'ID_CONFLICT'));
    assert.ok(events.some(e => e.type === 'accepted'));
    assert.deepEqual(events.at(-1), { type: 'reply', requestId: text, text });
    if (text === 'one') ws.close();
    else service.remove(id);
    assert.equal((await once(ws, 'close'))[0], text === 'one' ? 1005 : 4403);
  }
  assert.equal(calls.filter(c => c.action === 'session.create').length, 1);
  assert.equal(calls[0].body.workspace, fs.realpathSync(root));
  assert.ok(calls.every(c => c.agentId === 'desktop'));
  assert.equal(calls.find(c => c.action === 'session.send').sessionId, 'session1');
  assert.equal((await once(await connect(secret), 'close'))[0], 4401);
});

async function client(url, id, secret) {
  const ws = new WebSocket(url);
  const events = [];
  ws.on('message', raw => events.push(JSON.parse(raw)));
  await once(ws, 'open');
  const send = value => ws.send(JSON.stringify(value));
  async function next(type, requestId) {
    for (;;) {
      const i = events.findIndex(e => e.type === type && (!requestId || e.requestId === requestId));
      if (i >= 0) return events.splice(i, 1)[0];
      await once(ws, 'message');
    }
  }
  send({ type: 'auth', id, secret });
  const ready = await next('ready');
  return { send, next, ready, ws };
}

test('durable offline queue, dedup, prompts, files, cancellation and missed results', { timeout: 12000 }, async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'queue-'));
  let online = false, calls = 0, stopped = false;
  async function start() {
    const service = await startTriggers(root, () => true, async (binding, text, accept, ctx) => {
      calls++;
      accept();
      if (text === 'ask') {
        ctx.notify('模型提示');
        assert.equal(ctx.files[0].buffer.toString(), 'abc');
        const { decision } = await ctx.onPrompt({ kind: 'approval', title: 'permit' }, ctx.signal);
        assert.equal(decision, 'accept');
        const { answers } = await ctx.onPrompt({ kind: 'question', questions: [{ id: 'q', question: '?' }] }, ctx.signal);
        ctx.addOutput(Buffer.from('hello'), 'out.txt', 'text/plain');
        return answers.q[0];
      }
      if (text === 'stop') await new Promise(resolve => ctx.setStop(async () => {
        stopped = true;
        resolve();
        return true;
      }));
      return text;
    }, 0, () => online);
    await once(service.server, 'listening');
    return service;
  }
  let service = await start();
  async function close() {
    service.server.clients.forEach(ws => ws.terminate());
    await new Promise(resolve => service.server.close(resolve));
  }
  t.after(async () => { await close(); fs.rmSync(root, { recursive: true }); });
  for (const name of ['one','two']) service.create({ name, workspace: root, agentId: 'dsh' });
  const [a,b] = service.list().items;
  const connect = row => client(service.list().url, row.id, service.secret(row.id));
  let c = await connect(a);
  assert.equal(c.ready.online, false);
  c.send({ type: 'upload', requestId: 'f', data: 'YWJj', name: 'doc.txt', mime: 'text/plain' });
  const { file } = await c.next('uploaded');
  const ask = { type: 'message', requestId: 'a', text: 'ask', attachments: [file.id] };
  const other = await connect(b);
  other.send(ask);
  assert.equal((await other.next('error')).code, 'INVALID_MESSAGE');
  c.send(ask);
  await c.next('received','a');
  assert.equal((await c.next('queued')).position, 1);
  await c.next('waiting_agent','a');
  c.send({ type: 'message', requestId: 'b', text: 'never' });
  assert.equal((await c.next('queued','b')).position, 2);
  c.send({ type: 'cancel', requestId: 'b' });
  await c.next('cancelled','b');
  assert.equal((await c.next('error','b')).code, 'CANCELLED');
  assert.equal(calls, 0);
  await close();
  service = await start();
  c = await connect(a);
  assert.equal(c.ready.pending, 1);
  online = true;
  assert.equal((await c.next('notification','a')).text, '模型提示');
  const prompt = await c.next('prompt');
  c.send({ type: 'cancel', requestId: 'a', onlyQueued: true });
  assert.equal((await c.next('error','a')).code, 'NOT_QUEUED');
  c.send({ type: 'approval', requestId: 'a', id: 'stale', decision: 'allow' });
  assert.equal((await c.next('error','a')).code, 'STALE_PROMPT');
  c.send({ type: 'approval', requestId: 'a', id: prompt.id, decision: 'allow' });
  const question = await c.next('prompt');
  c.send({ type: 'answer', requestId: 'a', id: question.id, answers: [{ id: 'q', selected: ['yes'] }] });
  const result = await c.next('reply','a');
  assert.equal(result.text, 'yes');
  const id = result.attachments[0].id;
  c.send({ type: 'download', requestId: 'wrong', id });
  assert.equal((await c.next('error','wrong')).code, 'INVALID_FILE');
  c.send({ type: 'download', requestId: 'a', id, offset: 1 });
  assert.equal((await c.next('downloaded','a')).data, 'ZWxsbw==');
  c.ws.terminate();
  c = await connect(a);
  c.send({ type: 'resume' });
  assert.equal((await c.next('reply','a')).text, 'yes');
  c.send({ type: 'ack', requestId: 'a' });
  await c.next('acknowledged');
  c.send({ type: 'history' });
  assert.equal((await c.next('history')).items[0].ack, true);
  c.send(ask);
  await c.next('reply','a');
  assert.equal(calls, 1);
  c.send({ type: 'message', requestId: 's', text: 'stop' });
  await c.next('accepted','s');
  c.send({ type: 'cancel', requestId: 's' });
  await c.next('stop_requested');
  assert.equal(stopped, true);
});
