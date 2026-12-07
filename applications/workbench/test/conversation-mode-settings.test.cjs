const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaultSettings, loadSettings, saveSettings, publicSettings } = require('../dist/settings.js');

test('legacy settings default to auto and each mode survives save/load/public projection', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-mode-'));
  const file = path.join(directory, 'settings.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 2 }));
    assert.equal(loadSettings(file).conversationMode, 'auto');
    for (const conversationMode of ['auto', 'llm', 'agent']) {
      const result = saveSettings(file, { conversationMode }, defaultSettings());
      assert.equal(loadSettings(file).conversationMode, conversationMode);
      assert.equal(publicSettings(result).conversationMode, conversationMode);
      assert.equal(saveSettings(file, { desktopName: 'changed' }, result).conversationMode, conversationMode);
    }
    fs.writeFileSync(file, JSON.stringify({ conversationMode: 'invalid' }));
    assert.equal(loadSettings(file).conversationMode, 'auto');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
