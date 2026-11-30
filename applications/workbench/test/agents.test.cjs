const test = require('node:test');
const assert = require('node:assert/strict');
const { listAgents, setControllerClients, hubAgentConfig } = require('../dist/agents.js');
const { defaultSettings } = require('../dist/settings.js');

test('five controller entries keep installation, connection, running and phone visibility independent', () => {
  const settings = defaultSettings();
  setControllerClients([]);
  assert.equal(listAgents(settings).length, 5);
  assert.ok(listAgents(settings).every(agent => !agent.installationKnown));
  setControllerClients([
    { id: 'codex', installed: true, configured: true, connected: true, running: false, available: false, reason: '未启动' },
    { id: 'codex-cli', installed: true, configured: true, connected: true, running: false, available: true, reason: '' },
    { id: 'claude', installed: true, configured: false, connected: false, running: true, available: false, reason: '等待授权' },
    { id: 'claude-cli', installed: false, connected: false, running: false, available: false, reason: '未安装' },
    { id: 'dsh', installed: true, configured: true, connected: true, running: true, available: true, reason: '' }
  ]);
  settings.agents.codex = { enabled: false };
  const agents = listAgents(settings);
  assert.equal(agents.find(agent => agent.id === 'codex').connected, true);
  assert.equal(agents.find(agent => agent.id === 'codex').enabled, false);
  assert.equal(agents.find(agent => agent.id === 'claude').running, true);
  assert.equal(agents.find(agent => agent.id === 'claude').connected, false);
  assert.equal(agents.find(agent => agent.id === 'codex-cli').available, true);
  assert.ok(!hubAgentConfig(settings).some(agent => ['codex', 'claude-cli'].includes(agent.id)));
  for (const agent of agents) settings.agents[agent.id] = { enabled: false };
  assert.deepEqual(hubAgentConfig(settings), []);
});
