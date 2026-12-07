const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { DesktopChat } = require('../dist/chat.js');

test('fixed chat bridge keeps credentials in host, uploads bytes and refuses arbitrary operations', async t => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    seen.push({ url: req.url, auth: req.headers.authorization, bytes: Buffer.concat(chunks) });
    if (req.url.includes('/files/')) { res.setHeader('Content-Type', 'image/png'); res.end(Buffer.from([1, 2, 3])); }
    else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(req.url.includes('/files') ? { file: { id: 'f1' } } : { messages: [] })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  let active = true;
  const bridge = new DesktopChat(() => active ? { localEndpoint: `http://127.0.0.1:${server.address().port}`, token: 'host-secret', state: { status: 'running' } } : null);
  assert.deepEqual(await bridge.history(), { messages: [] });
  await bridge.send({ agent: 'codex', text: 'hello', clientId: 'c1' });
  assert.equal(seen[1].url, '/api/desktop/messages');
  assert.equal(JSON.parse(seen[1].bytes).agent, 'codex');
  assert.equal(seen[0].auth, 'Bearer host-secret');
  await bridge.upload({ bytes: new Uint8Array([7, 8]), name: 'image.png', mime: 'image/png' });
  assert.deepEqual([...seen[2].bytes], [7, 8]);
  assert.deepEqual([...(await bridge.file('12345678-1234-1234-1234-123456789abc')).bytes], [1, 2, 3]);
  const count = seen.length;
  await assert.rejects(bridge.file('../../settings'), /无效附件/);
  await assert.rejects(bridge.upload({ bytes: new Uint8Array(), name: 'empty', mime: 'text/plain' }), /文件为空/);
  await assert.rejects(bridge.prompt({ agent: 'codex', id: '12345678-1234-1234-1234-123456789abc', kind: 'approval', decision: 'yes' }), /无效答复/);
  assert.equal(seen.length, count);
  active = false; await assert.rejects(bridge.history(), /未启动/);
});

test('unavailable Agent yields actionable feedback without exposing raw service codes', async t => {
  const server = http.createServer((_req, res) => { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'AGENT_UNAVAILABLE' })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const bridge = new DesktopChat(() => ({ localEndpoint: `http://127.0.0.1:${server.address().port}`, token: 'fixture', state: { status: 'running' } }));
  await assert.rejects(bridge.send({ agent: 'stopped', text: 'synthetic', clientId: 'fixture' }), error => /Agent 页面/.test(error.message) && !error.message.includes('AGENT_UNAVAILABLE'));
});
