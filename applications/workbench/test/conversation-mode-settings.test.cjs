const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaultSettings, loadSettings, saveSettings, publicSettings, validateSettings } = require('../dist/settings.js');
const configured = { url: 'https://example.test/v1', model: 'test', key: 'test-key-not-a-secret' };
function temporary(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-mode-'));
  try { run(path.join(directory, 'settings.json')); }
  finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('missing, legacy and partial LLM settings migrate to Agent; configured legacy settings default to auto', () => temporary(file => {
  assert.equal(defaultSettings().conversationMode, 'agent');
  assert.equal(loadSettings(file).conversationMode, 'agent');
  for (const conversationMode of [undefined, 'auto', 'llm', 'agent', 'invalid']) {
    for (const model of [{}, { url: configured.url }, { ...configured, key: ' ' }, { ...configured, url: 'http://' }]) {
      fs.writeFileSync(file, JSON.stringify({ version: 2, conversationMode, model }));
      assert.equal(loadSettings(file).conversationMode, 'agent');
    }
  }
  fs.writeFileSync(file, JSON.stringify({ model: configured }));
  assert.equal(loadSettings(file).conversationMode, 'auto');
}));

test('saving incomplete or bypassed mode input persists Agent, and public settings never reveal keys', () => temporary(file => {
  for (const conversationMode of ['auto', 'llm', 'agent']) {
    const next = saveSettings(file, { conversationMode, model: { url: configured.url, model: 'test', key: '' } }, defaultSettings());
    assert.equal(next.conversationMode, 'agent');
    assert.equal(JSON.parse(fs.readFileSync(file)).conversationMode, 'agent');
    assert.equal(loadSettings(file).conversationMode, 'agent');
    assert.equal(publicSettings({ ...next, conversationMode: 'llm' }).conversationMode, 'agent');
  }
  assert.throws(() => validateSettings({ ...defaultSettings(), conversationMode: 'llm' }), /只能使用仅 Agent/);
  const saved = saveSettings(file, { model: configured, conversationMode: 'llm' }, defaultSettings());
  const projection = publicSettings(saved);
  assert.equal(projection.model.hasKey, true);
  assert.equal(Object.hasOwn(projection.model, 'key'), false);
  assert.ok(!JSON.stringify(projection).includes(configured.key));
}));

test('valid LLM unlocks all modes; blank input preserves saved key before mode validation', () => temporary(file => {
  for (const conversationMode of ['auto', 'llm', 'agent']) {
    const saved = saveSettings(file, { model: configured, conversationMode }, defaultSettings());
    assert.equal(loadSettings(file).conversationMode, conversationMode);
    assert.equal(publicSettings(saved).conversationMode, conversationMode);
    const updated = saveSettings(file, { conversationMode, model: { url: configured.url, model: configured.model, key: '' } }, saved);
    assert.equal(updated.conversationMode, conversationMode);
    assert.equal(updated.model.key, configured.key);
    assert.equal(saveSettings(file, { conversationMode, model: { ...configured, key: '   ' } }, saved).conversationMode, conversationMode);
    assert.equal(saveSettings(file, { desktopName: 'changed' }, updated).conversationMode, conversationMode);
  }
}));

test('clearing a model field returns to Agent; restoring configuration never silently restores the earlier mode', () => temporary(file => {
  const saved = saveSettings(file, { model: configured, conversationMode: 'llm' }, defaultSettings());
  for (const missing of [{ url: '', model: configured.model, key: '' }, { url: configured.url, model: '', key: '' }]) {
    const cleared = saveSettings(file, { model: missing, conversationMode: 'llm' }, saved);
    assert.equal(cleared.conversationMode, 'agent');
    assert.equal(loadSettings(file).conversationMode, 'agent');
    const restored = saveSettings(file, { model: configured }, cleared);
    assert.equal(restored.conversationMode, 'agent');
  }
}));

for (const permission of ['ask','standard','full']) {
  test('partial agent saves retain ' + permission + ' across reload', () => temporary(file => {
    const initial = saveSettings(file, { permission }, defaultSettings());
    saveSettings(file, { agents: { workbuddy: { name: 'WorkBuddy' } } }, initial);
    assert.equal(loadSettings(file).permission, permission);
    saveSettings(file, { permission: 'ask' }, loadSettings(file));
    assert.equal(loadSettings(file).permission, 'ask');
  }));
}
test('invalid explicit permission always fails closed', () => temporary(file => {
  for (const permission of [undefined,null,false,'invalid']) {
    saveSettings(file, { permission }, { ...defaultSettings(), permission: 'full' });
    assert.equal(loadSettings(file).permission,'ask');
  }
}));
