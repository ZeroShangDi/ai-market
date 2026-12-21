const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { defaultSettings, saveSettings, loadSettings, publicSettings } = require('../dist/settings.js');

test('optional model can be saved, kept with blank key and explicitly cleared without changing other settings', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'optional-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'settings.json'), base = defaultSettings();
  const model = { url: 'http://127.0.0.1:49999/v1', model: 'fixture-model', key: 'synthetic-test-key' };
  const saved = saveSettings(file, { model }, base);
  assert.deepEqual(loadSettings(file).model, model);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(publicSettings(saved).model.hasKey, true);
  assert.equal(JSON.stringify(publicSettings(saved)).includes(model.key), false);
  fs.chmodSync(file, 0o644); // 已有配置可能由旧版本或测试准备创建
  const kept = saveSettings(file, { model: { ...model, key: '' } }, saved);
  assert.equal(kept.model.key, model.key);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => saveSettings(file, { model: { url: 'invalid', model: '', key: '' } }, kept), /模型地址/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const partial = saveSettings(file, { model: { url: '', model: '', key: '' } }, kept);
  assert.equal(partial.model.key, model.key);
  assert.equal(partial.conversationMode, 'agent');
  const cleared = saveSettings(file, { clearModel: true }, kept);
  assert.deepEqual(cleared.model, { url: '', model: '', key: '' });
  assert.equal(publicSettings(cleared).model.hasKey, false);
  assert.equal(cleared.conversationMode, 'agent');
  assert.deepEqual(cleared.agents, saved.agents);
  assert.equal(cleared.workspaceRoot, saved.workspaceRoot);
  assert.deepEqual(loadSettings(file).model, cleared.model);
  assert.equal('clearModel' in loadSettings(file), false);
});
