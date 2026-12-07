const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { defaultSettings, publicSettings } = require('../dist/settings.js');
const policySource = fs.readFileSync(path.resolve(__dirname, '../../../plugins/conversation-router/configuration.js'), 'utf8');
const renderer = fs.readFileSync(path.resolve(__dirname, '../src/renderer.js'), 'utf8');
const section = renderer.slice(renderer.indexOf('function settingsPage()'), renderer.indexOf('/* ---------------- diagnostics'));

function fixture(model = {}, mode = 'auto') {
  const info = { settings: publicSettings({ ...defaultSettings(), model: { url: '', model: '', key: '', ...model }, conversationMode: mode }), app: { version: 'test', electron: 'test' } };
  const options = ['auto', 'llm', 'agent'].map(value => ({ value, disabled: false }));
  const nodes = {
    '#s-conversation-mode': { value: mode, options },
    '#s-model-url': { value: model.url || '' }, '#s-model-name': { value: model.model || '' },
    '#s-model-key': { value: '' }, '#s-model-configured': { textContent: '' }
  };
  const events = {};
  const context = { URL, state: { info }, esc: String, $: selector => nodes[selector], document: { addEventListener: (name, handler) => { events[name] = handler; } } };
  vm.createContext(context);
  vm.runInContext(policySource, context);
  vm.runInContext('const modeConfig = ConversationModeConfig;\n' + section, context);
  return { info, nodes, options, context, render: () => vm.runInContext('settingsPage()', context), input: () => events.input({ target: { matches: () => true } }), change: () => events.change({ target: { matches: () => true } }) };
}

test('browser policy loads before renderer and unconfigured legacy modes render only Agent selectable', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf8');
  assert.ok(html.indexOf('conversation-router/configuration.js') < html.indexOf('src="renderer.js"'));
  for (const mode of ['auto', 'llm', 'agent']) {
    const f = fixture({}, mode), html = f.render();
    const select = html.match(/<select id="s-conversation-mode">([\s\S]*?)<\/select>/)[1];
    assert.match(select, /value="auto"[^>]*disabled/);
    assert.match(select, /value="llm"[^>]*disabled/);
    assert.match(select, /value="agent" selected\s*>/);
    assert.match(html, /id="s-model-configured">未配置/);
  }
});

test('complete drafts unlock modes without changing applied configuration or selecting an advanced mode', () => {
  const f = fixture(); f.input();
  assert.equal(f.nodes['#s-conversation-mode'].value, 'agent');
  f.nodes['#s-model-url'].value = 'https://example.test/v1';
  f.nodes['#s-model-name'].value = 'test'; f.nodes['#s-model-key'].value = 'draft-test-key';
  f.input();
  assert.ok(f.options.every(option => !option.disabled));
  assert.equal(f.nodes['#s-conversation-mode'].value, 'agent');
  assert.equal(f.nodes['#s-model-configured'].textContent, '已配置（未保存）');
  assert.equal(f.info.settings.model.hasKey, false);
  assert.equal(f.info.settings.model.url, '');
  f.nodes['#s-conversation-mode'].value = 'llm'; f.change();
  assert.equal(f.info.settings.conversationMode, 'agent');
  f.nodes['#s-model-key'].value = ''; f.input();
  assert.equal(f.nodes['#s-conversation-mode'].value, 'agent');
  assert.ok(f.options.filter(option => option.value !== 'agent').every(option => option.disabled));
});

test('saved key keeps all modes enabled with blank key input; clearing draft fields selects Agent without mutating applied mode', () => {
  const f = fixture({ url: 'https://example.test/v1', model: 'test', key: 'saved-test-key' }, 'llm');
  const html = f.render();
  assert.ok(!html.includes('saved-test-key'));
  const select = html.match(/<select id="s-conversation-mode">([\s\S]*?)<\/select>/)[1];
  assert.ok(!select.includes('disabled')); assert.match(select, /value="llm" selected/);
  f.input(); assert.equal(f.nodes['#s-conversation-mode'].value, 'llm');
  assert.ok(f.options.every(option => !option.disabled));
  f.nodes['#s-model-url'].value = ''; f.input();
  assert.equal(f.nodes['#s-conversation-mode'].value, 'agent');
  assert.equal(f.info.settings.conversationMode, 'llm');
  assert.equal(f.nodes['#s-model-configured'].textContent, '未配置（未保存）');
  f.nodes['#s-model-url'].value = 'https://example.test/v1'; f.input();
  assert.ok(f.options.every(option => !option.disabled));
  assert.equal(f.nodes['#s-conversation-mode'].value, 'agent');
});
