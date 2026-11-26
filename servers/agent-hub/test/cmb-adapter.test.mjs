import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CmbAdapter, lastAssistantText } from '../dist/adapters/cmb.js';

test('extracts the last assistant text from CMB turns', () => {
  assert.equal(lastAssistantText({ turns: [
    { messages: [{ role: 'user', text: 'hi' }] },
    { messages: [{ role: 'assistant', text: 'hello' }, { role: 'assistant', content: [{ text: 'world' }] }] }
  ] }), 'world');
});

test('sends cookie, origin and csrf, then reads a reply', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie, origin: req.headers.origin, csrf: req.headers['x-csrf-token'] });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/sessions') return res.end(JSON.stringify({ id: 'thread-1' }));
    if (req.url === '/api/sessions/thread-1/send') return res.end(JSON.stringify({ ok: true }));
    if (req.url === '/api/sessions/thread-1') return res.end(JSON.stringify({ turns: [{ messages: [{ role: 'assistant', text: 'reply' }] }] }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const adapter = new CmbAdapter({ baseUrl: `http://127.0.0.1:${port}`, cookie: 'sid=abc', csrf: 'csrf-1' });
    const session = await adapter.createSession({ title: 't' });
    assert.equal(session.id, 'thread-1');
    await adapter.send({ sessionId: session.id, prompt: 'hi' });
    assert.equal(await adapter.waitForReply(session.id, '', 3000), 'reply');
    assert.equal(seen[0].cookie, 'sid=abc');
    assert.equal(seen[0].origin, `http://127.0.0.1:${port}`);
    assert.equal(seen[0].csrf, 'csrf-1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
