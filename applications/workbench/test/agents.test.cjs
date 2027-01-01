const test = require('node:test');
const assert = require('node:assert/strict');
const { listAgents, setControllerClients, hubAgentConfig } = require('../dist/agents.js');
const { defaultSettings } = require('../dist/settings.js');

test('five controller entries use actual availability and ignore the retired enable switch', () => {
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
  assert.equal(agents.find(agent => agent.id === 'codex').connected, false);
  assert.equal(agents.find(agent => agent.id === 'claude').connected, false);
  assert.equal(agents.find(agent => agent.id === 'codex-cli').connected, true);
  assert.ok(hubAgentConfig(settings).some(agent => agent.id === 'codex'));
  assert.ok(!hubAgentConfig(settings).some(agent => agent.id === 'claude-cli'));
});

test('workspace setup installs source guidance once and leaves user files and custom projects alone', t => {
  const fs = require('node:fs'), path = require('node:path');
  const { ensureWorkspaces, AGENT_CATALOG } = require('../dist/agents.js');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agent-guidance-'));
  t.after(() => { setControllerClients([]); fs.rmSync(root, {recursive:true,force:true}); });
  const settings = defaultSettings();
  settings.workspaceRoot = root;
  setControllerClients(AGENT_CATALOG.map(({id}) => ({id, installed:true})));
  const file = (id, name='AGENTS.md') => path.join(root,id+'-workspace',name);
  fs.mkdirSync(path.dirname(file('codex')));
  fs.writeFileSync(file('codex'), 'existing');
  settings.agents['codex-cli'] = {workspace:path.join(root,'project')};
  fs.mkdirSync(settings.agents['codex-cli'].workspace);
  fs.symlinkSync(settings.agents['codex-cli'].workspace,path.dirname(file('claude-cli')));
  ensureWorkspaces(settings);
  assert.equal(fs.readFileSync(file('codex'),'utf8'),'existing');
  assert.deepEqual(fs.readdirSync(settings.agents['codex-cli'].workspace),[]);
  for (const id of ['dsh','claude']) {
    const body=fs.readFileSync(file(id),'utf8');
    for (const marker of ['[Workbench:LLM mid=消息编号]','[Workbench:LLM:Voice mid=消息编号]']) assert.ok(body.includes(marker));
  }
  assert.equal(fs.readFileSync(file('claude','CLAUDE.md'),'utf8'),'@AGENTS.md\n');
  fs.writeFileSync(file('claude','CLAUDE.md'),'custom');
  ensureWorkspaces(settings);
  assert.equal(fs.readFileSync(file('claude','CLAUDE.md'),'utf8'),'custom');
});

test('workspace metadata is per entry and updates without changing the guidance body', t => {
  const fs = require('node:fs'), path = require('node:path');
  const {installGuidance} = require('../../../plugins/cmb-controller/workspace-guidance.cjs');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'workbench-header-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const body=fs.readFileSync(path.join(__dirname,'../../../plugins/cmb-controller/workspace-guidance.md'),'utf8');
  fs.writeFileSync(path.join(root,'models_cache.json'), JSON.stringify({models:[
    {slug:'hidden',visibility:'hide'}, {slug:'b',visibility:'list'}, {slug:'a',visibility:'list'}, {slug:'b',visibility:'list'}]}));
  for(const id of ['codex-cli','claude','dsh','codex','claude-cli']) {
    const dir=path.join(root,id+'-workspace'),file=path.join(dir,'AGENTS.md');
    fs.mkdirSync(dir);
    fs.writeFileSync(file,body);
    installGuidance(root,id,dir,{name:'test\n---',permission:'standard',codexHome:root});
    const raw=fs.readFileSync(file,'utf8');
    const [header,rest]=raw.split('\n---\n');
    assert.equal(rest,body);
    assert.ok(header.includes('agent_id: '+JSON.stringify(id)));
    assert.ok(header.includes('workspace: '+JSON.stringify(dir)));
    assert.ok(header.includes('workbench_permission: "standard"'));
    assert.ok(header.includes('session_models: '+JSON.stringify(id==='codex-cli'?['b','a']:[])));
    fs.appendFileSync(file,'本地补充\n');
    installGuidance(root,id,dir,{permission:'full',codexHome:root});
    const changed=fs.readFileSync(file,'utf8');
    assert.ok(changed.includes('workbench_permission: "full"'));
    assert.equal(changed.split('\n---\n')[1],body+'本地补充\n');
  }
});
