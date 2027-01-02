const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { startAgentLink, startHub } = require('../dist/services.js');
const { defaultSettings, saveSettings, publicSettings } = require('../dist/settings.js');
const repo = path.resolve(__dirname, '../../..');

test('saved optional LLM takes effect through actual local protocol; clear removes it without credentials in public settings', { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'optional-llm-'));
  const requests = [];
  let link, hub;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); requests.push({ auth: req.headers.authorization, model: body.model });
    const intent = body.messages.some(m => String(m.content).includes('消息路由器'));
    const content = intent ? JSON.stringify({ target: 'direct', needsSearch: false, needsTask: false, reason: 'fixture' }) : body.tools?.length ? JSON.stringify({state:'reported',text:'LOCAL-PROTOCOL-OK'}) : 'LOCAL-PROTOCOL-OK';
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await Promise.allSettled([hub?.stop(), link?.stop()]); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  const settingsFile = path.join(root, 'settings.json');
  const saved = saveSettings(settingsFile, { conversationMode: 'auto', model: { url: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture', key: 'fixture-only-key' } }, defaultSettings());
  assert.equal(JSON.stringify(publicSettings(saved)).includes('fixture-only-key'), false);
  link = startAgentLink(repo, undefined, { port: 0, dataDir: path.join(root, 'link'), agents: [{ id: 'fixture', name: 'Fixture', icon: '' }] }); await link.ready;
  assert.equal(link.state.status, 'running');
  async function start({ model, conversationMode }) {
    const previous = Object.fromEntries(['HUB_LLM_URL', 'HUB_LLM_MODEL', 'HUB_LLM_API_KEY'].map(k => [k, process.env[k]]));
    for (const key of Object.keys(previous)) delete process.env[key];
    try { hub = startHub(repo, link, model, undefined, { conversationMode, port: 0, dataDir: path.join(root, 'hub'), agents: [{ id: 'fixture', name: 'Fixture', kind: 'llm' }] }); }
    finally { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    for (let i = 0; i < 100 && hub.state.status === 'starting'; i++) await delay(30);
    assert.equal(hub.state.status, 'running', hub.state.detail);
  }
  const headers = { Authorization: `Bearer ${link.token}`, 'Content-Type': 'application/json' };
  async function send(clientId, expected) {
    const status = await (await fetch(`${link.localEndpoint}/api/host/status`, { headers })).json();
    const sent = await fetch(`${link.localEndpoint}/api/desktop/messages`, { method: 'POST', headers, body: JSON.stringify({ agent: 'fixture', text: '你好', clientId }) }); assert.equal(sent.status, 200);
    for (let i = 0; i < 100; i++) {
      const page = await (await fetch(`${link.localEndpoint}/api/desktop/messages?after=${status.cursor}&agent=fixture`, { headers })).json();
      const incoming = page.messages.find(m => m.direction === 'in');
      const checkpoint = path.join(root, 'hub', 'agent-link-cursor.json');
      if (!expected && incoming && fs.existsSync(checkpoint)) {
        const state = JSON.parse(fs.readFileSync(checkpoint));
        if (state.cursor >= incoming.seq && !state.inFlight.some(row => row.id === incoming.id)) {
          const final = await (await fetch(`${link.localEndpoint}/api/desktop/messages?after=${status.cursor}&agent=fixture`, {headers})).json();
          assert.deepEqual(final.messages.filter(m => m.direction === 'out'), []);
          return;
        }
      }
      if (expected && page.messages.some(m => m.direction === 'out' && m.text.includes(expected))) return;
      await delay(30);
    }
    assert.fail('local protocol response missing');
  }
  assert.equal(saved.conversationMode, 'auto');
  await start(saved); await send('configured', 'LOCAL-PROTOCOL-OK');
  assert.ok(requests.some(r => r.auth === 'Bearer fixture-only-key' && r.model === 'fixture'));
  await hub.stop();
  const cleared = saveSettings(settingsFile, { clearModel: true }, saved), count = requests.length;
  assert.equal(cleared.conversationMode, 'agent');
  await start(cleared); await send('cleared');
  assert.equal(requests.length, count);
});
