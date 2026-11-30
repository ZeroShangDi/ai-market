import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ControllerDialogue } from '../dist/adapters/controller.js';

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
