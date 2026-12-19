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
  const service = startTriggers(root, id => id === 'desktop', async (row, text, accepted) => {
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
    assert.deepEqual(events[0], { type: 'ready', id });
    const result = new Promise(resolve => ws.on('message', raw => {
      if (JSON.parse(raw).type === 'reply') resolve();
    }));
    const msg = { type: 'message', text, requestId: text, agentId: 'other', workspace: '/' };
    ws.send(JSON.stringify(msg));
    ws.send(JSON.stringify({ ...msg, requestId: 'duplicate' }));
    await result;
    assert.ok(events.some(e => e.code === 'BUSY'));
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
