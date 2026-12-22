const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { startAgentLink, startHub } = require('../dist/services.js');
const { readAgentConfig } = require('../../../servers/agent-link/bin/startup-config.cjs');
const repo = path.resolve(__dirname, '../../..');

test('启动配置显式读取标准输入，空目录有效，错误不泄露输入且超时退出', async () => {
  const empty = new PassThrough();
  const result = readAgentConfig(empty);
  empty.end(JSON.stringify({ agents: [] }));
  assert.deepEqual(await result, []);
  const invalid = new PassThrough();
  const rejected = assert.rejects(readAgentConfig(invalid), { message: 'Agent 启动配置不是有效 JSON' });
  invalid.end('private-content-not-json');
  await rejected;
  await assert.rejects(readAgentConfig(new PassThrough(), 10), /读取 Agent 启动配置超时/);
});

test('多张大头像经工作台真实服务启动与重启完整保留，不通过 argv 或环境变量', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-startup-'));
  let link, hub;
  t.after(async () => {
    await Promise.allSettled([hub?.stop(), link?.stop()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const agents = Array.from({ length: 5 }, (_, i) => ({
    id: `agent-${i}`, name: `Agent ${i}`, kind: 'llm',
    icon: 'data:image/png;base64,' + String.fromCharCode(65 + i).repeat(850000)
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(agents)) > 4 * 1024 * 1024);
  for (let restart = 0; restart < 2; restart++) {
    const previousLink = process.env.AGENT_LINK_AGENTS;
    const previousHub = process.env.HUB_AGENTS;
    // A prior launcher may still export large legacy directories; stdin overrides remove them.
    process.env.AGENT_LINK_AGENTS = JSON.stringify(agents);
    process.env.HUB_AGENTS = JSON.stringify(agents);
    try {
      link = startAgentLink(repo, undefined, { dataDir: path.join(dataDir, 'link'), port: 0, agents });
      hub = startHub(repo, undefined, undefined, undefined, { dataDir: path.join(dataDir, 'hub'), port: 0, agents });
    } finally {
      if (previousLink === undefined) delete process.env.AGENT_LINK_AGENTS; else process.env.AGENT_LINK_AGENTS = previousLink;
      if (previousHub === undefined) delete process.env.HUB_AGENTS; else process.env.HUB_AGENTS = previousHub;
    }
    await link.ready;
    const until = Date.now() + 10000;
    while (hub.state.status === 'starting' && Date.now() < until) await delay(20);
    assert.equal(link.state.status, 'running', link.state.detail);
    assert.equal(hub.state.status, 'running', hub.state.detail);
    const linkStatus = await (await fetch(`${link.localEndpoint}/api/host/status`, {
      headers: { Authorization: `Bearer ${link.token}` }
    })).json();
    const hubStatus = await (await fetch(`${hub.state.endpoint}/api/host/agents`, {
      headers: { Authorization: `Bearer ${hub.token}` }
    })).json();
    assert.deepEqual(linkStatus.agents.map(item => item.icon), agents.map(item => item.icon));
    assert.deepEqual(hubStatus.agents.map(item => item.icon), agents.map(item => item.icon));
    const headers = { Authorization: `Bearer ${hub.token}`, 'Content-Type': 'application/json' };
    if (restart === 0) {
      const created = await fetch(`${hub.state.endpoint}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ title: '隔离启动回归', prompt: '仅保存测试元数据，不执行操作' }) });
      assert.equal(created.status, 201);
      const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'hub', 'hub.json'), 'utf8'));
      assert.equal(saved.tasks[0].title, '隔离启动回归');
    } else {
      const restored = await (await fetch(`${hub.state.endpoint}/api/tasks`, { headers })).json();
      assert.equal(restored.tasks[0].title, '隔离启动回归');
    }
    await Promise.all([hub.stop(), link.stop()]);
  }
});
